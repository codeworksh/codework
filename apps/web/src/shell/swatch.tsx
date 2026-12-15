import type { ThemeId } from "../theme";

/** A theme's own colours: its tokens apply under its data-theme, whatever the app's theme is. */
export function Swatch({ theme }: { theme: ThemeId }) {
	return (
		<span
			data-theme={theme}
			aria-hidden
			className="flex h-5 shrink-0 items-center gap-1 border border-edge bg-desktop px-1.5 text-2xs text-ink"
		>
			<span className="size-1.5 rounded-full bg-brand" />
			Aa
		</span>
	);
}
