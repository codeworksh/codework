import { exposeClerkBridge } from "@clerk/electron/preload";
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
	CLOSE_ACTIVE_CHANNEL,
	HOME_CHANNEL,
	OPEN_SETTINGS_CHANNEL,
	PICK_FOLDER_CHANNEL,
	REVEAL_CHANNEL,
	SERVER_CHANNEL,
	SET_THEME_CHANNEL,
	SET_TITLEBAR_HEIGHT_CHANNEL,
	UPDATE_CHECK_CHANNEL,
	UPDATE_DOWNLOAD_CHANNEL,
	UPDATE_GET_STATE_CHANNEL,
	UPDATE_INSTALL_CHANNEL,
	UPDATE_STATE_CHANNEL,
} from "./ipc.ts";
import type { Endpoint } from "./server.ts";
import type { UpdateActionResult, UpdateCheckResult, UpdateState } from "./update-state.ts";

contextBridge.exposeInMainWorld("desktopBridge", {
	platform: process.platform,
	// Main creates the window only after the server is ready, so this is set.
	server: ipcRenderer.sendSync(SERVER_CHANNEL) as Endpoint,
	home: ipcRenderer.sendSync(HOME_CHANNEL) as string,
	// On Windows the CodeWork server runs in WSL, which has no use for the Windows paths these deal in.
	...(process.platform !== "win32" && {
		pickFolder: (from: string) => ipcRenderer.invoke(PICK_FOLDER_CHANNEL, from) as Promise<string | null>,
		reveal: (path: string) => ipcRenderer.invoke(REVEAL_CHANNEL, path) as Promise<void>,
	}),
	getUpdateState: () => ipcRenderer.invoke(UPDATE_GET_STATE_CHANNEL) as Promise<UpdateState>,
	checkForUpdate: () => ipcRenderer.invoke(UPDATE_CHECK_CHANNEL) as Promise<UpdateCheckResult>,
	downloadUpdate: () => ipcRenderer.invoke(UPDATE_DOWNLOAD_CHANNEL) as Promise<UpdateActionResult>,
	installUpdate: () => ipcRenderer.invoke(UPDATE_INSTALL_CHANNEL) as Promise<UpdateActionResult>,
	onUpdateState: (listener: (state: UpdateState) => void) => {
		const handler = (_event: IpcRendererEvent, state: UpdateState) => listener(state);
		ipcRenderer.on(UPDATE_STATE_CHANNEL, handler);
		return () => {
			ipcRenderer.off(UPDATE_STATE_CHANNEL, handler);
		};
	},
	onOpenSettings: (listener: () => void) => {
		const handler = () => listener();
		ipcRenderer.on(OPEN_SETTINGS_CHANNEL, handler);
		return () => {
			ipcRenderer.off(OPEN_SETTINGS_CHANNEL, handler);
		};
	},
	onCloseActive: (listener: () => void) => {
		const handler = () => listener();
		ipcRenderer.on(CLOSE_ACTIVE_CHANNEL, handler);
		return () => {
			ipcRenderer.off(CLOSE_ACTIVE_CHANNEL, handler);
		};
	},
	setTheme: (theme: "system" | "light" | "dark", background?: string) => {
		ipcRenderer.send(SET_THEME_CHANNEL, theme, background);
	},
	...(process.platform === "darwin" && {
		setTitlebarHeight: (height: number) => {
			ipcRenderer.send(SET_TITLEBAR_HEIGHT_CHANNEL, height);
		},
	}),
});

// The narrow bridge @clerk/electron/react uses for token storage and OAuth.
exposeClerkBridge();
