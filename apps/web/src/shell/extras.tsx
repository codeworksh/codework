import type { DockPane, PaneDock } from "@codeworksh/contract";
import { cn } from "@codeworksh/ui";
import { Boundary, useInteract, useRegistry, type View, type ViewContext } from "@codeworksh/widget/view";
import {
	ArrowsInIcon,
	ArrowsOutIcon,
	ArrowSquareDownIcon,
	ArrowSquareRightIcon,
	PlusIcon,
	SidebarIcon,
	SquareSplitHorizontalIcon,
	XIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";

import { handleTablistKeyDown } from "../lib/focus";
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
			<div
				style={{ height: "var(--cw-extras-header-height)" }}
				className="flex shrink-0 items-center justify-between gap-1 border-b border-[var(--cw-edge)] bg-[var(--cw-desktop)] pr-[var(--cw-space-2)] select-none"
			>
				<div
					role="tablist"
					aria-label={side === "rp" ? "Right panel tabs" : "Bottom panel tabs"}
					className="flex h-full min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
									if (event.key === "Enter" || event.key === " ") {
										event.preventDefault();
										setBrowsing(false);
										controller.activateDockTab(tabId, paneId, side, dockPaneIdx, tabKey);
										return;
									}
									handleTablistKeyDown(event);
								}}
								className={cn(
									"cw-mp-tab group flex h-full shrink-0 cursor-pointer items-center gap-1.5 px-2 text-[12px] text-[var(--cw-ink-muted)] outline-none",
									"hover:bg-[var(--cw-selection)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]",
								)}
							>
								<Icon size={13} className="shrink-0" aria-hidden />
								<span className="max-w-[140px] truncate font-medium">{tabTitle}</span>
								<button
									type="button"
									aria-label={`Close ${tabTitle}`}
									onClick={(event) => {
										event.stopPropagation();
										setBrowsing(false);
										controller.closeDockTab(tabId, paneId, side, dockPaneIdx, tabKey);
									}}
									className="inline-flex size-4 shrink-0 items-center justify-center text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
								>
									<XIcon size={11} aria-hidden />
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
								"inline-flex h-full w-7 shrink-0 items-center justify-center text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]",
								browsing && dockPane.tabs.length > 0 && "bg-[var(--cw-frame)] text-[var(--cw-ink)]",
							)}
						>
							<PlusIcon size={13} aria-hidden />
						</button>
					)}
				</div>

				{/* Dock controls: Move RP↔BP, Maximize, Hide panel */}
				<div className="flex shrink-0 items-center gap-0.5">
					{activeId !== undefined && !showingLauncher && (
						<button
							type="button"
							aria-label={otherSide === "bp" ? "Move to bottom panel" : "Move to right panel"}
							title={otherSide === "bp" ? "Move to Bottom Panel" : "Move to Right Panel"}
							onClick={() => controller.moveExtraTab(tabId, paneId, side, otherSide, activeId)}
							className="inline-flex size-5 items-center justify-center text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
						>
							{otherSide === "bp" ? (
								<ArrowSquareDownIcon size={13} aria-hidden />
							) : (
								<ArrowSquareRightIcon size={13} aria-hidden />
							)}
						</button>
					)}
					{dockPaneIdx === totalDockPanes - 1 && (
						<>
							<button
								type="button"
								aria-label={isMaximized ? "Restore panel" : "Maximize in pane"}
								title={isMaximized ? "Restore Panel" : "Maximize in Pane"}
								onClick={() => controller.toggleMaximize(tabId, paneId, side)}
								className="inline-flex size-5 items-center justify-center text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
							>
								{isMaximized ? <ArrowsInIcon size={13} aria-hidden /> : <ArrowsOutIcon size={13} aria-hidden />}
							</button>
							<button
								type="button"
								aria-label={side === "rp" ? "Hide right panel" : "Hide bottom panel"}
								title={side === "rp" ? "Hide Right Panel" : "Hide Bottom Panel"}
								onClick={() => controller.toggleDock(tabId, paneId, side)}
								className="inline-flex size-5 items-center justify-center text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
							>
								{side === "rp" ? (
									<SidebarIcon size={13} className="rotate-180" aria-hidden />
								) : (
									<SquareSplitHorizontalIcon size={13} className="rotate-90" aria-hidden />
								)}
							</button>
						</>
					)}
				</div>
			</div>

			{/* Extras view body or empty-state available widgets launcher */}
			<div className="min-h-0 flex-1 overflow-hidden">
				{showingLauncher ? (
					<div className="flex h-full items-start justify-center overflow-y-auto px-6 pt-10 pb-6 select-none">
						<div className="flex w-full max-w-md flex-col gap-2">
							{available.map((view, index) => {
								const Icon = view.icon;
								const openCount = openCountByView.get(view.id) ?? 0;
								return (
									<button
										key={view.id}
										ref={index === 0 ? firstWidgetRef : undefined}
										type="button"
										onPointerEnter={() => {
											if (view.id === "changes:main") void import("../widgets/changes/view");
										}}
										onClick={() => {
											setBrowsing(false);
											controller.openExtraInPane(tabId, paneId, view.id, side === "bp" ? "bottom" : "right");
										}}
										className="flex h-10 w-full items-center justify-between gap-3 border border-[var(--cw-edge)] bg-[var(--cw-frame)] px-3 text-left text-[13px] text-[var(--cw-ink)] outline-none hover:bg-[var(--cw-selection)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]"
									>
										<span className="flex min-w-0 items-center gap-2.5">
											<Icon size={15} className="shrink-0 text-[var(--cw-ink-muted)]" aria-hidden />
											<span className="truncate font-medium">{view.title}</span>
										</span>
										{openCount > 0 && (
											<span className="shrink-0 text-[11px] text-[var(--cw-ink-muted)]">
												{view.multiple ? `${openCount} open` : "Open"}
											</span>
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
