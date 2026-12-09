import { ChartBarIcon, GearSixIcon } from "@phosphor-icons/react";
import { Link, useLocation } from "@tanstack/react-router";

import { SidebarFooter } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isSettingsPath } from "../settings/sections";
import { ConnectionStatus } from "./status";
import { SidebarUpdateButton } from "./update-pill";

const FOOTER_ICON_LINK =
	"relative grid size-7 shrink-0 place-items-center rounded-md text-ink-muted outline-none transition-[background-color,color,transform] duration-150 ease-out before:absolute before:-inset-y-1.5 hover:bg-selection-subtle hover:text-ink active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring data-[active=true]:bg-selection-current data-[active=true]:text-ink";

/**
 * Predictable utility row shared by the sessions and settings sidebars:
 * Settings and Usage anchored on the left so they never jump, with the circular update control
 * (or expanded progress capsule) pinned to the far right. Offline status stacks cleanly above.
 */
export function SidebarFooterBar() {
	const pathname = useLocation({ select: (location) => location.pathname });
	const inSettings = isSettingsPath(pathname);
	const inMetrics = pathname === "/metrics";
	return (
		<SidebarFooter className="flex-col items-stretch gap-1.5 p-2">
			<ConnectionStatus />
			<div className="relative z-30 flex min-w-0 items-center gap-2">
				<Tooltip>
					<TooltipTrigger asChild>
						<Link
							to="/settings"
							aria-label="Settings"
							aria-current={inSettings ? "page" : undefined}
							data-active={inSettings || undefined}
							className={`${FOOTER_ICON_LINK} before:-right-1 before:-left-2`}
						>
							<GearSixIcon size={15} aria-hidden />
						</Link>
					</TooltipTrigger>
					<TooltipContent side="top" align="start" sideOffset={6}>
						Settings
					</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<Link
							to="/metrics"
							aria-label="Usage"
							aria-current={inMetrics ? "page" : undefined}
							data-active={inMetrics || undefined}
							className={`${FOOTER_ICON_LINK} before:-right-2 before:-left-1`}
						>
							<ChartBarIcon size={15} aria-hidden />
						</Link>
					</TooltipTrigger>
					<TooltipContent side="top" align="start" sideOffset={6}>
						Usage
					</TooltipContent>
				</Tooltip>
				<div className="ml-auto flex min-w-0 items-center">
					<SidebarUpdateButton />
				</div>
			</div>
		</SidebarFooter>
	);
}
