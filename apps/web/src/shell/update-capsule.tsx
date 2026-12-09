import { ArrowsClockwiseIcon, CheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { menuSurface } from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { DesktopUpdateState } from "../env";
import {
	dismissUpdateRun,
	postponeUpdateRestart,
	restartNowFromRun,
	retryFailedUpdateRun,
	type UpdateRunState,
} from "./update-run";

function useTick(intervalMs: number | null): number {
	const step = intervalMs ?? 60_000;
	const subscribe = (onChange: () => void) => {
		if (intervalMs === null) return () => {};
		const timer = setInterval(onChange, intervalMs);
		return () => clearInterval(timer);
	};
	return useSyncExternalStore(subscribe, () => Math.floor(Date.now() / step) * step);
}

/**
 * Compact progress pill replacing the circular update icon while a CLI or combined Desktop + CLI
 * update run is active. Click opens a popover with per-item live progress and restart controls.
 */
export function SidebarUpdateCapsule({
	run,
	desktopState,
}: {
	readonly run: UpdateRunState;
	readonly desktopState: DesktopUpdateState | null;
}) {
	const [popoverOpen, setPopoverOpen] = useState(false);
	const [tooltipOpen, setTooltipOpen] = useState(false);
	const now = useTick(run.phase === "countdown" ? 1_000 : null);
	const secondsLeft =
		run.phase === "countdown" && run.restartAt !== null ? Math.max(0, Math.ceil((run.restartAt - now) / 1000)) : null;

	const failed = run.phase === "failed";
	const postponed = run.desktop?.status === "postponed";
	const busy = run.phase === "running" || run.phase === "installing";
	const hasInlineAction = secondsLeft !== null || failed;

	let summary = "Updating…";
	if (failed) summary = "Update failed";
	else if (secondsLeft !== null) summary = `Restart in ${secondsLeft}s`;
	else if (run.phase === "countdown") summary = "Restart ready";
	else if (run.phase === "installing") summary = "Restarting…";
	else if (postponed) summary = "Restart ready";
	else if (run.cli?.status === "running") summary = "Updating CLI…";
	else if (run.desktop?.status === "downloading") {
		const pct = desktopState?.downloadPercent;
		summary = typeof pct === "number" ? `Downloading ${Math.floor(pct)}%` : "Downloading…";
	}

	return (
		<Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
			<PopoverAnchor asChild>
				<div
					className={cn(
						"flex h-7 min-w-0 items-center gap-1 rounded-full border text-2xs font-medium",
						hasInlineAction && "pr-1",
						failed
							? "border-destructive/35 bg-destructive/10 text-destructive"
							: "border-edge bg-selection-subtle text-ink",
					)}
				>
					<Tooltip open={!popoverOpen && tooltipOpen} onOpenChange={setTooltipOpen}>
						<TooltipTrigger asChild>
							<PopoverTrigger asChild>
								<button
									type="button"
									className={cn(
										"relative flex h-full min-w-0 items-center gap-1.5 rounded-full pl-2 outline-none transition-[background-color,transform] duration-150 ease-out before:absolute before:-inset-y-[7px] before:inset-x-0 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring",
										hasInlineAction ? "pr-1" : "pr-2.5",
										failed ? "hover:bg-destructive/15" : "hover:bg-selection-hover",
									)}
								>
									{failed ? (
										<WarningCircleIcon
											size={13}
											weight="fill"
											className="shrink-0 text-destructive"
											aria-hidden
										/>
									) : (
										<ArrowsClockwiseIcon
											size={13}
											className={cn(
												"shrink-0",
												busy ? "animate-spin text-brand motion-reduce:animate-none" : "text-ink",
											)}
											aria-hidden
										/>
									)}
									<span className="truncate tabular-nums">{summary}</span>
								</button>
							</PopoverTrigger>
						</TooltipTrigger>
						<TooltipContent side="top" align="end" sideOffset={6}>
							View update progress
						</TooltipContent>
					</Tooltip>
					{secondsLeft !== null && (
						<button
							type="button"
							onClick={postponeUpdateRestart}
							className="relative shrink-0 rounded-full bg-ink/8 px-2 py-0.5 text-2xs font-medium text-ink outline-none transition-[background-color,color,transform] duration-150 ease-out before:absolute before:-inset-y-2.5 before:-right-1 before:left-0 hover:bg-ink/14 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring"
						>
							Later
						</button>
					)}
					{failed && (
						<button
							type="button"
							onClick={retryFailedUpdateRun}
							className="relative shrink-0 rounded-full bg-destructive/15 px-2 py-0.5 text-2xs font-medium text-destructive outline-none transition-[background-color,color,transform] duration-150 ease-out before:absolute before:-inset-y-2.5 before:-right-1 before:left-0 hover:bg-destructive/25 active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring"
						>
							Retry
						</button>
					)}
				</div>
			</PopoverAnchor>
			<PopoverContent
				side="top"
				align="end"
				sideOffset={8}
				collisionPadding={8}
				className={cn(
					menuSurface,
					"w-64 overflow-hidden border-edge p-3 data-[side=bottom]:slide-in-from-top-1! data-[side=top]:slide-in-from-bottom-1! data-[state=closed]:zoom-out-100! data-[state=open]:zoom-in-100!",
				)}
			>
				<div className="flex flex-col gap-2.5">
					<p className="text-xs font-medium text-ink">Update Progress</p>
					<div className="flex flex-col gap-2 text-xs">
						{run.cli !== null && (
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0 flex-1">
									<p className="font-medium text-ink">CodeWork CLI</p>
									{run.cli.error !== null && (
										<p className="mt-0.5 line-clamp-3 text-2xs leading-relaxed text-destructive [overflow-wrap:anywhere]">
											{run.cli.error}
										</p>
									)}
								</div>
								<span className="shrink-0 text-2xs text-ink-muted">
									{run.cli.status === "running" ? (
										"Updating…"
									) : run.cli.status === "done" ? (
										<span className="inline-flex items-center gap-1 text-success">
											<CheckIcon size={11} weight="bold" aria-hidden />
											Done
										</span>
									) : (
										<span className="text-destructive">Failed</span>
									)}
								</span>
							</div>
						)}
						{run.desktop !== null && (
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0 flex-1">
									<p className="font-medium text-ink">Desktop App</p>
									{run.desktop.error !== null && (
										<p className="mt-0.5 line-clamp-3 text-2xs leading-relaxed text-destructive [overflow-wrap:anywhere]">
											{run.desktop.error}
										</p>
									)}
								</div>
								<span className="shrink-0 text-2xs text-ink-muted tabular-nums">
									{run.desktop.status === "downloading"
										? typeof desktopState?.downloadPercent === "number"
											? `${Math.floor(desktopState.downloadPercent)}%`
											: "Downloading…"
										: run.desktop.status === "ready"
											? secondsLeft !== null
												? `In ${secondsLeft}s`
												: "Ready"
											: run.desktop.status === "installing"
												? "Restarting…"
												: run.desktop.status === "postponed"
													? "Postponed"
													: "Failed"}
								</span>
							</div>
						)}
					</div>
					{(postponed || failed || secondsLeft !== null) && (
						<div className="flex items-center justify-end gap-1.5 pt-1">
							{failed && (
								<>
									<Button size="xs" variant="ghost" onClick={dismissUpdateRun}>
										Dismiss
									</Button>
									<Button size="xs" onClick={retryFailedUpdateRun}>
										Retry
									</Button>
								</>
							)}
							{secondsLeft !== null && (
								<>
									<Button size="xs" variant="ghost" onClick={postponeUpdateRestart}>
										Later
									</Button>
									<Button size="xs" onClick={restartNowFromRun}>
										Restart Now
									</Button>
								</>
							)}
							{postponed && (
								<>
									<Button size="xs" variant="ghost" onClick={dismissUpdateRun}>
										Dismiss
									</Button>
									<Button size="xs" onClick={restartNowFromRun}>
										Restart Now
									</Button>
								</>
							)}
						</div>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}
