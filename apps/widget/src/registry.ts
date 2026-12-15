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

/**
 * Matches a `codework://...` address against a glob pattern (`*` within one path segment,
 * `**` across segments). Query strings are ignored when matching globs.
 */
export function matchAddressGlob(pattern: string, address: string): boolean {
	const cleanAddress = address.split("?")[0] ?? address;
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "__CW_GLOBSTAR__")
		.replace(/\*/g, "[^/]*")
		.replace(/__CW_GLOBSTAR__/g, ".*");
	return new RegExp(`^${escaped}$`).test(cleanAddress);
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
	subscribe(listener: () => void): () => void;
	snapshot(): number;
}

export function createRegistry(): Registry {
	const viewMap = new Map<string, View>();
	const navMap = new Map<string, NavItem>();
	const commandMap = new Map<string, Command>();
	const settingsMap = new Map<string, SettingsSection>();
	const slotMap = new Map<string, AnySlotContribution>();
	const listeners = new Set<() => void>();
	let version = 0;

	const emit = () => {
		version += 1;
		for (const listener of listeners) listener();
	};

	const registerView = (view: View) => {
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
		const list = [...viewMap.values()];
		return target === undefined ? list : list.filter((view) => view.target === target);
	};

	const extrasForContext = (context: ViewContext): ReadonlyArray<View> => {
		if (context === "none") return [];
		return [...viewMap.values()].filter((view) => view.target === "extras" && view.context === context);
	};

	const resolveView = (address: string, target?: "mp" | "extras"): View | undefined => {
		let winner: { view: View; priority: number; specificity: number } | undefined;
		for (const view of viewMap.values()) {
			if (target !== undefined && view.target !== target) continue;
			if (!view.opens || view.opens.length === 0) continue;
			let bestGlob: number | undefined;
			for (const glob of view.opens) {
				if (!matchAddressGlob(glob, address)) continue;
				const score = globSpecificity(glob);
				if (bestGlob === undefined || score > bestGlob) bestGlob = score;
			}
			if (bestGlob === undefined) continue;
			if (view.canOpen && !view.canOpen(address)) continue;
			const priority = PRIORITY_RANK[view.priority ?? "builtin"];
			if (
				winner === undefined ||
				priority > winner.priority ||
				(priority === winner.priority && bestGlob > winner.specificity)
			) {
				winner = { view, priority, specificity: bestGlob };
			}
		}
		return winner?.view;
	};

	const navItems = (section?: NavItem["section"]): ReadonlyArray<NavItem> => {
		const list = [...navMap.values()];
		const filtered = section === undefined ? list : list.filter((item) => item.section === section);
		return filtered.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
	};

	const commands = (): ReadonlyArray<Command> => [...commandMap.values()];
	const getCommand = (id: string): Command | undefined => commandMap.get(id);

	const settingsSections = (): ReadonlyArray<SettingsSection> =>
		[...settingsMap.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

	const slots = <K extends SlotName>(name: K, key?: string): ReadonlyArray<SlotContribution<K>> => {
		const list: Array<SlotContribution<K>> = [];
		for (const item of slotMap.values()) {
			if (item.slot === name && (key === undefined || item.key === key)) {
				list.push(item as unknown as SlotContribution<K>);
			}
		}
		return list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
	};

	const subscribe = (listener: () => void) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};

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
		snapshot: () => version,
	};
}

export const RegistryContext = createContext<Registry | null>(null);

export function useRegistry(): Registry {
	const registry = required(useContext(RegistryContext), "useRegistry");
	useSyncExternalStore(
		(listener) => registry.subscribe(listener),
		() => registry.snapshot(),
		() => registry.snapshot(),
	);
	return registry;
}
