import { isMac } from "@codeworksh/widget/view";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { Check, Monitor, Moon, Sun } from "lucide-react";

import {
	COLOR_SCHEMES,
	colorSchemeAtom,
	type ColorSchemeId,
	resolvedThemeAtom,
	type ResolvedThemeId,
	SKINS,
	skinAtom,
	type SkinId,
} from "../theme";
import { Keys, Page, Section } from "./blocks";

const SCHEME_ICONS = { system: Monitor, light: Sun, dark: Moon } satisfies Record<ColorSchemeId, typeof Monitor>;

/** Compact miniature workspace preview rendered under the candidate skin and active color scheme. */
function SkinPreview({ skin, theme }: { readonly skin: SkinId; readonly theme: ResolvedThemeId }) {
	return (
		<span
			data-skin={skin}
			data-theme={theme}
			aria-hidden="true"
			className="pointer-events-none flex aspect-16/10 w-full gap-1.5 overflow-hidden bg-[var(--cw-desktop)] p-1.5 select-none"
		>
			<span className="flex w-[18%] shrink-0 flex-col pt-1">
				<span className="h-1.5 w-full rounded-full bg-[var(--cw-ink-muted)]/30" />
			</span>
			<span className="flex min-w-0 flex-1 flex-col rounded-md border border-[var(--cw-edge)] bg-[var(--cw-frame)] p-1.5">
				<span className="flex flex-1 flex-col justify-center gap-1.5 px-1">
					<span className="ml-auto h-1.5 w-2/5 rounded-full bg-[var(--cw-message,var(--ui-muted))]" />
					<span className="flex flex-col gap-1">
						<span className="h-[3px] w-3/4 rounded-full bg-[var(--cw-ink)]/55" />
						<span className="h-[3px] w-1/2 rounded-full bg-[var(--cw-ink-muted)]/40" />
					</span>
				</span>
				<span className="mt-auto flex h-3.5 shrink-0 items-center justify-end rounded-full border border-[var(--cw-edge)] bg-[var(--cw-frame-top)] px-1">
					<span className="size-1.5 rounded-[2px] bg-[var(--cw-brand)]" />
				</span>
			</span>
		</span>
	);
}

/** Appearance settings: color scheme (`System`, `Dark`, `Light`) and design-system themes. */
export function AppearanceSettings() {
	const [scheme, setScheme] = useAtom(colorSchemeAtom);
	const [currentSkin, setSkin] = useAtom(skinAtom);
	const resolvedTheme = useAtomValue(resolvedThemeAtom);

	return (
		<Page title="Appearance">
			<Section title="Color Scheme">
				<div
					role="radiogroup"
					aria-label="Color Scheme"
					className="grid grid-cols-1 gap-3 @min-[440px]:grid-cols-3"
				>
					{COLOR_SCHEMES.map((option) => {
						const selected = option.id === scheme;
						const Icon = SCHEME_ICONS[option.id];
						return (
							<label key={option.id} className="group relative cursor-pointer">
								<input
									type="radio"
									name="color-scheme"
									value={option.id}
									checked={selected}
									onChange={() => setScheme(option.id)}
									aria-label={option.name}
									className="peer sr-only"
								/>
								<span className="flex min-h-11 items-center gap-2.5 rounded-md border border-edge bg-frame-top px-3 py-3 group-hover:border-edge-focus peer-checked:border-ink peer-checked:bg-selection-subtle peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring motion-safe:transition-[background-color,border-color,scale] motion-safe:duration-150 motion-safe:ease-(--ease-out) motion-safe:group-active:scale-[0.98]">
									<Icon size={17} className="shrink-0 text-ink-secondary" aria-hidden />
									<span className="min-w-0 flex-1 font-medium">{option.name}</span>
									<Check size={15} className={selected ? "shrink-0" : "invisible shrink-0"} aria-hidden />
								</span>
							</label>
						);
					})}
				</div>
			</Section>

			<Section title="Themes">
				<fieldset className="rounded-lg border border-edge bg-frame-top p-4">
					<legend className="sr-only">Themes</legend>
					<div className="grid grid-cols-2 gap-x-3 gap-y-4 @min-[420px]:grid-cols-3 @min-[560px]:grid-cols-5">
						{SKINS.map((skin) => {
							const selected = skin.id === currentSkin;
							return (
								<label key={skin.id} className="group relative block cursor-pointer">
									<input
										type="radio"
										name="theme-skin"
										value={skin.id}
										checked={selected}
										onChange={() => setSkin(skin.id)}
										aria-label={skin.name}
										className="peer sr-only"
									/>
									<span className="flex overflow-hidden rounded-lg border border-edge group-hover:border-edge-focus peer-checked:border-brand peer-checked:ring-1 peer-checked:ring-brand/40 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring motion-safe:transition-[border-color] motion-safe:duration-150 motion-safe:ease-(--ease-out)">
										<SkinPreview skin={skin.id} theme={resolvedTheme} />
									</span>
									<span className="mt-1.5 block truncate text-center text-xs font-medium text-ink-muted group-hover:text-ink peer-checked:text-ink">
										{skin.name}
									</span>
								</label>
							);
						})}
					</div>
				</fieldset>
			</Section>

			<p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-edge pt-4 text-xs text-ink-muted">
				Saved on this device. Switch anytime with <Keys>{isMac ? "⌘K" : "Ctrl+K"}</Keys>
			</p>
		</Page>
	);
}
