import type { Tab } from "@codeworksh/contract";
import {
	Menu,
	MenuContent,
	MenuItem,
	MenuSeparator,
	MenuShortcut,
	MenuSub,
	MenuSubContent,
	MenuSubTrigger,
} from "@codeworksh/ui";
import type { Interact, MenuAction } from "@codeworksh/widget/view";
import { useAtom } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef } from "react";

import { captureFocusTarget, restoreFocusTarget, useModalPresence } from "../lib/focus";
import { imperativeMenuAtom } from "./interact";
import { formatShortcut } from "./shortcuts";
import { countPanes, findPane, listPanes, type ShellController } from "./store";

function renderMenuActions(items: ReadonlyArray<MenuAction>, close: () => void) {
	return items.map((item, idx) => {
		if (item.type === "separator") {
			return <MenuSeparator key={`sep-${idx}`} />;
		}
		if (item.children !== undefined && item.children.length > 0) {
			return (
				<MenuSub key={item.id}>
					<MenuSubTrigger disabled={item.disabled ?? false}>{item.label}</MenuSubTrigger>
					<MenuSubContent>{renderMenuActions(item.children, close)}</MenuSubContent>
				</MenuSub>
			);
		}
		return (
			<MenuItem
				key={item.id}
				value={item.id}
				label={item.label}
				disabled={item.disabled ?? false}
				destructive={item.destructive ?? false}
				onSelect={() => {
					close();
					item.run?.();
				}}
			>
				<span className="truncate">{item.label}</span>
				{item.shortcut !== undefined && <MenuShortcut>{formatShortcut(item.shortcut)}</MenuShortcut>}
			</MenuItem>
		);
	});
}

/** Floating Top Layer host for imperative `{ x, y }` context menus (`interact.menu`). */
export function ImperativeMenuHost() {
	const [request, setRequest] = useAtom(imperativeMenuAtom);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const wasOpenRef = useRef(false);

	useModalPresence(request !== null);

	useLayoutEffect(() => {
		const isOpen = request !== null;
		if (isOpen && !wasOpenRef.current) {
			previousFocusRef.current = captureFocusTarget();
		} else if (!isOpen && wasOpenRef.current) {
			const target = previousFocusRef.current;
			previousFocusRef.current = null;
			requestAnimationFrame(() => {
				restoreFocusTarget(target);
			});
		}
		wasOpenRef.current = isOpen;
	}, [request]);

	useEffect(() => {
		if (request === null) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setRequest(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [request, setRequest]);

	if (request === null) return null;

	const close = () => setRequest(null);

	return (
		<Menu
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<MenuContent anchor={request.point} side="bottom" align="start" sideOffset={2} collisionPadding={8}>
				{renderMenuActions(request.items, close)}
			</MenuContent>
		</Menu>
	);
}

/** Builds the Chrome-style MP Tab right-click menu. */
export function buildTabMenu({
	tab,
	tabs,
	hasClosed,
	controller,
	interact,
	defaultTitle,
}: {
	readonly tab: Tab;
	readonly tabs: ReadonlyArray<Tab>;
	readonly hasClosed: boolean;
	readonly controller: ShellController;
	readonly interact: Interact;
	readonly defaultTitle: string;
}): ReadonlyArray<MenuAction> {
	const paneCount = countPanes(tab.layout);
	const hasOtherUnpinned = tabs.some((t) => t.id !== tab.id && !t.pinned);
	const idx = tabs.findIndex((t) => t.id === tab.id);
	const hasRightUnpinned = idx !== -1 && tabs.slice(idx + 1).some((t) => !t.pinned);
	const focusedPane = findPane(tab.layout, tab.focused) ?? listPanes(tab.layout)[0];
	const split = (direction: "horizontal" | "vertical") => {
		if (focusedPane === undefined) {
			controller.splitPane(tab.id, tab.focused, direction);
			return;
		}
		controller.openAddress(focusedPane.address, {
			where: direction === "horizontal" ? "split-right" : "split-down",
			focus: true,
		});
	};

	return [
		{
			id: "rename",
			label: "Rename Tab…",
			run: () => {
				void interact
					.input({
						title: "Rename Tab",
						placeholder: defaultTitle,
						value: tab.label ?? "",
						confirm: "Save Name",
						restoreDefault: { label: "Restore Default Title", value: "" },
					})
					.then((res) => {
						if (res.ok) controller.renameTab(tab.id, res.value || undefined);
					});
			},
		},
		...(tab.label !== undefined
			? [
					{
						id: "reset-name",
						label: "Reset Tab Name",
						run: () => controller.renameTab(tab.id, undefined),
					} satisfies MenuAction,
				]
			: []),
		{
			id: "pin",
			label: tab.pinned ? "Unpin Tab" : "Pin Tab",
			run: () => controller.pinTab(tab.id, !tab.pinned),
		},
		{
			id: "duplicate",
			label: "Duplicate Tab",
			shortcut: "mod+d",
			run: () => controller.duplicateTab(tab.id),
		},
		{ type: "separator" },
		{
			id: "split",
			label: "Split View",
			children: [
				{
					id: "split-right",
					label: "Split Right",
					shortcut: "mod+\\",
					run: () => split("horizontal"),
				},
				{
					id: "split-down",
					label: "Split Down",
					shortcut: "mod+shift+\\",
					run: () => split("vertical"),
				},
			],
		},
		{
			id: "pop-all",
			label: "Pop Panes to Tabs",
			disabled: paneCount <= 1,
			run: () => controller.popAllPanesToTabs(tab.id),
		},
		{ type: "separator" },
		{
			id: "close",
			label: "Close Tab",
			shortcut: "mod+w",
			run: () => controller.closeTab(tab.id),
		},
		{
			id: "close-others",
			label: "Close Others",
			disabled: !hasOtherUnpinned,
			run: () => controller.closeOthers(tab.id),
		},
		{
			id: "close-right",
			label: "Close to the Right",
			disabled: !hasRightUnpinned,
			run: () => controller.closeRight(tab.id),
		},
		{
			id: "reopen",
			label: "Reopen Closed Tab",
			shortcut: "mod+shift+t",
			disabled: !hasClosed,
			run: () => controller.reopenClosedTab(),
		},
	];
}

/** Builds the LP session row hover `⋯` / right-click context menu. */
export function buildSessionMenu({
	address,
	controller,
}: {
	readonly address: string;
	readonly controller: ShellController;
}): ReadonlyArray<MenuAction> {
	return [
		{
			id: "open-tab",
			label: "Open in New Tab",
			run: () => controller.openAddress(address, { where: "tab", focus: true }),
		},
		{
			id: "split",
			label: "Split",
			children: [
				{
					id: "split-right",
					label: "Split Right",
					run: () => controller.openAddress(address, { where: "split-right", focus: true }),
				},
				{
					id: "split-down",
					label: "Split Down",
					run: () => controller.openAddress(address, { where: "split-down", focus: true }),
				},
			],
		},
	];
}

/** Builds the RP/BP extras tab right-click menu. */
export function buildExtrasMenu({
	tabId,
	paneId,
	side,
	dockPaneIdx,
	viewId,
	canSplit,
	isMaximized,
	isZoomed,
	controller,
}: {
	readonly tabId: string;
	readonly paneId: string;
	readonly side: "rp" | "bp";
	readonly dockPaneIdx: number;
	readonly viewId: string;
	readonly canSplit: boolean;
	readonly isMaximized: boolean;
	readonly isZoomed: boolean;
	readonly controller: ShellController;
}): ReadonlyArray<MenuAction> {
	const other: "rp" | "bp" = side === "rp" ? "bp" : "rp";
	return [
		{
			id: "move",
			label: other === "bp" ? "Move to Bottom Panel" : "Move to Right Panel",
			run: () => controller.moveExtraTab(tabId, paneId, side, other, viewId),
		},
		{
			id: "split",
			label: "Split Dock",
			disabled: !canSplit,
			run: () => controller.splitDock(tabId, paneId, side, viewId),
		},
		{ type: "separator" },
		{
			id: "maximize",
			label: isMaximized ? "Restore Panel" : "Maximize in Pane",
			run: () => controller.toggleMaximize(tabId, paneId, side),
		},
		{
			id: "zoom",
			label: isZoomed ? "Unzoom Tab" : "Full-Tab Zoom",
			shortcut: "mod+shift+enter",
			run: () => controller.toggleZoom(tabId, paneId, side),
		},
		{ type: "separator" },
		{
			id: "close",
			label: "Close",
			run: () => controller.closeDockTab(tabId, paneId, side, dockPaneIdx, viewId),
		},
	];
}
