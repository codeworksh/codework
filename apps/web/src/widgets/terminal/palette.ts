import type { RgbColor, VtPaletteConfig } from "@codeworksh/vt";
import type { ResolvedThemeId, SkinId } from "../../theme";

export interface TerminalSkinPalette extends VtPaletteConfig {
	readonly backgroundHex: string;
	readonly foregroundHex: string;
	readonly selectionRgba: string;
}

const hex = (value: string): RgbColor => {
	const clean = value.startsWith("#") ? value.slice(1) : value;
	return {
		r: Number.parseInt(clean.slice(0, 2), 16),
		g: Number.parseInt(clean.slice(2, 4), 16),
		b: Number.parseInt(clean.slice(4, 6), 16),
	};
};

const rgbToHex = (c: RgbColor): string => `#${((1 << 24) | (c.r << 16) | (c.g << 8) | c.b).toString(16).slice(1)}`;

let colorCanvas: CanvasRenderingContext2D | null | undefined;

/**
 * Resolves any CSS color string (`oklch(...)`, `color-mix(...)`, `oklab(...)`, `--alpha(...)`,
 * hex, rgb/rgba) into concrete sRGB bytes using a single cached 1×1 Canvas 2D context.
 */
function parseCssColor(value: string): { readonly rgb: RgbColor; readonly alpha: number } | null {
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed === "transparent" || typeof document === "undefined") return null;
	if (colorCanvas === undefined) {
		const canvas = document.createElement("canvas");
		canvas.width = 1;
		canvas.height = 1;
		colorCanvas = canvas.getContext("2d", { willReadFrequently: true });
	}
	const ctx = colorCanvas;
	if (ctx === null) return null;
	ctx.clearRect(0, 0, 1, 1);
	ctx.fillStyle = "rgba(0, 0, 0, 0)";
	ctx.fillStyle = trimmed;
	ctx.fillRect(0, 0, 1, 1);
	const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
	if (a === 0) return null;
	return { rgb: { r, g, b }, alpha: a / 255 };
}

/** Reads a computed CSS custom property from `el` (or `:root`) and resolves it to concrete sRGB. */
function resolveCssVarColor(
	varName: string,
	el?: HTMLElement | null,
): { readonly rgb: RgbColor; readonly alpha: number } | null {
	if (typeof document === "undefined" || typeof getComputedStyle !== "function") return null;
	const target = el ?? document.documentElement;
	const raw = getComputedStyle(target).getPropertyValue(varName).trim();
	if (raw.length === 0) return null;
	// Let the browser resolve nested var()/color-mix()/oklch() through a temporary style read if needed.
	const direct = parseCssColor(raw);
	if (direct !== null) return direct;
	const probe = document.createElement("span");
	probe.style.display = "none";
	probe.style.color = `var(${varName})`;
	target.appendChild(probe);
	const computed = getComputedStyle(probe).color;
	probe.remove();
	return parseCssColor(computed);
}

const ansiDark = (overrides?: Partial<Record<number, string>>): ReadonlyArray<RgbColor> => {
	const base = [
		"#1c1c1e",
		"#f38ba8",
		"#a6e3a1",
		"#f9e2af",
		"#89b4fa",
		"#cba6f7",
		"#94e2d5",
		"#d4d4d8",
		"#636675",
		"#f38ba8",
		"#a6e3a1",
		"#f9e2af",
		"#89b4fa",
		"#cba6f7",
		"#94e2d5",
		"#ffffff",
	];
	if (overrides !== undefined) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v !== undefined) base[Number(k)] = v;
		}
	}
	return base.map(hex);
};

const ansiLight = (overrides?: Partial<Record<number, string>>): ReadonlyArray<RgbColor> => {
	const base = [
		"#27272a",
		"#cd3131",
		"#107c10",
		"#946800",
		"#0451a5",
		"#8b2fc9",
		"#05869c",
		"#52525b",
		"#71717a",
		"#dc2626",
		"#16a34a",
		"#b45309",
		"#2563eb",
		"#9333ea",
		"#0d9488",
		"#18181b",
	];
	if (overrides !== undefined) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v !== undefined) base[Number(k)] = v;
		}
	}
	return base.map(hex);
};

const make = (
	bg: string,
	fg: string,
	cursor: string,
	selectionRgba: string,
	palette: ReadonlyArray<RgbColor>,
): TerminalSkinPalette => ({
	background: hex(bg),
	foreground: hex(fg),
	cursor: hex(cursor),
	palette,
	backgroundHex: bg,
	foregroundHex: fg,
	selectionRgba,
});

const DARK_FALLBACKS: Record<SkinId, TerminalSkinPalette> = {
	monochrome: make(
		"#141414",
		"#f5f5f5",
		"#e5e5e5",
		"rgba(255, 255, 255, 0.22)",
		ansiDark({ 0: "#262626", 8: "#737373" }),
	),
	oled: make("#000000", "#fafafa", "#ffffff", "rgba(255, 255, 255, 0.24)", ansiDark({ 0: "#18181b", 8: "#71717a" })),
	grove: make(
		"#1f2c24",
		"#f3f7f4",
		"#a7c080",
		"rgba(167, 192, 128, 0.26)",
		ansiDark({ 0: "#2c4638", 2: "#a7c080", 4: "#7fbbb3", 6: "#83c092" }),
	),
	ocean: make(
		"#1b2430",
		"#edf3f8",
		"#88c0d0",
		"rgba(136, 192, 208, 0.26)",
		ansiDark({ 0: "#293d4f", 4: "#81a1c1", 6: "#88c0d0" }),
	),
	ember: make(
		"#291e18",
		"#faf2ee",
		"#f2a679",
		"rgba(242, 166, 121, 0.26)",
		ansiDark({ 0: "#4b362b", 1: "#f07178", 3: "#f6c177" }),
	),
	iris: make(
		"#1e182e",
		"#f4f1fa",
		"#c4a7e7",
		"rgba(196, 167, 231, 0.26)",
		ansiDark({ 0: "#352e4d", 5: "#c4a7e7", 4: "#9ccfd8" }),
	),
	evernight: make(
		"#0c090b",
		"#f2eaee",
		"#ebbcba",
		"rgba(235, 188, 186, 0.24)",
		ansiDark({ 0: "#1f1a1e", 1: "#eb6f92", 3: "#f6c177", 5: "#c4a7e7" }),
	),
	catppuccin: make(
		"#1e1e2e",
		"#cdd6f4",
		"#f5e0dc",
		"rgba(137, 180, 250, 0.25)",
		ansiDark({ 0: "#45475a", 8: "#6c7086" }),
	),
	tokyonight: make(
		"#1a1b26",
		"#c0caf5",
		"#c0caf5",
		"rgba(122, 162, 247, 0.26)",
		ansiDark({ 0: "#24283b", 1: "#f7768e", 2: "#9ece6a", 3: "#e0af68", 4: "#7aa2f7", 5: "#bb9af7", 6: "#7dcfff" }),
	),
};

const LIGHT_FALLBACKS: Record<SkinId, TerminalSkinPalette> = {
	monochrome: make("#ffffff", "#262626", "#262626", "rgba(38, 38, 38, 0.16)", ansiLight()),
	oled: make("#ffffff", "#09090b", "#09090b", "rgba(9, 9, 11, 0.16)", ansiLight()),
	grove: make("#f4f8f5", "#1e2e26", "#2f6b47", "rgba(47, 107, 71, 0.18)", ansiLight({ 2: "#2f6b47", 6: "#2c7a7b" })),
	ocean: make("#f4f7fa", "#1b2836", "#2563eb", "rgba(37, 99, 235, 0.18)", ansiLight({ 4: "#1d4ed8", 6: "#0e7490" })),
	ember: make("#faf7f5", "#2b1d17", "#c2410c", "rgba(194, 65, 12, 0.18)", ansiLight({ 1: "#b91c1c", 3: "#b45309" })),
	iris: make("#f7f5fa", "#241d35", "#6d28d9", "rgba(109, 40, 217, 0.18)", ansiLight({ 5: "#6d28d9" })),
	evernight: make(
		"#fcf7fa",
		"#231921",
		"#b4637a",
		"rgba(180, 99, 122, 0.2)",
		ansiLight({ 1: "#b4637a", 5: "#907aa9" }),
	),
	catppuccin: make(
		"#eff1f5",
		"#4c4f69",
		"#dc8a78",
		"rgba(114, 135, 253, 0.2)",
		ansiLight({ 1: "#d20f39", 2: "#40a02b", 3: "#df8e1d", 4: "#1e66f5", 5: "#8839ef", 6: "#179299" }),
	),
	tokyonight: make(
		"#e9eaf0",
		"#273153",
		"#2e7de9",
		"rgba(46, 125, 233, 0.18)",
		ansiLight({ 1: "#f52a65", 2: "#587539", 3: "#8c6c3e", 4: "#2e7de9", 5: "#9854f1", 6: "#007197" }),
	),
};

/**
 * Resolves the terminal palette dynamically from the live active CodeWork CSS tokens (`--cw-frame`,
 * `--cw-ink`, `--cw-brand`, `--cw-selection-strong`) so the Terminal canvas seamlessly matches
 * Files, Changes, and every skin in both light and dark mode with zero hardcoded hex drift.
 */
export function terminalPaletteFor(
	skin: SkinId,
	theme: ResolvedThemeId,
	hostEl?: HTMLElement | null,
): TerminalSkinPalette {
	const fallback = (theme === "dark" ? DARK_FALLBACKS[skin] : LIGHT_FALLBACKS[skin]) ?? DARK_FALLBACKS.monochrome;
	const liveBg = resolveCssVarColor("--cw-frame", hostEl);
	const liveFg = resolveCssVarColor("--cw-ink", hostEl);
	const liveSelection = resolveCssVarColor("--cw-selection-strong", hostEl);
	const liveBrand = resolveCssVarColor("--cw-brand", hostEl);

	const background = liveBg?.rgb ?? fallback.background;
	const foreground = liveFg?.rgb ?? fallback.foreground;
	const useBrandCursor = skin !== "monochrome" && skin !== "oled";
	const cursor = (useBrandCursor ? liveBrand?.rgb : liveFg?.rgb) ?? fallback.cursor;
	const selectionRgba =
		liveSelection !== null
			? `rgba(${liveSelection.rgb.r}, ${liveSelection.rgb.g}, ${liveSelection.rgb.b}, ${Math.max(
					theme === "dark" ? 0.28 : 0.2,
					Math.min(0.45, liveSelection.alpha * 1.8),
				).toFixed(2)})`
			: fallback.selectionRgba;

	return {
		background,
		foreground,
		cursor,
		palette: fallback.palette,
		backgroundHex: rgbToHex(background),
		foregroundHex: rgbToHex(foreground),
		selectionRgba,
	};
}
