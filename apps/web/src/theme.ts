import { DEFAULT_SKIN, isSkin, SKINS, type SkinId } from "@codeworksh/ui";
import { Atom } from "effect/reactivity";

export { DEFAULT_SKIN, isSkin, SKINS, type SkinId };

/** Color scheme options, saved per device and applied before first paint by index.html. */
export const COLOR_SCHEMES = [
	{ id: "system", name: "System" },
	{ id: "light", name: "Light" },
	{ id: "dark", name: "Dark" },
] as const;

export type ColorSchemeId = (typeof COLOR_SCHEMES)[number]["id"];
export type ResolvedThemeId = "light" | "dark";

const DEFAULT_COLOR_SCHEME: ColorSchemeId = "system";
const THEME_STORAGE_KEY = "codework-theme";
const SKIN_STORAGE_KEY = "codework-skin";

export const isColorScheme = (id: string): id is ColorSchemeId => COLOR_SCHEMES.some((scheme) => scheme.id === id);

/** Exact sRGB desktop/ink hex pairs matching `apps/ui/src/skins/*.css` (kept in sync with `index.html`). */
const SKIN_SURFACES: Record<
	SkinId,
	{ readonly light: readonly [string, string]; readonly dark: readonly [string, string] }
> = {
	monochrome: { light: ["#fafafa", "#262626"], dark: ["#111111", "#f5f5f5"] },
	oled: { light: ["#f5f5f5", "#09090b"], dark: ["#000000", "#fafafa"] },
	grove: { light: ["#e2ede7", "#241523"], dark: ["#21362b", "#fffaff"] },
	ocean: { light: ["#e4ecf2", "#241523"], dark: ["#1e2d3b", "#fffaff"] },
	ember: { light: ["#f3eae5", "#241523"], dark: ["#39281f", "#fffaff"] },
	iris: { light: ["#edeaf4", "#241523"], dark: ["#272139", "#fffaff"] },
	evernight: { light: ["#f5ebf2", "#231921"], dark: ["#030203", "#f2eaee"] },
	catppuccin: { light: ["#e6e9ef", "#4c4f69"], dark: ["#181825", "#cdd6f4"] },
	tokyonight: { light: ["#dfe1ea", "#273153"], dark: ["#14151f", "#c0caf5"] },
};

/** Bundled Shiki/@pierre/diffs syntax theme pairs for each skin. */
export const SKIN_CODE_THEMES = {
	monochrome: { light: "pierre-light", dark: "pierre-dark" },
	oled: { light: "github-light-high-contrast", dark: "vitesse-black" },
	grove: { light: "everforest-light", dark: "everforest-dark" },
	ocean: { light: "one-light", dark: "nord" },
	ember: { light: "vitesse-light", dark: "vitesse-dark" },
	iris: { light: "one-light", dark: "one-dark-pro" },
	evernight: { light: "rose-pine-dawn", dark: "rose-pine" },
	catppuccin: { light: "catppuccin-latte", dark: "catppuccin-mocha" },
	tokyonight: { light: "github-light", dark: "tokyo-night" },
} as const satisfies Record<SkinId, { readonly light: string; readonly dark: string }>;

/** Syncs `<meta name="theme-color">`, boot fallback colors, and Electron's `nativeTheme` / window background. */
export function syncHostTheme(scheme: ColorSchemeId, skin: SkinId): void {
	if (typeof document === "undefined") return;
	const resolved = resolveColorScheme(scheme);
	const [bg, fg] = SKIN_SURFACES[skin][resolved];
	const root = document.documentElement;
	root.style.setProperty("--cw-boot-bg", bg);
	root.style.setProperty("--cw-boot-fg", fg);
	const meta = document.querySelector('meta[name="theme-color"]');
	if (meta !== null) meta.setAttribute("content", bg);
	window.desktopBridge?.setTheme?.(scheme, bg);
}

const prefersDarkMedia =
	typeof window !== "undefined" && typeof window.matchMedia === "function"
		? window.matchMedia("(prefers-color-scheme: dark)")
		: null;

export function resolveColorScheme(scheme: ColorSchemeId): ResolvedThemeId {
	if (scheme === "light" || scheme === "dark") return scheme;
	return prefersDarkMedia?.matches ? "dark" : "light";
}

function savedColorScheme(): ColorSchemeId {
	try {
		const id = localStorage.getItem(THEME_STORAGE_KEY);
		if (id !== null && isColorScheme(id)) return id;
	} catch {
		// Storage can be unavailable; the default applies.
	}
	return DEFAULT_COLOR_SCHEME;
}

function savedSkin(): SkinId {
	try {
		const id = localStorage.getItem(SKIN_STORAGE_KEY);
		if (id !== null && isSkin(id)) return id;
	} catch {
		// Storage can be unavailable; the default applies.
	}
	return DEFAULT_SKIN;
}

function swapWithoutTransitions(apply: (root: HTMLElement) => void) {
	if (typeof document === "undefined") return;
	const root = document.documentElement;
	// A swap must not tween: each element's colours would animate on their own.
	root.classList.add("no-transitions");
	apply(root);
	requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("no-transitions")));
}

function applyColorScheme(id: ColorSchemeId, skin: SkinId = savedSkin()) {
	const resolved = resolveColorScheme(id);
	syncHostTheme(id, skin);
	if (typeof document === "undefined" || document.documentElement.dataset.theme === resolved) return;
	swapWithoutTransitions((root) => {
		root.dataset.theme = resolved;
	});
}

function applySkin(id: SkinId, scheme: ColorSchemeId = savedColorScheme()) {
	syncHostTheme(scheme, id);
	if (typeof document === "undefined" || document.documentElement.dataset.skin === id) return;
	swapWithoutTransitions((root) => {
		root.dataset.skin = id;
	});
}

syncHostTheme(savedColorScheme(), savedSkin());

const systemDarkAtom = Atom.make((get) => {
	if (prefersDarkMedia === null) return true;
	const onChange = (event: MediaQueryListEvent) => {
		get.setSelf(event.matches);
		if (savedColorScheme() === "system") {
			applyColorScheme("system");
		}
	};
	prefersDarkMedia.addEventListener("change", onChange);
	get.addFinalizer(() => prefersDarkMedia.removeEventListener("change", onChange));
	return prefersDarkMedia.matches;
}).pipe(Atom.keepAlive);

/** The saved color scheme (`system`, `dark`, or `light`). */
export const colorSchemeAtom = Atom.writable<ColorSchemeId, ColorSchemeId>(savedColorScheme, (ctx, id) => {
	applyColorScheme(id);
	try {
		localStorage.setItem(THEME_STORAGE_KEY, id);
	} catch {
		// Still applies for this run.
	}
	ctx.setSelf(id);
}).pipe(Atom.keepAlive);

/** The saved design-system skin (`monochrome`, ...). */
export const skinAtom = Atom.writable<SkinId, SkinId>(savedSkin, (ctx, id) => {
	applySkin(id);
	try {
		localStorage.setItem(SKIN_STORAGE_KEY, id);
	} catch {
		// Still applies for this run.
	}
	ctx.setSelf(id);
}).pipe(Atom.keepAlive);

/** Always resolves to the active `"light"` or `"dark"` palette (tracks OS when `colorScheme === "system"`). */
export const resolvedThemeAtom = Atom.readable<ResolvedThemeId>((get) => {
	const scheme = get(colorSchemeAtom);
	if (scheme === "system") {
		return get(systemDarkAtom) ? "dark" : "light";
	}
	return scheme;
}).pipe(Atom.keepAlive);
