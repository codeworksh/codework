import { app, BrowserWindow, clipboard, nativeTheme, shell } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appName, channel } from "./manifest.ts";
import type { UpdateState } from "./update-state.ts";
import type { DesktopUpdater } from "./updater.ts";

const RELEASES_URL = "https://github.com/codeworksh/codework/releases";
const LAST_STARTED_VERSION_FILE = "desktop-last-started-version";
// Action buttons are plain links to this host; will-navigate intercepts them so the page runs with javascript: false.
const ACTION_ORIGIN = "https://startup-recovery.invalid";
const RECOVERY_ACTIONS = ["update", "reinstall", "releases", "copy", "quit"] as const;
type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];

export interface ServerBootError {
	readonly code:
		| "database-newer"
		| "database-corrupt"
		| "migration-diverged"
		| "migration-failed"
		| "disk-space"
		| "unknown";
	readonly message: string;
	readonly dbPath?: string;
	readonly backupPath?: string;
}

interface StartupFailure {
	readonly boot: ServerBootError;
	readonly output: string;
}

type StartupRecoveryOffer =
	| { readonly _tag: "Checking" }
	| { readonly _tag: "Update"; readonly version: string }
	| { readonly _tag: "Downloading"; readonly version: string; readonly percent: number | null }
	| { readonly _tag: "Reinstall"; readonly version: string }
	| { readonly _tag: "Releases" };

/** Prefer a newer build, then the last build that started on this machine, then the releases page. */
function resolveRecoveryOffer(update: UpdateState, lastStartedVersion: string | null): StartupRecoveryOffer {
	if (update.status === "downloading" && update.availableVersion !== null) {
		return {
			_tag: "Downloading",
			version: update.availableVersion,
			percent: update.downloadPercent,
		};
	}
	const updateVersion = update.downloadedVersion ?? (update.status === "available" ? update.availableVersion : null);
	// A version that already failed to apply here would loop through install and relaunch.
	if (updateVersion !== null && updateVersion !== update.notAppliedVersion) {
		return { _tag: "Update", version: updateVersion };
	}
	if (update.enabled && (update.status === "idle" || update.status === "checking")) {
		return { _tag: "Checking" };
	}
	if (lastStartedVersion !== null && lastStartedVersion !== update.currentVersion) {
		return { _tag: "Reinstall", version: lastStartedVersion };
	}
	return { _tag: "Releases" };
}

function lastStartedVersionPath(): string {
	return path.join(app.getPath("userData"), LAST_STARTED_VERSION_FILE);
}

export function readLastStartedVersion(): string | null {
	try {
		const raw = readFileSync(lastStartedVersionPath(), "utf8").trim();
		return raw.length > 0 ? raw : null;
	} catch {
		return null;
	}
}

export function rememberStartedVersion(): void {
	try {
		const version = app.getVersion();
		if (readLastStartedVersion() === version) return;
		const file = lastStartedVersionPath();
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, version, "utf8");
	} catch (error) {
		console.warn("[desktop] could not record started version:", error);
	}
}

const escapeHtml = (value: string) =>
	value.replace(
		/[&<>"']/g,
		(char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
	);

const actionLink = (action: RecoveryAction, label: string, primary = false) =>
	`<a class="button${primary ? " primary" : ""}" href="${ACTION_ORIGIN}/${action}">${escapeHtml(label)}</a>`;

function describeOffer(offer: StartupRecoveryOffer): { readonly text: string; readonly action: string } {
	switch (offer._tag) {
		case "Checking":
			return { text: "Checking for a newer version…", action: "" };
		case "Update":
			return {
				text: `Version ${offer.version} is available. It may fix this issue.`,
				action: actionLink("update", `Update to ${offer.version}`, true),
			};
		case "Downloading":
			return {
				text:
					offer.percent === null
						? `Downloading ${offer.version}. ${appName()} restarts when the download is done.`
						: `Downloading ${offer.version} (${String(Math.floor(offer.percent / 10) * 10)}%). ${appName()} restarts when the download is done.`,
				action: "",
			};
		case "Reinstall":
			return {
				text: `Version ${offer.version} started correctly on this computer. Download and install it to roll back.`,
				action: actionLink("reinstall", `Download ${offer.version}`, true),
			};
		case "Releases":
			return {
				text: "Get a different version from the releases page.",
				action: actionLink("releases", "Open releases", true),
			};
	}
}

function formatDetails(failure: StartupFailure): string {
	const lines: Array<string> = [`Error: ${failure.boot.code}`, failure.boot.message];
	if (failure.boot.dbPath !== undefined) lines.push(`Database: ${failure.boot.dbPath}`);
	if (failure.boot.backupPath !== undefined) lines.push(`Backup: ${failure.boot.backupPath}`);
	const output = failure.output.trim();
	if (output.length > 0) {
		lines.push("", output);
	}
	return lines.join("\n");
}

function buildRecoveryHtml(input: {
	readonly appVersion: string;
	readonly failure: StartupFailure;
	readonly offer: StartupRecoveryOffer;
	readonly copied: boolean;
}): string {
	const name = appName();
	const title = escapeHtml(`${name} Could not Start`);
	const offer = describeOffer(input.offer);
	const details = formatDetails(input.failure);
	const copyLabel = input.copied ? "Copied" : "Copy details";
	const footer = [
		`Version ${input.appVersion} (${channel()})`,
		...(input.failure.boot.dbPath === undefined ? [] : [`Data: ${path.dirname(input.failure.boot.dbPath)}`]),
	].join(" · ");

	return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${title}</title><style>
:root{color-scheme:light dark;--bg:#ffffff;--fg:#111111;--muted:#666666;--line:#e4e4e7;--code:#f4f4f5}
@media (prefers-color-scheme:dark){:root{--bg:#0d0d0f;--fg:#f4f4f5;--muted:#a1a1aa;--line:#27272a;--code:#18181b}}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg)}
body{font:13px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;padding:28px;box-sizing:border-box;display:flex;flex-direction:column;gap:14px}
h1{font-size:18px;font-weight:600;margin:0;letter-spacing:-0.01em}
p{margin:0}
.muted{color:var(--muted);font-size:12px}
.actions{display:flex;gap:8px;flex-wrap:wrap}
.button{color:var(--fg);text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:6px 12px;font-weight:500}
.button:hover{opacity:0.85}
.button.primary{background:var(--fg);color:var(--bg);border-color:var(--fg)}
pre{flex:1;min-height:60px;margin:0;overflow:auto;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:12px;font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
</style></head><body>
<h1>${title}</h1>
<p>${escapeHtml(input.failure.boot.message)}</p>
<p class="muted">${escapeHtml(offer.text)}</p>
<div class="actions">${offer.action}${actionLink("copy", copyLabel)}${actionLink("quit", "Quit")}</div>
<pre>${escapeHtml(details)}</pre>
<p class="muted">${escapeHtml(footer)}</p>
</body></html>`;
}

interface RecoveryController {
	readonly show: () => void;
	readonly onUpdateState: (state: UpdateState) => void;
}

/**
 * Self-contained startup recovery window shown when `apps/server` fails to boot, so a broken or
 * older release still opens and offers one-click update, rollback, releases, and copyable details.
 */
export function createStartupRecovery(input: {
	readonly failure: StartupFailure;
	readonly lastStartedVersion: string | null;
	readonly updater: DesktopUpdater;
}): RecoveryController {
	let window: BrowserWindow | null = null;
	let updateState: UpdateState = input.updater.getState();
	let renderedHtml = "";
	let copied = false;
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;

	const currentOffer = () => resolveRecoveryOffer(updateState, input.lastStartedVersion);

	const render = () => {
		if (window === null || window.isDestroyed()) return;
		const html = buildRecoveryHtml({
			appVersion: app.getVersion(),
			failure: input.failure,
			offer: currentOffer(),
			copied,
		});
		if (html === renderedHtml) return;
		renderedHtml = html;
		void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
	};

	const runAction = async (action: RecoveryAction) => {
		const offer = currentOffer();
		switch (action) {
			case "update": {
				if (offer._tag !== "Update") return;
				let { downloadedVersion } = input.updater.getState();
				if (downloadedVersion === null) {
					const download = await input.updater.download();
					if (!download.completed) return;
					downloadedVersion = download.state.downloadedVersion;
				}
				if (downloadedVersion === null) return;
				await input.updater.install();
				return;
			}
			case "reinstall":
				if (offer._tag === "Reinstall") {
					void shell.openExternal(`${RELEASES_URL}/tag/v${offer.version}`);
				}
				return;
			case "releases":
				void shell.openExternal(RELEASES_URL);
				return;
			case "copy": {
				const text = `${appName()} ${app.getVersion()} (${process.platform} ${process.arch}) could not start.\n${formatDetails(input.failure)}`;
				await clipboard.writeText(text);
				copied = true;
				render();
				if (copiedTimer !== null) clearTimeout(copiedTimer);
				copiedTimer = setTimeout(() => {
					copied = false;
					render();
				}, 2_000);
				return;
			}
			case "quit":
				app.quit();
				return;
		}
	};

	const show = () => {
		if (window !== null && !window.isDestroyed()) {
			if (window.isMinimized()) window.restore();
			window.show();
			window.focus();
			return;
		}
		const dark = nativeTheme.shouldUseDarkColors;
		const next = new BrowserWindow({
			width: 640,
			height: 480,
			minWidth: 420,
			minHeight: 320,
			show: false,
			title: `${appName()} Could not Start`,
			autoHideMenuBar: true,
			backgroundColor: dark ? "#0d0d0f" : "#ffffff",
			webPreferences: {
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
				javascript: false,
			},
		});
		window = next;
		next.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		next.webContents.on("will-navigate", (event, url) => {
			event.preventDefault();
			const action = RECOVERY_ACTIONS.find((name) => url === `${ACTION_ORIGIN}/${name}`);
			if (action !== undefined) void runAction(action);
		});
		next.once("ready-to-show", () => {
			if (!next.isDestroyed()) next.show();
		});
		next.once("closed", () => {
			if (window === next) {
				window = null;
				renderedHtml = "";
			}
		});
		render();
	};

	const onUpdateState = (state: UpdateState) => {
		updateState = state;
		render();
	};

	return { show, onUpdateState };
}
