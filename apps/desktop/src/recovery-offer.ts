import type { Channel } from "./manifest.ts";
import type { UpdateState } from "./update-state.ts";

export const RELEASES_URL = "https://github.com/codeworksh/codework/releases";

export interface ServerBootError {
	readonly code:
		| "database-newer"
		| "database-corrupt"
		| "database-open"
		| "migration-diverged"
		| "migration-failed"
		| "disk-space"
		| "unknown";
	readonly message: string;
	readonly dbPath?: string;
	readonly backupPath?: string;
}

export type StartupRecoveryOffer =
	| { readonly _tag: "Checking" }
	| {
			readonly _tag: "Update";
			readonly version: string;
			readonly error?: string;
			readonly errorContext?: "download" | "install";
	  }
	| { readonly _tag: "Downloading"; readonly version: string; readonly percent: number | null }
	| {
			readonly _tag: "CheckFailed";
			readonly error: string;
			readonly fallbackVersion: string | null;
	  }
	| { readonly _tag: "Reinstall"; readonly version: string }
	| { readonly _tag: "Releases" };

/** Prefer a newer build, then retry a failed check, then the last build that started on this machine, then releases. */
export function resolveRecoveryOffer(update: UpdateState, lastStartedVersion: string | null): StartupRecoveryOffer {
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
		const errorContext =
			update.errorContext === "download" || update.errorContext === "install" ? update.errorContext : undefined;
		return {
			_tag: "Update",
			version: updateVersion,
			...(update.message !== null && errorContext !== undefined ? { error: update.message, errorContext } : {}),
		};
	}
	if (update.enabled && (update.status === "idle" || update.status === "checking")) {
		return { _tag: "Checking" };
	}
	const fallbackVersion =
		lastStartedVersion !== null && lastStartedVersion !== update.currentVersion ? lastStartedVersion : null;
	if (update.enabled && update.status === "error") {
		return {
			_tag: "CheckFailed",
			error: update.message ?? "Could not check for updates.",
			fallbackVersion,
		};
	}
	if (fallbackVersion !== null) {
		return { _tag: "Reinstall", version: fallbackVersion };
	}
	return { _tag: "Releases" };
}

/** Resolves the GitHub release URL matching this channel's tag convention. */
export function reinstallUrl(version: string, currentChannel: Channel): string {
	if (currentChannel === "latest" && !version.includes("-")) {
		return `${RELEASES_URL}/tag/desktop@v${version}`;
	}
	if (currentChannel === "dev") return `${RELEASES_URL}/tag/devel`;
	if (currentChannel === "canary") return `${RELEASES_URL}/tag/nightly`;
	return RELEASES_URL;
}
