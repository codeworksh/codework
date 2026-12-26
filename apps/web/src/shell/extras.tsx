import { useAtomValue } from "@effect/atom-react";
import type { DockPane, PaneDock } from "@codeworksh/contract";
import { cn } from "@codeworksh/ui";
import {
	Boundary,
	useInteract,
	useMountedSession,
	useRegistry,
	type View,
	type ViewContext,
} from "@codeworksh/widget/view";
import { ArrowDownToLine, ArrowRightToLine, Maximize2, Minimize2, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { handleTablistKeyDown } from "../lib/focus";
import { threadKey } from "../widgets/session/schema";
import { terminalCapabilityAtom, terminalSpaceKey, terminalTargetAtom } from "../widgets/terminal/data";
import { TabStrip } from "./tabstrip";
import { buildExtrasMenu } from "./menus";
import { MAX_DOCK_PANES, parseDockTabId, type ShellController } from "./store";

export interface ExtrasDockProps {
	readonly tabId: string;
	readonly paneId: string;
	readonly side: "rp" | "bp";
	readonly dock: PaneDock;
	readonly context: ViewContext;
	readonly address: string;
	readonly isMaximized: boolean;
	readonly isZoomed: boolean;
	readonly focused: boolean;
	readonly controller: ShellController;
}

/**
 * Tabbed per-pane Extras dock (shared by both RP and BP).
 * When no widget tab is open (or when `+` is clicked), displays all available widgets for the current context.
 */
export function ExtrasDock({
	tabId,
	paneId,
	side,
	dock,
	context,
	address,
	isMaximized,
	isZoomed,
	focused,
	controller,
}: ExtrasDockProps) {
	const registry = useRegistry();
	const interact = useInteract();
	const available = registry.extrasForContext(context);
	if (available.length === 0 || !dock.opened) return null;

	// RP splits vertically when narrow and horizontally when maximized; BP splits horizontally.
	const splitDirection = side === "bp" ? "horizontal" : isMaximized || isZoomed ? "horizontal" : "vertical";

	return (
		<section
			data-slot={`extras-${side}`}
			data-workspace-region={side}
			data-focused={focused ? "true" : undefined}
			onPointerDown={() => controller.focusPane(tabId, paneId, side)}
			className={cn(
				"flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--cw-frame)]",
				splitDirection === "vertical" ? "flex-col" : "flex-row",
			)}
		>
			{dock.panes.map((dockPane, dockPaneIdx) => (
				<DockPaneView
					key={`${side}-${dockPaneIdx}`}
					tabId={tabId}
					paneId={paneId}
					side={side}
					dockPane={dockPane}
					dockPaneIdx={dockPaneIdx}
					totalDockPanes={dock.panes.length}
					address={address}
					available={available}
					isMaximized={isMaximized}
					isZoomed={isZoomed}
					splitDirection={splitDirection}
					controller={controller}
					onContext={(viewId, point) => {
						interact.menu(
							buildExtrasMenu({
								tabId,
								paneId,
								side,
								dockPaneIdx,
								viewId,
								canSplit: dock.panes.length < MAX_DOCK_PANES,
								isMaximized,
								isZoomed,
								controller,
							}),
							point,
						);
					}}
				/>
			))}
		</section>
	);
}

const panelButton =
	"inline-flex size-7 shrink-0 items-center justify-center text-ink-muted hover:bg-selection-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

function DockPaneView({
	tabId,
	paneId,
	side,
	dockPane,
	dockPaneIdx,
	totalDockPanes,
	address,
	available,
	isMaximized,
	isZoomed: _isZoomed,
	splitDirection,
	controller,
	onContext,
}: {
	readonly tabId: string;
	readonly paneId: string;
	readonly side: "rp" | "bp";
	readonly dockPane: DockPane;
	readonly dockPaneIdx: number;
	readonly totalDockPanes: number;
	readonly address: string;
	readonly available: ReadonlyArray<View>;
	readonly isMaximized: boolean;
	readonly isZoomed: boolean;
	readonly splitDirection: "horizontal" | "vertical";
	readonly controller: ShellController;
	readonly onContext: (viewId: string, point: { readonly x: number; readonly y: number }) => void;
}) {
	const registry = useRegistry();
	const mounted = useMountedSession();
	const sessionKey =
		mounted === undefined
			? ""
			: threadKey({
					sessionId: mounted.sessionId,
					...(mounted.threadId === undefined ? {} : { threadId: mounted.threadId }),
				});
	const terminalTarget = useAtomValue(terminalTargetAtom(sessionKey));
	const terminalCapKey =
		terminalTarget === undefined ? "" : terminalSpaceKey(terminalTarget.machineId, terminalTarget.spaceId);
	const terminalCap = useAtomValue(terminalCapabilityAtom(terminalCapKey));
	const [browsing, setBrowsing] = useState(false);
	const firstWidgetRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!browsing) return;
		requestAnimationFrame(() => firstWidgetRef.current?.focus());
	}, [browsing]);

	const activeId = dockPane.active ?? dockPane.tabs[0];
	const activeParsed = activeId !== undefined ? parseDockTabId(activeId) : undefined;
	const activeView = activeParsed !== undefined ? registry.getView(activeParsed.viewId) : undefined;
	const otherSide: "rp" | "bp" = side === "rp" ? "bp" : "rp";
	const showingLauncher = browsing || activeView === undefined;
	const openCountByView = new Map<string, number>();
	for (const key of dockPane.tabs) {
		const { viewId } = parseDockTabId(key);
		openCountByView.set(viewId, (openCountByView.get(viewId) ?? 0) + 1);
	}

	return (
		<div
			style={{ flex: `${dockPane.ratio} 1 0%` }}
			className={cn(
				"flex min-h-0 min-w-0 flex-col overflow-hidden",
				dockPaneIdx > 0 &&
					(splitDirection === "vertical"
						? "border-t border-[var(--cw-edge)]"
						: "border-l border-[var(--cw-edge)]"),
			)}
		>
			{/* Extras header tab strip (`--cw-extras-header-height`, default 30px) */}
			<div className="flex h-pane shrink-0 items-center justify-between gap-1 bg-[var(--cw-desktop)] pr-3 shadow-[inset_0_-1px_var(--cw-edge)] select-none">
				<TabStrip
					label={side === "rp" ? "Right panel tabs" : "Bottom panel tabs"}
					active={showingLauncher ? null : activeId}
				>
					{dockPane.tabs.map((tabKey) => {
						const { viewId, instance } = parseDockTabId(tabKey);
						const view = registry.getView(viewId);
						if (view === undefined) return null;
						const Icon = view.icon;
						const tabTitle = view.multiple ? `${view.title} ${instance}` : view.title;
						const isActive = !showingLauncher && tabKey === activeId;
						return (
							<div
								key={tabKey}
								role="tab"
								tabIndex={isActive ? 0 : -1}
								aria-selected={isActive}
								data-active={isActive ? "true" : undefined}
								onClick={() => {
									setBrowsing(false);
									controller.activateDockTab(tabId, paneId, side, dockPaneIdx, tabKey);
								}}
								onAuxClick={(event) => {
									if (event.button === 1) {
										event.preventDefault();
										controller.closeDockTab(tabId, paneId, side, dockPaneIdx, tabKey);
									}
								}}
								onContextMenu={(event) => {
									event.preventDefault();
									onContext(tabKey, { x: event.clientX, y: event.clientY });
								}}
								onKeyDown={(event) => {
									if (event.target !== event.currentTarget) return;
									if (event.key === "Enter" || event.key === " ") {
										event.preventDefault();
										setBrowsing(false);
										controller.activateDockTab(tabId, paneId, side, dockPaneIdx, tabKey);
										return;
									}
									handleTablistKeyDown(event);
								}}
								className={cn(
									"cw-mp-tab group flex h-full shrink-0 cursor-pointer items-center gap-1.5 pl-2.5 pr-0.5 text-xs tabular-nums text-[var(--cw-ink-muted)] outline-none",
									"hover:bg-[var(--cw-selection)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
								)}
							>
								<Icon size={15} className="shrink-0" aria-hidden />
								<span className="max-w-[140px] truncate font-medium">{tabTitle}</span>
								<button
									type="button"
									aria-label={`Close ${tabTitle}`}
									onClick={(event) => {
										event.stopPropagation();
										setBrowsing(false);
										controller.closeDockTab(tabId, paneId, side, dockPaneIdx, tabKey);
									}}
									className={panelButton}
								>
									<X size={14} aria-hidden />
								</button>
							</div>
						);
					})}

					{dockPaneIdx === 0 && (
						<button
							type="button"
							aria-label="Open widget"
							title="Open Widget"
							aria-pressed={browsing && dockPane.tabs.length > 0}
							onClick={() => {
								if (dockPane.tabs.length === 0) {
									firstWidgetRef.current?.focus();
								} else {
									setBrowsing((prev) => !prev);
								}
							}}
							className={cn(
								"inline-flex h-full w-7 shrink-0 items-center justify-center text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
								browsing && dockPane.tabs.length > 0 && "bg-[var(--cw-frame)] text-[var(--cw-ink)]",
							)}
						>
							<Plus size={15} aria-hidden />
						</button>
					)}
				</TabStrip>

				{/* Dock controls: Move RP↔BP, Maximize */}
				<div className="flex shrink-0 items-center gap-1 [&>button]:w-8">
					{activeId !== undefined && !showingLauncher && (
						<button
							type="button"
							aria-label={otherSide === "bp" ? "Move to bottom panel" : "Move to right panel"}
							title={otherSide === "bp" ? "Move to Bottom Panel" : "Move to Right Panel"}
							onClick={() => controller.moveExtraTab(tabId, paneId, side, otherSide, activeId)}
							className={panelButton}
						>
							{otherSide === "bp" ? (
								<ArrowDownToLine size={15} aria-hidden />
							) : (
								<ArrowRightToLine size={15} aria-hidden />
							)}
						</button>
					)}
					{dockPaneIdx === totalDockPanes - 1 && (
						<button
							type="button"
							aria-label={isMaximized ? "Restore panel" : "Maximize in pane"}
							title={isMaximized ? "Restore Panel" : "Maximize in Pane"}
							onClick={() => controller.toggleMaximize(tabId, paneId, side)}
							className={panelButton}
						>
							{isMaximized ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
						</button>
					)}
				</div>
			</div>

			{/* Extras view body or empty-state available widgets launcher */}
			<div className="min-h-0 flex-1 overflow-hidden">
				{showingLauncher ? (
					<div className="flex h-full items-start justify-center overflow-y-auto p-6 select-none">
						<div className="flex w-full max-w-md flex-col gap-2">
							{available
								.filter((view) => view.hidden !== true)
								.map((view, index) => {
									const Icon = view.icon;
									const openCount = openCountByView.get(view.id) ?? 0;
									const disabled =
										view.id === "terminal:main" && terminalCap !== undefined && !terminalCap.supported;
									const disabledReason = disabled ? terminalCap?.reason : undefined;
									return (
										<button
											key={view.id}
											ref={index === 0 ? firstWidgetRef : undefined}
											type="button"
											disabled={disabled}
											title={disabledReason}
											onPointerEnter={() => {
												if (view.id === "changes:main") void import("../widgets/changes/view");
												if (view.id === "terminal:main" && !disabled)
													void import("../widgets/terminal/view");
											}}
											onClick={() => {
												if (disabled) return;
												setBrowsing(false);
												controller.openExtraInPane(
													tabId,
													paneId,
													view.id,
													side === "bp" ? "bottom" : "right",
												);
											}}
											className={cn(
												"flex h-10 w-full items-center justify-between gap-3 border border-[var(--cw-edge)] bg-[var(--cw-frame)] px-3 text-left text-[13px] text-[var(--cw-ink)] outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
												disabled ? "cursor-not-allowed opacity-50" : "hover:bg-[var(--cw-selection)]",
											)}
										>
											<span className="flex min-w-0 items-center gap-2.5">
												<Icon size={15} className="shrink-0 text-[var(--cw-ink-muted)]" aria-hidden />
												<span className="truncate font-medium">{view.title}</span>
											</span>
											{disabled ? (
												<span className="shrink-0 text-2xs text-[var(--cw-ink-muted)]">Unavailable</span>
											) : (
												openCount > 0 && (
													<span className="shrink-0 text-2xs tabular-nums text-[var(--cw-ink-muted)]">
														{view.multiple ? `${openCount} open` : "Open"}
													</span>
												)
											)}
										</button>
									);
								})}
						</div>
					</div>
				) : (
					<Boundary key={activeId} name={activeView.title}>
						{activeView.render({
							paneId: activeView.multiple && activeId !== undefined ? `${paneId}:${activeId}` : paneId,
							address,
							params: {},
							compact: true,
						})}
					</Boundary>
				)}
			</div>
		</div>
	);
}
