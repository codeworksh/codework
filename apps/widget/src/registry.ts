import { createContext, useContext, useSyncExternalStore } from "react";
import { required } from "./interact.ts";
import type {
	AnySlotContribution,
	Command,
	NavItem,
	SettingsSection,
	SlotContribution,
	SlotName,
	View,
	ViewContext,
	ViewPriority,
	WidgetBundle,
} from "./widget.ts";

const PRIORITY_RANK: Readonly<Record<ViewPriority, number>> = {
	override: 3,
	builtin: 2,
	fallback: 1,
};

const compiledGlobs = new Map<string, RegExp>();

function globRegex(pattern: string): RegExp {
	let re = compiledGlobs.get(pattern);
	if (re === undefined) {
		const escaped = pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "__CW_GLOBSTAR__")
			.replace(/\*/g, "[^/]*")
			.replace(/__CW_GLOBSTAR__/g, ".*");
		re = new RegExp(`^${escaped}$`);
		compiledGlobs.set(pattern, re);
	}
	return re;
}

/**
 * Matches a `codework://...` address against a glob pattern (`*` within one path segment,
 * `**` across segments). Query strings are ignored when matching globs.
 */
export function matchAddressGlob(pattern: string, address: string): boolean {
	const q = address.indexOf("?");
	const cleanAddress = q === -1 ? address : address.slice(0, q);
	return globRegex(pattern).test(cleanAddress);
}

/** Specificity score so more concrete globs win within the same priority band. */
function globSpecificity(pattern: string): number {
	const starStar = (pattern.match(/\*\*/g) ?? []).length;
	const star = (pattern.replace(/\*\*/g, "").match(/\*/g) ?? []).length;
	return pattern.length * 10 - starStar * 100 - star * 10;
}

export interface Registry {
	register(bundle: WidgetBundle): () => void;
	registerView(view: View): () => void;
	registerCommand(command: Command): () => void;
	registerSlot(contribution: AnySlotContribution): () => void;
	getView(id: string): View | undefined;
	views(target?: "mp" | "extras"): ReadonlyArray<View>;
	extrasForContext(context: ViewContext): ReadonlyArray<View>;
	resolveView(address: string, target?: "mp" | "extras"): View | undefined;
	navItems(section?: NavItem["section"]): ReadonlyArray<NavItem>;
	commands(): ReadonlyArray<Command>;
	getCommand(id: string): Command | undefined;
	settingsSections(): ReadonlyArray<SettingsSection>;
	slots<K extends SlotName>(name: K, key?: string): ReadonlyArray<SlotContribution<K>>;
	readonly subscribe: (listener: () => void) => () => void;
	readonly snapshot: () => number;
}

const EMPTY_VIEWS: ReadonlyArray<View> = [];

export function createRegistry(): Registry {
	const viewMap = new Map<string, View>();
	const navMap = new Map<string, NavItem>();
	const commandMap = new Map<string, Command>();
	const settingsMap = new Map<string, SettingsSection>();
	const slotMap = new Map<string, AnySlotContribution>();
	const listeners = new Set<() => void>();
	let version = 0;

	// Per-version memo caches so repeated lookups across Titlebar/Sidebar/Pane/Palette return stable references.
	let viewsCache = new Map<string, ReadonlyArray<View>>();
	let extrasCache = new Map<ViewContext, ReadonlyArray<View>>();
	let navCache = new Map<string, ReadonlyArray<NavItem>>();
	let commandsCache: ReadonlyArray<Command> | undefined;
	let settingsCache: ReadonlyArray<SettingsSection> | undefined;
	let slotsCache = new Map<string, ReadonlyArray<AnySlotContribution>>();
	let resolveCache = new Map<string, View | undefined>();

	const clearCaches = () => {
		viewsCache = new Map();
		extrasCache = new Map();
		navCache = new Map();
		commandsCache = undefined;
		settingsCache = undefined;
		slotsCache = new Map();
		resolveCache = new Map();
	};

	const emit = () => {
		version += 1;
		clearCaches();
		for (const listener of listeners) listener();
	};

	const registerView = (view: View) => {
		for (const glob of view.opens ?? []) globRegex(glob);
		viewMap.set(view.id, view);
		emit();
		return () => {
			if (viewMap.get(view.id) === view) {
				viewMap.delete(view.id);
				emit();
			}
		};
	};

	const registerCommand = (command: Command) => {
		commandMap.set(command.id, command);
		emit();
		return () => {
			if (commandMap.get(command.id) === command) {
				commandMap.delete(command.id);
				emit();
			}
		};
	};

	const registerSlot = (contribution: AnySlotContribution) => {
		const mapKey = `${contribution.slot}::${contribution.key ?? "*"}::${contribution.id}`;
		slotMap.set(mapKey, contribution);
		emit();
		return () => {
			if (slotMap.get(mapKey) === contribution) {
				slotMap.delete(mapKey);
				emit();
			}
		};
	};

	const register = (bundle: WidgetBundle) => {
		const cleanups: Array<() => void> = [];
		for (const view of bundle.views ?? []) {
			for (const glob of view.opens ?? []) globRegex(glob);
			viewMap.set(view.id, view);
			cleanups.push(() => {
				if (viewMap.get(view.id) === view) viewMap.delete(view.id);
			});
		}
		for (const item of bundle.nav ?? []) {
			navMap.set(item.id, item);
			cleanups.push(() => {
				if (navMap.get(item.id) === item) navMap.delete(item.id);
			});
		}
		for (const command of bundle.commands ?? []) {
			commandMap.set(command.id, command);
			cleanups.push(() => {
				if (commandMap.get(command.id) === command) commandMap.delete(command.id);
			});
		}
		for (const section of bundle.settings ?? []) {
			settingsMap.set(section.id, section);
			cleanups.push(() => {
				if (settingsMap.get(section.id) === section) settingsMap.delete(section.id);
			});
		}
		for (const contribution of bundle.slots ?? []) {
			const mapKey = `${contribution.slot}::${contribution.key ?? "*"}::${contribution.id}`;
			slotMap.set(mapKey, contribution);
			cleanups.push(() => {
				if (slotMap.get(mapKey) === contribution) slotMap.delete(mapKey);
			});
		}
		emit();
		return () => {
			for (const undo of cleanups) undo();
			emit();
		};
	};

	const views = (target?: "mp" | "extras"): ReadonlyArray<View> => {
		const key = target ?? "*";
		const cached = viewsCache.get(key);
		if (cached !== undefined) return cached;
		const list = [...viewMap.values()];
		const result = target === undefined ? list : list.filter((view) => view.target === target);
		viewsCache.set(key, result);
		return result;
	};

	const extrasForContext = (context: ViewContext): ReadonlyArray<View> => {
		if (context === "none") return EMPTY_VIEWS;
		const cached = extrasCache.get(context);
		if (cached !== undefined) return cached;
		const result = [...viewMap.values()].filter((view) => view.target === "extras" && view.context === context);
		extrasCache.set(context, result);
		return result;
	};

	const resolveView = (address: string, target?: "mp" | "extras"): View | undefined => {
		const q = address.indexOf("?");
		const cleanAddress = q === -1 ? address : address.slice(0, q);
		const cacheKey = `${target ?? "*"}::${cleanAddress}`;
		// Only cache views without dynamic `canOpen` predicates.
		let hasDynamicCanOpen = false;
		if (resolveCache.has(cacheKey)) {
			return resolveCache.get(cacheKey);
		}
		let winner: { view: View; priority: number; specificity: number } | undefined;
		for (const view of viewMap.values()) {
			if (target !== undefined && view.target !== target) continue;
			if (!view.opens || view.opens.length === 0) continue;
			let bestGlob: number | undefined;
			for (const glob of view.opens) {
				if (!globRegex(glob).test(cleanAddress)) continue;
				const score = globSpecificity(glob);
				if (bestGlob === undefined || score > bestGlob) bestGlob = score;
			}
			if (bestGlob === undefined) continue;
			if (view.canOpen) {
				hasDynamicCanOpen = true;
				if (!view.canOpen(address)) continue;
			}
			const priority = PRIORITY_RANK[view.priority ?? "builtin"];
			if (
				winner === undefined ||
				priority > winner.priority ||
				(priority === winner.priority && bestGlob > winner.specificity)
			) {
				winner = { view, priority, specificity: bestGlob };
			}
		}
		if (!hasDynamicCanOpen) {
			if (resolveCache.size > 256) resolveCache.clear();
			resolveCache.set(cacheKey, winner?.view);
		}
		return winner?.view;
	};

	const navItems = (section?: NavItem["section"]): ReadonlyArray<NavItem> => {
		const key = section ?? "*";
		const cached = navCache.get(key);
		if (cached !== undefined) return cached;
		const list = [...navMap.values()];
		const filtered = section === undefined ? list : list.filter((item) => item.section === section);
		const sorted = filtered.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
		navCache.set(key, sorted);
		return sorted;
	};

	const commands = (): ReadonlyArray<Command> => {
		if (commandsCache === undefined) commandsCache = [...commandMap.values()];
		return commandsCache;
	};
	const getCommand = (id: string): Command | undefined => commandMap.get(id);

	const settingsSections = (): ReadonlyArray<SettingsSection> => {
		if (settingsCache === undefined) {
			settingsCache = [...settingsMap.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
		}
		return settingsCache;
	};

	const slots = <K extends SlotName>(name: K, key?: string): ReadonlyArray<SlotContribution<K>> => {
		const cacheKey = `${name}::${key ?? "*"}`;
		const cached = slotsCache.get(cacheKey);
		if (cached !== undefined) return cached as unknown as ReadonlyArray<SlotContribution<K>>;
		const list: Array<SlotContribution<K>> = [];
		for (const item of slotMap.values()) {
			if (item.slot === name && (key === undefined || item.key === key)) {
				list.push(item as unknown as SlotContribution<K>);
			}
		}
		list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
		slotsCache.set(cacheKey, list as unknown as ReadonlyArray<AnySlotContribution>);
		return list;
	};

	const subscribe = (listener: () => void) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};

	const snapshot = () => version;

	return {
		register,
		registerView,
		registerCommand,
		registerSlot,
		getView: (id) => viewMap.get(id),
		views,
		extrasForContext,
		resolveView,
		navItems,
		commands,
		getCommand,
		settingsSections,
		slots,
		subscribe,
		snapshot,
	};
}

export const RegistryContext = createContext<Registry | null>(null);

export function useRegistry(): Registry {
	const registry = required(useContext(RegistryContext), "useRegistry");
	// Stable function references avoid tearing down & re-subscribing on every render.
	useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot);
	return registry;
}
