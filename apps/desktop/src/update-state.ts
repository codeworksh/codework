import type { Channel } from "./manifest.ts";

export type UpdateStatus =
	| "disabled"
	| "idle"
	| "checking"
	| "up-to-date"
	| "available"
	| "downloading"
	| "downloaded"
	| "error";

export type UpdateErrorContext = "check" | "download" | "install" | null;

export interface UpdateState {
	readonly enabled: boolean;
	readonly status: UpdateStatus;
	readonly channel: Channel;
	readonly currentVersion: string;
	readonly availableVersion: string | null;
	readonly downloadedVersion: string | null;
	readonly releaseNotes: ReadonlyArray<string>;
	readonly downloadPercent: number | null;
	readonly checkedAt: string | null;
	readonly message: string | null;
	readonly errorContext: UpdateErrorContext;
	readonly canRetry: boolean;
	readonly notAppliedVersion?: string;
}

export interface UpdateCheckResult {
	readonly checked: boolean;
	readonly state: UpdateState;
}

export interface UpdateActionResult {
	readonly accepted: boolean;
	readonly completed: boolean;
	readonly state: UpdateState;
}

export interface UpdateInstallRecord {
	readonly fromVersion: string;
	readonly targetVersion: string;
}

export function resolveNotAppliedVersion(record: UpdateInstallRecord, appVersion: string): string | null {
	return record.fromVersion === appVersion && record.targetVersion !== appVersion ? record.targetVersion : null;
}

export function initialUpdateState(
	currentVersion: string,
	currentChannel: Channel,
	notAppliedVersion?: string,
): UpdateState {
	return {
		enabled: false,
		status: "disabled",
		channel: currentChannel,
		currentVersion,
		availableVersion: null,
		downloadedVersion: null,
		releaseNotes: [],
		downloadPercent: null,
		checkedAt: null,
		message: null,
		errorContext: null,
		canRetry: false,
		...(notAppliedVersion === undefined ? {} : { notAppliedVersion }),
	};
}

export function onCheckStart(state: UpdateState, checkedAt: string): UpdateState {
	const downloaded = state.downloadedVersion !== null;
	return {
		...state,
		status: "checking",
		checkedAt,
		releaseNotes: downloaded ? state.releaseNotes : [],
		downloadPercent: downloaded ? 100 : null,
		message: null,
		errorContext: null,
		canRetry: false,
	};
}

export function onCheckFailure(state: UpdateState, message: string, checkedAt: string): UpdateState {
	if (state.downloadedVersion !== null) {
		return {
			...state,
			status: "downloaded",
			checkedAt,
			downloadPercent: 100,
			message: null,
			errorContext: null,
			canRetry: true,
		};
	}
	return {
		...state,
		status: "error",
		checkedAt,
		downloadPercent: null,
		message,
		errorContext: "check",
		canRetry: true,
	};
}

export function onUpdateAvailable(
	state: UpdateState,
	version: string,
	checkedAt: string,
	releaseNotes: ReadonlyArray<string> = [],
): UpdateState {
	const alreadyDownloaded = state.downloadedVersion === version;
	const keepNotes = alreadyDownloaded && releaseNotes.length === 0;
	return {
		...state,
		status: alreadyDownloaded ? "downloaded" : "available",
		availableVersion: version,
		downloadedVersion: alreadyDownloaded ? version : null,
		releaseNotes: keepNotes ? state.releaseNotes : releaseNotes,
		downloadPercent: alreadyDownloaded ? 100 : null,
		checkedAt,
		message: null,
		errorContext: null,
		canRetry: alreadyDownloaded,
	};
}

export function onNoUpdate(state: UpdateState, checkedAt: string): UpdateState {
	if (state.downloadedVersion !== null) {
		return {
			...state,
			status: "downloaded",
			availableVersion: state.downloadedVersion,
			downloadPercent: 100,
			checkedAt,
			message: null,
			errorContext: null,
			canRetry: true,
		};
	}
	return {
		...state,
		status: "up-to-date",
		availableVersion: null,
		downloadedVersion: null,
		releaseNotes: [],
		downloadPercent: null,
		checkedAt,
		message: null,
		errorContext: null,
		canRetry: false,
	};
}

export function onDownloadStart(state: UpdateState): UpdateState {
	return {
		...state,
		status: "downloading",
		downloadPercent: 0,
		message: null,
		errorContext: null,
		canRetry: false,
	};
}

export function onDownloadProgress(state: UpdateState, percent: number): UpdateState {
	return {
		...state,
		status: "downloading",
		downloadPercent: percent,
		message: null,
		errorContext: null,
		canRetry: false,
	};
}

export function onDownloadFailure(state: UpdateState, message: string): UpdateState {
	return {
		...state,
		status: state.availableVersion !== null ? "available" : "error",
		downloadPercent: null,
		message,
		errorContext: "download",
		canRetry: state.availableVersion !== null,
	};
}

export function onDownloadComplete(state: UpdateState, version: string): UpdateState {
	return {
		...state,
		status: "downloaded",
		availableVersion: version,
		downloadedVersion: version,
		downloadPercent: 100,
		message: null,
		errorContext: null,
		canRetry: true,
	};
}

export function onInstallStart(state: UpdateState): UpdateState {
	return {
		...state,
		message: null,
		errorContext: null,
		canRetry: false,
	};
}

export function onInstallFailure(state: UpdateState, message: string): UpdateState {
	return {
		...state,
		status: "downloaded",
		message,
		errorContext: "install",
		canRetry: true,
	};
}

/** Throttles download progress broadcasts to 10% buckets plus 100%, keeping IPC quiet. */
export function shouldBroadcastProgress(previous: number | null, next: number): boolean {
	if (previous === null) return true;
	if (next >= 100 && previous < 100) return true;
	return Math.floor(next / 10) > Math.floor(previous / 10);
}
