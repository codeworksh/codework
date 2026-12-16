export const SKINS = [
	{
		id: "monochrome",
		name: "Monochrome",
	},
] as const;

export type SkinId = (typeof SKINS)[number]["id"];

export interface SkinMeta {
	readonly id: SkinId;
	readonly name: string;
}

export const DEFAULT_SKIN: SkinId = "monochrome";

export const isSkin = (id: string): id is SkinId => SKINS.some((skin) => skin.id === id);
