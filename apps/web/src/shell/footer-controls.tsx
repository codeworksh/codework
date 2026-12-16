import { BarChart3, Settings } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@codeworksh/ui";
import { openInShell } from "./shell";
import { ConnectionStatus } from "./status";
import { settingsAddressAtom, workspaceViewAtom } from "./store";
import { SidebarUpdateButton } from "./update-pill";

const FOOTER_ICON_LINK =
	"relative grid size-7 shrink-0 place-items-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none before:absolute before:-inset-y-1.5 hover:bg-[var(--cw-selection-subtle)] hover:text-[var(--cw-ink)] motion-safe:transition-[scale] motion-safe:duration-150 motion-safe:ease-out motion-safe:active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)] data-[active=true]:bg-[var(--cw-selection-hover)] data-[active=true]:text-[var(--cw-ink)]";

/**
 * Predictable utility row at the bottom of LP: Settings, Usage, and the update control.
 * Offline status stacks cleanly above.
 */
export function SidebarFooterBar() {
	const settingsAddress = useAtomValue(settingsAddressAtom);
	const workspaceView = useAtomValue(workspaceViewAtom);
	const inSettings = settingsAddress !== null;
	const inMetrics = workspaceView === "codework://metrics";

	return (
		<div className="flex shrink-0 flex-col items-stretch gap-1.5 p-[var(--cw-space-2)]">
			<ConnectionStatus />
			<div className="relative z-30 flex min-w-0 items-center gap-2">
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							aria-label="Settings"
							aria-current={inSettings ? "page" : undefined}
							data-active={inSettings || undefined}
							onPointerEnter={() => void import("../settings/layout")}
							onClick={() => openInShell("codework://settings/appearance", { smart: true, focus: true })}
							className={`${FOOTER_ICON_LINK} before:-right-1 before:-left-2`}
						>
							<Settings size={16} aria-hidden />
						</button>
					</TooltipTrigger>
					<TooltipContent side="top" align="start" sideOffset={6}>
						Settings
					</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							aria-label="Usage"
							aria-current={inMetrics ? "page" : undefined}
							data-active={inMetrics || undefined}
							onPointerEnter={() => void import("../metrics/page")}
							onClick={() => openInShell("codework://metrics", { smart: true, focus: true })}
							className={`${FOOTER_ICON_LINK} before:-right-2 before:-left-1`}
						>
							<BarChart3 size={16} aria-hidden />
						</button>
					</TooltipTrigger>
					<TooltipContent side="top" align="start" sideOffset={6}>
						Usage
					</TooltipContent>
				</Tooltip>
				<div className="ml-auto flex min-w-0 items-center">
					<SidebarUpdateButton />
				</div>
			</div>
		</div>
	);
}
