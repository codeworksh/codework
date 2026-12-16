import { isMac } from "@codeworksh/widget/view";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { ArrowUp, Check, Monitor, Moon, Sun } from "lucide-react";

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

const SCHEME_META: Record<ColorSchemeId, { readonly icon: typeof Monitor; readonly detail: string }> = {
	system: { icon: Monitor, detail: "Match OS appearance" },
	dark: { icon: Moon, detail: "Dark surfaces" },
	light: { icon: Sun, detail: "Light surfaces" },
};

/** Miniature workspace preview rendered strictly under the candidate skin + active color scheme. */
function SkinPreview({ skin, theme }: { readonly skin: SkinId; readonly theme: ResolvedThemeId }) {
	return (
		<span
			data-skin={skin}
			data-theme={theme}
			aria-hidden="true"
			className="flex aspect-16/10 w-full flex-col overflow-hidden bg-[var(--cw-desktop)] text-[var(--cw-ink)]"
		>
			{/* Titlebar + tabs */}
			<span className="flex h-6 shrink-0 items-center gap-1 border-b border-[var(--cw-edge)] bg-[var(--cw-desktop)] px-2">
				<span className="mr-1.5 flex gap-1">
					{[0, 1, 2].map((dot) => (
						<span key={dot} className="size-1.5 rounded-full bg-[var(--cw-ink-muted)]/35" />
					))}
				</span>
				<span
					style={{ borderRadius: "var(--cw-tab-radius)" }}
					className="flex h-4 items-center gap-1 border border-[var(--cw-edge)] bg-[var(--cw-frame)] px-2"
				>
					<span className="size-1.5 rounded-full bg-[var(--cw-brand)]" />
					<span className="h-1 w-9 rounded-full bg-[var(--cw-ink)]/70" />
				</span>
				<span style={{ borderRadius: "var(--cw-tab-radius)" }} className="flex h-4 items-center px-1.5 opacity-60">
					<span className="h-1 w-7 rounded-full bg-[var(--cw-ink-muted)]/50" />
				</span>
			</span>

			{/* Sidebar + workspace sheet */}
			<span className="flex min-h-0 flex-1">
				<span className="flex w-[28%] shrink-0 flex-col gap-2 border-r border-[var(--cw-edge)] bg-[var(--cw-desktop)] p-2">
					<span className="h-1.5 w-3/4 rounded-full bg-[var(--cw-ink-muted)]/45" />
					<span
						style={{ borderRadius: "var(--cw-radius-sm)" }}
						className="flex h-4 items-center bg-[var(--cw-selection)] px-1.5"
					>
						<span className="h-1 w-4/5 rounded-full bg-[var(--cw-ink)]/75" />
					</span>
					<span className="h-1 w-3/5 rounded-full bg-[var(--cw-ink-muted)]/35" />
					<span className="h-1 w-4/5 rounded-full bg-[var(--cw-ink-muted)]/30" />
					<span className="mt-auto h-1 w-1/2 rounded-full bg-[var(--cw-ink-muted)]/30" />
				</span>

				<span className="flex min-w-0 flex-1">
					<span
						style={{
							borderRadius: "var(--cw-skin-sheet-radius)",
							boxShadow: "var(--cw-sheet-shadow)",
						}}
						className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--cw-frame)]"
					>
						<span className="flex flex-1 flex-col justify-center gap-2 px-3 py-2.5">
							<span
								style={{ borderRadius: "var(--cw-radius-sm)" }}
								className="ml-auto h-4 w-3/4 bg-[var(--ui-muted)]"
							/>
							<span className="flex items-center gap-1.5">
								<span
									style={{ borderRadius: "var(--cw-radius-xs)" }}
									className="size-2 shrink-0 bg-[var(--cw-brand)]"
								/>
								<span className="h-1 w-1/3 rounded-full bg-[var(--cw-ink)]/65" />
							</span>
							<span className="ml-3.5 h-1 w-4/5 rounded-full bg-[var(--cw-ink-muted)]/35" />
							<span className="ml-3.5 h-1 w-3/5 rounded-full bg-[var(--cw-ink-muted)]/30" />
						</span>

						{/* Composer bar */}
						<span
							style={{ borderRadius: "var(--cw-radius-md)" }}
							className="mx-2 mb-2 flex h-6 shrink-0 items-center justify-between border border-[var(--cw-edge)] bg-[var(--cw-frame-top)] px-2"
						>
							<span className="h-1 w-1/2 rounded-full bg-[var(--cw-ink-muted)]/35" />
							<span
								style={{ borderRadius: "var(--cw-button-solid-radius)" }}
								className="flex h-3.5 items-center justify-center bg-[var(--cw-brand)] px-1.5 text-[9px] leading-none font-medium text-[var(--cw-brand-ink)]"
							>
								<ArrowUp size={9} strokeWidth={2.25} aria-hidden />
							</span>
						</span>
					</span>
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
		<Page title="Appearance" description="Choose how CodeWork looks on this device">
			<Section title="Color Scheme" description="Follow your system appearance or lock light or dark mode.">
				<div role="radiogroup" aria-label="Color Scheme" className="grid max-w-xl grid-cols-3 gap-2.5">
					{COLOR_SCHEMES.map((option) => {
						const selected = option.id === scheme;
						const Icon = SCHEME_META[option.id].icon;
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
								<span className="flex items-center gap-2.5 rounded-[var(--cw-radius-md)] border border-[var(--cw-edge)] bg-[var(--cw-frame-top)] px-3 py-2.5 text-ui font-medium text-[var(--cw-ink)] transition-colors duration-100 group-hover:border-[var(--cw-edge-focus)] peer-checked:border-[var(--cw-brand)] peer-checked:bg-[color-mix(in_srgb,var(--cw-brand)_10%,transparent)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--cw-ring)]">
									<Icon
										size={15}
										className={
											selected ? "shrink-0 text-[var(--cw-brand)]" : "shrink-0 text-[var(--cw-ink-muted)]"
										}
										aria-hidden
									/>
									<span className="min-w-0 flex-1 truncate">{option.name}</span>
									{selected && <Check size={14} className="shrink-0 text-[var(--cw-brand)]" aria-hidden />}
								</span>
							</label>
						);
					})}
				</div>
			</Section>

			<Section title="Themes" description="Select a design system theme. More themes and customization coming soon.">
				<fieldset className="flex max-w-2xl flex-col gap-3">
					<legend className="sr-only">Themes</legend>
					<div className="grid grid-cols-1 gap-4 @min-[480px]:grid-cols-2">
						{SKINS.map((skin) => {
							const selected = skin.id === currentSkin;
							return (
								<label key={skin.id} className="group relative cursor-pointer">
									<input
										type="radio"
										name="theme-skin"
										value={skin.id}
										checked={selected}
										onChange={() => setSkin(skin.id)}
										aria-label={skin.name}
										className="peer sr-only"
									/>
									<span className="flex overflow-hidden rounded-[var(--cw-radius-lg)] border border-[var(--cw-edge)] group-hover:border-[var(--cw-edge-focus)] peer-checked:border-[var(--cw-brand)] peer-checked:ring-1 peer-checked:ring-[var(--cw-brand)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-[var(--cw-ring)]">
										<SkinPreview skin={skin.id} theme={resolvedTheme} />
									</span>
									<span className="mt-2.5 flex items-start justify-between gap-3 px-0.5">
										<span className="flex min-w-0 flex-col gap-0.5">
											<span className="text-ui font-medium text-[var(--cw-ink)]">{skin.name}</span>
											<span className="text-xs text-[var(--cw-ink-muted)]">{skin.description}</span>
										</span>
										<span
											aria-hidden="true"
											className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-[var(--cw-edge)] group-has-checked:border-transparent group-has-checked:text-[var(--cw-brand)]"
										>
											{selected && <Check size={14} />}
										</span>
									</span>
								</label>
							);
						})}
					</div>
				</fieldset>
			</Section>

			<p className="flex max-w-2xl flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-[var(--cw-edge)] pt-4 text-xs text-[var(--cw-ink-muted)]">
				Saved on this device. Switch anytime with <Keys>{isMac ? "⌘K" : "Ctrl+K"}</Keys>
			</p>
		</Page>
	);
}
