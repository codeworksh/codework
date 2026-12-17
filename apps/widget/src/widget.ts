import type { LucideIcon as Icon } from "lucide-react";
import type { Schema } from "effect";
import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import type { Event, Publish, Request, Synced } from "./event.ts";
import { type Params, required } from "./interact.ts";

export type ViewContext = "session" | "threads" | "none";
export type ViewPriority = "override" | "builtin" | "fallback";
export type DockSide = "right" | "bottom";
export type Region = "lp" | "mp" | "rp" | "bp";

export interface ViewRenderProps {
	readonly paneId: string;
	readonly address: string;
	readonly params: Params;
	readonly compact?: boolean;
}

export interface View {
	readonly id: string;
	readonly target: "mp" | "extras";
	readonly context?: ViewContext;
	readonly defaultDock?: DockSide;
	/** Whether multiple tabs of this view can be open at once (e.g. Terminal). Defaults to false (singleton, e.g. Changes). */
	readonly multiple?: boolean;
	/** Omit from the empty-dock launcher and `+` picker; opened only programmatically or via an address. */
	readonly hidden?: boolean;
	readonly opens?: ReadonlyArray<string>;
	readonly priority?: ViewPriority;
	readonly title: string;
	readonly icon: Icon;
	readonly canOpen?: (address: string) => boolean;
	readonly render: (props: ViewRenderProps) => ReactNode;
}

export interface NavItem {
	readonly id: string;
	readonly section: "primary" | "views" | "footer";
	readonly title: string;
	readonly icon: Icon;
	readonly badge?: () => ReactNode;
	readonly opens?: string;
	readonly onSelect?: () => void;
	readonly order?: number;
}

export type CommandRisk = "read" | "ui" | "host";

export interface CommandWhen {
	readonly region?: Region;
	readonly editable?: boolean;
	readonly hasSelection?: boolean;
	readonly sessionActive?: boolean;
}

export interface Command {
	readonly id: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly group?: string;
	readonly icon?: Icon;
	readonly shortcut?: string;
	readonly slash?: string;
	readonly risk: CommandRisk;
	readonly when?: CommandWhen;
	readonly run: (args?: Record<string, unknown>) => unknown;
}

export interface SettingsSection {
	readonly id: string;
	readonly title: string;
	readonly group?: string;
	readonly icon?: Icon;
	readonly order?: number;
	readonly render: () => ReactNode;
}

export interface SlotPropsMap {
	readonly "titlebar.actions": Readonly<Record<string, never>>;
	readonly "session.header": {
		readonly sessionId: string;
		readonly threadId?: string;
		readonly machineId?: string;
		readonly projectId?: string;
		readonly spaceId?: string;
		readonly compact: boolean;
		readonly readOnly: boolean;
	};
	readonly "composer.bar": {
		readonly sessionId?: string;
		readonly threadId?: string;
		readonly readOnly: boolean;
	};
	readonly "tool.view": {
		readonly toolName: string;
		readonly input: unknown;
		readonly output?: unknown;
		readonly status?: string;
	};
	readonly "markdown.fence": {
		readonly language: string;
		readonly code: string;
	};
}

export type SlotName = keyof SlotPropsMap;
export type SlotCardinality = "single" | "list" | "keyed";

export const SLOT_CARDINALITY: Readonly<Record<SlotName, SlotCardinality>> = {
	"titlebar.actions": "list",
	"session.header": "list",
	"composer.bar": "list",
	"tool.view": "keyed",
	"markdown.fence": "keyed",
};

export interface SlotContribution<K extends SlotName = SlotName> {
	readonly slot: K;
	readonly id: string;
	readonly key?: string;
	readonly order?: number;
	readonly render: (props: SlotPropsMap[K]) => ReactNode;
}

export type AnySlotContribution = {
	[K in SlotName]: SlotContribution<K>;
}[SlotName];

export interface WidgetBundle {
	readonly id: string;
	readonly views?: ReadonlyArray<View>;
	readonly nav?: ReadonlyArray<NavItem>;
	readonly commands?: ReadonlyArray<Command>;
	readonly settings?: ReadonlyArray<SettingsSection>;
	readonly slots?: ReadonlyArray<AnySlotContribution>;
}

export const defineView = (view: View): View => view;
export const defineWidget = (bundle: WidgetBundle): WidgetBundle => bundle;

export interface ViewMeta {
	readonly title?: string;
	readonly badge?: string | number;
	readonly icon?: Icon;
}

export interface ViewMetaController {
	setMeta(meta: ViewMeta): void;
}

export const ViewMetaContext = createContext<ViewMetaController | null>(null);

/** Reports live title, badge, and icon metadata from a mounted view to its pane/tab chrome. */
export function useViewMeta(meta: ViewMeta): void {
	const controller = useContext(ViewMetaContext);
	useEffect(() => {
		controller?.setMeta(meta);
	}, [controller, meta.title, meta.badge, meta.icon]);
}

/**
 * The event log as a view sees it. The host stamps `source` with the calling pane, and a
 * view publishes only under its own package's topics.
 */
export interface Bus {
	publish(input: Omit<Publish, "source">): Promise<Event>;
	request(input: Omit<Request, "source">): Promise<Event>;
	subscribe(
		input: { readonly topics: ReadonlyArray<string>; readonly after?: number | undefined },
		onItem: (item: Event | Synced) => void,
	): () => void;
}

/** JSON storage scoped to the widget's package. */
export interface Kv {
	get(key: string): Promise<Schema.Json | undefined>;
	set(key: string, value: Schema.Json): Promise<void>;
}

export interface Host {
	readonly bus: Bus;
	readonly kv: Kv;
}

export const HostContext = createContext<Host | null>(null);

export const useBus = (): Bus => required(useContext(HostContext), "useBus").bus;
export const useKv = (): Kv => required(useContext(HostContext), "useKv").kv;

/**
 * Subscribes while mounted; `undefined` holds off, e.g. until a snapshot says where to start.
 * Changing the topics or `after` resubscribes.
 */
export function useEvents(
	input: { readonly topics: ReadonlyArray<string>; readonly after?: number | undefined } | undefined,
	onItem: (item: Event | Synced) => void,
) {
	const bus = useBus();
	const handler = useRef(onItem);
	useEffect(() => {
		handler.current = onItem;
	});
	const topics = input?.topics.join("\n");
	const after = input?.after;
	useEffect(() => {
		if (topics === undefined) return;
		return bus.subscribe({ topics: topics.split("\n"), after }, (item) => handler.current(item));
	}, [bus, topics, after]);
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
