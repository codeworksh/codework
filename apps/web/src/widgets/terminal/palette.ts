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
		r: parseInt(clean.slice(0, 2), 16),
		g: parseInt(clean.slice(2, 4), 16),
		b: parseInt(clean.slice(4, 6), 16),
	};
};

const ansiDark = (overrides?: Partial<Record<number, string>>): ReadonlyArray<RgbColor> => {
	const base = [
		"#1c1c1e",
		"#f38ba8",
		"#a6e3a1",
		"#f9e2af",
		"#89b4fa",
		"#cba6f7",
		"#94e2d5",
		"#cdd6f4",
		"#585b70",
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
		"#dc2626",
		"#16a34a",
		"#b45309",
		"#2563eb",
		"#7c3aed",
		"#0d9488",
		"#e4e4e7",
		"#71717a",
		"#ef4444",
		"#22c55e",
		"#d97706",
		"#3b82f6",
		"#8b5cf6",
		"#14b8a6",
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

const DARK_PALETTES: Record<SkinId, TerminalSkinPalette> = {
	monochrome: make(
		"#111111",
		"#f5f5f5",
		"#e5e5e5",
		"rgba(255, 255, 255, 0.22)",
		ansiDark({ 0: "#262626", 8: "#737373" }),
	),
	oled: make("#000000", "#fafafa", "#ffffff", "rgba(255, 255, 255, 0.24)", ansiDark({ 0: "#18181b", 8: "#71717a" })),
	grove: make(
		"#21362b",
		"#f3f7f4",
		"#a7c080",
		"rgba(167, 192, 128, 0.26)",
		ansiDark({ 0: "#2c4638", 2: "#a7c080", 4: "#7fbbb3", 6: "#83c092" }),
	),
	ocean: make(
		"#1e2d3b",
		"#edf3f8",
		"#88c0d0",
		"rgba(136, 192, 208, 0.26)",
		ansiDark({ 0: "#293d4f", 4: "#81a1c1", 6: "#88c0d0" }),
	),
	ember: make(
		"#39281f",
		"#faf2ee",
		"#f2a679",
		"rgba(242, 166, 121, 0.26)",
		ansiDark({ 0: "#4b362b", 1: "#f07178", 3: "#f6c177" }),
	),
	iris: make(
		"#272139",
		"#f4f1fa",
		"#c4a7e7",
		"rgba(196, 167, 231, 0.26)",
		ansiDark({ 0: "#352e4d", 5: "#c4a7e7", 4: "#9ccfd8" }),
	),
	evernight: make(
		"#030203",
		"#f2eaee",
		"#ebbcba",
		"rgba(235, 188, 186, 0.24)",
		ansiDark({ 0: "#1f1a1e", 1: "#eb6f92", 3: "#f6c177", 5: "#c4a7e7" }),
	),
	catppuccin: make(
		"#181825",
		"#cdd6f4",
		"#f5e0dc",
		"rgba(137, 180, 250, 0.25)",
		ansiDark({ 0: "#45475a", 8: "#585b70" }),
	),
	tokyonight: make(
		"#14151f",
		"#c0caf5",
		"#c0caf5",
		"rgba(122, 162, 247, 0.26)",
		ansiDark({ 0: "#24283b", 1: "#f7768e", 2: "#9ece6a", 3: "#e0af68", 4: "#7aa2f7", 5: "#bb9af7", 6: "#7dcfff" }),
	),
};

const LIGHT_PALETTES: Record<SkinId, TerminalSkinPalette> = {
	monochrome: make("#fafafa", "#262626", "#262626", "rgba(38, 38, 38, 0.16)", ansiLight()),
	oled: make("#f5f5f5", "#09090b", "#09090b", "rgba(9, 9, 11, 0.16)", ansiLight()),
	grove: make("#e2ede7", "#1e2e26", "#2f6b47", "rgba(47, 107, 71, 0.18)", ansiLight({ 2: "#2f6b47", 6: "#2c7a7b" })),
	ocean: make("#e4ecf2", "#1b2836", "#2563eb", "rgba(37, 99, 235, 0.18)", ansiLight({ 4: "#1d4ed8", 6: "#0e7490" })),
	ember: make("#f3eae5", "#2b1d17", "#c2410c", "rgba(194, 65, 12, 0.18)", ansiLight({ 1: "#b91c1c", 3: "#b45309" })),
	iris: make("#edeaf4", "#241d35", "#6d28d9", "rgba(109, 40, 217, 0.18)", ansiLight({ 5: "#6d28d9" })),
	evernight: make(
		"#f5ebf2",
		"#231921",
		"#b4637a",
		"rgba(180, 99, 122, 0.2)",
		ansiLight({ 1: "#b4637a", 5: "#907aa9" }),
	),
	catppuccin: make(
		"#e6e9ef",
		"#4c4f69",
		"#dc8a78",
		"rgba(30, 102, 245, 0.18)",
		ansiLight({ 1: "#d20f39", 2: "#40a02b", 3: "#df8e1d", 4: "#1e66f5", 5: "#8839ef", 6: "#179299" }),
	),
	tokyonight: make(
		"#dfe1ea",
		"#273153",
		"#2e7de9",
		"rgba(46, 125, 233, 0.18)",
		ansiLight({ 1: "#f52a65", 2: "#587539", 3: "#8c6c3e", 4: "#2e7de9", 5: "#9854f1", 6: "#007197" }),
	),
};

export function terminalPaletteFor(skin: SkinId, theme: ResolvedThemeId): TerminalSkinPalette {
	return theme === "dark" ? DARK_PALETTES[skin] : LIGHT_PALETTES[skin];
}
