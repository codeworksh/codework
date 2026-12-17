/** Synchronous IPC: the renderer reads the app server's RPC URL and token once, at load. */
export const SERVER_CHANNEL = "codework:server";
/** Synchronous IPC: the user's home directory, the folder a new project starts from. */
export const HOME_CHANNEL = "codework:home";
/** Invoke: opens the native folder dialog (Finder on macOS); resolves to the chosen path or null. */
export const PICK_FOLDER_CHANNEL = "codework:pick-folder";
/** Invoke: shows a file in Finder (Explorer on Windows), selected. */
export const REVEAL_CHANNEL = "codework:reveal";
/** Invoke: returns the current desktop updater state snapshot. */
export const UPDATE_GET_STATE_CHANNEL = "codework:update-get-state";
/** Invoke: triggers an update check and resolves with the check result. */
export const UPDATE_CHECK_CHANNEL = "codework:update-check";
/** Invoke: downloads an available update and resolves when finished or failed. */
export const UPDATE_DOWNLOAD_CHANNEL = "codework:update-download";
/** Invoke: quits and installs a downloaded update. */
export const UPDATE_INSTALL_CHANNEL = "codework:update-install";
/** Push (main -> renderer): broadcasts desktop updater state transitions. */
export const UPDATE_STATE_CHANNEL = "codework:update-state";
/** Push (main -> renderer): asks the active window to open Settings (e.g. from the native menu). */
export const OPEN_SETTINGS_CHANNEL = "codework:open-settings";
/** Push (main -> renderer): closes the active RP/BP tab or MP pane/tab on CmdOrCtrl+W. */
export const CLOSE_ACTIVE_CHANNEL = "codework:close-active";
/** Send (renderer -> main): syncs macOS traffic light vertical centering when titlebarHeight changes. */
export const SET_TITLEBAR_HEIGHT_CHANNEL = "codework:set-titlebar-height";
/** Send (renderer -> main): syncs Electron nativeTheme source and main window background color. */
export const SET_THEME_CHANNEL = "codework:set-theme";
