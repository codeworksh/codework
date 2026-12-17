export const SKINS = [
	{
		id: "monochrome",
		name: "Monochrome",
	},
	{
		id: "oled",
		name: "OLED",
	},
	{
		id: "grove",
		name: "Grove",
	},
	{
		id: "ocean",
		name: "Ocean",
	},
	{
		id: "ember",
		name: "Ember",
	},
	{
		id: "iris",
		name: "Iris",
	},
	{
		id: "evernight",
		name: "Evernight",
	},
	{
		id: "catppuccin",
		name: "Catppuccin",
	},
	{
		id: "tokyonight",
		name: "Tokyo Night",
	},
] as const;

export type SkinId = (typeof SKINS)[number]["id"];

export interface SkinMeta {
	readonly id: SkinId;
	readonly name: string;
}

export const DEFAULT_SKIN: SkinId = "monochrome";

export const isSkin = (id: string): id is SkinId => SKINS.some((skin) => skin.id === id);
