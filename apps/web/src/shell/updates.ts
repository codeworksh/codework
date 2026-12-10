import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import type { DesktopBridge, DesktopUpdateActionResult, DesktopUpdateState } from "../env";
import { defaultServerAtom } from "../kernel/servers";
import { versionOf } from "../settings/machines/service";

const RELEASE_BASE_URL = "https://github.com/codeworksh/codework/releases";

/**
 * Current desktop updater state, kept in sync with Electron main. Subscribes before fetching
 * initial state so a push emitted during boot is never overwritten by an older snapshot.
 */
const desktopUpdateAtom = Atom.make<DesktopUpdateState | null>((get) => {
	const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
	if (bridge?.onUpdateState === undefined || bridge.getUpdateState === undefined) return null;

	let disposed = false;
	let receivedPush = false;
	const unsubscribe = bridge.onUpdateState((next) => {
		if (disposed) return;
		receivedPush = true;
		get.setSelf(next);
	});
	get.addFinalizer(() => {
		disposed = true;
		unsubscribe();
	});

	void bridge
		.getUpdateState()
		.then((initial) => {
			if (!disposed && !receivedPush) get.setSelf(initial);
		})
		.catch(() => undefined);

	return null;
}).pipe(Atom.keepAlive);

export function useDesktopUpdateState(): DesktopUpdateState | null {
	return useAtomValue(desktopUpdateAtom);
}

export interface CliUpdateInfo {
	readonly serverId: string;
	readonly serverName: string;
	readonly installedVersion: string | undefined;
	readonly latestVersion: string | undefined;
	readonly hasUpdate: boolean;
}

/** Local `codework` CLI update status from the default machine's health stream. */
export function useCliUpdate(): CliUpdateInfo | null {
	const server = useAtomValue(defaultServerAtom);
	if (server === undefined) return null;
	const versions = versionOf(server);
	return {
		serverId: server.id,
		serverName: server.name,
		installedVersion: versions.installed,
		latestVersion: versions.update,
		hasUpdate: versions.update !== undefined,
	};
}

export type UpdateButtonAction = "download" | "install" | "none";

export function resolveUpdateAction(state: DesktopUpdateState | null): UpdateButtonAction {
	if (state === null || !state.enabled) return "none";
	if (
		state.downloadedVersion !== null &&
		(state.status === "downloaded" ||
			(state.status === "error" && (state.errorContext === null || state.errorContext === "install")))
	) {
		return "install";
	}
	if (state.status === "available") return "download";
	if (state.status === "error" && state.errorContext === "download" && state.availableVersion !== null) {
		return "download";
	}
	return "none";
}

export function canCheckDesktopUpdate(state: DesktopUpdateState | null): boolean {
	return state !== null && state.enabled && state.status !== "checking" && state.status !== "downloading";
}

export function desktopReleaseNotesUrl(state: DesktopUpdateState | null): string {
	if (state === null || state.channel === "canary" || state.channel === "local") {
		return `${RELEASE_BASE_URL}/tag/nightly`;
	}
	const version = state.downloadedVersion ?? state.availableVersion;
	if (version !== null) return `${RELEASE_BASE_URL}/tag/desktop@v${encodeURIComponent(version)}`;
	return RELEASE_BASE_URL;
}

const INTERNAL_ERROR_PATTERN =
	/(?:^|\b)(?:ENOENT|EISDIR|ENOTDIR|EINVAL|EEXIST|EBUSY|EMFILE|EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ERR_[A-Z0-9_]+|HttpError|ShipIt|Squirrel|pkexec|dpkg|apt-get)\b|exited with code|(?:file|https?):\/\/|(?:^|[\s'"(])(?:\/(?:Users|Applications|Library|private|var|tmp|home|opt|etc|usr)\/|~\/|[A-Za-z]:\\)|\.(?:yml|yaml|app|dmg|zip|asar|json|deb|appimage|exe|msi|nupkg|blockmap|tar|gz)\b|\b(?:sh\.codework|com\.apple|com\.electron)\.|\n\s*at\s+/i;

/** Turns raw updater/IPC/filesystem errors into concise, user-safe copy without leaking paths or internals. */
export function sanitizeUpdateError(raw: string | null | undefined, fallback: string): string {
	const text = raw?.trim() ?? "";
	if (text.length === 0) return fallback;
	if (
		/ERR_INTERNET_DISCONNECTED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|fetch failed|network/i.test(
			text,
		)
	) {
		return "Could not reach the update server. Check your connection and try again.";
	}
	if (/ENOSPC|no space left/i.test(text)) {
		return "Not enough disk space to download the update.";
	}
	if (/EACCES|EPERM|EROFS|permission denied|read-only file system|pkexec.*(?:126|127)/i.test(text)) {
		return "Permission denied while updating.";
	}
	if (/sha512|checksum|signature|code\s*sign|ShipIt|locate update bundle|CFBundleIdentifier/i.test(text)) {
		return "Could not verify the update package. Try again or download the latest release.";
	}
	if (/\b404\b|Cannot find latest/i.test(text)) {
		return "Update package is not available yet. Try again later.";
	}
	if (/\b50[0-9]\b|502|503|504/.test(text)) {
		return "The update server is temporarily unavailable. Try again later.";
	}
	if (INTERNAL_ERROR_PATTERN.test(text) || text.length > 140) {
		return fallback;
	}
	return text;
}

export function desktopUpdateTooltip(state: DesktopUpdateState): string {
	const version = state.downloadedVersion ?? state.availableVersion;
	if (
		state.notAppliedVersion !== undefined &&
		(state.status === "available" || state.status === "downloaded") &&
		version === state.notAppliedVersion
	) {
		return "Update did not apply · Click to retry";
	}
	if (state.status === "downloading") {
		return typeof state.downloadPercent === "number"
			? `Downloading update (${Math.floor(state.downloadPercent)}%)`
			: "Downloading update…";
	}
	if (state.errorContext === "download") {
		return "Download failed · Click to retry";
	}
	if (state.errorContext === "install") {
		return "Install failed · Click to retry";
	}
	if (state.status === "downloaded") {
		return "Update ready · Click to restart";
	}
	if (state.status === "available") {
		return "Update available · Click to download";
	}
	return "Check for updates";
}

let installPending = false;
const installPendingListeners = new Set<() => void>();

function setInstallPending(next: boolean): void {
	if (installPending === next) return;
	installPending = next;
	for (const listener of installPendingListeners) listener();
}

function subscribeInstallPending(listener: () => void): () => void {
	installPendingListeners.add(listener);
	return () => {
		installPendingListeners.delete(listener);
	};
}

export function useDesktopInstallPending(): boolean {
	return useSyncExternalStore(subscribeInstallPending, () => installPending);
}

const INSTALL_TIMEOUT_MS = 15_000;

let dismissedDownloadedVersion: string | null = null;

export function dismissDownloadedVersion(version: string): void {
	dismissedDownloadedVersion = version;
}

export function isDownloadedVersionDismissed(version: string): boolean {
	return dismissedDownloadedVersion === version;
}

/**
 * macOS Squirrel can reject a restart asynchronously after installUpdate resolves, reporting it
 * as a later state with errorContext "install". On success the app quits so this never resolves;
 * if quit is cancelled without an error event, a timeout releases the pending UI state.
 */
export async function installDesktopUpdate(
	bridge: Pick<DesktopBridge, "installUpdate" | "onUpdateState">,
): Promise<DesktopUpdateActionResult | null> {
	if (bridge.installUpdate === undefined || bridge.onUpdateState === undefined) return null;
	let earlyFailure: DesktopUpdateState | null = null;
	let reportFailure: ((state: DesktopUpdateState | null) => void) | null = null;
	const failure = new Promise<DesktopUpdateState | null>((resolve) => {
		reportFailure = resolve;
	});
	const unsubscribe = bridge.onUpdateState((next) => {
		if (next.errorContext === "install") {
			earlyFailure = next;
			reportFailure?.(next);
		}
	});
	let timeout: ReturnType<typeof setTimeout> | null = null;
	setInstallPending(true);
	try {
		const result = await bridge.installUpdate();
		if (!result.accepted || result.state.errorContext === "install") return result;
		if (earlyFailure !== null) return { ...result, completed: false, state: earlyFailure };
		timeout = setTimeout(() => {
			timeout = null;
			reportFailure?.(null);
		}, INSTALL_TIMEOUT_MS);
		const failedState = await failure;
		return { ...result, completed: false, state: failedState ?? result.state };
	} finally {
		if (timeout !== null) clearTimeout(timeout);
		unsubscribe();
		setInstallPending(false);
	}
}

/** Tracks when a toast "Install" click is downloading with an automatic restart queued next. */
let pendingAutoInstall = false;

export function isAutoInstallPending(): boolean {
	return pendingAutoInstall;
}

/** Downloads an available update and automatically relaunches to install once ready. */
export async function downloadAndInstallUpdate(bridge: DesktopBridge): Promise<boolean> {
	if (bridge.downloadUpdate === undefined) return false;
	pendingAutoInstall = true;
	try {
		const downloaded = await bridge.downloadUpdate();
		if (!downloaded.completed) return false;
		const installed = await installDesktopUpdate(bridge);
		return installed?.completed === true;
	} finally {
		pendingAutoInstall = false;
	}
}
