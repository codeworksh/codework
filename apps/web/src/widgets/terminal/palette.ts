import type { RgbColor, VtPaletteConfig } from "@codeworksh/vt";
import type { ResolvedThemeId, SkinId } from "../../theme";

export interface TerminalSkinPalette extends VtPaletteConfig {
	readonly palette: ReadonlyArray<RgbColor>;
	readonly backgroundHex: string;
	readonly selection: RgbColor;
	readonly searchMatchBg: RgbColor;
	readonly searchMatchFg: RgbColor;
	readonly searchMatchActiveBg: RgbColor;
	readonly searchMatchActiveFg: RgbColor;
	readonly blackText: RgbColor;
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
function parseCssColor(value: string): RgbColor | null {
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
	return { r, g, b };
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
		"#a7a9b8",
		"#ffabc1",
		"#c5f4bf",
		"#ffeac5",
		"#adcafa",
		"#e1bdff",
		"#b0f5ea",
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
		"#c32e2e",
		"#0f790f",
		"#8a6000",
		"#0451a5",
		"#8b2fc9",
		"#006c80",
		"#52525b",
		"#60616a",
		"#ca2222",
		"#087433",
		"#a94e08",
		"#235ee0",
		"#8f31e4",
		"#006b65",
		"#18181b",
	];
	if (overrides !== undefined) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v !== undefined) base[Number(k)] = v;
		}
	}
	return base.map(hex);
};

const ANSI_DARK: Record<SkinId, ReadonlyArray<RgbColor>> = {
	monochrome: ansiDark({ 0: "#262626" }),
	oled: ansiDark({ 0: "#18181b" }),
	grove: ansiDark({ 0: "#2c4638", 2: "#a7c080", 4: "#7fbbb3", 6: "#83c092" }),
	ocean: ansiDark({ 0: "#293d4f", 4: "#81a1c1", 6: "#88c0d0" }),
	ember: ansiDark({ 0: "#4b362b", 1: "#f07178", 3: "#f6c177" }),
	iris: ansiDark({ 0: "#352e4d", 5: "#c4a7e7", 4: "#9ccfd8" }),
	evernight: ansiDark({ 0: "#1f1a1e", 1: "#eb6f92", 3: "#f6c177", 5: "#c4a7e7" }),
	catppuccin: ansiDark({ 0: "#45475a" }),
	tokyonight: ansiDark({
		0: "#24283b",
		1: "#f7768e",
		2: "#9ece6a",
		3: "#e0af68",
		4: "#7aa2f7",
		5: "#bb9af7",
		6: "#7dcfff",
	}),
};

const ANSI_LIGHT: Record<SkinId, ReadonlyArray<RgbColor>> = {
	monochrome: ansiLight(),
	oled: ansiLight(),
	grove: ansiLight({ 2: "#2f6b47", 6: "#297273" }),
	ocean: ansiLight({ 4: "#1d4ed8", 6: "#0d718c" }),
	ember: ansiLight({ 1: "#b91c1c", 3: "#a94e08" }),
	iris: ansiLight({ 5: "#6d28d9" }),
	evernight: ansiLight({ 1: "#995467", 5: "#736288" }),
	catppuccin: ansiLight({ 1: "#ce0e38", 2: "#307820", 3: "#945e13", 4: "#1b5ee3", 5: "#8537ea", 6: "#12747a" }),
	tokyonight: ansiLight({ 1: "#c82252", 2: "#547036", 3: "#816339", 4: "#2667c1", 5: "#8348cf", 6: "#007095" }),
};

export function terminalPaletteFor(
	skin: SkinId,
	theme: ResolvedThemeId,
	hostEl?: HTMLElement | null,
): TerminalSkinPalette {
	const dark = theme === "dark";
	const styles = typeof document === "undefined" ? null : getComputedStyle(hostEl ?? document.documentElement);
	const read = (name: string, fallback: string) =>
		parseCssColor(styles?.getPropertyValue(name) ?? "") ?? hex(fallback);
	const palette = (dark ? ANSI_DARK : ANSI_LIGHT)[skin];
	const background = read("--cw-terminal-bg", dark ? "#141414" : "#ffffff");
	return {
		background,
		backgroundHex: rgbToHex(background),
		foreground: read("--cw-terminal-fg", dark ? "#f5f5f5" : "#262626"),
		cursor: read("--cw-terminal-cursor", dark ? "#b4cbff" : "#26384e"),
		selection: read("--cw-terminal-selection", dark ? "#343a47" : "#d0d6dd"),
		searchMatchBg: read("--cw-search-match-bg", dark ? "#88691b" : "#ffde8b"),
		searchMatchFg: read("--cw-search-match-fg", dark ? "#f5f5f5" : "#21180a"),
		searchMatchActiveBg: read("--cw-search-match-active-bg", "#eea52b"),
		searchMatchActiveFg: read("--cw-search-match-active-fg", "#21180a"),
		palette,
		blackText: dark ? hex("#9396a5") : palette[0]!,
	};
}
