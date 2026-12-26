import type { TerminalID } from "@codeworksh/contract";
import { getUiAgent } from "@codeworksh/ui";
import {
	Boundary,
	createRegistry,
	HostContext,
	InteractContext,
	type OpenOptions,
	type Region,
	RegistryContext,
	ShellContext,
} from "@codeworksh/widget/view";
import { RegistryContext as AtomRegistryContext, useAtomValue } from "@effect/atom-react";
import {
	Copy,
	Diff,
	Expand,
	ExternalLink,
	FolderTree,
	GitFork,
	History,
	Maximize2,
	PanelBottom,
	PanelLeft,
	PanelRight,
	Pencil,
	Pin,
	PinOff,
	SquarePen,
	SquareSplitHorizontal,
	SquareSplitVertical,
	Terminal,
	X,
} from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { makeHost } from "../kernel/host";
import { serversAtom } from "../kernel/servers";
import { captureFocusTarget, cycleWorkspaceRegion, isModalOrMenuOpen, restoreFocusTarget } from "../lib/focus";
import { SetupGate } from "../setup-gate";
import { colorSchemeAtom, DEFAULT_SKIN, skinAtom } from "../theme";
import { registerBuiltins } from "../widgets";
import { filesFocusSearchAtom } from "../widgets/files/data";
import { terminalFocusAtom, terminalSyncAtom } from "../widgets/terminal/data";
import { projectsAtom } from "../widgets/session/projects";
import { createInteract } from "./interact";
import { ImperativeMenuHost } from "./menus";
import { NewTabView } from "./newtab";
import { Palette, paletteAtom } from "./palette";
import { isEditableTarget, ShortcutDispatcher } from "./shortcuts";
import { ShellSidebar } from "./sidebar";
import { Stage } from "./stage";
import {
	activeRegionAtom,
	activeTabIdAtom,
	createShellController,
	findPane,
	NEWTAB_ADDRESS,
	prefsAtom,
	settingsAddressAtom,
	settingsOpenAtom,
	type ShellController,
	shellReadyAtom,
	tabsListAtom,
	workspaceViewAtom,
} from "./store";
import { Titlebar } from "./titlebar";
import { UiMcpBridge } from "./uimcp";

// Initialize the @ui-sdk agent bridge once before components mount so all controls register.
if (typeof window !== "undefined") {
	getUiAgent();
}

let activeShellController: ShellController | null = null;
let pendingOpen: {
	readonly address: string;
	readonly options?: OpenOptions & { readonly smart?: boolean };
} | null = null;

/** Opens a canonical `codework://...` URI in the running desktop shell from anywhere in the renderer. */
export function openInShell(address: string, options?: OpenOptions & { readonly smart?: boolean }): void {
	if (activeShellController !== null) {
		activeShellController.openAddress(address, options);
	} else {
		pendingOpen = options === undefined ? { address } : { address, options };
	}
}

/** Headless subscriber syncing colorSchemeAtom & skinAtom changes into persisted shell prefs without re-rendering Shell. */
function ThemeSync({ controller }: { readonly controller: ShellController }) {
	const atomRegistry = useContext(AtomRegistryContext);
	const ready = useAtomValue(shellReadyAtom);
	const theme = useAtomValue(colorSchemeAtom);
	const skin = useAtomValue(skinAtom);

	useEffect(() => {
		if (!ready) return;
		const current = atomRegistry.get(prefsAtom);
		if (current.theme !== theme || (current.skin ?? DEFAULT_SKIN) !== skin) {
			controller.updatePrefs({ theme, skin });
		}
	}, [ready, theme, skin, atomRegistry, controller]);

	return null;
}

/** Headless subscriber deriving unread completion dots when a background session finishes a run. */
function UnreadTracker({ controller }: { readonly controller: ShellController }) {
	const atomRegistry = useContext(AtomRegistryContext);
	const projectsResult = useAtomValue(projectsAtom);
	const prevRunState = useRef(new Map<string, string>());

	useEffect(() => {
		if (!AsyncResult.isSuccess(projectsResult)) return;
		const activeTab = atomRegistry.get(tabsListAtom).find((t) => t.id === atomRegistry.get(activeTabIdAtom));
		const focusedAddr = activeTab !== undefined ? findPane(activeTab.layout, activeTab.focused)?.address : undefined;

		for (const project of projectsResult.value) {
			for (const session of project.sessions) {
				const prev = prevRunState.current.get(session.id);
				prevRunState.current.set(session.id, session.runState);
				if (
					prev !== undefined &&
					prev !== "idle" &&
					session.runState === "idle" &&
					session.runOutcome === "succeeded"
				) {
					const isFocused = focusedAddr?.startsWith(`codework://session/${session.id}`) ?? false;
					if (!isFocused) controller.markSessionUnread(session.id);
				}
			}
		}
	}, [projectsResult, atomRegistry, controller]);

	return null;
}

const LazySettingsScreen = lazy(() => import("../settings/layout").then((m) => ({ default: m.SettingsScreen })));

/** Settings overlay leaf with focus capture before inerting shell and restore on close. */
function SettingsOverlay({ controller }: { readonly controller: ShellController }) {
	const settingsAddress = useAtomValue(settingsAddressAtom);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const wasOpenRef = useRef(false);

	useLayoutEffect(() => {
		const isOpen = settingsAddress !== null;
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
	}, [settingsAddress]);

	if (settingsAddress === null) return null;

	return (
		<Suspense fallback={null}>
			<LazySettingsScreen
				address={settingsAddress}
				onNavigate={(next) => controller.openAddress(next)}
				onBack={() => controller.navBack()}
				onForward={() => controller.navForward()}
				onClose={() => controller.closeSettings()}
			/>
		</Suspense>
	);
}

/**
 * Desktop UI v2 4-region shell (`Titlebar`, `LP`, `MP Stage`, per-pane `RP/BP Extras`).
 * Root subscribes ONLY to `shellReadyAtom`, `settingsOpenAtom`, and `workspaceViewAtom` so
 * streaming deltas, project syncs, and tab switches never trigger root-level re-renders.
 */
export function Shell() {
	const atomRegistry = useContext(AtomRegistryContext);
	const ready = useAtomValue(shellReadyAtom);
	const settingsOpen = useAtomValue(settingsOpenAtom);
	const workspaceView = useAtomValue(workspaceViewAtom);

	const { registry, controller, interact } = useMemo(() => {
		const reg = createRegistry();
		const ctrl = createShellController(reg, atomRegistry);
		const isReadOnly = (sessionId: string): boolean => {
			const projects = atomRegistry.get(projectsAtom);
			const servers = atomRegistry.get(serversAtom);
			if (!AsyncResult.isSuccess(projects) || !AsyncResult.isSuccess(servers)) return false;
			for (const p of projects.value) {
				if (p.sessions.some((s) => s.id === sessionId)) {
					const srv = servers.value.find((s) => s.id === p.machine.id);
					return srv?.kind === "remote" && srv.accessMode === "member";
				}
			}
			return false;
		};
		const inter = createInteract(atomRegistry, ctrl, isReadOnly);

		// Core shell view: unified Start New Session (`codework://newtab`)
		reg.register({
			id: "shell",
			views: [
				{
					id: "shell:newtab",
					target: "mp",
					context: "none",
					opens: ["codework://newtab"],
					priority: "builtin",
					title: "New Session",
					icon: SquarePen,
					render: (props) => <NewTabView {...props} controller={ctrl} />,
				},
			],
			commands: [
				{
					id: "tab.new",
					title: "New Session",
					group: "Tabs",
					icon: SquarePen,
					shortcut: "mod+t",
					risk: "ui",
					run: () => ctrl.newTab(NEWTAB_ADDRESS),
				},
				{
					id: "tab.close",
					title: "Close Active Tab or Pane",
					group: "Tabs",
					icon: X,
					shortcut: "mod+w",
					risk: "ui",
					run: () => ctrl.closeActive(),
				},
				{
					id: "tab.duplicate",
					title: "Duplicate Tab",
					group: "Tabs",
					icon: Copy,
					shortcut: "mod+d",
					risk: "ui",
					run: () => {
						const id = atomRegistry.get(activeTabIdAtom);
						if (id !== undefined) ctrl.duplicateTab(id);
					},
				},
				{
					id: "tab.reopen",
					title: "Reopen Closed Tab",
					group: "Tabs",
					icon: History,
					shortcut: "mod+shift+t",
					risk: "ui",
					run: () => ctrl.reopenClosedTab(),
				},
				{
					id: "pane.split-right",
					title: "Split Right",
					group: "Layout",
					icon: SquareSplitHorizontal,
					shortcut: "mod+\\",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.splitPane(tab.id, tab.focused, "horizontal");
					},
				},
				{
					id: "pane.split-down",
					title: "Split Down",
					group: "Layout",
					icon: SquareSplitVertical,
					shortcut: "mod+shift+\\",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.splitPane(tab.id, tab.focused, "vertical");
					},
				},
				{
					id: "shell.toggle-lp",
					title: "Toggle Sidebar",
					group: "Layout",
					icon: PanelLeft,
					shortcut: "mod+b",
					risk: "ui",
					run: () => ctrl.toggleLp(),
				},
				{
					id: "shell.toggle-rp",
					title: "Toggle Right Panel",
					group: "Layout",
					icon: PanelRight,
					shortcut: "alt+mod+b",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.toggleDock(tab.id, tab.focused, "rp");
					},
				},
				{
					id: "shell.toggle-bp",
					title: "Toggle Bottom Panel",
					group: "Layout",
					icon: PanelBottom,
					shortcut: "mod+j",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.toggleDock(tab.id, tab.focused, "bp");
					},
				},
				{
					id: "terminal.close-dock",
					title: "Close Terminal Panel",
					group: "Layout",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab === undefined) return;
						const pane = findPane(tab.layout, tab.focused);
						if (pane === undefined) return;
						for (const side of ["bp", "rp"] as const) {
							const dock = pane[side];
							for (let idx = 0; idx < dock.panes.length; idx++) {
								const match = dock.panes[idx]!.tabs.find(
									(k) => k === "terminal:main" || k.startsWith("terminal:main#"),
								);
								if (match !== undefined) {
									ctrl.closeDockTab(tab.id, tab.focused, side, idx, match);
									return;
								}
							}
						}
					},
				},
				{
					id: "pane.zoom",
					title: "Toggle Zoom / Maximize",
					group: "Layout",
					icon: Expand,
					shortcut: "mod+shift+enter",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab === undefined) return;
						const region = atomRegistry.get(activeRegionAtom);
						const target = region === "rp" ? "rp" : region === "bp" ? "bp" : "pane";
						ctrl.toggleZoom(tab.id, tab.focused, target);
					},
				},
				{
					id: "tab.pin",
					title: "Pin Active Tab",
					group: "Tabs",
					icon: Pin,
					risk: "ui",
					run: (args) => {
						const id = typeof args?.tabId === "string" ? args.tabId : atomRegistry.get(activeTabIdAtom);
						if (id !== undefined) ctrl.pinTab(id, true);
					},
				},
				{
					id: "tab.unpin",
					title: "Unpin Active Tab",
					group: "Tabs",
					icon: PinOff,
					risk: "ui",
					run: (args) => {
						const id = typeof args?.tabId === "string" ? args.tabId : atomRegistry.get(activeTabIdAtom);
						if (id !== undefined) ctrl.pinTab(id, false);
					},
				},
				{
					id: "tab.rename",
					title: "Rename Active Tab",
					group: "Tabs",
					icon: Pencil,
					risk: "ui",
					run: (args) => {
						const id = typeof args?.tabId === "string" ? args.tabId : atomRegistry.get(activeTabIdAtom);
						if (id === undefined) return;
						if (typeof args?.label === "string") {
							ctrl.renameTab(id, args.label);
							return;
						}
						if (args?.label === null) {
							ctrl.renameTab(id, undefined);
							return;
						}
						const tab = atomRegistry.get(tabsListAtom).find((t) => t.id === id);
						void inter
							.input({
								title: "Rename Tab",
								placeholder: "Tab name",
								value: tab?.label ?? "",
								confirm: "Save Name",
								restoreDefault: { label: "Restore Default Title", value: "" },
							})
							.then((res) => {
								if (res.ok) ctrl.renameTab(id, res.value.trim() === "" ? undefined : res.value);
							});
					},
				},
				{
					id: "pane.popout",
					title: "Pop Focused Pane to New Tab",
					group: "Layout",
					icon: ExternalLink,
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.popOutPane(tab.id, tab.focused);
					},
				},
				{
					id: "rp.maximize",
					title: "Maximize Right Panel in Pane",
					group: "Layout",
					icon: Maximize2,
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.toggleMaximize(tab.id, tab.focused, "rp");
					},
				},
				{
					id: "bp.maximize",
					title: "Maximize Bottom Panel in Pane",
					group: "Layout",
					icon: Maximize2,
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab !== undefined) ctrl.toggleMaximize(tab.id, tab.focused, "bp");
					},
				},
				{
					id: "changes.open",
					title: "Open Changes Panel",
					group: "Workspace",
					icon: Diff,
					risk: "ui",
					run: (args) => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab === undefined) return;
						const side = args?.side === "bottom" ? "bottom" : "right";
						ctrl.openExtraInPane(tab.id, tab.focused, "changes:main", side);
					},
				},
				{
					id: "files.open",
					title: "Open Files Panel",
					group: "Workspace",
					icon: FolderTree,
					risk: "ui",
					run: (args) => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab === undefined) return;
						const side = args?.side === "bottom" ? "bottom" : "right";
						ctrl.openExtraInPane(tab.id, tab.focused, "files:main", side);
					},
				},
				{
					id: "files.quick-open",
					title: "Quick Open File…",
					group: "Workspace",
					icon: FolderTree,
					shortcut: "mod+p",
					risk: "ui",
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						if (tab === undefined) return;
						ctrl.openExtraInPane(tab.id, tab.focused, "files:main", "right");
						atomRegistry.set(filesFocusSearchAtom, atomRegistry.get(filesFocusSearchAtom) + 1);
					},
				},
				{
					id: "terminal.open",
					title: "Open Terminal",
					group: "Workspace",
					icon: Terminal,
					shortcut: "ctrl+`",
					risk: "ui",
					run: (args) => {
						const tabs = atomRegistry.get(tabsListAtom);
						const requestedSessionId = typeof args?.sessionId === "string" ? args.sessionId : undefined;
						let targetTab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
						let targetPaneId = targetTab?.focused;
						if (requestedSessionId !== undefined) {
							const prefix = `codework://session/${requestedSessionId}`;
							const walk = (node: (typeof tabs)[number]["layout"]): string | undefined => {
								if (node._tag === "pane") {
									const base = node.address.split("?")[0] ?? node.address;
									return base === prefix || base.startsWith(`${prefix}/`) ? node.id : undefined;
								}
								for (const child of node.children) {
									const found = walk(child);
									if (found !== undefined) return found;
								}
								return undefined;
							};
							for (const candidate of tabs) {
								const foundPane = walk(candidate.layout);
								if (foundPane !== undefined) {
									targetTab = candidate;
									targetPaneId = foundPane;
									break;
								}
							}
						}
						if (targetTab === undefined || targetPaneId === undefined) return;
						const side = args?.side === "right" ? "right" : "bottom";
						const requestedTerminalId = typeof args?.terminalId === "string" ? args.terminalId : undefined;
						if (requestedTerminalId !== undefined) {
							const prev = atomRegistry.get(terminalSyncAtom);
							atomRegistry.set(terminalSyncAtom, {
								seq: prev.seq + 1,
								terminalId: requestedTerminalId as TerminalID,
							});
						}
						ctrl.openExtraInPane(targetTab.id, targetPaneId, "terminal:main", side);
						if (args?.focus !== false) {
							atomRegistry.set(terminalFocusAtom, atomRegistry.get(terminalFocusAtom) + 1);
						}
					},
				},
				{
					id: "settings.worktrees",
					title: "Open Worktree Settings",
					group: "Settings",
					icon: GitFork,
					risk: "ui",
					run: () => ctrl.openAddress("codework://settings/worktrees", { smart: true, focus: true }),
				},
			],
		});

		registerBuiltins(reg);

		return { registry: reg, controller: ctrl, interact: inter };
	}, [atomRegistry]);

	// Keep module-level reference in sync for out-of-tree callers (toasts, Electron menu, etc.).
	useEffect(() => {
		activeShellController = controller;
		return () => {
			if (activeShellController === controller) activeShellController = null;
		};
	}, [controller]);

	// Drain any queued openInShell request made before Shell finished booting (e.g. from /settings/machines/setup).
	useEffect(() => {
		if (!ready || pendingOpen === null) return;
		const next = pendingOpen;
		pendingOpen = null;
		controller.openAddress(next.address, next.options);
	}, [ready, controller]);

	// Boot shell state from app.db and flush debounced writes on pagehide/beforeunload.
	useEffect(() => {
		void controller.boot();
		const flush = () => controller.flushPending();
		window.addEventListener("pagehide", flush);
		window.addEventListener("beforeunload", flush);
		return () => {
			window.removeEventListener("pagehide", flush);
			window.removeEventListener("beforeunload", flush);
			flush();
		};
	}, [controller]);

	// Electron IPC listeners: Cmd+, opens Settings; Cmd+W closes active RP/BP tab or MP pane/tab (unless a modal owns input).
	useEffect(() => {
		const offSettings = window.desktopBridge?.onOpenSettings?.(() => {
			controller.openAddress("codework://settings/appearance", { smart: true, focus: true });
		});
		const offClose = window.desktopBridge?.onCloseActive?.(() => {
			if (isModalOrMenuOpen()) return;
			controller.closeActive();
		});
		return () => {
			offSettings?.();
			offClose?.();
		};
	}, [controller]);

	// Scoped LIFO Shortcut Dispatcher (spec §4 + Wave 2 keyboard muscle)
	useEffect(() => {
		const dispatcher = new ShortcutDispatcher();
		const cleanups: Array<() => void> = [
			dispatcher.register({
				id: "files.quick-open",
				combo: "mod+p",
				allowInEditable: true,
				when: { sessionActive: true },
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab === undefined) return;
					controller.openExtraInPane(tab.id, tab.focused, "files:main", "right");
					atomRegistry.set(filesFocusSearchAtom, atomRegistry.get(filesFocusSearchAtom) + 1);
				},
			}),
			dispatcher.register({
				id: "terminal.open",
				combo: "ctrl+`",
				allowInEditable: true,
				allowInTerminal: true,
				when: { sessionActive: true },
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab === undefined) return;
					controller.openExtraInPane(tab.id, tab.focused, "terminal:main", "bottom");
					atomRegistry.set(terminalFocusAtom, atomRegistry.get(terminalFocusAtom) + 1);
				},
			}),
			dispatcher.register({
				id: "palette.toggle",
				combo: "mod+k",
				allowInEditable: true,
				allowInTerminal: true,
				allowInModal: true,
				run: () => {
					const current = atomRegistry.get(paletteAtom);
					atomRegistry.set(paletteAtom, { open: !current.open, stack: [] });
				},
			}),
			dispatcher.register({
				id: "tab.new",
				combo: "mod+t",
				allowInEditable: true,
				allowInTerminal: true,
				run: () => controller.newTab(NEWTAB_ADDRESS),
			}),
			dispatcher.register({
				id: "tab.reopen",
				combo: "mod+shift+t",
				allowInEditable: true,
				run: () => controller.reopenClosedTab(),
			}),
			dispatcher.register({
				id: "tab.close",
				combo: "mod+w",
				allowInEditable: true,
				allowInTerminal: true,
				run: () => controller.closeActive(),
			}),
			dispatcher.register({
				id: "tab.duplicate",
				combo: "mod+d",
				run: () => {
					const id = atomRegistry.get(activeTabIdAtom);
					if (id !== undefined) controller.duplicateTab(id);
				},
			}),
			dispatcher.register({
				id: "tab.next",
				combo: "ctrl+tab",
				allowInEditable: true,
				run: () => controller.cycleTab(1),
			}),
			dispatcher.register({
				id: "tab.prev",
				combo: "ctrl+shift+tab",
				allowInEditable: true,
				run: () => controller.cycleTab(-1),
			}),
			dispatcher.register({
				id: "pane.split-right",
				combo: "mod+\\",
				allowInEditable: true,
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab !== undefined) controller.splitPane(tab.id, tab.focused, "horizontal");
				},
			}),
			dispatcher.register({
				id: "pane.split-down",
				combo: "mod+shift+\\",
				allowInEditable: true,
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab !== undefined) controller.splitPane(tab.id, tab.focused, "vertical");
				},
			}),
			dispatcher.register({
				id: "pane.focus-prev",
				combo: "alt+mod+arrowleft",
				allowInEditable: true,
				run: () => controller.cycleSplitPane(-1),
			}),
			dispatcher.register({
				id: "pane.focus-next",
				combo: "alt+mod+arrowright",
				allowInEditable: true,
				run: () => controller.cycleSplitPane(1),
			}),
			dispatcher.register({
				id: "shell.toggle-lp",
				combo: "mod+b",
				allowInEditable: true,
				run: () => controller.toggleLp(),
			}),
			dispatcher.register({
				id: "shell.toggle-rp",
				combo: "alt+mod+b",
				allowInEditable: true,
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab !== undefined) controller.toggleDock(tab.id, tab.focused, "rp");
				},
			}),
			dispatcher.register({
				id: "shell.toggle-bp",
				combo: "mod+j",
				allowInEditable: true,
				allowInTerminal: true,
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab !== undefined) controller.toggleDock(tab.id, tab.focused, "bp");
				},
			}),
			dispatcher.register({
				id: "pane.zoom",
				combo: "mod+shift+enter",
				allowInEditable: false,
				run: () => {
					const tabs = atomRegistry.get(tabsListAtom);
					const tab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
					if (tab === undefined) return;
					const region = atomRegistry.get(activeRegionAtom);
					const target = region === "rp" ? "rp" : region === "bp" ? "bp" : "pane";
					controller.toggleZoom(tab.id, tab.focused, target);
				},
			}),
			dispatcher.register({
				id: "nav.back",
				combo: "mod+[",
				altCombo: "alt+arrowleft",
				allowInEditable: true,
				run: () => controller.navBack(),
			}),
			dispatcher.register({
				id: "nav.forward",
				combo: "mod+]",
				altCombo: "alt+arrowright",
				allowInEditable: true,
				run: () => controller.navForward(),
			}),
			dispatcher.register({
				id: "settings.open",
				combo: "mod+,",
				allowInEditable: true,
				run: () => controller.openAddress("codework://settings/appearance", { smart: true, focus: true }),
			}),
			dispatcher.register({
				id: "region.next",
				combo: "f6",
				allowInEditable: true,
				run: () => {
					const next = cycleWorkspaceRegion(1);
					if (next === "lp" || next === "mp" || next === "rp" || next === "bp") {
						controller.setActiveRegion(next as Region);
					}
				},
			}),
			dispatcher.register({
				id: "region.prev",
				combo: "shift+f6",
				allowInEditable: true,
				run: () => {
					const next = cycleWorkspaceRegion(-1);
					if (next === "lp" || next === "mp" || next === "rp" || next === "bp") {
						controller.setActiveRegion(next as Region);
					}
				},
			}),
			dispatcher.register({
				id: "shell.escape",
				combo: "escape",
				allowInEditable: false,
				allowInModal: false,
				run: () => {
					if (atomRegistry.get(settingsOpenAtom)) {
						controller.closeSettings();
						return;
					}
					controller.unzoomActive();
				},
			}),
		];

		// Cmd+1..8 jump to tabs 1..8; Cmd+9 jumps to the last tab (Chrome convention).
		for (let n = 1; n <= 9; n++) {
			cleanups.push(
				dispatcher.register({
					id: `tab.jump.${n}`,
					combo: `mod+${n}`,
					allowInEditable: true,
					run: () => {
						const tabs = atomRegistry.get(tabsListAtom);
						if (tabs.length === 0) return;
						const target = n === 9 ? tabs.at(-1) : tabs[n - 1];
						if (target !== undefined) controller.focusTab(target.id);
					},
				}),
			);
		}

		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.key === "Escape" &&
				event.target instanceof Element &&
				event.target.closest("[data-escape-scope]") !== null
			) {
				return;
			}
			dispatcher.dispatch(
				event,
				() => {
					const tabs = atomRegistry.get(tabsListAtom);
					const activeTab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom));
					const focusedPane = activeTab !== undefined ? findPane(activeTab.layout, activeTab.focused) : undefined;
					const selection = typeof window !== "undefined" ? (window.getSelection()?.toString() ?? "") : "";
					return {
						region: atomRegistry.get(activeRegionAtom),
						editable: isEditableTarget(event.target),
						hasSelection: selection.length > 0,
						sessionActive: focusedPane?.address.startsWith("codework://session/") ?? false,
					};
				},
				atomRegistry.get(prefsAtom).shortcuts,
			);
		};

		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
			for (const off of cleanups) off();
		};
	}, [atomRegistry, controller]);

	const overlayHost = useMemo(
		() => makeHost({ registry: atomRegistry, package: "codework", instanceId: "workspace-view" }),
		[atomRegistry],
	);
	const resolvedWorkspaceView = workspaceView !== null ? registry.resolveView(workspaceView, "mp") : undefined;

	return (
		<RegistryContext.Provider value={registry}>
			<ShellContext.Provider value={controller.api}>
				<InteractContext.Provider value={interact}>
					<ThemeSync controller={controller} />
					<UnreadTracker controller={controller} />
					<UiMcpBridge controller={controller} interact={interact} registry={registry} />
					<div
						data-slot="shell"
						hidden={settingsOpen}
						inert={settingsOpen || undefined}
						data-agent-hidden={settingsOpen ? "true" : undefined}
						className={settingsOpen ? "cw-shell paused-animations" : "cw-shell"}
					>
						<Titlebar controller={controller} />
						<div className="cw-workspace-body">
							<ShellSidebar controller={controller} />
							<div
								hidden={workspaceView !== null}
								inert={workspaceView !== null || undefined}
								data-agent-hidden={workspaceView !== null ? "true" : undefined}
								className={
									workspaceView !== null
										? "paused-animations flex min-h-0 min-w-0 flex-1"
										: "flex min-h-0 min-w-0 flex-1"
								}
							>
								{ready ? <Stage controller={controller} /> : <div className="flex-1" />}
							</div>
							{workspaceView !== null && resolvedWorkspaceView !== undefined && (
								<div data-slot="workspace-view" className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
									<div className="cw-pane-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
										<HostContext.Provider value={overlayHost}>
											<Boundary name={resolvedWorkspaceView.title}>
												{resolvedWorkspaceView.render({
													paneId: `view:${resolvedWorkspaceView.id}`,
													address: workspaceView,
													params: {},
												})}
											</Boundary>
										</HostContext.Provider>
									</div>
								</div>
							)}
						</div>
					</div>
					<SettingsOverlay controller={controller} />
					<Palette />
					<ImperativeMenuHost />
					<SetupGate />
				</InteractContext.Provider>
			</ShellContext.Provider>
		</RegistryContext.Provider>
	);
}
