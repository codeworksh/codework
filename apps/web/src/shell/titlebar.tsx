import type { Tab } from "@codeworksh/contract";
import { cn, Tooltip, TooltipContent, TooltipTrigger } from "@codeworksh/ui";
import { isMac, Slot, useInteract, useRegistry } from "@codeworksh/widget/view";
import { useAtomValue } from "@effect/atom-react";
import {
	CaretLeftIcon,
	CaretRightIcon,
	PlusIcon,
	PushPinIcon,
	SidebarIcon,
	SidebarSimpleIcon,
	SquareSplitHorizontalIcon,
	XIcon,
} from "@phosphor-icons/react";
import { type DragEvent, useState } from "react";

import { handleTablistKeyDown } from "../lib/focus";
import { buildTabMenu } from "./menus";
import {
	activeTabIdAtom,
	canGoBackAtom,
	canGoForwardAtom,
	closedTabsAtom,
	findPane,
	highestStatus,
	listPanes,
	lpOpenedAtom,
	NEWTAB_ADDRESS,
	paneMetaAtom,
	type ScopedStatus,
	type ShellController,
	statusStoreAtom,
	tabsListAtom,
	unreadSessionsAtom,
	workspaceViewAtom,
} from "./store";

const isMacDesktop = typeof window !== "undefined" && window.desktopBridge?.platform === "darwin";

function splitDisplayTitle(raw: string): { readonly prefix?: string; readonly title: string } {
	const idx = raw.indexOf(" / ");
	if (idx === -1) return { title: raw };
	return { prefix: raw.slice(0, idx), title: raw.slice(idx + 3) };
}

function StatusDot({ state }: { readonly state: ScopedStatus["state"] }) {
	switch (state) {
		case "blocked":
			return <span aria-label="Needs attention" className="size-1.5 shrink-0 rounded-full bg-[var(--cw-warning)]" />;
		case "error":
			return <span aria-label="Error" className="size-1.5 shrink-0 rounded-full bg-[var(--cw-danger)]" />;
		case "working":
			return (
				<span aria-label="Running" className="size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--cw-brand)]" />
			);
		case "done":
			return (
				<span aria-label="Unread completion" className="size-1.5 shrink-0 rounded-full bg-[var(--cw-success)]" />
			);
		default:
			return null;
	}
}

/** Isolated nav buttons so history index updates never re-render the tab strip. */
function NavButtons({ controller }: { readonly controller: ShellController }) {
	const canGoBack = useAtomValue(canGoBackAtom);
	const canGoForward = useAtomValue(canGoForwardAtom);
	return (
		<div className="flex items-center gap-0.5">
			<Tooltip>
				<TooltipTrigger
					aria-label="Back"
					disabled={!canGoBack}
					onClick={() => controller.navBack()}
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:pointer-events-none disabled:opacity-35"
				>
					<CaretLeftIcon size={14} aria-hidden />
				</TooltipTrigger>
				<TooltipContent>Back ({isMac ? "⌘[" : "Alt+←"})</TooltipContent>
			</Tooltip>
			<Tooltip>
				<TooltipTrigger
					aria-label="Forward"
					disabled={!canGoForward}
					onClick={() => controller.navForward()}
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:pointer-events-none disabled:opacity-35"
				>
					<CaretRightIcon size={14} aria-hidden />
				</TooltipTrigger>
				<TooltipContent>Forward ({isMac ? "⌘]" : "Alt+→"})</TooltipContent>
			</Tooltip>
		</div>
	);
}

export function Titlebar({ controller }: { readonly controller: ShellController }) {
	const tabs = useAtomValue(tabsListAtom);
	const activeTabId = useAtomValue(activeTabIdAtom);
	const lpOpened = useAtomValue(lpOpenedAtom);
	const closedTabs = useAtomValue(closedTabsAtom);
	const paneMeta = useAtomValue(paneMetaAtom);
	const statusStore = useAtomValue(statusStoreAtom);
	const unreadSessions = useAtomValue(unreadSessionsAtom);
	const workspaceView = useAtomValue(workspaceViewAtom);
	const registry = useRegistry();
	const interact = useInteract();
	const [draggedId, setDraggedId] = useState<string | null>(null);
	const [dragOver, setDragOver] = useState<{ readonly id: string; readonly after: boolean } | null>(null);

	const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
	const activePane = activeTab !== undefined ? findPane(activeTab.layout, activeTab.focused) : undefined;
	const activeView = activePane !== undefined ? registry.resolveView(activePane.address, "mp") : undefined;
	const activeExtras = registry.extrasForContext(activeView?.context ?? "none");
	const hasExtras = workspaceView === null && activeExtras.length > 0;

	const resolveTabStatus = (tab: Tab): ScopedStatus | undefined => {
		const collected: Array<ScopedStatus> = [];
		for (const pane of listPanes(tab.layout)) {
			const paneRecords = statusStore.get(`pane:${pane.id}`);
			if (paneRecords !== undefined) collected.push(...paneRecords);
			const match = /^codework:\/\/session\/([^/?#]+)/.exec(pane.address);
			if (match !== null) {
				const sid = match[1]!;
				const sessionRecords = statusStore.get(`session:${sid}`);
				if (sessionRecords !== undefined) collected.push(...sessionRecords);
				if (unreadSessions.has(sid) && tab.id !== activeTabId) {
					collected.push({ id: "unread", state: "done", updatedAt: 0 });
				}
			}
		}
		return highestStatus(collected);
	};

	const canDropOn = (sourceId: string | null, targetId: string): boolean => {
		if (sourceId === null || sourceId === targetId) return false;
		const source = tabs.find((t) => t.id === sourceId);
		const target = tabs.find((t) => t.id === targetId);
		return source !== undefined && target !== undefined && source.pinned === target.pinned;
	};

	const handleDrop = (targetId: string, after: boolean, fallbackSourceId?: string) => {
		const sourceId = draggedId ?? (fallbackSourceId || null);
		if (!canDropOn(sourceId, targetId) || sourceId === null) {
			setDraggedId(null);
			setDragOver(null);
			return;
		}
		const ids = tabs.map((t) => t.id).filter((id) => id !== sourceId);
		const targetIdx = ids.indexOf(targetId);
		if (targetIdx !== -1) {
			ids.splice(after ? targetIdx + 1 : targetIdx, 0, sourceId);
			controller.reorderTabs(ids);
		}
		setDraggedId(null);
		setDragOver(null);
	};

	const lpRailStyle = lpOpened ? { width: "var(--cw-lp-width)" } : undefined;

	return (
		<header
			data-slot="titlebar"
			style={{ height: "var(--cw-titlebar-height)" }}
			className="flex w-full shrink-0 items-center border-b border-edge bg-[var(--cw-desktop)] pr-[var(--cw-space-2)] select-none [-webkit-app-region:drag]"
		>
			{/* Left clearance for macOS traffic lights (88px) + Linear-style LP toggle (left) & Back/Forward (right) */}
			<div
				data-slot="lp-rail"
				style={lpRailStyle}
				className={cn(
					"flex h-full shrink-0 items-center justify-between gap-[var(--cw-space-2)] border-r border-edge pr-[var(--cw-space-2)]",
					isMacDesktop ? "pl-[88px]" : "pl-[var(--cw-space-3)]",
				)}
			>
				<Tooltip>
					<TooltipTrigger
						aria-label={lpOpened ? "Hide sidebar" : "Show sidebar"}
						onClick={() => controller.toggleLp()}
						className={cn(
							"inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag]",
							"hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]",
							lpOpened && "text-[var(--cw-ink-secondary)]",
						)}
					>
						<SidebarSimpleIcon size={15} aria-hidden />
					</TooltipTrigger>
					<TooltipContent>
						{lpOpened ? "Hide Sidebar" : "Show Sidebar"} ({isMac ? "⌘B" : "Ctrl+B"})
					</TooltipContent>
				</Tooltip>
				<NavButtons controller={controller} />
			</div>

			{/* Chrome-style MP Tabs */}
			<div
				role="tablist"
				aria-label="Workspace tabs"
				className="flex h-full min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
			>
				{tabs.map((tab) => {
					const isActive = workspaceView === null && tab.id === activeTabId;
					const focusedPane = findPane(tab.layout, tab.focused) ?? listPanes(tab.layout)[0];
					const liveMeta = focusedPane !== undefined ? paneMeta.get(focusedPane.id) : undefined;
					const defaultTitle =
						liveMeta?.title ??
						(focusedPane?.address.startsWith(NEWTAB_ADDRESS) ? "New Session" : focusedPane?.title) ??
						"New Session";
					const displayRaw = tab.label ?? defaultTitle;
					const { prefix, title } = tab.label !== undefined ? { title: tab.label } : splitDisplayTitle(displayRaw);
					const status = resolveTabStatus(tab);
					const splitCount = listPanes(tab.layout).length;

					const onDragStart = (event: DragEvent) => {
						setDraggedId(tab.id);
						event.dataTransfer.effectAllowed = "move";
						event.dataTransfer.setData("text/plain", tab.id);
					};

					const dropIndicator = dragOver?.id === tab.id ? (dragOver.after ? "after" : "before") : undefined;

					return (
						<div
							key={tab.id}
							role="tab"
							tabIndex={isActive ? 0 : -1}
							aria-selected={isActive}
							data-active={isActive ? "true" : undefined}
							data-pinned={tab.pinned ? "true" : undefined}
							data-tab-id={tab.id}
							draggable
							onDragStart={onDragStart}
							onDragOver={(event) => {
								if (!canDropOn(draggedId, tab.id)) return;
								event.preventDefault();
								const rect = event.currentTarget.getBoundingClientRect();
								const after = event.clientX > rect.left + rect.width / 2;
								if (dragOver?.id !== tab.id || dragOver.after !== after) {
									setDragOver({ id: tab.id, after });
								}
							}}
							onDragLeave={() => {
								if (dragOver?.id === tab.id) setDragOver(null);
							}}
							onDrop={(event) => {
								event.preventDefault();
								const rect = event.currentTarget.getBoundingClientRect();
								handleDrop(
									tab.id,
									event.clientX > rect.left + rect.width / 2,
									event.dataTransfer.getData("text/plain"),
								);
							}}
							onDragEnd={() => {
								setDraggedId(null);
								setDragOver(null);
							}}
							onClick={() => controller.focusTab(tab.id)}
							onAuxClick={(event) => {
								if (event.button === 1 && !tab.pinned) {
									event.preventDefault();
									controller.closeTab(tab.id);
								}
							}}
							onContextMenu={(event) => {
								event.preventDefault();
								interact.menu(
									buildTabMenu({
										tab,
										tabs,
										hasClosed: closedTabs.length > 0,
										controller,
										interact,
										defaultTitle,
									}),
									{ x: event.clientX, y: event.clientY },
								);
							}}
							onKeyDown={(event) => {
								if (event.key === "Enter" || event.key === " ") {
									event.preventDefault();
									controller.focusTab(tab.id);
									return;
								}
								handleTablistKeyDown(event);
							}}
							title={displayRaw}
							className={cn(
								"cw-mp-tab group relative flex h-full shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-[12px] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag]",
								"hover:bg-[var(--cw-selection)] hover:text-[var(--cw-ink-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]",
								tab.pinned ? "max-w-[148px] min-w-[36px] px-2" : "max-w-[260px] min-w-[116px]",
								dropIndicator === "before" && "shadow-[inset_2px_0_0_var(--cw-brand)]",
								dropIndicator === "after" && "shadow-[inset_-2px_0_0_var(--cw-brand)]",
							)}
						>
							{tab.pinned && (
								<PushPinIcon size={11} className="shrink-0 text-[var(--cw-ink-muted)]" aria-hidden />
							)}
							{status !== undefined && <StatusDot state={status.state} />}
							<span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap">
								{prefix !== undefined && !tab.pinned && (
									<>
										<span className="max-w-[96px] shrink-0 truncate text-[var(--cw-ink-muted)]">
											{prefix}
										</span>
										<span className="shrink-0 opacity-40">/</span>
									</>
								)}
								<span className="truncate font-medium">{title}</span>
							</span>
							{splitCount > 1 && (
								<span className="shrink-0 rounded-[var(--cw-radius-xs)] bg-[var(--cw-selection)] px-1 text-[10px] tabular-nums text-[var(--cw-ink-muted)]">
									{splitCount}
								</span>
							)}
							{!tab.pinned && (
								<button
									type="button"
									aria-label={`Close ${displayRaw}`}
									onClick={(event) => {
										event.stopPropagation();
										controller.closeTab(tab.id);
									}}
									className={cn(
										"ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] opacity-0 outline-none",
										"group-hover:opacity-75 hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] hover:opacity-100!",
										isActive && "opacity-70",
									)}
								>
									<XIcon size={11} aria-hidden />
								</button>
							)}
						</div>
					);
				})}

				{/* New Session `+` button */}
				<Tooltip>
					<TooltipTrigger
						aria-label="New session"
						onClick={() => controller.newTab()}
						className="ml-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]"
					>
						<PlusIcon size={14} aria-hidden />
					</TooltipTrigger>
					<TooltipContent>New Session ({isMac ? "⌘T" : "Ctrl+T"})</TooltipContent>
				</Tooltip>
			</div>

			{/* Non-shrinking window drag gutter after `+` (spec §2) */}
			<div aria-hidden className="h-full min-w-10 flex-1 [-webkit-app-region:drag]" />

			{/* Right-aligned titlebar actions + RP/BP dock toggles */}
			<div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
				<Slot name="titlebar.actions" props={{}} />
				{hasExtras && activeTab !== undefined && activePane !== undefined && (
					<>
						<Tooltip>
							<TooltipTrigger
								aria-label="Toggle right panel"
								aria-pressed={activePane.rp.opened}
								onClick={() => controller.toggleDock(activeTab.id, activePane.id, "rp")}
								className={cn(
									"inline-flex size-7 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]",
									activePane.rp.opened && "bg-[var(--cw-selection)] text-[var(--cw-ink)]",
								)}
							>
								<SidebarIcon size={15} className="rotate-180" aria-hidden />
							</TooltipTrigger>
							<TooltipContent>Toggle Right Panel ({isMac ? "⌥⌘B" : "Alt+Ctrl+B"})</TooltipContent>
						</Tooltip>
						<Tooltip>
							<TooltipTrigger
								aria-label="Toggle bottom panel"
								aria-pressed={activePane.bp.opened}
								onClick={() => controller.toggleDock(activeTab.id, activePane.id, "bp")}
								className={cn(
									"inline-flex size-7 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]",
									activePane.bp.opened && "bg-[var(--cw-selection)] text-[var(--cw-ink)]",
								)}
							>
								<SquareSplitHorizontalIcon size={15} className="rotate-90" aria-hidden />
							</TooltipTrigger>
							<TooltipContent>Toggle Bottom Panel ({isMac ? "⌘J" : "Ctrl+J"})</TooltipContent>
						</Tooltip>
					</>
				)}
			</div>
		</header>
	);
}
