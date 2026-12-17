import { app, BrowserWindow, dialog, Menu, type MenuItemConstructorOptions, type MessageBoxOptions } from "electron";
import type { DesktopUpdater } from "./updater.ts";

async function showDialog(options: MessageBoxOptions) {
	const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	return window === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options);
}

async function handleCheckForUpdates(updater: DesktopUpdater, activateWindow: () => void): Promise<void> {
	const name = app.getName();
	if (updater.disabledReason !== null) {
		await showDialog({
			type: "info",
			title: "Updates Unavailable",
			message: "Automatic updates are not available right now.",
			detail: updater.disabledReason,
			buttons: ["OK"],
		});
		return;
	}

	activateWindow();
	const { state } = await updater.check();

	switch (state.status) {
		case "up-to-date":
			await showDialog({
				type: "info",
				title: "You’re Up to Date",
				message: `${name} ${state.currentVersion} is currently the newest version available.`,
				buttons: ["OK"],
			});
			return;
		case "available": {
			const { response } = await showDialog({
				type: "info",
				title: "Update Available",
				message:
					state.availableVersion === null
						? `A new version of ${name} is available.`
						: `${name} ${state.availableVersion} is available.`,
				detail: `You’re running ${name} ${state.currentVersion}.`,
				buttons: ["Download", "Later"],
				defaultId: 0,
				cancelId: 1,
			});
			if (response === 0) void updater.download();
			return;
		}
		case "downloading":
			await showDialog({
				type: "info",
				title: "Update Downloading",
				message:
					state.availableVersion === null
						? `A new version of ${name} is already downloading.`
						: `${name} ${state.availableVersion} is already downloading.`,
				buttons: ["OK"],
			});
			return;
		case "downloaded": {
			const version = state.downloadedVersion ?? state.availableVersion;
			const { response } = await showDialog({
				type: "info",
				title: "Update Ready",
				message:
					version === null
						? `A new version of ${name} is ready to install.`
						: `${name} ${version} is ready to install.`,
				detail: `${name} will restart to install it.`,
				buttons: ["Restart", "Later"],
				defaultId: 0,
				cancelId: 1,
			});
			if (response === 0) void updater.install();
			return;
		}
		case "error":
			await showDialog({
				type: "warning",
				title: "Update Check Failed",
				message: "Could not check for updates.",
				detail: state.message ?? "An unknown error occurred. Please try again later.",
				buttons: ["OK"],
			});
			return;
		default:
			return;
	}
}

/** Installs the native application menu with Check for Updates and Settings actions. */
export function setupApplicationMenu({
	updater,
	activateWindow,
	openSettings,
	closeActive,
}: {
	readonly updater: DesktopUpdater;
	readonly activateWindow: () => void;
	readonly openSettings: () => void;
	readonly closeActive: () => void;
}): void {
	const name = app.getName();
	const isMac = process.platform === "darwin";
	const checkForUpdates = () => {
		void handleCheckForUpdates(updater, activateWindow);
	};

	const template: MenuItemConstructorOptions[] = [];

	if (isMac) {
		template.push({
			label: name,
			submenu: [
				{ role: "about", label: `About ${name}` },
				{ label: "Check for Updates…", click: checkForUpdates },
				{ type: "separator" },
				{ label: "Settings…", accelerator: "CmdOrCtrl+,", click: openSettings },
				{ type: "separator" },
				{ role: "services" },
				{ type: "separator" },
				{ role: "hide", label: `Hide ${name}` },
				{ role: "hideOthers" },
				{ role: "unhide" },
				{ type: "separator" },
				{ role: "quit", label: `Quit ${name}` },
			],
		});
	}

	template.push(
		{
			label: "File",
			submenu: [
				...(!isMac
					? [
							{ label: "Settings…", accelerator: "CmdOrCtrl+,", click: openSettings },
							{ type: "separator" as const },
						]
					: []),
				{ label: "Close Tab", accelerator: "CmdOrCtrl+W", click: closeActive },
				{ label: "Close Window", accelerator: "CmdOrCtrl+Shift+W", role: "close" },
				...(!isMac ? [{ type: "separator" as const }, { role: "quit" as const }] : []),
			],
		},
		{
			label: "Edit",
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "pasteAndMatchStyle" },
				{ role: "delete" },
				{ type: "separator" },
				{ role: "selectAll" },
				...(isMac
					? [
							{ type: "separator" as const },
							{
								label: "Speech",
								submenu: [{ role: "startSpeaking" as const }, { role: "stopSpeaking" as const }],
							},
						]
					: []),
			],
		},
		{
			label: "View",
			submenu: [
				{ role: "reload" },
				{ role: "forceReload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{
			label: "Window",
			role: "windowMenu",
			submenu: [
				{ role: "minimize" },
				{ role: "zoom" },
				...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : []),
			],
		},
		{
			label: "Help",
			role: "help",
			submenu: [{ label: "Check for Updates…", click: checkForUpdates }],
		},
	);

	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
