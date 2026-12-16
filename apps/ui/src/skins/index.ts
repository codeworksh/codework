export const SKINS = [
	{
		id: "monochrome",
		name: "Plain Monochrome",
		description: "Pure UI SDK monochrome with sharp geometry and neutral contrast.",
	},
] as const;

export type SkinId = (typeof SKINS)[number]["id"];

export interface SkinMeta {
	readonly id: SkinId;
	readonly name: string;
	readonly description: string;
}

export const DEFAULT_SKIN: SkinId = "monochrome";

export const isSkin = (id: string): id is SkinId => SKINS.some((skin) => skin.id === id);
