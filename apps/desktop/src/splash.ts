import { BrowserWindow, nativeTheme } from "electron";

export interface MigrationProgressEvent {
	readonly current: number;
	readonly total: number;
	readonly id: number;
	readonly name: string;
}

export interface SplashController {
	readonly update: (progress: MigrationProgressEvent) => void;
	readonly close: () => void;
}

const escapeHtml = (value: string) =>
	value.replace(
		/[&<>"']/g,
		(char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
	);

function buildSplashHtml(dark: boolean, text: string): string {
	const background = dark ? "#0d0d0f" : "#fafafa";
	const foreground = dark ? "#a1a1aa" : "#52525b";
	const accent = dark ? "#f4f4f5" : "#18181b";
	const track = dark ? "rgba(244,244,245,0.16)" : "rgba(24,24,27,0.14)";
	const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%}body{background:${background};color:${foreground};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;-webkit-user-select:none;user-select:none;-webkit-app-region:drag}.spinner{width:24px;height:24px;border:2.5px solid ${track};border-top-color:${accent};border-radius:50%;animation:spin .8s linear infinite}.label{font-size:13px;font-variant-numeric:tabular-nums}@media(prefers-reduced-motion:reduce){.spinner{animation:none;border-color:${accent};opacity:.6}}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="spinner" aria-hidden="true"></div><div id="label" class="label">${escapeHtml(text)}</div></body></html>`;
	return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const formatProgress = ({ current, total }: MigrationProgressEvent) => `Upgrading database (${current} of ${total})`;

/**
 * Lightweight dark/light splash shown only when `apps/server` emits startup migration progress.
 * Stays closed on normal launches so instant startups never flicker.
 */
export function createSplash(): SplashController {
	let window: BrowserWindow | null = null;
	let loaded = false;
	let latestText = "Upgrading database…";

	const applyLabel = (target: BrowserWindow, text: string) => {
		void target.webContents
			.executeJavaScript(
				`(() => { const el = document.getElementById("label"); if (el) el.textContent = ${JSON.stringify(text)}; })()`,
			)
			.catch(() => undefined);
	};

	const open = (text: string) => {
		latestText = text;
		if (window !== null && !window.isDestroyed()) {
			if (loaded) applyLabel(window, text);
			return;
		}
		loaded = false;
		const dark = nativeTheme.shouldUseDarkColors;
		const splash = new BrowserWindow({
			width: 380,
			height: 220,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			frame: false,
			show: false,
			backgroundColor: dark ? "#0d0d0f" : "#fafafa",
			webPreferences: {
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		window = splash;
		splash.once("closed", () => {
			if (window === splash) window = null;
		});
		splash.webContents.once("did-finish-load", () => {
			loaded = true;
			if (!splash.isDestroyed()) applyLabel(splash, latestText);
		});
		splash.once("ready-to-show", () => {
			if (!splash.isDestroyed()) splash.show();
		});
		void splash.loadURL(buildSplashHtml(dark, text));
	};

	const close = () => {
		if (window !== null && !window.isDestroyed()) {
			window.destroy();
		}
		window = null;
		loaded = false;
	};

	return {
		update: (progress) => open(formatProgress(progress)),
		close,
	};
}
