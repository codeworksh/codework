import type { LayoutNode, Tab } from "@codeworksh/contract";
import { cn } from "@codeworksh/ui";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Fragment, type PointerEvent, useMemo, useRef } from "react";

import { useResizeDrag } from "../hooks/resize";
import { threadRef } from "../widgets/session/address";
import { projectsAtom } from "../widgets/session/projects";
import { sessionPromptsAtom } from "./interact";
import { PaneView } from "./pane";
import {
	activeTabIdAtom,
	countPanes,
	dirtyTabsAtom,
	listPanes,
	LRU_MOUNT_CAP,
	recentTabIdsAtom,
	type ShellController,
	tabsListAtom,
} from "./store";

export function Stage({ controller }: { readonly controller: ShellController }) {
	const tabs = useAtomValue(tabsListAtom);
	const activeTabId = useAtomValue(activeTabIdAtom);
	const recentIds = useAtomValue(recentTabIdsAtom);
	const dirtyTabs = useAtomValue(dirtyTabsAtom);
	const sessionPrompts = useAtomValue(sessionPromptsAtom);
	const projectsResult = useAtomValue(projectsAtom);

	// Build set of currently running session IDs so tabs hosting active runs are exempt from LRU eviction.
	const runningSessions = useMemo(() => {
		const running = new Set<string>();
		if (AsyncResult.isSuccess(projectsResult)) {
			for (const project of projectsResult.value) {
				for (const session of project.sessions) {
					if (session.runState !== "idle") running.add(session.id);
				}
			}
		}
		return running;
	}, [projectsResult]);

	// Compute mounted tab set: active tab + top LRU_MOUNT_CAP recent tabs + exempt tabs.
	const mountedIds = useMemo(() => {
		const mounted = new Set<string>();
		const resolvedActive = activeTabId ?? tabs[0]?.id;
		if (resolvedActive !== undefined) mounted.add(resolvedActive);
		for (const id of recentIds) {
			if (mounted.size >= LRU_MOUNT_CAP + 1) break;
			if (tabs.some((t) => t.id === id)) mounted.add(id);
		}
		for (const tab of tabs) {
			if (dirtyTabs.has(tab.id)) {
				mounted.add(tab.id);
				continue;
			}
			for (const pane of listPanes(tab.layout)) {
				const ref = threadRef(pane.address);
				if (ref !== undefined && (runningSessions.has(ref.sessionId) || sessionPrompts.has(ref.sessionId))) {
					mounted.add(tab.id);
					break;
				}
			}
		}
		return mounted;
	}, [tabs, activeTabId, recentIds, dirtyTabs, runningSessions, sessionPrompts]);

	const active = activeTabId ?? tabs[0]?.id;

	return (
		<main data-slot="stage" className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
			{tabs.map((tab) => {
				if (!mountedIds.has(tab.id)) return null;
				const isActive = tab.id === active;
				const paneCount = countPanes(tab.layout);
				return (
					<div
						key={tab.id}
						data-slot="mp-tab-stage"
						data-tab-id={tab.id}
						hidden={!isActive}
						inert={!isActive || undefined}
						data-agent-hidden={!isActive ? "true" : undefined}
						className={cn("flex min-h-0 min-w-0 flex-1 overflow-hidden", !isActive && "paused-animations")}
					>
						<SplitTree
							tab={tab}
							node={tab.layout}
							path={[]}
							paneCount={paneCount}
							isActiveTab={isActive}
							controller={controller}
						/>
					</div>
				);
			})}
		</main>
	);
}

function SplitTree({
	tab,
	node,
	path,
	paneCount,
	isActiveTab,
	controller,
}: {
	readonly tab: Tab;
	readonly node: LayoutNode;
	readonly path: ReadonlyArray<number>;
	readonly paneCount: number;
	readonly isActiveTab: boolean;
	readonly controller: ShellController;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const startResize = useResizeDrag();

	if (node._tag === "pane") {
		const hiddenByZoom = tab.zoomed !== undefined && tab.zoomed.paneId !== node.id;
		return (
			<PaneView
				tabId={tab.id}
				pane={node}
				paneCount={paneCount}
				isFocusedPane={tab.focused === node.id}
				isActiveTab={isActiveTab}
				zoomed={tab.zoomed}
				hiddenByZoom={hiddenByZoom}
				controller={controller}
			/>
		);
	}

	const isHorizontal = node.direction === "horizontal";

	// Check if zoom targets a pane inside one specific child branch so hidden sibling branches collapse cleanly.
	const containsPane = (branch: LayoutNode, paneId: string): boolean => {
		if (branch._tag === "pane") return branch.id === paneId;
		return branch.children.some((c) => containsPane(c, paneId));
	};

	const onHandleDown = (handleIdx: number, event: PointerEvent<HTMLDivElement>) => {
		const container = containerRef.current;
		if (container === null) return;
		const rect = container.getBoundingClientRect();
		const totalPx = isHorizontal ? rect.width : rect.height;
		if (totalPx <= 0) return;

		const startRatios = [...node.ratios];
		const pairTotal = (startRatios[handleIdx] ?? 0.5) + (startRatios[handleIdx + 1] ?? 0.5);
		const minRatio = Math.min(0.15, pairTotal / 3);
		let latest = [...startRatios];

		startResize(event, {
			startX: event.clientX,
			startY: event.clientY,
			onResizingChange: (active) => controller.setResizing(active),
			onFrame: (dx, dy) => {
				const delta = (isHorizontal ? dx : dy) / totalPx;
				const nextA = Math.max(minRatio, Math.min(pairTotal - minRatio, (startRatios[handleIdx] ?? 0.5) + delta));
				const nextB = pairTotal - nextA;
				latest = [...startRatios];
				latest[handleIdx] = nextA;
				latest[handleIdx + 1] = nextB;
				for (let i = 0; i < latest.length; i++) {
					container.style.setProperty(`--split-r-${i}`, String(latest[i]));
				}
			},
			onCommit: () => {
				controller.resizeSplit(tab.id, path, latest);
			},
		});
	};

	const onHandleDoubleClick = () => {
		const equal = node.children.map(() => 1 / node.children.length);
		controller.resizeSplit(tab.id, path, equal);
	};

	return (
		<div
			ref={containerRef}
			style={Object.fromEntries(node.ratios.map((r, i) => [`--split-r-${i}`, String(r)]))}
			className={cn("flex min-h-0 min-w-0 flex-1 overflow-hidden", isHorizontal ? "flex-row" : "flex-col")}
		>
			{node.children.map((child, idx) => {
				const childHidden = tab.zoomed !== undefined && !containsPane(child, tab.zoomed.paneId);
				return (
					<Fragment key={child._tag === "pane" ? child.id : `split-${path.join("-")}-${idx}`}>
						{idx > 0 && !childHidden && tab.zoomed === undefined && (
							<div
								data-slot="resizable-handle"
								className="hover:bg-ink/25"
								role="separator"
								aria-orientation={isHorizontal ? "vertical" : "horizontal"}
								aria-label="Resize split panes"
								title="Drag to resize · Double-click to reset"
								onPointerDown={(event) => onHandleDown(idx - 1, event)}
								onDoubleClick={onHandleDoubleClick}
							/>
						)}
						<div
							hidden={childHidden}
							style={childHidden ? undefined : { flex: `var(--split-r-${idx}, ${node.ratios[idx] ?? 1}) 1 0%` }}
							className="flex min-h-0 min-w-0 overflow-hidden"
						>
							<SplitTree
								tab={tab}
								node={child}
								path={[...path, idx]}
								paneCount={paneCount}
								isActiveTab={isActiveTab}
								controller={controller}
							/>
						</div>
					</Fragment>
				);
			})}
		</div>
	);
}
