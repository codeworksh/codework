import {
	DEFAULT_PREFS,
	type DockDefault,
	type DockPane,
	type LayoutNode,
	type PaneDock,
	type PaneNode,
	type Prefs,
	type SplitNode,
	type Tab,
	type TabZoom,
} from "@codeworksh/contract";
import { toast } from "@codeworksh/ui";
import type {
	DockSide,
	OpenOptions,
	Params,
	Region,
	Registry,
	ScreenComposer,
	ShellApi,
	StatusRecord,
	StatusScope,
	StatusState,
	ViewContext,
	ViewMeta,
} from "@codeworksh/widget/view";
import { Effect } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
	colorSchemeAtom,
	DEFAULT_SKIN,
	isColorScheme,
	isSkin,
	resolveColorScheme,
	skinAtom,
	syncHostTheme,
} from "../theme";

import { Server } from "../kernel/rpc";

export const MAX_SPLIT_PANES = 4;
export const MAX_DOCK_PANES = 2;
export const LP_MIN_WIDTH = 180;
export const LP_MAX_WIDTH = 420;
export const LP_DEFAULT_WIDTH = 236;
export const RP_MIN_WIDTH = 200;
export const RP_MAX_WIDTH = 840;
export const RP_DEFAULT_WIDTH = 360;
export const BP_MIN_HEIGHT = 140;
export const BP_MAX_HEIGHT = 600;
export const BP_DEFAULT_HEIGHT = 240;
const MAX_STATUS_PER_SCOPE = 64;

/** Parses a dock tab key (`viewId` or `viewId#N`) into its registered view id and 1-based instance number. */
export function parseDockTabId(tabKey: string): { readonly viewId: string; readonly instance: number } {
	const hash = tabKey.lastIndexOf("#");
	if (hash === -1) return { viewId: tabKey, instance: 1 };
	const parsed = Number.parseInt(tabKey.slice(hash + 1), 10);
	if (!Number.isFinite(parsed) || parsed < 1) return { viewId: tabKey, instance: 1 };
	return { viewId: tabKey.slice(0, hash), instance: parsed };
}

function nextDockTabKey(viewId: string, usedKeys: ReadonlySet<string>): string {
	if (!usedKeys.has(viewId)) return viewId;
	let n = 2;
	while (usedKeys.has(`${viewId}#${n}`)) n++;
	return `${viewId}#${n}`;
}
export const LRU_MOUNT_CAP = 3;
export const NEWTAB_ADDRESS = "codework://newtab";
const SETTINGS_PREFIX = "codework://settings";
const WORKSPACE_VIEW_ADDRESSES = new Set(["codework://metrics"]);
const BOOT_PREFS_KEY = "codework-prefs-boot";
const SETTLE_MS = 300;

function isSettingsAddress(address: string): boolean {
	return (
		address === SETTINGS_PREFIX ||
		address.startsWith(`${SETTINGS_PREFIX}/`) ||
		address.startsWith(`${SETTINGS_PREFIX}?`)
	);
}

function isWorkspaceViewAddress(address: string): boolean {
	const base = address.split("?")[0] ?? address;
	return WORKSPACE_VIEW_ADDRESSES.has(base);
}

function isNonTabAddress(address: string): boolean {
	return isSettingsAddress(address) || isWorkspaceViewAddress(address);
}

export type SplitDirection = "horizontal" | "vertical";

export interface ScopedStatus {
	readonly id: string;
	readonly state: Exclude<StatusState, "clear">;
	readonly kind?: "approval" | "question" | "auth";
	readonly msg?: string;
	readonly progress?: number;
	readonly updatedAt: number;
}

const STATUS_PRECEDENCE: Readonly<Record<Exclude<StatusState, "clear">, number>> = {
	blocked: 4,
	error: 3,
	working: 2,
	done: 1,
	idle: 0,
};

export function highestStatus(records: ReadonlyArray<ScopedStatus>): ScopedStatus | undefined {
	let best: ScopedStatus | undefined;
	for (const rec of records) {
		if (rec.state === "idle") continue;
		if (best === undefined || STATUS_PRECEDENCE[rec.state] > STATUS_PRECEDENCE[best.state]) {
			best = rec;
		}
	}
	return best;
}

function statusScopeKey(scope: StatusScope): string {
	if (scope === "app") return "app";
	if ("sessionId" in scope) return `session:${scope.sessionId}`;
	return `pane:${scope.paneId}`;
}

function toDockPanes(panes: ReadonlyArray<DockPane>): PaneDock["panes"] {
	const [first, ...rest] = panes;
	if (first === undefined) return [{ tabs: [], ratio: 1 }];
	return [first, ...rest];
}

function emptyDock(size: number): PaneDock {
	return {
		opened: false,
		size,
		panes: [{ tabs: [], ratio: 1 }],
		focused: 0,
	};
}

function makeId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

function makePane(
	address: string,
	options?: {
		readonly id?: string | undefined;
		readonly kind?: string | undefined;
		readonly title?: string | undefined;
		readonly params?: Params | undefined;
		readonly rp?: PaneDock | undefined;
		readonly bp?: PaneDock | undefined;
	},
): PaneNode {
	return {
		_tag: "pane",
		id: options?.id ?? makeId("pane"),
		kind: options?.kind ?? "shell:newtab",
		address,
		...(options?.title === undefined ? {} : { title: options.title }),
		...(options?.params === undefined ? {} : { params: options.params as Record<string, never> }),
		rp: options?.rp ?? emptyDock(360),
		bp: options?.bp ?? emptyDock(240),
	};
}

export function listPanes(node: LayoutNode): ReadonlyArray<PaneNode> {
	if (node._tag === "pane") return [node];
	const out: Array<PaneNode> = [];
	for (const child of node.children) out.push(...listPanes(child));
	return out;
}

export function countPanes(node: LayoutNode): number {
	if (node._tag === "pane") return 1;
	let count = 0;
	for (const child of node.children) count += countPanes(child);
	return count;
}

export function findPane(node: LayoutNode, paneId: string): PaneNode | undefined {
	if (node._tag === "pane") return node.id === paneId ? node : undefined;
	for (const child of node.children) {
		const hit = findPane(child, paneId);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

function findPaneByAddress(
	tabs: ReadonlyArray<Tab>,
	address: string,
): { readonly tab: Tab; readonly pane: PaneNode } | undefined {
	const clean = address.split("?")[0] ?? address;
	for (const tab of tabs) {
		for (const pane of listPanes(tab.layout)) {
			const paneClean = pane.address.split("?")[0] ?? pane.address;
			if (paneClean === clean) return { tab, pane };
		}
	}
	return undefined;
}

function updatePane(node: LayoutNode, paneId: string, updater: (pane: PaneNode) => PaneNode): LayoutNode {
	if (node._tag === "pane") return node.id === paneId ? updater(node) : node;
	let changed = false;
	const children = node.children.map((child) => {
		const next = updatePane(child, paneId, updater);
		if (next !== child) changed = true;
		return next;
	});
	return changed ? { ...node, children } : node;
}

function normalizeRatios(ratios: ReadonlyArray<number>, count: number): ReadonlyArray<number> {
	if (count <= 0) return [];
	const safe =
		ratios.length === count ? ratios.map((r) => (Number.isFinite(r) && r > 0 ? r : 1)) : Array(count).fill(1);
	const sum = safe.reduce((acc, v) => acc + v, 0);
	return sum > 0 ? safe.map((v) => v / sum) : Array(count).fill(1 / count);
}

/** Flattens same-direction nested splits and unwraps single-child splits. */
function normalizeLayout(node: LayoutNode): LayoutNode {
	if (node._tag === "pane") return node;
	const rawChildren: Array<LayoutNode> = [];
	const rawRatios: Array<number> = [];
	const normalizedParentRatios = normalizeRatios(node.ratios, node.children.length);
	for (let i = 0; i < node.children.length; i++) {
		const child = normalizeLayout(node.children[i]!);
		const parentWeight = normalizedParentRatios[i] ?? 1 / node.children.length;
		if (child._tag === "split" && child.direction === node.direction) {
			const childRatios = normalizeRatios(child.ratios, child.children.length);
			for (let j = 0; j < child.children.length; j++) {
				rawChildren.push(child.children[j]!);
				rawRatios.push(parentWeight * (childRatios[j] ?? 1 / child.children.length));
			}
		} else {
			rawChildren.push(child);
			rawRatios.push(parentWeight);
		}
	}
	if (rawChildren.length === 1) return rawChildren[0]!;
	return {
		_tag: "split",
		direction: node.direction,
		ratios: normalizeRatios(rawRatios, rawChildren.length),
		children: rawChildren,
	};
}

function splitLayoutPane(
	node: LayoutNode,
	targetPaneId: string,
	direction: SplitDirection,
	newPane: PaneNode,
): LayoutNode {
	const insert = (current: LayoutNode): LayoutNode => {
		if (current._tag === "pane") {
			if (current.id !== targetPaneId) return current;
			const next: SplitNode = {
				_tag: "split",
				direction,
				ratios: [0.5, 0.5],
				children: [current, newPane],
			};
			return next;
		}
		let changed = false;
		const children = current.children.map((child) => {
			const next = insert(child);
			if (next !== child) changed = true;
			return next;
		});
		return changed ? { ...current, children } : current;
	};
	return normalizeLayout(insert(node));
}

function removeLayoutPane(node: LayoutNode, paneId: string): LayoutNode | null {
	if (node._tag === "pane") return node.id === paneId ? null : node;
	const nextChildren: Array<LayoutNode> = [];
	const nextRatios: Array<number> = [];
	for (let i = 0; i < node.children.length; i++) {
		const removed = removeLayoutPane(node.children[i]!, paneId);
		if (removed !== null) {
			nextChildren.push(removed);
			nextRatios.push(node.ratios[i] ?? 1);
		}
	}
	if (nextChildren.length === 0) return null;
	if (nextChildren.length === 1) return nextChildren[0]!;
	return normalizeLayout({
		_tag: "split",
		direction: node.direction,
		ratios: normalizeRatios(nextRatios, nextChildren.length),
		children: nextChildren,
	});
}

function updateSplitRatiosAtPath(
	node: LayoutNode,
	path: ReadonlyArray<number>,
	ratios: ReadonlyArray<number>,
): LayoutNode {
	if (node._tag === "pane") return node;
	if (path.length === 0) {
		return { ...node, ratios: normalizeRatios(ratios, node.children.length) };
	}
	const [head, ...rest] = path;
	if (head === undefined || head < 0 || head >= node.children.length) return node;
	const children = node.children.map((child, idx) =>
		idx === head ? updateSplitRatiosAtPath(child, rest, ratios) : child,
	);
	return { ...node, children };
}

function cloneLayoutFresh(
	node: LayoutNode,
	focusedId: string,
): { readonly layout: LayoutNode; readonly focused: string } {
	let nextFocused = focusedId;
	const clone = (current: LayoutNode): LayoutNode => {
		if (current._tag === "pane") {
			const id = makeId("pane");
			if (current.id === focusedId) nextFocused = id;
			return {
				...current,
				id,
				maximized: undefined,
				rp: {
					...current.rp,
					panes: toDockPanes(current.rp.panes.map((p) => ({ ...p, tabs: [...p.tabs] }))),
				},
				bp: {
					...current.bp,
					panes: toDockPanes(current.bp.panes.map((p) => ({ ...p, tabs: [...p.tabs] }))),
				},
			};
		}
		return {
			...current,
			ratios: [...current.ratios],
			children: current.children.map(clone),
		};
	};
	return { layout: clone(node), focused: nextFocused };
}

function normalizeTabs(tabs: ReadonlyArray<Tab>): ReadonlyArray<Tab> {
	let seenUnpinned = false;
	let inOrder = true;
	for (let i = 0; i < tabs.length; i++) {
		const tab = tabs[i]!;
		if (tab.pinned && seenUnpinned) {
			inOrder = false;
			break;
		}
		if (!tab.pinned) seenUnpinned = true;
		if (tab.pos !== i) {
			inOrder = false;
			break;
		}
	}
	if (inOrder) return tabs;
	const pinned = tabs.filter((t) => t.pinned);
	const unpinned = tabs.filter((t) => !t.pinned);
	return [...pinned, ...unpinned].map((tab, pos) => (tab.pos === pos ? tab : { ...tab, pos }));
}

function applyBootPrefs(prefs: Prefs): void {
	if (typeof document === "undefined") return;
	const root = document.documentElement;
	const skin = prefs.skin ?? DEFAULT_SKIN;
	root.dataset.theme = resolveColorScheme(prefs.theme);
	root.dataset.skin = skin;
	syncHostTheme(prefs.theme, skin);
	root.dataset.framing = prefs.framing;
	root.dataset.tabStyle = prefs.tabStyle;
	root.style.setProperty("--cw-lp-width", `${prefs.lpWidth}px`);
	root.style.setProperty("--cw-tray-gap", `${prefs.trayGap}px`);
	root.style.setProperty("--cw-sheet-radius", `${prefs.sheetRadius}px`);
	root.style.setProperty("--cw-titlebar-height", `${prefs.titlebarHeight}px`);
	root.style.setProperty("--cw-extras-header-height", `${prefs.extrasHeaderHeight}px`);
	root.style.setProperty("--cw-inactive-dim", `${prefs.inactiveDim}%`);
	root.style.setProperty("--cw-focus-strength", `${prefs.focusStrength}%`);
	window.desktopBridge?.setTitlebarHeight?.(prefs.titlebarHeight);
	try {
		localStorage.setItem("codework-theme", prefs.theme);
		localStorage.setItem("codework-skin", skin);
		localStorage.setItem(
			BOOT_PREFS_KEY,
			JSON.stringify({
				theme: prefs.theme,
				skin,
				framing: prefs.framing,
				tabStyle: prefs.tabStyle,
				lpWidth: prefs.lpWidth,
				trayGap: prefs.trayGap,
				sheetRadius: prefs.sheetRadius,
				titlebarHeight: prefs.titlebarHeight,
				extrasHeaderHeight: prefs.extrasHeaderHeight,
				inactiveDim: prefs.inactiveDim,
				focusStrength: prefs.focusStrength,
			}),
		);
	} catch {
		// Ignore unavailable storage.
	}
}

function initialPrefs(): Prefs {
	try {
		const raw = localStorage.getItem(BOOT_PREFS_KEY);
		const parsed = raw ? (JSON.parse(raw) as Partial<Prefs>) : null;
		const savedTheme = localStorage.getItem("codework-theme");
		const savedSkin = localStorage.getItem("codework-skin");
		const theme =
			parsed?.theme !== undefined && isColorScheme(parsed.theme)
				? parsed.theme
				: savedTheme !== null && isColorScheme(savedTheme)
					? savedTheme
					: DEFAULT_PREFS.theme;
		const skin =
			parsed?.skin !== undefined && isSkin(parsed.skin)
				? parsed.skin
				: savedSkin !== null && isSkin(savedSkin)
					? savedSkin
					: DEFAULT_SKIN;
		return {
			...DEFAULT_PREFS,
			...parsed,
			theme,
			skin,
		};
	} catch {
		return DEFAULT_PREFS;
	}
}

// --- Shell Atoms ---
export const shellReadyAtom = Atom.make(false).pipe(Atom.keepAlive);
export const tabsListAtom = Atom.make<ReadonlyArray<Tab>>([]).pipe(Atom.keepAlive);
export const activeTabIdAtom = Atom.make<string | undefined>(undefined).pipe(Atom.keepAlive);
const dockDefaultsAtom = Atom.make<ReadonlyMap<string, DockDefault>>(new Map()).pipe(Atom.keepAlive);
export const prefsAtom = Atom.make<Prefs>(initialPrefs()).pipe(Atom.keepAlive);
export type NavEntry =
	| { readonly kind: "pane"; readonly tabId: string; readonly paneId: string; readonly address: string }
	| { readonly kind: "view"; readonly address: string }
	| { readonly kind: "settings"; readonly address: string };

export interface NavHistoryState {
	readonly entries: ReadonlyArray<NavEntry>;
	readonly index: number;
}

const MAX_NAV_HISTORY = 50;

export const navHistoryAtom = Atom.make<NavHistoryState>({ entries: [], index: -1 }).pipe(Atom.keepAlive);
export const workspaceViewAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const settingsAddressAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const activeRegionAtom = Atom.make<Region>("mp").pipe(Atom.keepAlive);
export const closedTabsAtom = Atom.make<ReadonlyArray<Tab>>([]).pipe(Atom.keepAlive);
export const recentTabIdsAtom = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
export const dirtyTabsAtom = Atom.make(new Set<string>() as ReadonlySet<string>).pipe(Atom.keepAlive);
export const paneMetaAtom = Atom.make<ReadonlyMap<string, ViewMeta>>(new Map()).pipe(Atom.keepAlive);
export const statusStoreAtom = Atom.make<ReadonlyMap<string, ReadonlyArray<ScopedStatus>>>(new Map()).pipe(
	Atom.keepAlive,
);
export const unreadSessionsAtom = Atom.make(new Set<string>() as ReadonlySet<string>).pipe(Atom.keepAlive);

// Narrow derived selector atoms (avoid broad root/pane re-renders).
export const settingsOpenAtom = Atom.make((get) => get(settingsAddressAtom) !== null);
export const canGoBackAtom = Atom.make((get) => get(navHistoryAtom).index > 0);
export const canGoForwardAtom = Atom.make((get) => {
	const h = get(navHistoryAtom);
	return h.index >= 0 && h.index < h.entries.length - 1;
});
export const lpOpenedAtom = Atom.make((get) => get(prefsAtom).lpOpened);
export const paneMetaForAtom = Atom.family((paneId: string) =>
	Atom.make((get): ViewMeta | undefined => get(paneMetaAtom).get(paneId)).pipe(Atom.setIdleTTL(0)),
);
export const paneFocusedRegionAtom = Atom.family((paneId: string) =>
	Atom.make((get): Region | null => {
		const activeTabId = get(activeTabIdAtom);
		const tabs = get(tabsListAtom);
		const tab = tabs.find((t) => t.id === activeTabId);
		if (tab === undefined || tab.focused !== paneId) return null;
		return get(activeRegionAtom);
	}).pipe(Atom.setIdleTTL(0)),
);

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
	if (a.size !== b.size) return false;
	for (const item of a) if (!b.has(item)) return false;
	return true;
};

let prevOpenAddresses: ReadonlySet<string> = new Set();
export const activeOpenAddressesAtom = Atom.make((get): ReadonlySet<string> => {
	const activeTabId = get(activeTabIdAtom);
	const tabs = get(tabsListAtom);
	const tab = tabs.find((t) => t.id === activeTabId);
	const next = new Set<string>();
	if (tab !== undefined) {
		for (const pane of listPanes(tab.layout)) {
			next.add(pane.address.split("?")[0] ?? pane.address);
		}
	}
	if (sameStringSet(prevOpenAddresses, next)) return prevOpenAddresses;
	prevOpenAddresses = next;
	return next;
});

export const activeFocusedAddressAtom = Atom.make((get): string | undefined => {
	const workspaceView = get(workspaceViewAtom);
	if (workspaceView !== null) return workspaceView.split("?")[0];
	const activeTabId = get(activeTabIdAtom);
	const tabs = get(tabsListAtom);
	const tab = tabs.find((t) => t.id === activeTabId);
	if (tab === undefined) return undefined;
	const pane = findPane(tab.layout, tab.focused);
	return pane?.address.split("?")[0];
});

/** Per-pane imperative composer bindings registered by mounted MP views (read by RP/BP `screen.composer`). */
const composerRegistry = new Map<string, ScreenComposer>();

export function registerPaneComposer(paneId: string, composer: ScreenComposer): () => void {
	composerRegistry.set(paneId, composer);
	return () => {
		if (composerRegistry.get(paneId) === composer) composerRegistry.delete(paneId);
	};
}

export function getPaneComposer(paneId: string): ScreenComposer | undefined {
	return composerRegistry.get(paneId);
}

/** Runs an RPC call on the shared app server connection. */
function runRpc<A, E>(
	atomRegistry: AtomRegistry.AtomRegistry,
	use: (client: typeof Server.Service) => Effect.Effect<A, E>,
): Promise<A> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* AtomRegistry.mount(atomRegistry, Server.runtime);
				const context = yield* AtomRegistry.getResult(atomRegistry, Server.runtime);
				return yield* Server.use(use).pipe(Effect.provide(context));
			}),
		),
	);
}

export interface ShellController {
	readonly registry: Registry;
	readonly atomRegistry: AtomRegistry.AtomRegistry;
	boot(): Promise<void>;
	flushPending(): void;
	setResizing(active: boolean): void;
	setPaneMeta(paneId: string, meta: ViewMeta): void;
	markTabDirty(tabId: string, dirty: boolean): void;
	markPaneDirty(paneId: string, dirty: boolean): void;
	markSessionUnread(sessionId: string): void;
	clearSessionUnread(sessionId: string): void;
	setActiveRegion(region: Region): void;
	focusTab(tabId: string): void;
	cycleTab(delta: 1 | -1): void;
	focusPane(tabId: string, paneId: string, region?: Region): void;
	cycleSplitPane(delta: 1 | -1): void;
	openAddress(address: string, options?: OpenOptions & { readonly smart?: boolean }): void;
	replacePaneAddress(
		tabId: string,
		paneId: string,
		address: string,
		opts?: { readonly title?: string | undefined; readonly params?: Params | undefined },
	): void;
	replacePaneById(
		paneId: string,
		address: string,
		opts?: { readonly title?: string | undefined; readonly params?: Params | undefined },
	): void;
	newTab(
		address?: string,
		options?: {
			readonly focus?: boolean | undefined;
			readonly title?: string | undefined;
			readonly params?: Params | undefined;
		},
	): Tab;
	closeTab(tabId: string): void;
	closeOthers(tabId: string): void;
	closeRight(tabId: string): void;
	reopenClosedTab(): void;
	pinTab(tabId: string, pinned?: boolean): void;
	duplicateTab(tabId: string): void;
	renameTab(tabId: string, label: string | undefined): void;
	reorderTabs(orderedIds: ReadonlyArray<string>): void;
	splitPane(
		tabId: string,
		paneId: string,
		direction: SplitDirection,
		address?: string,
		opts?: {
			readonly focus?: boolean | undefined;
			readonly title?: string | undefined;
			readonly params?: Params | undefined;
		},
	): void;
	closePane(tabId: string, paneId: string): void;
	popOutPane(tabId: string, paneId: string): void;
	popAllPanesToTabs(tabId: string): void;
	resizeSplit(tabId: string, path: ReadonlyArray<number>, ratios: ReadonlyArray<number>): void;
	toggleDock(tabId: string, paneId: string, side: "rp" | "bp"): void;
	openExtraInPane(tabId: string, paneId: string, viewId: string, side?: DockSide): void;
	activateDockTab(tabId: string, paneId: string, side: "rp" | "bp", dockPaneIdx: number, viewId: string): void;
	closeDockTab(tabId: string, paneId: string, side: "rp" | "bp", dockPaneIdx: number, viewId: string): void;
	moveExtraTab(tabId: string, paneId: string, from: "rp" | "bp", to: "rp" | "bp", viewId: string): void;
	splitDock(tabId: string, paneId: string, side: "rp" | "bp", viewId?: string): void;
	resizeDock(tabId: string, paneId: string, side: "rp" | "bp", size: number): void;
	toggleMaximize(tabId: string, paneId: string, target: "rp" | "bp"): void;
	toggleZoom(tabId: string, paneId: string, target: "pane" | "rp" | "bp"): void;
	unzoomActive(): boolean;
	toggleLp(): void;
	setLpWidth(width: number): void;
	updatePrefs(patch: Partial<Prefs>): void;
	applyPrefs(next: Prefs): void;
	closeSettings(): void;
	navBack(): void;
	navForward(): void;
	closeActive(): void;
	readonly api: ShellApi;
}

let inFlightBoot: Promise<void> | null = null;
type BootPayload = readonly [ReadonlyArray<Tab>, ReadonlyArray<DockDefault>, Prefs | null];
let prefetchedBoot: Promise<BootPayload> | null = null;

/**
 * Starts reading local `app.db` shell tables (`tabs`, `dock`, `prefs`) in parallel with Clerk auth
 * so `controller.boot()` resolves immediately once `Shell` mounts.
 */
export function preloadShellBoot(atomRegistry: AtomRegistry.AtomRegistry): void {
	if (prefetchedBoot !== null) return;
	prefetchedBoot = Promise.all([
		runRpc(atomRegistry, (client) => client("tabs.list", undefined)).catch(() => [] as ReadonlyArray<Tab>),
		runRpc(atomRegistry, (client) => client("dock.list", undefined)).catch(() => [] as ReadonlyArray<DockDefault>),
		runRpc(atomRegistry, (client) => client("prefs.get", undefined)).catch(() => null),
	]);
}

export function createShellController(registry: Registry, atomRegistry: AtomRegistry.AtomRegistry): ShellController {
	const pendingTabPuts = new Map<string, Tab>();
	const pendingDockPuts = new Map<string, DockDefault>();
	let tabPutTimer: ReturnType<typeof setTimeout> | undefined;
	let prefsPutTimer: ReturnType<typeof setTimeout> | undefined;
	let dockPutTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingPrefs: Prefs | undefined;
	let persistChain: Promise<void> = Promise.resolve();
	let isResizingNow = false;
	let navigatingHistory = false;
	const queuedCommands: Array<{ command: string; args?: Record<string, unknown> }> = [];
	let drainingQueue = false;

	const enqueuePersist = (label: string, fn: () => Promise<unknown>) => {
		persistChain = persistChain
			.then(() => fn())
			.then(() => undefined)
			.catch((err) => {
				console.warn(`[shell] persist failed (${label}):`, err);
			});
	};

	const getTabs = () => atomRegistry.get(tabsListAtom);
	const getActiveTabId = () => atomRegistry.get(activeTabIdAtom);
	const getPrefs = () => atomRegistry.get(prefsAtom);
	const getDocks = () => atomRegistry.get(dockDefaultsAtom);

	const recordRecent = (tabId: string) => {
		const prev = atomRegistry.get(recentTabIdsAtom);
		const next = [tabId, ...prev.filter((id) => id !== tabId)].slice(0, 16);
		atomRegistry.set(recentTabIdsAtom, next);
	};

	const sameNavEntry = (a: NavEntry | undefined, b: NavEntry): boolean => {
		if (a === undefined || a.kind !== b.kind) return false;
		if ((a.kind === "settings" && b.kind === "settings") || (a.kind === "view" && b.kind === "view")) {
			return a.address === b.address;
		}
		if (a.kind === "pane" && b.kind === "pane") {
			return a.tabId === b.tabId && a.paneId === b.paneId && a.address === b.address;
		}
		return false;
	};

	const recordNav = (entry: NavEntry) => {
		if (navigatingHistory) return;
		const state = atomRegistry.get(navHistoryAtom);
		const current = state.entries[state.index];
		if (sameNavEntry(current, entry)) return;
		const trimmed = state.entries.slice(0, state.index + 1);
		const next = [...trimmed, entry].slice(-MAX_NAV_HISTORY);
		atomRegistry.set(navHistoryAtom, { entries: next, index: next.length - 1 });
	};

	const recordActivePane = (tabId?: string) => {
		const tabs = getTabs();
		const id = tabId ?? getActiveTabId();
		const tab = tabs.find((t) => t.id === id) ?? tabs[0];
		if (tab === undefined) return;
		const pane = findPane(tab.layout, tab.focused) ?? listPanes(tab.layout)[0];
		if (pane === undefined) return;
		recordNav({ kind: "pane", tabId: tab.id, paneId: pane.id, address: pane.address });
	};

	const flushPending = () => {
		if (tabPutTimer !== undefined) {
			clearTimeout(tabPutTimer);
			tabPutTimer = undefined;
		}
		if (pendingTabPuts.size > 0) {
			const toSave = [...pendingTabPuts.values()];
			pendingTabPuts.clear();
			enqueuePersist("tabs.put", () =>
				Promise.all(toSave.map((tab) => runRpc(atomRegistry, (client) => client("tabs.put", tab)))),
			);
		}
		if (dockPutTimer !== undefined) {
			clearTimeout(dockPutTimer);
			dockPutTimer = undefined;
		}
		if (pendingDockPuts.size > 0) {
			const toSave = [...pendingDockPuts.values()];
			pendingDockPuts.clear();
			enqueuePersist("dock.put", () =>
				Promise.all(toSave.map((entry) => runRpc(atomRegistry, (client) => client("dock.put", entry)))),
			);
		}
		if (prefsPutTimer !== undefined) {
			clearTimeout(prefsPutTimer);
			prefsPutTimer = undefined;
		}
		if (pendingPrefs !== undefined) {
			const toSave = pendingPrefs;
			pendingPrefs = undefined;
			enqueuePersist("prefs.put", () => runRpc(atomRegistry, (client) => client("prefs.put", toSave)));
		}
	};

	const scheduleTabPut = (tab: Tab) => {
		pendingTabPuts.set(tab.id, tab);
		if (isResizingNow) return;
		if (tabPutTimer !== undefined) clearTimeout(tabPutTimer);
		tabPutTimer = setTimeout(flushPending, SETTLE_MS);
	};

	const schedulePrefsPut = (prefs: Prefs) => {
		pendingPrefs = prefs;
		if (isResizingNow) return;
		if (prefsPutTimer !== undefined) clearTimeout(prefsPutTimer);
		prefsPutTimer = setTimeout(flushPending, SETTLE_MS);
	};

	const persistBatch = (input: {
		readonly upserts: ReadonlyArray<Tab>;
		readonly deletes: ReadonlyArray<string>;
		readonly order?: ReadonlyArray<string>;
	}) => {
		// Clear any queued single-tab puts covered by this batch and sequence after prior writes.
		for (const t of input.upserts) pendingTabPuts.delete(t.id);
		for (const id of input.deletes) pendingTabPuts.delete(id);
		enqueuePersist("tabs.batch", () => runRpc(atomRegistry, (client) => client("tabs.batch", input)));
	};

	const persistDockDefault = (context: ViewContext, pane: PaneNode) => {
		if (context === "none") return;
		// Never store maximized/zoomed in `dock` table so fresh panes never spawn covered.
		const entry: DockDefault = {
			context,
			rp: pane.rp,
			bp: pane.bp,
		};
		const nextMap = new Map(getDocks());
		nextMap.set(context, entry);
		atomRegistry.set(dockDefaultsAtom, nextMap);
		pendingDockPuts.set(context, entry);
		if (isResizingNow) return;
		if (dockPutTimer !== undefined) clearTimeout(dockPutTimer);
		dockPutTimer = setTimeout(flushPending, SETTLE_MS);
	};

	const cleanupClosedResources = (closedTabIds: ReadonlySet<string>, closedPaneIds: ReadonlySet<string>) => {
		if (closedPaneIds.size > 0) {
			const prevMeta = atomRegistry.get(paneMetaAtom);
			let metaChanged = false;
			for (const pid of closedPaneIds) {
				if (prevMeta.has(pid)) {
					metaChanged = true;
					break;
				}
			}
			if (metaChanged) {
				const nextMeta = new Map(prevMeta);
				for (const pid of closedPaneIds) nextMeta.delete(pid);
				atomRegistry.set(paneMetaAtom, nextMeta);
			}

			const prevStatus = atomRegistry.get(statusStoreAtom);
			let statusChanged = false;
			for (const pid of closedPaneIds) {
				if (prevStatus.has(`pane:${pid}`)) {
					statusChanged = true;
					break;
				}
			}
			if (statusChanged) {
				const nextStatus = new Map(prevStatus);
				for (const pid of closedPaneIds) nextStatus.delete(`pane:${pid}`);
				atomRegistry.set(statusStoreAtom, nextStatus);
			}
		}

		if (closedTabIds.size > 0) {
			const prevDirty = atomRegistry.get(dirtyTabsAtom);
			let dirtyChanged = false;
			for (const tid of closedTabIds) {
				if (prevDirty.has(tid)) {
					dirtyChanged = true;
					break;
				}
			}
			if (dirtyChanged) {
				const nextDirty = new Set(prevDirty);
				for (const tid of closedTabIds) nextDirty.delete(tid);
				atomRegistry.set(dirtyTabsAtom, nextDirty);
			}

			const prevRecent = atomRegistry.get(recentTabIdsAtom);
			const nextRecent = prevRecent.filter((id) => !closedTabIds.has(id));
			if (nextRecent.length !== prevRecent.length) {
				atomRegistry.set(recentTabIdsAtom, nextRecent);
			}
		}

		// Prune closed tabs/panes from navHistory so Back never resurrects closed tabs.
		const hist = atomRegistry.get(navHistoryAtom);
		if (hist.entries.length > 0) {
			let removedBeforeOrAt = 0;
			const filtered: Array<NavEntry> = [];
			for (let i = 0; i < hist.entries.length; i++) {
				const entry = hist.entries[i]!;
				const stale = entry.kind === "pane" && (closedTabIds.has(entry.tabId) || closedPaneIds.has(entry.paneId));
				if (stale) {
					if (i <= hist.index) removedBeforeOrAt++;
				} else if (!sameNavEntry(filtered[filtered.length - 1], entry)) {
					filtered.push(entry);
				}
			}
			if (filtered.length !== hist.entries.length) {
				const nextIndex =
					filtered.length === 0 ? -1 : Math.max(0, Math.min(filtered.length - 1, hist.index - removedBeforeOrAt));
				atomRegistry.set(navHistoryAtom, { entries: filtered, index: nextIndex });
			}
		}
	};

	const resolveViewKind = (address: string): { kind: string; context: ViewContext; title?: string } => {
		const view = registry.resolveView(address, "mp");
		if (view !== undefined) {
			return { kind: view.id, context: view.context ?? "none", title: view.title };
		}
		return { kind: "shell:newtab", context: "none", title: "New Session" };
	};

	const defaultDocksForAddress = (address: string): { rp: PaneDock; bp: PaneDock } => {
		const { context } = resolveViewKind(address);
		if (context === "none") {
			return { rp: emptyDock(360), bp: emptyDock(240) };
		}
		const saved = getDocks().get(context);
		if (saved !== undefined) {
			return {
				rp: {
					...saved.rp,
					panes: toDockPanes(saved.rp.panes.map((p) => ({ ...p, tabs: [...p.tabs] }))),
				},
				bp: {
					...saved.bp,
					panes: toDockPanes(saved.bp.panes.map((p) => ({ ...p, tabs: [...p.tabs] }))),
				},
			};
		}
		return { rp: emptyDock(360), bp: emptyDock(240) };
	};

	const makePaneForAddress = (
		address: string,
		opts?: { readonly title?: string | undefined; readonly params?: Params | undefined },
	): PaneNode => {
		const resolved = resolveViewKind(address);
		const { rp, bp } = defaultDocksForAddress(address);
		return makePane(address, {
			kind: resolved.kind,
			title: opts?.title ?? resolved.title,
			params: opts?.params,
			rp,
			bp,
		});
	};

	const setActiveTab = (tabId: string | undefined) => {
		atomRegistry.set(activeTabIdAtom, tabId);
		if (tabId !== undefined) recordRecent(tabId);
		// Persist activeTabId into prefs without mutating prefsAtom on every tab switch (avoids root Shell cascades).
		const basePrefs = pendingPrefs ?? getPrefs();
		if (basePrefs.activeTabId !== tabId) {
			const next: Prefs = {
				...basePrefs,
				...(tabId === undefined ? { activeTabId: undefined } : { activeTabId: tabId }),
			};
			schedulePrefsPut(next);
		}
	};

	const setTabsState = (next: ReadonlyArray<Tab>) => {
		const normalized = normalizeTabs(next);
		atomRegistry.set(tabsListAtom, normalized);
		return normalized;
	};

	const updatePrefs = (patch: Partial<Prefs>) => {
		const base = pendingPrefs ?? getPrefs();
		const next: Prefs = { ...base, ...patch };
		atomRegistry.set(prefsAtom, next);
		applyBootPrefs(next);
		schedulePrefsPut(next);
	};

	const applyPrefs = (next: Prefs) => {
		pendingPrefs = next;
		atomRegistry.set(prefsAtom, next);
		applyBootPrefs(next);
	};

	const newTab = (
		address = NEWTAB_ADDRESS,
		options?: {
			readonly focus?: boolean | undefined;
			readonly title?: string | undefined;
			readonly params?: Params | undefined;
		},
	): Tab => {
		const existing = getTabs();
		const pane = makePaneForAddress(address, { title: options?.title, params: options?.params });
		const tab: Tab = {
			id: makeId("tab"),
			pos: existing.length,
			pinned: false,
			layout: pane,
			focused: pane.id,
		};
		const normalized = setTabsState([...existing, tab]);
		const inserted = normalized.find((t) => t.id === tab.id) ?? tab;
		persistBatch({ upserts: [inserted], deletes: [], order: normalized.map((t) => t.id) });
		if (options?.focus !== false) {
			atomRegistry.set(workspaceViewAtom, null);
			atomRegistry.set(settingsAddressAtom, null);
			setActiveTab(inserted.id);
			atomRegistry.set(activeRegionAtom, "mp");
			recordNav({ kind: "pane", tabId: inserted.id, paneId: pane.id, address: pane.address });
		}
		return inserted;
	};

	const focusTab = (tabId: string) => {
		const tab = getTabs().find((t) => t.id === tabId);
		if (tab === undefined) return;
		atomRegistry.set(workspaceViewAtom, null);
		atomRegistry.set(settingsAddressAtom, null);
		setActiveTab(tab.id);
		atomRegistry.set(activeRegionAtom, "mp");
		recordActivePane(tab.id);
	};

	const cycleTab = (delta: 1 | -1) => {
		const tabs = getTabs();
		if (tabs.length <= 1) return;
		const activeId = getActiveTabId();
		const idx = tabs.findIndex((t) => t.id === activeId);
		const nextIdx = idx === -1 ? 0 : (idx + delta + tabs.length) % tabs.length;
		const target = tabs[nextIdx];
		if (target !== undefined) focusTab(target.id);
	};

	const focusPane = (tabId: string, paneId: string, region: Region = "mp") => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const pane = findPane(tab.layout, paneId);
		if (pane === undefined) return;
		atomRegistry.set(workspaceViewAtom, null);
		atomRegistry.set(settingsAddressAtom, null);
		if (getActiveTabId() !== tabId) setActiveTab(tabId);
		atomRegistry.set(activeRegionAtom, region);
		if (tab.focused !== paneId) {
			const updated: Tab = { ...tab, focused: paneId };
			setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
			scheduleTabPut(updated);
		}
		if (region === "mp") {
			recordNav({ kind: "pane", tabId, paneId, address: pane.address });
		}
	};

	const cycleSplitPane = (delta: 1 | -1) => {
		const tabs = getTabs();
		const activeTab = tabs.find((t) => t.id === getActiveTabId()) ?? tabs[0];
		if (activeTab === undefined) return;
		const panes = listPanes(activeTab.layout);
		if (panes.length <= 1) return;
		const idx = panes.findIndex((p) => p.id === activeTab.focused);
		const nextIdx = idx === -1 ? 0 : (idx + delta + panes.length) % panes.length;
		const nextPane = panes[nextIdx];
		if (nextPane !== undefined) focusPane(activeTab.id, nextPane.id, "mp");
	};

	const replacePaneAddress = (
		tabId: string,
		paneId: string,
		address: string,
		opts?: { readonly title?: string | undefined; readonly params?: Params | undefined },
	) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const resolved = resolveViewKind(address);
		const { rp, bp } = defaultDocksForAddress(address);
		const nextLayout = updatePane(tab.layout, paneId, (prev) => ({
			...prev,
			kind: resolved.kind,
			address,
			title: opts?.title ?? resolved.title,
			params: opts?.params as Record<string, never> | undefined,
			maximized: undefined,
			rp,
			bp,
		}));
		const updated: Tab = {
			...tab,
			layout: nextLayout,
			zoomed: tab.zoomed?.paneId === paneId ? undefined : tab.zoomed,
		};
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		if (getActiveTabId() === tabId && updated.focused === paneId) {
			recordNav({ kind: "pane", tabId, paneId, address });
		}
	};

	const replacePaneById = (
		paneId: string,
		address: string,
		opts?: { readonly title?: string | undefined; readonly params?: Params | undefined },
	) => {
		const tabs = getTabs();
		const owner = tabs.find((t) => findPane(t.layout, paneId) !== undefined);
		if (owner !== undefined) {
			replacePaneAddress(owner.id, paneId, address, opts);
		} else {
			newTab(address, { focus: true, title: opts?.title, params: opts?.params });
		}
	};

	const splitPane = (
		tabId: string,
		paneId: string,
		direction: SplitDirection,
		address?: string,
		opts?: {
			readonly focus?: boolean | undefined;
			readonly title?: string | undefined;
			readonly params?: Params | undefined;
		},
	) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const resolvedAddress = address ?? findPane(tab.layout, paneId)?.address ?? NEWTAB_ADDRESS;
		if (countPanes(tab.layout) >= MAX_SPLIT_PANES) {
			toast.info(`Maximum ${MAX_SPLIT_PANES} split panes per tab — opened in a new tab instead.`);
			newTab(resolvedAddress, opts);
			return;
		}
		const fresh = makePaneForAddress(resolvedAddress, { title: opts?.title, params: opts?.params });
		// Splitting clears maximized/zoomed so both panes are visible.
		const clearedLayout = updatePane(tab.layout, paneId, (p) => (p.maximized ? { ...p, maximized: undefined } : p));
		const nextLayout = splitLayoutPane(clearedLayout, paneId, direction, fresh);
		const updated: Tab = {
			...tab,
			layout: nextLayout,
			focused: opts?.focus === false ? tab.focused : fresh.id,
			zoomed: undefined,
		};
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		if (opts?.focus !== false) {
			atomRegistry.set(workspaceViewAtom, null);
			atomRegistry.set(settingsAddressAtom, null);
			setActiveTab(tabId);
			atomRegistry.set(activeRegionAtom, "mp");
			recordNav({ kind: "pane", tabId, paneId: fresh.id, address: fresh.address });
		}
	};

	const openExtraInPane = (tabId: string, paneId: string, viewId: string, preferredSide?: DockSide) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const pane = findPane(tab.layout, paneId);
		if (pane === undefined) return;
		const view = registry.getView(viewId);
		if (view === undefined || view.target !== "extras") return;
		const requestedSide: "rp" | "bp" =
			preferredSide === "bottom"
				? "bp"
				: preferredSide === "right"
					? "rp"
					: (getPrefs().dockOverrides[viewId] ?? view.defaultDock) === "bottom"
						? "bp"
						: "rp";

		// Singletons (e.g. Changes) exist at most once across RP/BP; focus or move the existing tab instead of duplicating.
		if (!view.multiple) {
			for (const existingSide of ["rp", "bp"] as const) {
				const dock = pane[existingSide];
				const existingIdx = dock.panes.findIndex((dp) => dp.tabs.some((k) => parseDockTabId(k).viewId === viewId));
				if (existingIdx !== -1) {
					const existingKey = dock.panes[existingIdx]!.tabs.find((k) => parseDockTabId(k).viewId === viewId)!;
					if (preferredSide !== undefined && existingSide !== requestedSide) {
						moveExtraTab(tabId, paneId, existingSide, requestedSide, existingKey);
						return;
					}
					activateDockTab(tabId, paneId, existingSide, existingIdx, existingKey);
					return;
				}
			}
		}

		const nextLayout = updatePane(tab.layout, paneId, (p) => {
			const dock = p[requestedSide];
			const focusIdx = Math.min(Math.max(dock.focused, 0), dock.panes.length - 1);
			const usedKeys = new Set([...p.rp.panes.flatMap((dp) => dp.tabs), ...p.bp.panes.flatMap((dp) => dp.tabs)]);
			const tabKey = view.multiple ? nextDockTabKey(viewId, usedKeys) : viewId;
			const nextPanes = toDockPanes(
				dock.panes.map((dp, idx) => {
					if (idx !== focusIdx) return dp;
					const has = dp.tabs.includes(tabKey);
					return { ...dp, tabs: has ? dp.tabs : [...dp.tabs, tabKey], active: tabKey };
				}),
			);
			return { ...p, [requestedSide]: { ...dock, opened: true, panes: nextPanes, focused: focusIdx } };
		});
		const updated: Tab = { ...tab, layout: nextLayout };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		const updatedPane = findPane(nextLayout, paneId);
		if (updatedPane && view.hidden !== true) {
			persistDockDefault(resolveViewKind(updatedPane.address).context, updatedPane);
		}
		atomRegistry.set(activeRegionAtom, requestedSide);
	};

	const closeSettings = () => {
		if (atomRegistry.get(settingsAddressAtom) === null) return;
		atomRegistry.set(settingsAddressAtom, null);
		// Step back when the prior nav entry is already the underlying view/pane (prevents Back ping-pong).
		const hist = atomRegistry.get(navHistoryAtom);
		const prev = hist.index > 0 ? hist.entries[hist.index - 1] : undefined;
		const view = atomRegistry.get(workspaceViewAtom);
		if (
			prev !== undefined &&
			((view !== null && prev.kind === "view" && prev.address === view) ||
				(view === null && prev.kind === "pane" && prev.tabId === getActiveTabId()))
		) {
			atomRegistry.set(navHistoryAtom, { ...hist, index: hist.index - 1 });
			return;
		}
		if (view !== null) recordNav({ kind: "view", address: view });
		else recordActivePane();
	};

	const applyNavEntry = (entry: NavEntry) => {
		navigatingHistory = true;
		try {
			if (entry.kind === "settings") {
				atomRegistry.set(settingsAddressAtom, entry.address);
				return;
			}
			if (entry.kind === "view") {
				atomRegistry.set(settingsAddressAtom, null);
				atomRegistry.set(workspaceViewAtom, entry.address);
				return;
			}
			atomRegistry.set(settingsAddressAtom, null);
			atomRegistry.set(workspaceViewAtom, null);
			const tabs = getTabs();
			const tab = tabs.find((t) => t.id === entry.tabId);
			if (tab !== undefined) {
				const pane = findPane(tab.layout, entry.paneId);
				if (pane !== undefined) {
					if (pane.address !== entry.address) {
						replacePaneAddress(tab.id, pane.id, entry.address);
					}
					focusPane(tab.id, pane.id, "mp");
					return;
				}
			}
			const existing = findPaneByAddress(tabs, entry.address);
			if (existing !== undefined) {
				focusPane(existing.tab.id, existing.pane.id, "mp");
				return;
			}
			newTab(entry.address, { focus: true });
		} finally {
			navigatingHistory = false;
		}
	};

	const navBack = () => {
		const state = atomRegistry.get(navHistoryAtom);
		if (state.index <= 0) return;
		const nextIndex = state.index - 1;
		const target = state.entries[nextIndex];
		if (target === undefined) return;
		atomRegistry.set(navHistoryAtom, { ...state, index: nextIndex });
		applyNavEntry(target);
	};

	const navForward = () => {
		const state = atomRegistry.get(navHistoryAtom);
		if (state.index < 0 || state.index >= state.entries.length - 1) return;
		const nextIndex = state.index + 1;
		const target = state.entries[nextIndex];
		if (target === undefined) return;
		atomRegistry.set(navHistoryAtom, { ...state, index: nextIndex });
		applyNavEntry(target);
	};

	const openAddress = (address: string, options?: OpenOptions & { readonly smart?: boolean }) => {
		// Settings is a full-page mode, never an MP tab.
		if (isSettingsAddress(address)) {
			atomRegistry.set(settingsAddressAtom, address);
			recordNav({ kind: "settings", address });
			return;
		}
		// Workspace-level overviews (Threads, Projects, Usage) render over the stage, never as MP tabs.
		if (isWorkspaceViewAddress(address)) {
			atomRegistry.set(settingsAddressAtom, null);
			atomRegistry.set(workspaceViewAtom, address);
			recordNav({ kind: "view", address });
			return;
		}
		const where = options?.where;
		const focus = options?.focus ?? true;
		// Opening any session/newtab leaves full-page Settings and workspace overviews when focusing.
		if (focus) {
			if (atomRegistry.get(settingsAddressAtom) !== null) {
				atomRegistry.set(settingsAddressAtom, null);
			}
			if (atomRegistry.get(workspaceViewAtom) !== null) {
				atomRegistry.set(workspaceViewAtom, null);
			}
		}
		const tabs = getTabs();
		const activeTab = tabs.find((t) => t.id === getActiveTabId()) ?? tabs[0];

		// Extras view resolution (e.g. codework://changes/...)
		if (where === "right" || where === "bottom") {
			const extraView = registry.resolveView(address, "extras");
			if (extraView !== undefined && activeTab !== undefined) {
				openExtraInPane(activeTab.id, activeTab.focused, extraView.id, where);
				return;
			}
		} else {
			const directExtra = registry.resolveView(address, "extras");
			const directMp = registry.resolveView(address, "mp");
			if (directExtra !== undefined && directMp === undefined && activeTab !== undefined) {
				openExtraInPane(activeTab.id, activeTab.focused, directExtra.id);
				return;
			}
		}

		// Split in active tab
		if (where === "split-right" || where === "split-down") {
			if (activeTab !== undefined) {
				splitPane(activeTab.id, activeTab.focused, where === "split-right" ? "horizontal" : "vertical", address, {
					focus,
					params: options?.params,
				});
				return;
			}
			newTab(address, { focus, params: options?.params });
			return;
		}

		// Replace active pane in-place
		if (where === "current" && activeTab !== undefined) {
			replacePaneAddress(activeTab.id, activeTab.focused, address, { params: options?.params });
			if (focus) focusPane(activeTab.id, activeTab.focused, "mp");
			return;
		}

		// Explicit new tab
		if (where === "tab") {
			newTab(address, { focus, params: options?.params });
			return;
		}

		// Smart default (e.g. LP plain click):
		// 1. Focus existing MP tab/pane if already open.
		// 2. Else load into focused pane if it is `codework://newtab`.
		// 3. Else open a new MP tab.
		const existing = findPaneByAddress(tabs, address);
		if (existing !== undefined) {
			if (focus) focusPane(existing.tab.id, existing.pane.id, "mp");
			return;
		}
		if (activeTab !== undefined) {
			const focusedPane = findPane(activeTab.layout, activeTab.focused);
			if (
				focusedPane !== undefined &&
				(focusedPane.address.split("?")[0] ?? focusedPane.address) === NEWTAB_ADDRESS
			) {
				replacePaneAddress(activeTab.id, focusedPane.id, address, { params: options?.params });
				if (focus) focusPane(activeTab.id, focusedPane.id, "mp");
				return;
			}
		}
		newTab(address, { focus, params: options?.params });
	};

	const closeTab = (tabId: string) => {
		const tabs = getTabs();
		const idx = tabs.findIndex((t) => t.id === tabId);
		if (idx === -1) return;
		const closing = tabs[idx]!;
		const closedStack = [closing, ...atomRegistry.get(closedTabsAtom)].slice(0, 20);
		atomRegistry.set(closedTabsAtom, closedStack);
		cleanupClosedResources(new Set([tabId]), new Set(listPanes(closing.layout).map((p) => p.id)));

		const remaining = tabs.filter((t) => t.id !== tabId);
		// Only spawn a fresh codework://newtab when 0 tabs remain; closing the last unpinned tab
		// while pinned tabs exist focuses the nearest pinned tab.
		if (remaining.length === 0) {
			const freshPane = makePaneForAddress(NEWTAB_ADDRESS);
			const freshTab: Tab = {
				id: makeId("tab"),
				pos: 0,
				pinned: false,
				layout: freshPane,
				focused: freshPane.id,
			};
			setTabsState([freshTab]);
			persistBatch({ upserts: [freshTab], deletes: [tabId], order: [freshTab.id] });
			setActiveTab(freshTab.id);
			atomRegistry.set(activeRegionAtom, "mp");
			recordActivePane(freshTab.id);
			return;
		}
		const normalized = setTabsState(remaining);
		persistBatch({ upserts: [], deletes: [tabId], order: normalized.map((t) => t.id) });
		if (getActiveTabId() === tabId) {
			const nextTab = normalized[Math.min(idx, normalized.length - 1)]!;
			setActiveTab(nextTab.id);
			recordActivePane(nextTab.id);
		}
	};

	const closeOthers = (tabId: string) => {
		const tabs = getTabs();
		const deletes = tabs.filter((t) => t.id !== tabId && !t.pinned).map((t) => t.id);
		if (deletes.length === 0) return;
		const deleteSet = new Set(deletes);
		const closed = tabs.filter((t) => deleteSet.has(t.id));
		atomRegistry.set(closedTabsAtom, [...closed, ...atomRegistry.get(closedTabsAtom)].slice(0, 20));
		cleanupClosedResources(deleteSet, new Set(closed.flatMap((t) => listPanes(t.layout).map((p) => p.id))));
		const remaining = setTabsState(tabs.filter((t) => !deleteSet.has(t.id)));
		persistBatch({ upserts: [], deletes, order: remaining.map((t) => t.id) });
		atomRegistry.set(workspaceViewAtom, null);
		atomRegistry.set(settingsAddressAtom, null);
		setActiveTab(tabId);
		recordActivePane(tabId);
	};

	const closeRight = (tabId: string) => {
		const tabs = getTabs();
		const idx = tabs.findIndex((t) => t.id === tabId);
		if (idx === -1) return;
		const deletes = tabs
			.slice(idx + 1)
			.filter((t) => !t.pinned)
			.map((t) => t.id);
		if (deletes.length === 0) return;
		const deleteSet = new Set(deletes);
		const closed = tabs.filter((t) => deleteSet.has(t.id));
		atomRegistry.set(closedTabsAtom, [...closed, ...atomRegistry.get(closedTabsAtom)].slice(0, 20));
		cleanupClosedResources(deleteSet, new Set(closed.flatMap((t) => listPanes(t.layout).map((p) => p.id))));
		const remaining = setTabsState(tabs.filter((t) => !deleteSet.has(t.id)));
		persistBatch({ upserts: [], deletes, order: remaining.map((t) => t.id) });
		if (getActiveTabId() !== undefined && deleteSet.has(getActiveTabId()!)) {
			setActiveTab(tabId);
			recordActivePane(tabId);
		}
	};

	const reopenClosedTab = () => {
		const stack = atomRegistry.get(closedTabsAtom);
		if (stack.length === 0) return;
		const [restored, ...rest] = stack;
		if (restored === undefined) return;
		atomRegistry.set(closedTabsAtom, rest);
		const tabs = getTabs();
		const exists = tabs.some((t) => t.id === restored.id);
		const toInsert: Tab = exists ? { ...restored, id: makeId("tab") } : restored;
		const next = setTabsState([...tabs, toInsert]);
		const saved = next.find((t) => t.id === toInsert.id) ?? toInsert;
		persistBatch({ upserts: [saved], deletes: [], order: next.map((t) => t.id) });
		atomRegistry.set(workspaceViewAtom, null);
		atomRegistry.set(settingsAddressAtom, null);
		setActiveTab(saved.id);
		atomRegistry.set(activeRegionAtom, "mp");
		recordActivePane(saved.id);
	};

	const pinTab = (tabId: string, pinned?: boolean) => {
		const tabs = getTabs();
		const target = tabs.find((t) => t.id === tabId);
		if (target === undefined) return;
		const nextPinned = pinned ?? !target.pinned;
		if (nextPinned === target.pinned) return;
		const updated: Tab = { ...target, pinned: nextPinned };
		const next = setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		const saved = next.find((t) => t.id === tabId) ?? updated;
		persistBatch({ upserts: [saved], deletes: [], order: next.map((t) => t.id) });
	};

	const duplicateTab = (tabId: string) => {
		const tabs = getTabs();
		const idx = tabs.findIndex((t) => t.id === tabId);
		if (idx === -1) return;
		const source = tabs[idx]!;
		const cloned = cloneLayoutFresh(source.layout, source.focused);
		const dup: Tab = {
			id: makeId("tab"),
			pos: idx + 1,
			pinned: false,
			...(source.label === undefined ? {} : { label: source.label }),
			layout: cloned.layout,
			focused: cloned.focused,
		};
		// When duplicating a pinned tab, insert immediately after the pinned prefix.
		const pinnedCount = tabs.filter((t) => t.pinned).length;
		const insertAt = source.pinned ? pinnedCount : idx + 1;
		const raw = [...tabs.slice(0, insertAt), dup, ...tabs.slice(insertAt)];
		const normalized = setTabsState(raw);
		const saved = normalized.find((t) => t.id === dup.id) ?? dup;
		persistBatch({ upserts: [saved], deletes: [], order: normalized.map((t) => t.id) });
		atomRegistry.set(workspaceViewAtom, null);
		atomRegistry.set(settingsAddressAtom, null);
		setActiveTab(saved.id);
		atomRegistry.set(activeRegionAtom, "mp");
		recordActivePane(saved.id);
	};

	const renameTab = (tabId: string, label: string | undefined) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const trimmed = label?.trim();
		const updated: Tab = {
			id: tab.id,
			pos: tab.pos,
			pinned: tab.pinned,
			...(trimmed === undefined || trimmed === "" ? {} : { label: trimmed }),
			layout: tab.layout,
			focused: tab.focused,
			...(tab.zoomed === undefined ? {} : { zoomed: tab.zoomed }),
		};
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
	};

	const reorderTabs = (orderedIds: ReadonlyArray<string>) => {
		const tabs = getTabs();
		const byId = new Map(tabs.map((t) => [t.id, t]));
		const ordered: Array<Tab> = [];
		for (const id of orderedIds) {
			const tab = byId.get(id);
			if (tab !== undefined) {
				ordered.push(tab);
				byId.delete(id);
			}
		}
		for (const leftover of byId.values()) ordered.push(leftover);
		const normalized = setTabsState(ordered);
		persistBatch({ upserts: [], deletes: [], order: normalized.map((t) => t.id) });
	};

	const closePane = (tabId: string, paneId: string) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const nextLayout = removeLayoutPane(tab.layout, paneId);
		if (nextLayout === null) {
			closeTab(tabId);
			return;
		}
		cleanupClosedResources(new Set(), new Set([paneId]));
		const remainingPanes = listPanes(nextLayout);
		const nextFocused = remainingPanes.some((p) => p.id === tab.focused) ? tab.focused : remainingPanes[0]!.id;
		const nextZoomed = tab.zoomed?.paneId === paneId ? undefined : tab.zoomed;
		const updated: Tab = {
			id: tab.id,
			pos: tab.pos,
			pinned: tab.pinned,
			...(tab.label === undefined ? {} : { label: tab.label }),
			layout: nextLayout,
			focused: nextFocused,
			...(nextZoomed === undefined ? {} : { zoomed: nextZoomed }),
		};
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		if (getActiveTabId() === tabId) recordActivePane(tabId);
	};

	const popOutPane = (tabId: string, paneId: string) => {
		const tabs = getTabs();
		const idx = tabs.findIndex((t) => t.id === tabId);
		if (idx === -1) return;
		const source = tabs[idx]!;
		if (countPanes(source.layout) <= 1) return;
		const extracted = findPane(source.layout, paneId);
		if (extracted === undefined) return;
		const remainingLayout = removeLayoutPane(source.layout, paneId);
		if (remainingLayout === null) return;
		const remainingPanes = listPanes(remainingLayout);
		const updatedSource: Tab = {
			...source,
			layout: remainingLayout,
			focused: remainingPanes.some((p) => p.id === source.focused) ? source.focused : remainingPanes[0]!.id,
			zoomed: undefined,
		};
		const poppedTab: Tab = {
			id: makeId("tab"),
			pos: idx + 1,
			pinned: false,
			layout: { ...extracted, maximized: undefined },
			focused: extracted.id,
		};
		const pinnedCount = tabs.filter((t) => t.pinned).length;
		const insertAt = source.pinned ? pinnedCount : idx + 1;
		const raw = tabs.map((t) => (t.id === tabId ? updatedSource : t));
		const next = setTabsState([...raw.slice(0, insertAt), poppedTab, ...raw.slice(insertAt)]);
		const savedSource = next.find((t) => t.id === updatedSource.id) ?? updatedSource;
		const savedPopped = next.find((t) => t.id === poppedTab.id) ?? poppedTab;
		persistBatch({ upserts: [savedSource, savedPopped], deletes: [], order: next.map((t) => t.id) });
		atomRegistry.set(workspaceViewAtom, null);
		atomRegistry.set(settingsAddressAtom, null);
		setActiveTab(savedPopped.id);
		atomRegistry.set(activeRegionAtom, "mp");
		recordActivePane(savedPopped.id);
	};

	const popAllPanesToTabs = (tabId: string) => {
		const tabs = getTabs();
		const idx = tabs.findIndex((t) => t.id === tabId);
		if (idx === -1) return;
		const source = tabs[idx]!;
		const panes = listPanes(source.layout);
		if (panes.length <= 1) return;
		const first = panes[0]!;
		const updatedSource: Tab = {
			...source,
			layout: { ...first, maximized: undefined },
			focused: first.id,
			zoomed: undefined,
		};
		const extraTabs: Array<Tab> = panes.slice(1).map((pane, offset) => ({
			id: makeId("tab"),
			pos: idx + 1 + offset,
			pinned: false,
			layout: { ...pane, maximized: undefined },
			focused: pane.id,
		}));
		const pinnedCount = tabs.filter((t) => t.pinned).length;
		const insertAt = source.pinned ? pinnedCount : idx + 1;
		const raw = tabs.map((t) => (t.id === tabId ? updatedSource : t));
		const next = setTabsState([...raw.slice(0, insertAt), ...extraTabs, ...raw.slice(insertAt)]);
		const upserts = [updatedSource, ...extraTabs].map((t) => next.find((n) => n.id === t.id) ?? t);
		persistBatch({ upserts, deletes: [], order: next.map((t) => t.id) });
	};

	const resizeSplit = (tabId: string, path: ReadonlyArray<number>, ratios: ReadonlyArray<number>) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const nextLayout = updateSplitRatiosAtPath(tab.layout, path, ratios);
		const updated: Tab = { ...tab, layout: nextLayout };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
	};

	const toggleDock = (tabId: string, paneId: string, side: "rp" | "bp") => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const pane = findPane(tab.layout, paneId);
		if (pane === undefined) return;
		const context = resolveViewKind(pane.address).context;
		const extras = registry.extrasForContext(context);
		if (extras.length === 0) return;

		const opening = !pane[side].opened;
		const nextLayout = updatePane(tab.layout, paneId, (p) => {
			const dock = p[side];
			const nextMaximized = !opening && p.maximized === side ? undefined : p.maximized;
			return {
				...p,
				maximized: nextMaximized,
				[side]: { ...dock, opened: opening },
			};
		});
		const nextZoomed =
			!opening && tab.zoomed?.paneId === paneId && tab.zoomed.target === side ? undefined : tab.zoomed;
		const updated: Tab = { ...tab, layout: nextLayout, zoomed: nextZoomed };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		const updatedPane = findPane(nextLayout, paneId);
		if (updatedPane) persistDockDefault(context, updatedPane);
		atomRegistry.set(activeRegionAtom, opening ? side : "mp");
	};

	const activateDockTab = (tabId: string, paneId: string, side: "rp" | "bp", dockPaneIdx: number, viewId: string) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const nextLayout = updatePane(tab.layout, paneId, (p) => {
			const dock = p[side];
			const panes = toDockPanes(dock.panes.map((dp, idx) => (idx === dockPaneIdx ? { ...dp, active: viewId } : dp)));
			return { ...p, [side]: { ...dock, opened: true, focused: dockPaneIdx, panes } };
		});
		const updated: Tab = { ...tab, layout: nextLayout };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		atomRegistry.set(activeRegionAtom, side);
	};

	const closeDockTab = (tabId: string, paneId: string, side: "rp" | "bp", dockPaneIdx: number, viewId: string) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		let context: ViewContext = "none";
		let anyTabsRemaining = false;
		const nextLayout = updatePane(tab.layout, paneId, (p) => {
			context = resolveViewKind(p.address).context;
			const dock = p[side];
			const nextPanes = dock.panes
				.map((dp, idx) => {
					if (idx !== dockPaneIdx) return dp;
					const remaining = dp.tabs.filter((id) => id !== viewId);
					const nextActive = dp.active === viewId ? remaining[0] : dp.active;
					return {
						...dp,
						tabs: remaining,
						...(nextActive === undefined ? { active: undefined } : { active: nextActive }),
					};
				})
				.filter((dp, _idx, arr) => arr.length === 1 || dp.tabs.length > 0);
			const anyTabs = nextPanes.some((dp) => dp.tabs.length > 0);
			anyTabsRemaining = anyTabs;
			const normalizedPanes = toDockPanes(
				nextPanes.length === 0
					? [{ tabs: [], ratio: 1 }]
					: nextPanes.map((dp) => ({ ...dp, ratio: 1 / nextPanes.length })),
			);
			return {
				...p,
				maximized: !anyTabs && p.maximized === side ? undefined : p.maximized,
				[side]: {
					...dock,
					opened: dock.opened,
					panes: normalizedPanes,
					focused: Math.min(dock.focused, normalizedPanes.length - 1),
				},
			};
		});
		const updatedPane = findPane(nextLayout, paneId);
		const nextZoomed =
			!anyTabsRemaining && tab.zoomed?.paneId === paneId && tab.zoomed.target === side ? undefined : tab.zoomed;
		const updated: Tab = { ...tab, layout: nextLayout, zoomed: nextZoomed };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		if (updatedPane) persistDockDefault(context, updatedPane);
	};

	const moveExtraTab = (tabId: string, paneId: string, from: "rp" | "bp", to: "rp" | "bp", viewId: string) => {
		if (from === to) return;
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		let context: ViewContext = "none";
		const nextLayout = updatePane(tab.layout, paneId, (p) => {
			context = resolveViewKind(p.address).context;
			const src = p[from];
			const srcPanes = src.panes
				.map((dp) => {
					const remaining = dp.tabs.filter((id) => id !== viewId);
					const nextActive = dp.active === viewId ? remaining[0] : dp.active;
					return {
						...dp,
						tabs: remaining,
						...(nextActive === undefined ? { active: undefined } : { active: nextActive }),
					};
				})
				.filter((dp, _idx, arr) => arr.length === 1 || dp.tabs.length > 0);
			const srcHas = srcPanes.some((dp) => dp.tabs.length > 0);
			const nextSrc: PaneDock = {
				...src,
				opened: srcHas ? src.opened : false,
				panes: toDockPanes(srcPanes.length === 0 ? [{ tabs: [], ratio: 1 }] : srcPanes),
				focused: Math.min(src.focused, Math.max(0, srcPanes.length - 1)),
			};

			const dst = p[to];
			const dstIdx = Math.min(Math.max(dst.focused, 0), dst.panes.length - 1);
			const dstPanes = toDockPanes(
				dst.panes.map((dp, idx) =>
					idx === dstIdx
						? { ...dp, tabs: dp.tabs.includes(viewId) ? dp.tabs : [...dp.tabs, viewId], active: viewId }
						: dp,
				),
			);
			const nextDst: PaneDock = { ...dst, opened: true, panes: dstPanes, focused: dstIdx };
			return {
				...p,
				maximized: !srcHas && p.maximized === from ? undefined : p.maximized,
				[from]: nextSrc,
				[to]: nextDst,
			};
		});
		const updated: Tab = { ...tab, layout: nextLayout };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		const updatedPane = findPane(nextLayout, paneId);
		if (updatedPane) persistDockDefault(context, updatedPane);
		updatePrefs({
			dockOverrides: {
				...getPrefs().dockOverrides,
				[parseDockTabId(viewId).viewId]: to === "bp" ? "bottom" : "right",
			},
		});
		atomRegistry.set(activeRegionAtom, to);
	};

	const splitDock = (tabId: string, paneId: string, side: "rp" | "bp", viewId?: string) => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const pane = findPane(tab.layout, paneId);
		if (pane === undefined) return;
		const dock = pane[side];
		if (dock.panes.length >= MAX_DOCK_PANES) {
			toast.info(`Maximum ${MAX_DOCK_PANES} split panes per dock.`);
			return;
		}
		const targetView = viewId ?? dock.panes[0]?.active ?? dock.panes[0]?.tabs[0];
		if (targetView === undefined) return;
		const nextPanes: PaneDock["panes"] = [
			{ ...dock.panes[0]!, ratio: 0.5 },
			{ tabs: [targetView], active: targetView, ratio: 0.5 },
		];
		const nextLayout = updatePane(tab.layout, paneId, (p) => ({
			...p,
			[side]: { ...dock, opened: true, panes: nextPanes, focused: 1 },
		}));
		const updated: Tab = { ...tab, layout: nextLayout };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
	};

	const resizeDock = (tabId: string, paneId: string, side: "rp" | "bp", size: number) => {
		const min = side === "rp" ? RP_MIN_WIDTH : BP_MIN_HEIGHT;
		const max = side === "rp" ? RP_MAX_WIDTH : BP_MAX_HEIGHT;
		const clamped = Math.round(Math.max(min, Math.min(max, size)));
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const nextLayout = updatePane(tab.layout, paneId, (p) => ({
			...p,
			[side]: { ...p[side], size: clamped },
		}));
		const updated: Tab = { ...tab, layout: nextLayout };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
		const updatedPane = findPane(nextLayout, paneId);
		if (updatedPane) persistDockDefault(resolveViewKind(updatedPane.address).context, updatedPane);
	};

	const toggleMaximize = (tabId: string, paneId: string, target: "rp" | "bp") => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const nextLayout = updatePane(tab.layout, paneId, (p) => ({
			...p,
			maximized: p.maximized === target ? undefined : target,
		}));
		// Single-owner maximize/zoom: setting per-pane maximized clears full-tab zoomed.
		const updated: Tab = { ...tab, layout: nextLayout, zoomed: undefined };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
	};

	const toggleZoom = (tabId: string, paneId: string, target: "pane" | "rp" | "bp") => {
		const tabs = getTabs();
		const tab = tabs.find((t) => t.id === tabId);
		if (tab === undefined) return;
		const same = tab.zoomed?.paneId === paneId && tab.zoomed.target === target;
		const nextZoomed: TabZoom | undefined = same ? undefined : { paneId, target };
		const nextLayout = updatePane(tab.layout, paneId, (p) => (p.maximized ? { ...p, maximized: undefined } : p));
		const updated: Tab = { ...tab, layout: nextLayout, zoomed: nextZoomed };
		setTabsState(tabs.map((t) => (t.id === tabId ? updated : t)));
		scheduleTabPut(updated);
	};

	const toggleLp = () => {
		updatePrefs({ lpOpened: !getPrefs().lpOpened });
	};

	const setLpWidth = (width: number) => {
		const clamped = Math.round(Math.max(180, Math.min(420, width)));
		updatePrefs({ lpWidth: clamped });
	};

	const closeActive = () => {
		if (atomRegistry.get(settingsAddressAtom) !== null) {
			closeSettings();
			return;
		}
		if (atomRegistry.get(workspaceViewAtom) !== null) {
			atomRegistry.set(workspaceViewAtom, null);
			recordActivePane();
			return;
		}
		const tabs = getTabs();
		const activeTab = tabs.find((t) => t.id === getActiveTabId()) ?? tabs[0];
		if (activeTab === undefined) return;
		const region = atomRegistry.get(activeRegionAtom);
		const pane = findPane(activeTab.layout, activeTab.focused);
		if (pane !== undefined && (region === "rp" || region === "bp") && pane[region].opened) {
			const dock = pane[region];
			const dp = dock.panes[dock.focused] ?? dock.panes[0];
			const activeExtra = dp?.active ?? dp?.tabs[0];
			if (activeExtra !== undefined) {
				closeDockTab(activeTab.id, pane.id, region, dock.focused, activeExtra);
				return;
			}
			toggleDock(activeTab.id, pane.id, region);
			return;
		}
		if (countPanes(activeTab.layout) > 1) {
			closePane(activeTab.id, activeTab.focused);
			return;
		}
		if (activeTab.pinned && tabs.length > 1) {
			toast.info("Pinned tab — use the tab menu to unpin or close.");
			return;
		}
		closeTab(activeTab.id);
	};

	const setStatus = (record: StatusRecord) => {
		const key = statusScopeKey(record.scope);
		const prev = atomRegistry.get(statusStoreAtom);
		const existing = prev.get(key) ?? [];
		if (record.state === "clear") {
			if (existing.length === 0) return;
			const prefix = `${record.id}/`;
			const filtered = existing.filter((item) => item.id !== record.id && !item.id.startsWith(prefix));
			if (filtered.length === existing.length) return;
			const map = new Map(prev);
			if (filtered.length === 0) map.delete(key);
			else map.set(key, filtered);
			atomRegistry.set(statusStoreAtom, map);
			return;
		}
		const prevEntry = existing.find((item) => item.id === record.id);
		const nextMsg = record.msg?.slice(0, 240);
		if (
			prevEntry !== undefined &&
			prevEntry.state === record.state &&
			prevEntry.kind === record.kind &&
			prevEntry.msg === nextMsg &&
			prevEntry.progress === record.progress
		) {
			return;
		}
		const entry: ScopedStatus = {
			id: record.id,
			state: record.state,
			...(record.kind === undefined ? {} : { kind: record.kind }),
			...(nextMsg === undefined ? {} : { msg: nextMsg }),
			...(record.progress === undefined ? {} : { progress: record.progress }),
			updatedAt: Date.now(),
		};
		const map = new Map(prev);
		const next = [...existing.filter((item) => item.id !== record.id), entry].slice(-MAX_STATUS_PER_SCOPE);
		map.set(key, next);
		atomRegistry.set(statusStoreAtom, map);
	};

	const clearStatus = (scope: StatusScope, id?: string) => {
		const key = statusScopeKey(scope);
		const prev = atomRegistry.get(statusStoreAtom);
		const existing = prev.get(key);
		if (existing === undefined) return;
		if (id === undefined) {
			const map = new Map(prev);
			map.delete(key);
			atomRegistry.set(statusStoreAtom, map);
			return;
		}
		const prefix = `${id}/`;
		const filtered = existing.filter((item) => item.id !== id && !item.id.startsWith(prefix));
		if (filtered.length === existing.length) return;
		const map = new Map(prev);
		if (filtered.length === 0) map.delete(key);
		else map.set(key, filtered);
		atomRegistry.set(statusStoreAtom, map);
	};

	const drainQueue = async () => {
		if (drainingQueue) return;
		drainingQueue = true;
		try {
			while (queuedCommands.length > 0) {
				const item = queuedCommands.shift()!;
				const cmd = registry.getCommand(item.command);
				if (cmd === undefined) {
					queuedCommands.length = 0;
					return;
				}
				await cmd.run(item.args);
			}
		} catch {
			queuedCommands.length = 0;
		} finally {
			drainingQueue = false;
		}
	};

	const api: ShellApi = {
		open: (address, opts) => openAddress(address, opts),
		queue: (command, args) => {
			queuedCommands.push({ command, ...(args === undefined ? {} : { args }) });
			void drainQueue();
		},
		status: {
			set: setStatus,
			clear: clearStatus,
		},
	};

	const boot = async () => {
		if (atomRegistry.get(shellReadyAtom)) return;
		if (inFlightBoot !== null) return inFlightBoot;
		inFlightBoot = (async () => {
			try {
				const pending = prefetchedBoot;
				prefetchedBoot = null;
				const [loadedTabs, loadedDocks, loadedPrefs] = await (pending ??
					Promise.all([
						runRpc(atomRegistry, (client) => client("tabs.list", undefined)).catch(
							() => [] as ReadonlyArray<Tab>,
						),
						runRpc(atomRegistry, (client) => client("dock.list", undefined)).catch(
							() => [] as ReadonlyArray<DockDefault>,
						),
						runRpc(atomRegistry, (client) => client("prefs.get", undefined)).catch(() => null),
					]));

				const dockMap = new Map<string, DockDefault>();
				for (const d of loadedDocks) dockMap.set(d.context, d);
				atomRegistry.set(dockDefaultsAtom, dockMap);

				const mergedPrefs: Prefs = loadedPrefs ?? getPrefs();
				atomRegistry.set(prefsAtom, mergedPrefs);
				if (atomRegistry.get(colorSchemeAtom) !== mergedPrefs.theme) {
					atomRegistry.set(colorSchemeAtom, mergedPrefs.theme);
				}
				const loadedSkin = mergedPrefs.skin ?? DEFAULT_SKIN;
				if (atomRegistry.get(skinAtom) !== loadedSkin) {
					atomRegistry.set(skinAtom, loadedSkin);
				}
				applyBootPrefs(mergedPrefs);

				const usableTabs = loadedTabs.filter(
					(tab) => !listPanes(tab.layout).every((p) => isNonTabAddress(p.address)),
				);
				const droppedIds = loadedTabs
					.filter((tab) => listPanes(tab.layout).every((p) => isNonTabAddress(p.address)))
					.map((tab) => tab.id);

				if (usableTabs.length === 0) {
					const freshPane = makePaneForAddress(NEWTAB_ADDRESS);
					const freshTab: Tab = {
						id: makeId("tab"),
						pos: 0,
						pinned: false,
						layout: freshPane,
						focused: freshPane.id,
					};
					setTabsState([freshTab]);
					persistBatch({ upserts: [freshTab], deletes: droppedIds, order: [freshTab.id] });
					setActiveTab(freshTab.id);
					recordNav({ kind: "pane", tabId: freshTab.id, paneId: freshPane.id, address: freshPane.address });
				} else {
					const normalized = setTabsState(usableTabs);
					if (droppedIds.length > 0) {
						persistBatch({ upserts: [], deletes: droppedIds, order: normalized.map((t) => t.id) });
					}
					const initialActive =
						mergedPrefs.activeTabId !== undefined && normalized.some((t) => t.id === mergedPrefs.activeTabId)
							? mergedPrefs.activeTabId
							: normalized[0]!.id;
					setActiveTab(initialActive);
					recordActivePane(initialActive);
				}
				atomRegistry.set(shellReadyAtom, true);
			} finally {
				inFlightBoot = null;
			}
		})();
		return inFlightBoot;
	};

	return {
		registry,
		atomRegistry,
		boot,
		flushPending,
		setResizing: (active) => {
			isResizingNow = active;
			if (!active) flushPending();
		},
		setPaneMeta: (paneId, meta) => {
			const prev = atomRegistry.get(paneMetaAtom);
			const existing = prev.get(paneId);
			if (
				existing !== undefined &&
				existing.title === meta.title &&
				existing.badge === meta.badge &&
				existing.icon === meta.icon
			) {
				return;
			}
			const next = new Map(prev);
			next.set(paneId, meta);
			atomRegistry.set(paneMetaAtom, next);
			// Cache last title onto PaneNode so cold-boot & dehydrated tabs keep `<project> / <title>`.
			if (meta.title !== undefined && meta.title !== "") {
				const tabs = getTabs();
				for (const tab of tabs) {
					const pane = findPane(tab.layout, paneId);
					if (pane !== undefined && pane.title !== meta.title) {
						const updated: Tab = {
							...tab,
							layout: updatePane(tab.layout, paneId, (p) => ({ ...p, title: meta.title })),
						};
						setTabsState(tabs.map((t) => (t.id === tab.id ? updated : t)));
						scheduleTabPut(updated);
						break;
					}
				}
			}
		},
		markTabDirty: (tabId, dirty) => {
			const prev = atomRegistry.get(dirtyTabsAtom);
			if (prev.has(tabId) === dirty) return;
			const next = new Set(prev);
			if (dirty) next.add(tabId);
			else next.delete(tabId);
			atomRegistry.set(dirtyTabsAtom, next);
		},
		markPaneDirty: (paneId, dirty) => {
			const owner = getTabs().find((t) => findPane(t.layout, paneId) !== undefined);
			if (owner === undefined) return;
			const prev = atomRegistry.get(dirtyTabsAtom);
			if (prev.has(owner.id) === dirty) return;
			const next = new Set(prev);
			if (dirty) next.add(owner.id);
			else next.delete(owner.id);
			atomRegistry.set(dirtyTabsAtom, next);
		},
		markSessionUnread: (sessionId) => {
			const prev = atomRegistry.get(unreadSessionsAtom);
			if (prev.has(sessionId)) return;
			const next = new Set(prev);
			next.add(sessionId);
			atomRegistry.set(unreadSessionsAtom, next);
		},
		clearSessionUnread: (sessionId) => {
			const prev = atomRegistry.get(unreadSessionsAtom);
			if (!prev.has(sessionId)) return;
			const next = new Set(prev);
			next.delete(sessionId);
			atomRegistry.set(unreadSessionsAtom, next);
		},
		setActiveRegion: (region) => atomRegistry.set(activeRegionAtom, region),
		focusTab,
		cycleTab,
		focusPane,
		cycleSplitPane,
		openAddress,
		replacePaneAddress,
		replacePaneById,
		newTab,
		closeTab,
		closeOthers,
		closeRight,
		reopenClosedTab,
		pinTab,
		duplicateTab,
		renameTab,
		reorderTabs,
		splitPane,
		closePane,
		popOutPane,
		popAllPanesToTabs,
		resizeSplit,
		toggleDock,
		openExtraInPane,
		activateDockTab,
		closeDockTab,
		moveExtraTab,
		splitDock,
		resizeDock,
		toggleMaximize,
		toggleZoom,
		unzoomActive: () => {
			const tabs = getTabs();
			const activeTab = tabs.find((t) => t.id === getActiveTabId());
			if (activeTab === undefined) return false;
			if (activeTab.zoomed !== undefined) {
				const updated: Tab = { ...activeTab, zoomed: undefined };
				setTabsState(tabs.map((t) => (t.id === activeTab.id ? updated : t)));
				scheduleTabPut(updated);
				return true;
			}
			const pane = findPane(activeTab.layout, activeTab.focused);
			if (pane?.maximized !== undefined) {
				const nextLayout = updatePane(activeTab.layout, pane.id, (p) => ({ ...p, maximized: undefined }));
				const updated: Tab = { ...activeTab, layout: nextLayout };
				setTabsState(tabs.map((t) => (t.id === activeTab.id ? updated : t)));
				scheduleTabPut(updated);
				return true;
			}
			return false;
		},
		toggleLp,
		setLpWidth,
		updatePrefs,
		applyPrefs,
		closeSettings,
		navBack,
		navForward,
		closeActive,
		api,
	};
}
