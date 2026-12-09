import { app, autoUpdater as nativeAutoUpdater, powerMonitor } from "electron";
import { AppImageUpdater, autoUpdater, DebUpdater } from "electron-updater";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { channel, type Channel } from "./manifest.ts";
import {
	initialUpdateState,
	onCheckFailure,
	onCheckStart,
	onDownloadComplete,
	onDownloadFailure,
	onDownloadProgress,
	onDownloadStart,
	onInstallFailure,
	onInstallStart,
	onNoUpdate,
	onUpdateAvailable,
	resolveNotAppliedVersion,
	shouldBroadcastProgress,
	type UpdateActionResult,
	type UpdateCheckResult,
	type UpdateInstallRecord,
	type UpdateState,
} from "./update-state.ts";

const STARTUP_DELAY_MS = 15_000;
const POLL_INTERVAL_MS = 60 * 60 * 1000;
const WAKE_DELAY_MS = 15_000;
const RETRY_DELAY_MS = 2 * 60 * 1000;
const INSTALL_RECORD_FILE = "desktop-update-install.json";

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash closes
// descriptors > 2 before exec'ing the AppImage.
const CLOSE_INHERITED_FDS_THEN_EXEC =
	'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

function patchAppImageRelaunch(updater: AppImageUpdater): void {
	const baseSpawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
	(updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
		return baseSpawnLog.call(this, "bash", ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args], ...rest);
	};
}

interface DebUpdaterInternals {
	readonly installerPath: string | null;
	readonly downloadedUpdateHelper: { readonly downloadedFileInfo: unknown } | null;
	quitAndInstallCalled: boolean;
	readonly app: { relaunch: () => void };
	readonly _logger: {
		info: (message: string) => void;
		warn: (message: string) => void;
		error: (message: string) => void;
	};
	hasCommand: (cmd: string) => boolean;
	detectPackageManager: (pms: Array<string>) => string;
	runCommandWithSudoIfNeeded: (commandWithArgs: Array<string>) => string;
	spawnSyncLog: (cmd: string, args?: Array<string>, env?: object) => string;
	sanitizeEnvPath: (envPath: string) => string;
	doInstall: (options: { readonly isForceRunAfter: boolean }) => boolean;
}

// DebUpdater runs pkexec/sudo and dpkg via spawnSync, freezing the main thread during the polkit
// prompt. Resolve the command it would run and execute it asynchronously instead.
function runDebCommandAsync(updater: DebUpdaterInternals, commandWithArgs: Array<string>): Promise<void> {
	let resolved: { cmd: string; args: Array<string> } | undefined;
	updater.spawnSyncLog = function (cmd, args = [], env) {
		if (cmd === "command") return DebUpdater.prototype["spawnSyncLog"].call(this, cmd, args, env);
		resolved = { cmd, args };
		return "";
	};
	try {
		updater.runCommandWithSudoIfNeeded(commandWithArgs);
	} finally {
		delete (updater as Partial<DebUpdaterInternals>).spawnSyncLog;
	}
	const { cmd, args } = resolved!;
	return new Promise<void>((resolve, reject) => {
		const child = spawn(cmd, args, {
			env: { ...process.env, PATH: updater.sanitizeEnvPath(process.env.PATH ?? "") },
			shell: true,
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.once("error", reject);
		child.once("close", (status) => {
			if (status === 0) return resolve();
			reject(new Error(stderr.trim() || `Command ${cmd} exited with code ${status}`));
		});
	});
}

async function installDebInBackground(
	updater: DebUpdaterInternals,
	isSilent: boolean,
	isForceRunAfter: boolean,
): Promise<void> {
	if (updater.quitAndInstallCalled) return;
	const installerPath = updater.installerPath;
	if (installerPath === null || updater.downloadedUpdateHelper?.downloadedFileInfo == null) {
		throw new Error("No downloaded package is available to install.");
	}
	if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt")) {
		throw new Error("Neither dpkg nor apt was found to install the .deb package.");
	}
	let install: Array<string> | undefined;
	DebUpdater.installWithCommandRunner(
		updater.detectPackageManager(["dpkg", "apt"]) as "dpkg" | "apt",
		installerPath,
		(commandWithArgs) => {
			install ??= commandWithArgs;
		},
		updater._logger,
	);
	updater.quitAndInstallCalled = true;
	try {
		await runDebCommandAsync(updater, install!).catch((error) => {
			if (install![0] !== "dpkg") throw error;
			console.warn("[updater] dpkg install failed; retrying with apt-get -f:", error);
			return runDebCommandAsync(updater, ["apt-get", "install", "-f", "-y"]);
		});
	} finally {
		updater.quitAndInstallCalled = false;
	}
	updater.doInstall = function ({ isForceRunAfter: relaunch }) {
		if (relaunch) this.app.relaunch();
		return true;
	};
	try {
		(updater as unknown as DebUpdater).quitAndInstall(isSilent, isForceRunAfter);
	} finally {
		delete (updater as Partial<DebUpdaterInternals>).doInstall;
	}
}

function isDebPackage(): boolean {
	if (process.platform !== "linux" || !app.isPackaged) return false;
	try {
		return readFileSync(path.join(process.resourcesPath, "package-type"), "utf8").trim() === "deb";
	} catch {
		return false;
	}
}

const INTERNAL_ERROR_PATTERN =
	/(?:^|\b)(?:ENOENT|EISDIR|ENOTDIR|EINVAL|EEXIST|EBUSY|EMFILE|EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ERR_[A-Z0-9_]+|HttpError|ShipIt|Squirrel|pkexec|dpkg|apt-get)\b|exited with code|(?:file|https?):\/\/|(?:^|[\s'"(])(?:\/(?:Users|Applications|Library|private|var|tmp|home|opt|etc|usr)\/|~\/|[A-Za-z]:\\)|\.(?:yml|yaml|app|dmg|zip|asar|json|deb|appimage|exe|msi|nupkg|blockmap|tar|gz)\b|\b(?:sh\.codework|com\.apple|com\.electron)\.|\n\s*at\s+/i;

/**
 * Logs the raw updater failure in main and returns a concise, user-safe message without
 * exposing local paths, bundle IDs, Node error codes, or raw HTTP diagnostics.
 */
function errorMessage(error: unknown, fallback: string): string {
	console.error("[updater]", fallback, error);
	const raw = error instanceof Error ? error.message.trim() : typeof error === "string" ? error.trim() : "";
	if (raw.length === 0) return fallback;
	if (
		/ERR_INTERNET_DISCONNECTED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|fetch failed|network/i.test(
			raw,
		)
	) {
		return "Could not reach the update server. Check your connection and try again.";
	}
	if (/ENOSPC|no space left/i.test(raw)) {
		return "Not enough disk space to download the update.";
	}
	if (/EACCES|EPERM|EROFS|permission denied|read-only file system|pkexec.*(?:126|127)/i.test(raw)) {
		return "Permission denied while updating.";
	}
	if (/sha512|checksum|signature|code\s*sign|ShipIt|locate update bundle|CFBundleIdentifier/i.test(raw)) {
		return "Could not verify the update package. Try again or download the latest release.";
	}
	if (/\b404\b|Cannot find latest/i.test(raw)) {
		return "Update package is not available yet. Try again later.";
	}
	if (/\b50[0-9]\b|502|503|504/.test(raw)) {
		return "The update server is temporarily unavailable. Try again later.";
	}
	if (INTERNAL_ERROR_PATTERN.test(raw) || raw.length > 140) {
		return fallback;
	}
	return raw;
}

function decodeHtmlEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity: string) => {
		const lower = entity.toLowerCase();
		if (lower === "amp") return "&";
		if (lower === "lt") return "<";
		if (lower === "gt") return ">";
		if (lower === "quot") return '"';
		if (lower === "apos") return "'";
		if (lower === "nbsp") return " ";
		if (lower.startsWith("#x")) {
			const code = Number.parseInt(lower.slice(2), 16);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		if (lower.startsWith("#")) {
			const code = Number.parseInt(lower.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		return match;
	});
}

function parseReleaseNotes(raw: unknown): ReadonlyArray<string> {
	const chunks: string[] = [];
	if (typeof raw === "string") {
		chunks.push(raw);
	} else if (Array.isArray(raw)) {
		for (const item of raw) {
			if (item && typeof item === "object" && "note" in item && typeof item.note === "string") {
				chunks.push(item.note);
			}
		}
	}
	return chunks
		.join("\n")
		.replace(/<(?:\/(?:li|p|div|h[1-6])|br\s*\/?)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.split("\n")
		.map((line) =>
			decodeHtmlEntities(line)
				.replace(/\s+/g, " ")
				.replace(/^[-*•]\s*/, "")
				.trim(),
		)
		.filter((line) => line.length > 0)
		.slice(0, 6);
}

function readAndClearNotAppliedVersion(currentVersion: string): string | undefined {
	const file = path.join(app.getPath("userData"), INSTALL_RECORD_FILE);
	if (!existsSync(file)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<UpdateInstallRecord>;
		rmSync(file, { force: true });
		if (typeof raw.fromVersion === "string" && typeof raw.targetVersion === "string") {
			return (
				resolveNotAppliedVersion(
					{ fromVersion: raw.fromVersion, targetVersion: raw.targetVersion },
					currentVersion,
				) ?? undefined
			);
		}
	} catch {
		rmSync(file, { force: true });
	}
	return undefined;
}

function writeInstallRecord(record: UpdateInstallRecord): void {
	try {
		const dir = app.getPath("userData");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, INSTALL_RECORD_FILE), JSON.stringify(record), "utf8");
	} catch {
		// Non-fatal: install proceeds even if the marker cannot be written.
	}
}

function clearInstallRecord(): void {
	try {
		rmSync(path.join(app.getPath("userData"), INSTALL_RECORD_FILE), { force: true });
	} catch {
		// Ignore cleanup failure.
	}
}

function resolveDisabledReason(customFeedUrl: string | undefined): string | null {
	const disabled = process.env.CODEWORK_DISABLE_AUTO_UPDATE?.trim().toLowerCase();
	if (disabled === "1" || disabled === "true") {
		return "Automatic updates are disabled by CODEWORK_DISABLE_AUTO_UPDATE.";
	}
	if (!app.isPackaged) {
		return customFeedUrl ? null : "Automatic updates are only available in packaged builds.";
	}
	if (process.platform === "linux" && !process.env.APPIMAGE && !isDebPackage()) {
		return "Automatic updates on Linux require the AppImage or the .deb package.";
	}
	if (!customFeedUrl && !existsSync(path.join(process.resourcesPath, "app-update.yml"))) {
		return "This build does not include update metadata.";
	}
	return null;
}

export interface DesktopUpdater {
	readonly disabledReason: string | null;
	readonly getState: () => UpdateState;
	readonly check: () => Promise<UpdateCheckResult>;
	readonly download: () => Promise<UpdateActionResult>;
	readonly install: () => Promise<UpdateActionResult>;
	readonly startPolling: () => () => void;
}

export function createUpdater({
	stopServer,
	beginServerShutdown,
	broadcast,
}: {
	readonly stopServer: () => Promise<void>;
	readonly beginServerShutdown: () => void;
	readonly broadcast: (state: UpdateState) => void;
}): DesktopUpdater {
	const currentChannel: Channel = channel();
	const feedChannel = currentChannel === "local" ? (process.env.CODEWORK_UPDATE_CHANNEL ?? "canary") : currentChannel;
	const currentVersion = app.getVersion();
	const customFeedUrl = process.env.CODEWORK_UPDATE_URL?.trim() || undefined;
	const disabledReason = resolveDisabledReason(customFeedUrl);
	const notAppliedVersion = readAndClearNotAppliedVersion(currentVersion);

	let state: UpdateState = {
		...initialUpdateState(currentVersion, currentChannel, notAppliedVersion),
		enabled: disabledReason === null,
		status: disabledReason === null ? "idle" : "disabled",
	};

	const getState = (): UpdateState => state;
	const setState = (next: UpdateState): UpdateState => {
		state = next;
		broadcast(state);
		return state;
	};

	let activeAction: "check" | "download" | "install" | null = null;
	let inFlightCheck: Promise<UpdateCheckResult> | null = null;
	let lastBroadcastPercent: number | null = null;

	if (disabledReason === null) {
		if (autoUpdater instanceof AppImageUpdater) patchAppImageRelaunch(autoUpdater);
		if (!app.isPackaged && customFeedUrl) {
			// electron-updater's downloadUpdate() reads updaterCacheDirName from updateConfigPath in dev.
			const dir = app.getPath("userData");
			mkdirSync(dir, { recursive: true });
			const devConfigPath = path.join(dir, "dev-app-update.yml");
			writeFileSync(
				devConfigPath,
				[
					"provider: generic",
					`url: ${customFeedUrl}`,
					`channel: ${feedChannel}`,
					"updaterCacheDirName: codework-desktop-local-updater",
					"",
				].join("\n"),
				"utf8",
			);
			autoUpdater.forceDevUpdateConfig = true;
			autoUpdater.updateConfigPath = devConfigPath;
		}
		autoUpdater.autoDownload = false;
		autoUpdater.autoInstallOnAppQuit = false;
		autoUpdater.channel = feedChannel;
		autoUpdater.allowPrerelease = feedChannel !== "latest";
		autoUpdater.allowDowngrade = false;
		if (customFeedUrl) {
			autoUpdater.setFeedURL({
				provider: "generic",
				url: customFeedUrl,
				channel: feedChannel,
			});
		}

		autoUpdater.on("update-available", (info) => {
			setState(
				onUpdateAvailable(state, info.version, new Date().toISOString(), parseReleaseNotes(info.releaseNotes)),
			);
		});
		autoUpdater.on("update-not-available", () => {
			setState(onNoUpdate(state, new Date().toISOString()));
		});
		autoUpdater.on("download-progress", (progress) => {
			const percent = Math.max(0, Math.min(100, progress.percent));
			if (shouldBroadcastProgress(lastBroadcastPercent, percent)) {
				lastBroadcastPercent = percent;
				setState(onDownloadProgress(state, percent));
			}
		});
		autoUpdater.on("update-downloaded", (info) => {
			lastBroadcastPercent = 100;
			setState(onDownloadComplete(state, info.version));
		});
		autoUpdater.on("error", (error) => {
			// Async errors during quitAndInstall (e.g. Squirrel.Mac rejecting the restart) surface here.
			if (activeAction === "install") {
				nativeAutoUpdater.off("before-quit-for-update", beginServerShutdown);
				clearInstallRecord();
				activeAction = null;
				setState(onInstallFailure(state, errorMessage(error, "Could not install the update.")));
			}
		});
	}

	const check = (): Promise<UpdateCheckResult> => {
		if (disabledReason !== null) return Promise.resolve({ checked: false, state });
		if (inFlightCheck !== null) return inFlightCheck;
		if (activeAction === "download" || activeAction === "install") {
			return Promise.resolve({ checked: false, state });
		}

		const run = (async (): Promise<UpdateCheckResult> => {
			activeAction = "check";
			const checkedAt = new Date().toISOString();
			setState(onCheckStart(state, checkedAt));
			try {
				const result = await autoUpdater.checkForUpdates();
				// If electron-updater resolved without emitting an event, settle state explicitly.
				if (getState().status === "checking") {
					const version = result?.updateInfo?.version;
					if (version && version !== currentVersion) {
						setState(
							onUpdateAvailable(state, version, checkedAt, parseReleaseNotes(result?.updateInfo?.releaseNotes)),
						);
					} else {
						setState(onNoUpdate(state, checkedAt));
					}
				}
				return { checked: true, state };
			} catch (error) {
				setState(onCheckFailure(state, errorMessage(error, "Could not check for updates."), checkedAt));
				return { checked: true, state };
			} finally {
				activeAction = null;
				inFlightCheck = null;
			}
		})();

		inFlightCheck = run;
		return run;
	};

	const download = async (): Promise<UpdateActionResult> => {
		if (disabledReason !== null) return { accepted: false, completed: false, state };
		if (inFlightCheck !== null) await inFlightCheck;
		if (state.status === "downloaded") return { accepted: true, completed: true, state };
		if (activeAction !== null) return { accepted: false, completed: false, state };
		if (state.status !== "available" && !(state.status === "error" && state.availableVersion !== null)) {
			return { accepted: false, completed: false, state };
		}

		// Refresh the feed before downloading so an hours-old check does not fetch a superseded asset.
		await autoUpdater.checkForUpdates().catch(() => undefined);
		if (getState().status === "up-to-date") return { accepted: false, completed: false, state };

		activeAction = "download";
		lastBroadcastPercent = 0;
		setState(onDownloadStart(state));
		try {
			await autoUpdater.downloadUpdate();
			if (getState().status !== "downloaded") {
				const version = state.availableVersion ?? currentVersion;
				lastBroadcastPercent = 100;
				setState(onDownloadComplete(state, version));
			}
			return { accepted: true, completed: true, state };
		} catch (error) {
			setState(onDownloadFailure(state, errorMessage(error, "Could not download the update.")));
			return { accepted: true, completed: false, state };
		} finally {
			activeAction = null;
		}
	};

	const install = async (): Promise<UpdateActionResult> => {
		if (disabledReason !== null) return { accepted: false, completed: false, state };
		if (inFlightCheck !== null) await inFlightCheck;
		if (activeAction !== null) return { accepted: false, completed: false, state };
		if (state.downloadedVersion === null) return { accepted: false, completed: false, state };

		activeAction = "install";
		setState(onInstallStart(state));
		writeInstallRecord({ fromVersion: currentVersion, targetVersion: state.downloadedVersion });
		try {
			if (process.platform === "darwin") {
				// On macOS, Squirrel verifies the ZIP asynchronously before quitting; keep the app
				// server alive until Squirrel commits to quitting so a failed verification leaves
				// the running window intact, then stop it without blocking `before-quit`.
				nativeAutoUpdater.once("before-quit-for-update", beginServerShutdown);
				autoUpdater.quitAndInstall(true, true);
			} else {
				// On Windows/Linux, stop the app server first so no open file handles block install
				// and `before-quit` does not prevent or delay the installer.
				await stopServer();
				if (autoUpdater instanceof DebUpdater) {
					await installDebInBackground(autoUpdater as unknown as DebUpdaterInternals, true, true);
				} else {
					autoUpdater.quitAndInstall(true, true);
				}
			}
			return { accepted: true, completed: true, state };
		} catch (error) {
			nativeAutoUpdater.off("before-quit-for-update", beginServerShutdown);
			clearInstallRecord();
			activeAction = null;
			setState(onInstallFailure(state, errorMessage(error, "Could not install the update.")));
			return { accepted: true, completed: false, state };
		}
	};

	const startPolling = (): (() => void) => {
		if (disabledReason !== null) return () => {};
		let disposed = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let wakeTimer: ReturnType<typeof setTimeout> | null = null;

		const poll = async (allowRetry: boolean) => {
			if (disposed) return;
			const result = await check();
			if (disposed || !allowRetry || !result.checked || result.state.status !== "error") return;
			if (retryTimer !== null) clearTimeout(retryTimer);
			retryTimer = setTimeout(() => {
				retryTimer = null;
				void poll(false);
			}, RETRY_DELAY_MS);
		};

		const startupTimer = setTimeout(() => void poll(true), STARTUP_DELAY_MS);
		const intervalTimer = setInterval(() => void poll(true), POLL_INTERVAL_MS);
		const onResume = () => {
			if (wakeTimer !== null) clearTimeout(wakeTimer);
			wakeTimer = setTimeout(() => {
				wakeTimer = null;
				void poll(true);
			}, WAKE_DELAY_MS);
		};
		powerMonitor.on("resume", onResume);

		return () => {
			disposed = true;
			clearTimeout(startupTimer);
			clearInterval(intervalTimer);
			if (retryTimer !== null) clearTimeout(retryTimer);
			if (wakeTimer !== null) clearTimeout(wakeTimer);
			powerMonitor.off("resume", onResume);
		};
	};

	return {
		disabledReason,
		getState,
		check,
		download,
		install,
		startPolling,
	};
}
