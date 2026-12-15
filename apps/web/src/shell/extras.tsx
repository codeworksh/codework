import type { DockPane, PaneDock } from "@codeworksh/contract";
import { cn } from "@codeworksh/ui";
import { Boundary, useInteract, useRegistry, type ViewContext } from "@codeworksh/widget/view";
import {
	ArrowsInIcon,
	ArrowsOutIcon,
	ArrowSquareDownIcon,
	ArrowSquareRightIcon,
	PlusIcon,
	XIcon,
} from "@phosphor-icons/react";

import { buildExtrasMenu } from "./menus";
import { MAX_DOCK_PANES, type ShellController } from "./store";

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
 * Chrome DevTools-style per-pane Extras dock (shared by both RP and BP).
 * Auto-hides when the owning MP view's context has zero registered Extras views.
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

	const openViewIds = new Set(dock.panes.flatMap((p) => p.tabs));
	const addable = available.filter((v) => !openViewIds.has(v.id));

	// RP splits vertically when narrow and horizontally when maximized; BP splits horizontally.
	const splitDirection = side === "bp" ? "horizontal" : isMaximized || isZoomed ? "horizontal" : "vertical";

	return (
		<section
			data-slot={`extras-${side}`}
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
					addable={addable}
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
	addable,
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
	readonly addable: ReadonlyArray<{ readonly id: string; readonly title: string }>;
	readonly isMaximized: boolean;
	readonly isZoomed: boolean;
	readonly splitDirection: "horizontal" | "vertical";
	readonly controller: ShellController;
	readonly onContext: (viewId: string, point: { readonly x: number; readonly y: number }) => void;
}) {
	const registry = useRegistry();
	const interact = useInteract();
	const activeId = dockPane.active ?? dockPane.tabs[0];
	const activeView = activeId !== undefined ? registry.getView(activeId) : undefined;
	const otherSide: "rp" | "bp" = side === "rp" ? "bp" : "rp";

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
				className="flex shrink-0 items-center justify-between gap-1 border-b border-[var(--cw-edge)] bg-[var(--cw-frame)] px-[var(--cw-space-2)] select-none"
			>
				<div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
					{dockPane.tabs.map((viewId) => {
						const view = registry.getView(viewId);
						if (view === undefined) return null;
						const Icon = view.icon;
						const isActive = viewId === activeId;
						return (
							<button
								key={viewId}
								type="button"
								onClick={() => controller.activateDockTab(tabId, paneId, side, dockPaneIdx, viewId)}
								onContextMenu={(event) => {
									event.preventDefault();
									onContext(viewId, { x: event.clientX, y: event.clientY });
								}}
								className={cn(
									"inline-flex h-5 shrink-0 items-center gap-1 rounded-[var(--cw-radius-xs)] px-1.5 text-[11.5px] font-medium outline-none",
									isActive
										? "bg-[var(--cw-selection)] text-[var(--cw-ink)]"
										: "text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-subtle)] hover:text-[var(--cw-ink)]",
								)}
							>
								<Icon size={12} aria-hidden />
								<span className="truncate">{view.title}</span>
							</button>
						);
					})}
					{addable.length > 0 && dockPaneIdx === 0 && (
						<button
							type="button"
							aria-label="Open extra view"
							onClick={(event) => {
								interact.menu(
									addable.map((item) => ({
										id: item.id,
										label: item.title,
										run: () =>
											controller.openExtraInPane(tabId, paneId, item.id, side === "bp" ? "bottom" : "right"),
									})),
									event.currentTarget,
								);
							}}
							className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
						>
							<PlusIcon size={12} aria-hidden />
						</button>
					)}
				</div>

				{/* Dock controls: Move RP↔BP, Maximize, Close */}
				<div className="flex shrink-0 items-center gap-0.5">
					{activeId !== undefined && (
						<button
							type="button"
							aria-label={otherSide === "bp" ? "Move to bottom panel" : "Move to right panel"}
							title={otherSide === "bp" ? "Move to Bottom Panel" : "Move to Right Panel"}
							onClick={() => controller.moveExtraTab(tabId, paneId, side, otherSide, activeId)}
							className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
						>
							{otherSide === "bp" ? (
								<ArrowSquareDownIcon size={12} aria-hidden />
							) : (
								<ArrowSquareRightIcon size={12} aria-hidden />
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
								className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
							>
								{isMaximized ? <ArrowsInIcon size={12} aria-hidden /> : <ArrowsOutIcon size={12} aria-hidden />}
							</button>
							<button
								type="button"
								aria-label={side === "rp" ? "Hide right panel" : "Hide bottom panel"}
								title="Close Panel"
								onClick={() => {
									if (activeId !== undefined && dockPane.tabs.length > 1) {
										controller.closeDockTab(tabId, paneId, side, dockPaneIdx, activeId);
									} else {
										controller.toggleDock(tabId, paneId, side);
									}
								}}
								className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
							>
								<XIcon size={12} aria-hidden />
							</button>
						</>
					)}
				</div>
			</div>

			{/* Extras view body */}
			<div className="min-h-0 flex-1 overflow-hidden">
				{activeView !== undefined ? (
					<Boundary name={activeView.title}>
						{activeView.render({ paneId, address, params: {}, compact: true })}
					</Boundary>
				) : (
					<div className="flex h-full items-center justify-center p-4 text-[12px] text-[var(--cw-ink-muted)]">
						No view selected
					</div>
				)}
			</div>
		</div>
	);
}
