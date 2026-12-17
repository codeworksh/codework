import module from "node:module";

if (typeof module.enableCompileCache === "function") {
	module.enableCompileCache();
}

import { createClerkBridge } from "@clerk/electron";
import { storage } from "@clerk/electron/storage";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, protocol, shell } from "electron";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
	CLOSE_ACTIVE_CHANNEL,
	HOME_CHANNEL,
	OPEN_SETTINGS_CHANNEL,
	PICK_FOLDER_CHANNEL,
	REVEAL_CHANNEL,
	SET_THEME_CHANNEL,
	SET_TITLEBAR_HEIGHT_CHANNEL,
	UPDATE_CHECK_CHANNEL,
	UPDATE_DOWNLOAD_CHANNEL,
	UPDATE_GET_STATE_CHANNEL,
	UPDATE_INSTALL_CHANNEL,
	UPDATE_STATE_CHANNEL,
} from "./ipc.ts";
import { type LinuxColorScheme, watchLinuxColorScheme } from "./linux-color-scheme.ts";
import { appName, manifest } from "./manifest.ts";
import { setupApplicationMenu } from "./menu.ts";
import { createStartupRecovery, readLastStartedVersion, rememberStartedVersion } from "./recovery.ts";
import { ServerStartError, startServer } from "./server.ts";
import { createSplash } from "./splash.ts";
import { createUpdater } from "./updater.ts";

// Running from the repo Electron would take the package name (`@codeworksh/desktop`); a packaged
// build is named by its productName. Each build keeps Electron's own data in a folder named like
// the app: `CodeWork`, `CodeWork(Canary)`, `CodeWork(Dev)`, `CodeWork(Local)`.
const APP_NAME = appName();
if (!app.isPackaged) app.setName(APP_NAME);
// Electron preserves parentheses in the User-Agent app token (e.g. `CodeWork(Canary)/...`),
// which can trip bot-detection checks such as Cloudflare Turnstile during sign-in.
app.userAgentFallback = app.userAgentFallback.replace(/CodeWork\(([^)]+)\)/g, "CodeWork$1");
app.setPath(
	"userData",
	!app.isPackaged && process.env.CODEWORK_USER_DATA_DIR
		? path.resolve(process.env.CODEWORK_USER_DATA_DIR)
		: path.join(app.getPath("appData"), APP_NAME),
);

const SCHEME = app.isPackaged ? "codework" : "codeworkdev";
const HOST = "app";
const APP_URL = `${SCHEME}://${HOST}/`;
const DEEP_LINK_HOST = "open";
const ALLOWED_DEEP_LINK_ROUTES = new Set(["/workspaces/invites"]);

/** Extracts an allowlisted in-app hash route from `codework://open/...` (ignores Clerk OAuth callbacks). */
function routeFromDeepLink(raw: string): string | null {
	try {
		const url = new URL(raw);
		if (url.protocol !== `${SCHEME}:` || url.host !== DEEP_LINK_HOST) return null;
		const pathname = url.pathname.replace(/\/+$/, "") || "/";
		return ALLOWED_DEEP_LINK_ROUTES.has(pathname) ? pathname : null;
	} catch {
		return null;
	}
}

let pendingRoute: string | null = process.argv.map(routeFromDeepLink).find((route) => route !== null) ?? null;
let mainWindow: BrowserWindow | null = null;
let startupSettled = false;

function focusAndNavigate(route: string) {
	if (mainWindow === null || mainWindow.isDestroyed()) {
		pendingRoute = route;
		return;
	}
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.focus();
	void mainWindow.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(`#${route}`)};`);
}

// When set (web dev server), the scheme proxies to it; otherwise the bundled
// `@codeworksh/web` build is served from disk: the app's Resources when packaged,
// else the workspace beside this app.
const DEV_SERVER_URL = process.env.CODEWORK_WEB_URL;
const CLIENT_ASSETS_DIR =
	process.env.CODEWORK_WEB_DIR ??
	(app.isPackaged ? path.join(process.resourcesPath, "web") : path.resolve(app.getAppPath(), "../web/dist"));
// The 3D brand mark on Apple's icon grid. A packaged build carries it as an .icns; an unpackaged run
// sets it at runtime, or the Dock shows Electron's own icon.
const ICON = path.join(app.getAppPath(), "resources/icon.png");

const MIME_TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".webp": "image/webp",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".map": "application/json",
	".txt": "text/plain",
};

// Must run synchronously before Electron emits `ready`. Clerk's bridge registers the renderer's scheme
// as privileged (one registration per process), keeps the signed-in session encrypted under userData,
// and carries OAuth back to the renderer on the same origin.
createClerkBridge({
	storage: storage({ path: path.join(app.getPath("userData"), "clerk") }),
	// The app takes the lock itself, below, before any window opens.
	manageSingleInstanceLock: false,
	renderer: {
		scheme: SCHEME,
		host: HOST,
		privileges: {
			standard: true,
			secure: true,
			supportFetchAPI: true,
			corsEnabled: true,
			stream: true,
			codeCache: true,
		},
	},
});

async function serveAsset(request: Request): Promise<Response> {
	const url = new URL(request.url);
	if (url.host !== HOST) return new Response(null, { status: 404 });
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response(null, { status: 405 });
	}

	const pathname = decodeURIComponent(url.pathname);
	if (pathname.includes("\0")) return new Response(null, { status: 400 });

	const root = path.resolve(CLIENT_ASSETS_DIR);
	const assetPath = path.resolve(root, `.${pathname}`);
	if (assetPath !== root && !assetPath.startsWith(root + path.sep)) {
		return new Response(null, { status: 404 });
	}

	// SPA fallback: unknown paths serve index.html; asset-shaped misses 404.
	let filePath = assetPath;
	const fileStat = await stat(assetPath).catch(() => null);
	if (fileStat?.isFile() !== true) {
		const wantsHtml = request.headers.get("accept")?.includes("text/html") ?? false;
		if (path.extname(assetPath) !== "" && !wantsHtml) {
			return new Response(null, { status: 404 });
		}
		filePath = path.join(root, "index.html");
	}

	const contents = await readFile(filePath).catch(() => null);
	if (contents === null) return new Response(null, { status: 404 });
	return new Response(request.method === "HEAD" ? null : new Uint8Array(contents), {
		headers: {
			"content-type": MIME_TYPES[path.extname(filePath)] ?? "application/octet-stream",
		},
	});
}

function handleRequest(request: Request): Promise<Response> {
	if (DEV_SERVER_URL) {
		const url = new URL(request.url);
		if (url.host !== HOST) return Promise.resolve(new Response(null, { status: 404 }));
		// Module scripts carry `Origin: codeworkdev://app`; forwarding it makes
		// net.fetch a CORS request the dev server never allows, failing every script.
		const headers = new Headers(request.headers);
		headers.delete("origin");
		return net.fetch(new URL(`${url.pathname}${url.search}`, DEV_SERVER_URL).toString(), {
			method: request.method,
			headers,
			body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
			duplex: "half",
		} as RequestInit);
	}
	return serveAsset(request);
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const defaultWindowBackground = () => (nativeTheme.shouldUseDarkColors ? "#000000" : "#ffffff");
let themeSource: "system" | "light" | "dark" = nativeTheme.themeSource;
let linuxScheme: LinuxColorScheme = null;
let customWindowBackground: string | undefined;

// On Linux, Electron reads the desktop color scheme once and ignores the settings portal
// afterward (electron/electron#48736), so "system" is resolved from the portal directly.
const applyThemeSource = () => {
	nativeTheme.themeSource = themeSource === "system" ? (linuxScheme ?? themeSource) : themeSource;
};

function createMainWindow(): BrowserWindow {
	const window = new BrowserWindow({
		width: 1440,
		height: 900,
		// Wider than the web app's 768px narrow breakpoint, so the sidebar always sits beside the content.
		minWidth: 840,
		minHeight: 620,
		backgroundColor: customWindowBackground ?? defaultWindowBackground(),
		// The web shell draws its own title bar (the tab bar) beside the
		// inset traffic lights, which sit centered in its 40px height.
		...(process.platform === "darwin" && {
			titleBarStyle: "hiddenInset",
			trafficLightPosition: { x: 14, y: 14 },
		}),
		// Windows and Linux take the window's icon; macOS ignores it for the Dock's.
		icon: ICON,
		// The default File/Edit menu bar shows until Alt; its shortcuts work either way.
		autoHideMenuBar: true,
		// Hidden until the page's first paint, the splash in the saved theme, so it never opens blank.
		show: false,
		webPreferences: {
			preload: path.join(app.getAppPath(), "out/preload.cjs"),
			sandbox: true,
			// A hidden window's renderer is throttled, which holds up the first paint that shows it.
			backgroundThrottling: false,
		},
	});
	const reveal = () => {
		window.show();
		window.webContents.setBackgroundThrottling(true);
	};
	window.once("ready-to-show", reveal);
	// Linux can miss ready-to-show; the load finishing reveals the window there.
	if (process.platform === "linux") window.webContents.once("did-finish-load", reveal);
	// Links that open a new window, as a reply's links do, open in the browser instead.
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith("https:") || url.startsWith("http:")) void shell.openExternal(url);
		return { action: "deny" };
	});
	const initialRoute = pendingRoute;
	pendingRoute = null;
	mainWindow = window;
	window.once("closed", () => {
		if (mainWindow === window) mainWindow = null;
	});
	void window.loadURL(initialRoute === null ? APP_URL : `${APP_URL}#${initialRoute}`);
	return window;
}

// Handle macOS deep links (`codework://open/workspaces/invites`) on cold launch and while running.
app.on("open-url", (event, url) => {
	const route = routeFromDeepLink(url);
	if (route === null) return;
	event.preventDefault();
	focusAndNavigate(route);
});

// A second launch (the Start menu, a .desktop file, or a deep link on Windows/Linux) would start a
// second app server on the same database, so it focuses the running app's window instead.
if (!app.requestSingleInstanceLock()) app.exit();
app.on("second-instance", (_event, argv) => {
	const route = argv.map(routeFromDeepLink).find((candidate) => candidate !== null) ?? null;
	if (route !== null) {
		focusAndNavigate(route);
		return;
	}
	const window = mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0];
	if (window === undefined || window.isDestroyed()) return;
	if (window.isMinimized()) window.restore();
	window.focus();
});

// The installer's shortcuts carry the app id, and Windows groups the taskbar button with the
// shortcut whose id the running app takes.
if (process.platform === "win32" && app.isPackaged) {
	app.setAppUserModelId(manifest().appId);
}

void app.whenReady().then(async () => {
	// A packaged app's Info.plist names its icon; setting it again would replace one the user chose.
	if (!app.isPackaged) app.dock?.setIcon(ICON);
	if (process.platform === "darwin") {
		app.setAboutPanelOptions({
			applicationName: APP_NAME,
			applicationVersion: app.getVersion(),
		});
	}
	protocol.handle(SCHEME, handleRequest);
	ipcMain.on(HOME_CHANNEL, (event) => {
		event.returnValue = app.getPath("home");
	});
	ipcMain.handle(PICK_FOLDER_CHANNEL, async (event, from: string) => {
		const options: Electron.OpenDialogOptions = {
			defaultPath: from,
			properties: ["openDirectory", "createDirectory"],
		};
		// Attached to the window, so on macOS it drops down as a sheet.
		const window = BrowserWindow.fromWebContents(event.sender);
		const result = await (window === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(window, options));
		return result.canceled ? null : (result.filePaths[0] ?? null);
	});
	ipcMain.handle(REVEAL_CHANNEL, (_event, file: string) => shell.showItemInFolder(file));
	ipcMain.on(SET_TITLEBAR_HEIGHT_CHANNEL, (event, height: unknown) => {
		if (process.platform !== "darwin" || typeof height !== "number" || !Number.isFinite(height)) return;
		const window = BrowserWindow.fromWebContents(event.sender);
		if (window === null || window.isDestroyed()) return;
		window.setWindowButtonPosition({ x: 14, y: Math.max(6, Math.round((height - 12) / 2)) });
	});
	if (process.platform === "linux") {
		try {
			const watcher = watchLinuxColorScheme((scheme) => {
				linuxScheme = scheme;
				applyThemeSource();
			});
			app.on("will-quit", watcher.stop);
		} catch {
			// No session bus or portal available; Chromium's own resolution stays in charge.
		}
	}
	ipcMain.on(SET_THEME_CHANNEL, (_event, source: unknown, background: unknown) => {
		if (source !== "system" && source !== "light" && source !== "dark") return;
		themeSource = source;
		applyThemeSource();
		customWindowBackground = typeof background === "string" && HEX_COLOR.test(background) ? background : undefined;
		if (mainWindow !== null && !mainWindow.isDestroyed()) {
			mainWindow.setBackgroundColor(customWindowBackground ?? defaultWindowBackground());
		}
	});
	nativeTheme.on("updated", () => {
		if (mainWindow !== null && !mainWindow.isDestroyed() && customWindowBackground === undefined) {
			mainWindow.setBackgroundColor(defaultWindowBackground());
		}
	});
	const lastStartedVersion = readLastStartedVersion();
	const splash = createSplash();
	let server: Awaited<ReturnType<typeof startServer>>;
	try {
		server = await startServer({
			onMigrationProgress: (progress) => splash.update(progress),
		});
	} catch (error) {
		const failure =
			error instanceof ServerStartError
				? { boot: error.boot, output: error.output }
				: {
						boot: {
							code: "unknown" as const,
							message: error instanceof Error ? error.message : String(error),
						},
						output: error instanceof Error && error.stack ? error.stack : "",
					};
		console.error("[desktop] app server failed to start:", failure.boot);
		let recovery: ReturnType<typeof createStartupRecovery> | undefined;
		const updater = createUpdater({
			stopServer: async () => {},
			beginServerShutdown: () => {},
			broadcast: (state) => recovery?.onUpdateState(state),
		});
		recovery = createStartupRecovery({
			failure,
			lastStartedVersion,
			updater,
		});
		recovery.show();
		splash.close();
		startupSettled = true;
		void updater.check();
		// macOS keeps the app running when the recovery window closes; clicking the Dock icon brings it back.
		app.on("activate", () => recovery.show());
		return;
	}
	rememberStartedVersion();
	const updater = createUpdater({
		stopServer: server.stop,
		beginServerShutdown: server.beginShutdown,
		broadcast: (state) => {
			if (mainWindow !== null && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send(UPDATE_STATE_CHANNEL, state);
			}
		},
	});
	ipcMain.handle(UPDATE_GET_STATE_CHANNEL, () => updater.getState());
	ipcMain.handle(UPDATE_CHECK_CHANNEL, () => updater.check());
	ipcMain.handle(UPDATE_DOWNLOAD_CHANNEL, () => updater.download());
	ipcMain.handle(UPDATE_INSTALL_CHANNEL, () => updater.install());

	const activateWindow = () => {
		if (mainWindow === null || mainWindow.isDestroyed()) {
			createMainWindow();
			return;
		}
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.focus();
	};
	setupApplicationMenu({
		updater,
		activateWindow,
		openSettings: () => {
			activateWindow();
			if (mainWindow !== null && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send(OPEN_SETTINGS_CHANNEL);
			}
		},
		closeActive: () => {
			const focused = BrowserWindow.getFocusedWindow();
			if (focused !== null && !focused.isDestroyed()) {
				if (focused === mainWindow) {
					mainWindow.webContents.send(CLOSE_ACTIVE_CHANNEL);
				} else {
					focused.close();
				}
			}
		},
	});

	const stopPolling = updater.startPolling();
	app.on("will-quit", stopPolling);
	createMainWindow();
	splash.close();
	startupSettled = true;

	app.on("activate", () => {
		if (mainWindow === null || mainWindow.isDestroyed()) createMainWindow();
	});
});

app.on("window-all-closed", () => {
	if (!startupSettled) return;
	if (process.platform !== "darwin") app.quit();
});

// A signal (the dev runner restarting, a terminal's Ctrl+C) quits as the app does, so the app server
// is stopped too; left to the default, Electron would exit at once and leave it running.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => app.quit());
