import type { ResolvedThemeId, SkinId } from "../theme";

/** Miniature color swatch scoped to its own skin + color scheme independent of the active root. */
export function Swatch({ theme, skin }: { readonly theme: ResolvedThemeId; readonly skin?: SkinId }) {
	return (
		<span
			data-theme={theme}
			data-skin={skin}
			aria-hidden
			className="flex h-5 shrink-0 items-center gap-1 rounded-[var(--cw-radius-xs)] border border-edge bg-desktop px-1.5 text-2xs text-ink"
		>
			<span className="size-1.5 rounded-full bg-brand" />
			Aa
		</span>
	);
}
