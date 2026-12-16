import { DEFAULT_SKIN, isSkin, SKINS, type SkinId } from "@codeworksh/ui";
import { Atom } from "effect/reactivity";

export { DEFAULT_SKIN, isSkin, SKINS, type SkinId };

/** Color scheme options, saved per device and applied before first paint by index.html. */
export const COLOR_SCHEMES = [
	{ id: "system", name: "System" },
	{ id: "dark", name: "Dark" },
	{ id: "light", name: "Light" },
] as const;

export type ColorSchemeId = (typeof COLOR_SCHEMES)[number]["id"];
export type ResolvedThemeId = "light" | "dark";

const DEFAULT_COLOR_SCHEME: ColorSchemeId = "system";
const THEME_STORAGE_KEY = "codework-theme";
const SKIN_STORAGE_KEY = "codework-skin";

export const isColorScheme = (id: string): id is ColorSchemeId => COLOR_SCHEMES.some((scheme) => scheme.id === id);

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

/** Shows a color scheme without saving it, e.g. while browsing the Command Palette. */
export function previewColorScheme(id: ColorSchemeId) {
	const resolved = resolveColorScheme(id);
	if (typeof document === "undefined" || document.documentElement.dataset.theme === resolved) return;
	swapWithoutTransitions((root) => {
		root.dataset.theme = resolved;
	});
}

/** Shows a skin without saving it, e.g. while browsing the Command Palette. */
export function previewSkin(id: SkinId) {
	if (typeof document === "undefined" || document.documentElement.dataset.skin === id) return;
	swapWithoutTransitions((root) => {
		root.dataset.skin = id;
	});
}

const systemDarkAtom = Atom.make((get) => {
	if (prefersDarkMedia === null) return true;
	const onChange = (event: MediaQueryListEvent) => {
		get.setSelf(event.matches);
		if (savedColorScheme() === "system") {
			previewColorScheme("system");
		}
	};
	prefersDarkMedia.addEventListener("change", onChange);
	get.addFinalizer(() => prefersDarkMedia.removeEventListener("change", onChange));
	return prefersDarkMedia.matches;
}).pipe(Atom.keepAlive);

/** The saved color scheme (`system`, `dark`, or `light`). */
export const colorSchemeAtom = Atom.writable<ColorSchemeId, ColorSchemeId>(savedColorScheme, (ctx, id) => {
	previewColorScheme(id);
	try {
		localStorage.setItem(THEME_STORAGE_KEY, id);
	} catch {
		// Still applies for this run.
	}
	ctx.setSelf(id);
}).pipe(Atom.keepAlive);

/** The saved design-system skin (`monochrome`, `spectrum`, ...). */
export const skinAtom = Atom.writable<SkinId, SkinId>(savedSkin, (ctx, id) => {
	previewSkin(id);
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
