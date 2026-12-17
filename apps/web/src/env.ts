export type DesktopUpdateStatus =
	| "disabled"
	| "idle"
	| "checking"
	| "up-to-date"
	| "available"
	| "downloading"
	| "downloaded"
	| "error";

export type DesktopUpdateErrorContext = "check" | "download" | "install" | null;

export interface DesktopUpdateState {
	readonly enabled: boolean;
	readonly status: DesktopUpdateStatus;
	readonly channel: "latest" | "dev" | "canary" | "local";
	readonly currentVersion: string;
	readonly availableVersion: string | null;
	readonly downloadedVersion: string | null;
	readonly releaseNotes: ReadonlyArray<string>;
	readonly downloadPercent: number | null;
	readonly checkedAt: string | null;
	readonly message: string | null;
	readonly errorContext: DesktopUpdateErrorContext;
	readonly canRetry: boolean;
	readonly notAppliedVersion?: string;
}

export interface DesktopUpdateCheckResult {
	readonly checked: boolean;
	readonly state: DesktopUpdateState;
}

export interface DesktopUpdateActionResult {
	readonly accepted: boolean;
	readonly completed: boolean;
	readonly state: DesktopUpdateState;
}

export interface DesktopBridge {
	readonly platform: string;
	/** The app server's RPC WebSocket URL, and the token offered as the socket opens. */
	readonly server: { readonly url: string; readonly token: string };
	/** The user's home directory. */
	readonly home: string;
	/** Opens the native folder dialog at `from`; the chosen folder, or null when cancelled. Not on Windows. */
	readonly pickFolder?: (from: string) => Promise<string | null>;
	/** Shows `path` in the file manager, selected. Not on Windows. */
	readonly reveal?: (path: string) => Promise<void>;
	readonly getUpdateState?: () => Promise<DesktopUpdateState>;
	readonly checkForUpdate?: () => Promise<DesktopUpdateCheckResult>;
	readonly downloadUpdate?: () => Promise<DesktopUpdateActionResult>;
	readonly installUpdate?: () => Promise<DesktopUpdateActionResult>;
	readonly onUpdateState?: (listener: (state: DesktopUpdateState) => void) => () => void;
	readonly onOpenSettings?: (listener: () => void) => () => void;
	readonly onCloseActive?: (listener: () => void) => () => void;
	readonly setTitlebarHeight?: (height: number) => void;
	readonly setTheme?: (theme: "system" | "light" | "dark", background?: string) => void;
}

declare global {
	interface Window {
		desktopBridge?: DesktopBridge;
	}
}

/**
 * True when running inside the Electron preload bridge, false in a regular
 * browser. The preload sets window.desktopBridge via contextBridge before any
 * web-app code executes, so this is reliable at module load time.
 */
export const isElectron = typeof window !== "undefined" && window.desktopBridge !== undefined;
