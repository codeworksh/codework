import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	menuSurfaceClass,
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@codeworksh/ui";
import type { ServerStatus } from "@codeworksh/contract";
import { useAtomValue } from "@effect/atom-react";
import { ChevronDown, ChevronRight, Check, Monitor, Settings, HardDrive, Laptop, Search, Plus } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, type Ref, useRef, useState } from "react";

import { cn } from "@/lib/utils";
import { useNowMinute } from "@/hooks/now";
import { serversAtom } from "../kernel/servers";
import {
	listedOf,
	parseSeenAt,
	useAccountId,
	useAccountMachines,
	useWorkspace,
	useWorkspaceMachines,
} from "../settings/machines/shared";
import { machineAtom } from "../landing/place";
import { openInShell } from "../shell/shell";
import { projectsAtom } from "../widgets/session/projects";
import { ago } from "../widgets/time";

/** Whether a session can start on a machine now, else what stops it. */
type Availability =
	| { readonly kind: "ready" }
	| { readonly kind: "stopped" }
	| { readonly kind: "offline"; readonly seenAt: number | null }
	| { readonly kind: "unpaired" }
	| { readonly kind: "mismatch"; readonly what: "machine" | "clock" | "insecure" }
	/** Reached through Relay, which can't be asked now. */
	| { readonly kind: "unavailable" }
	/** Someone else's, shared with you: listed, never picked. */
	| { readonly kind: "view" };

/** A machine as the picker lists it. `id` is its server row's, or `relay:<id>` for one shared with you. */
export interface MachineEntry {
	readonly id: string;
	readonly name: string;
	readonly host: string | null;
	readonly os: string | null;
	/** This computer, one of yours (paired or registered), or someone else's shared with you. */
	readonly relation: "local" | "own" | "shared";
	readonly isDefault: boolean;
	readonly availability: Availability;
	readonly rtt: number | null;
}

const RECENT = 3;
// Long enough to cross a neighbouring row on the way to the open submenu.
const SWITCH_DELAY = 150;
// A row is min-h-7 (28px); SUB_CHROME is 4px padding + 1px border on top and bottom.
const ROW_HEIGHT = 28;
const SUB_CHROME = 10;
const SUB_LIST = 288;
const SUB_WIDTH = 256;
const EDGE = 8;

const isReady = (machine: MachineEntry) => machine.availability.kind === "ready";

export const availabilityOf = (status: ServerStatus): Availability => {
	if (status.kind === "local") return status.server._tag === "Running" ? { kind: "ready" } : { kind: "stopped" };
	if (status.accessMode === "paired" && !status.paired) return { kind: "unpaired" };
	if (status.mismatch !== null) return { kind: "mismatch", what: status.mismatch.kind };
	return status.online ? { kind: "ready" } : { kind: "offline", seenAt: status.seenAt };
};

/** The name of the machine with this row id; undefined until the app server has listed it. */
export function useMachineName(machineId: string) {
	const servers = useAtomValue(serversAtom);
	if (!AsyncResult.isSuccess(servers)) return undefined;
	return servers.value.find((candidate) => candidate.id === machineId)?.name;
}

/** The row id host calls name `machineId` by: none is the default machine's. */
export function useRowId(machineId: string | undefined) {
	const servers = useAtomValue(serversAtom);
	if (machineId !== undefined) return machineId;
	return AsyncResult.isSuccess(servers) ? servers.value.find((status) => status.isDefault)?.id : undefined;
}

function useMachines() {
	const servers = useAtomValue(serversAtom);
	const projects = useAtomValue(projectsAtom);
	const { workspace } = useWorkspace();
	const account = listedOf(useAccountMachines(workspace));
	const linked = listedOf(useWorkspaceMachines(workspace));
	const accountId = useAccountId();
	const statuses = AsyncResult.isSuccess(servers)
		? servers.value.filter((status) => status.kind === "local" || status.accessMode !== "member")
		: [];
	const listing = new Map(typeof account === "object" ? account.machines.map((machine) => [machine.id, machine]) : []);
	const relayDown = account === "unavailable" || (typeof account === "object" && account.stale);

	const entries: Array<MachineEntry> = statuses.map((status) => {
		const listed = status.kind === "remote" && status.machineId !== null ? listing.get(status.machineId) : undefined;
		const baseAvailability = availabilityOf(status);
		const relaySeenAt = parseSeenAt(listed?.lastSeenAt);
		const availability: Availability =
			status.kind === "remote" &&
			status.accessMode === "owner" &&
			baseAvailability.kind === "offline" &&
			baseAvailability.seenAt === null &&
			relaySeenAt !== null
				? { kind: "offline", seenAt: relaySeenAt }
				: baseAvailability;
		return {
			id: status.id,
			name: status.name,
			host: status.host,
			os: listed?.os ?? null,
			relation: status.kind === "local" ? "local" : "own",
			isDefault: status.isDefault,
			// An owner row that went quiet with Relay out of reach says so, not when it was last seen.
			availability:
				status.kind === "remote" && status.accessMode === "owner" && relayDown && availability.kind === "offline"
					? { kind: "unavailable" }
					: availability,
			rtt: status.rtt,
		};
	});
	const shared: ReadonlyArray<MachineEntry> =
		typeof linked === "object"
			? linked.machines
					.filter((machine) => accountId !== null && machine.accountId !== accountId)
					.map((machine) => ({
						id: `relay:${machine.id}`,
						name: machine.givenName ?? machine.localHostName,
						host: machine.localHostName,
						os: machine.os,
						relation: "shared",
						isDefault: false,
						availability: linked.stale ? { kind: "unavailable" } : { kind: "view" },
						rtt: null,
					}))
			: [];

	// The machines of the newest sessions, this computer's own default left out: it is always first.
	const lastActive = new Map<string, number>();
	if (AsyncResult.isSuccess(projects))
		for (const project of projects.value)
			for (const session of project.sessions)
				lastActive.set(project.machine.id, Math.max(lastActive.get(project.machine.id) ?? 0, session.updated));
	const recent = entries
		.filter((entry) => !entry.isDefault && lastActive.has(entry.id))
		.toSorted((a, b) => (lastActive.get(b.id) ?? 0) - (lastActive.get(a.id) ?? 0))
		.slice(0, RECENT);

	return {
		entries,
		local: entries.filter((entry) => entry.relation === "local"),
		recent,
		own: entries.filter((entry) => entry.relation === "own"),
		shared,
		defaultEntry: entries.find((entry) => entry.isDefault),
	};
}

export type Machines = ReturnType<typeof useMachines>;

/** The machine a selection names while a session can start on it, else the default one. */
const resolveMachine = (machines: Machines, selected: string | undefined) => {
	const found = machines.entries.find((entry) => entry.id === selected);
	return found !== undefined && isReady(found) ? found : machines.defaultEntry;
};

/**
 * Resolves a picked machine row id to the ready entry it names, else the default machine.
 * `machineId` is what host calls name: none for the default machine.
 */
export function useSelectedMachine(selected: string | undefined) {
	const machines = useMachines();
	const machine = resolveMachine(machines, selected);
	return { machines, machine, machineId: machine === undefined || machine.isDefault ? undefined : machine.id };
}

/**
 * The start page's machine: the one picked while a session can start on it, else the default.
 * `machineId` is what host calls name: none for the default machine.
 */
export function useStartMachine() {
	return useSelectedMachine(useAtomValue(machineAtom));
}

/** What keeps a machine from being picked, in a few words. */
export function useReason(machine: Pick<MachineEntry, "availability">) {
	const now = useNowMinute();
	const a = machine.availability;
	switch (a.kind) {
		case "ready":
			return null;
		case "stopped":
			return "Not Running";
		case "offline": {
			if (a.seenAt === null) return "Never Seen";
			const since = ago(a.seenAt, now);
			return since === "now" ? "Offline" : `Offline · ${since} ago`;
		}
		case "unpaired":
			return "Pair Again";
		case "mismatch":
			return a.what === "clock" ? "Clock Differs" : a.what === "insecure" ? "TLS Required" : "Different Machine";
		case "unavailable":
			return "Unavailable";
		case "view":
			return "View Only";
	}
}

/** Where a machine that can't be picked is fixed; none for one that is only away. */
const fixOf = (machine: MachineEntry) => {
	switch (machine.availability.kind) {
		case "ready":
		case "offline":
		case "stopped":
		case "unavailable":
		case "view":
			return null;
		case "unpaired":
		case "mismatch":
			return { label: "Open Machine Settings", page: machine.id } as const;
	}
};

// This computer, when Relay has not said otherwise, is the laptop it most often is.
function MachineIcon({
	machine,
	className = "size-3.5",
}: {
	readonly machine: MachineEntry;
	readonly className?: string;
}) {
	const classes = `shrink-0 ${className}`;
	if (machine.os === "darwin" || (machine.relation === "local" && machine.os === null))
		return <Laptop className={classes} aria-hidden />;
	if (machine.os === "win32") return <Monitor className={classes} aria-hidden />;
	return <HardDrive className={classes} aria-hidden />;
}

/** A quiet selector above the composer: no fill until hovered or open. */
export const headerTrigger =
	"group flex h-7 min-w-0 max-w-64 shrink-0 items-center gap-1.5 rounded-lg px-2 text-ui text-ink-muted transition-[scale,background-color,color] duration-150 ease-out outline-none hover:bg-selection hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] data-open:bg-selection data-open:text-ink";

const heading =
	"**:[[data-slot=command-group-label]]:truncate **:[[data-slot=command-group-label]]:px-2 **:[[data-slot=command-group-label]]:py-1 **:[[data-slot=command-group-label]]:text-xs **:[[data-slot=command-group-label]]:font-medium **:[[data-slot=command-group-label]]:text-ink-muted";
const row =
	"flex h-7 min-h-7 cursor-default items-center gap-2 rounded-sm px-2 py-1 text-ui text-ink outline-none select-none data-[disabled=true]:text-ink-muted/50 data-highlighted:bg-accent data-highlighted:text-accent-foreground";

const matches = (machine: MachineEntry, needle: string) =>
	needle === "" || `${machine.name} ${machine.host ?? ""} ${machine.os ?? ""}`.toLowerCase().includes(needle);

type Section = "own" | "shared";

function MachineItem({
	machine,
	current,
	itemValue,
	onSelect,
	onPointerEnter,
}: {
	readonly machine: MachineEntry;
	readonly current: boolean;
	/** Command's key for the row; a machine listed twice needs two. */
	readonly itemValue: string;
	readonly onSelect: () => void;
	readonly onPointerEnter?: () => void;
}) {
	const ready = isReady(machine);
	const reason = useReason(machine);
	const fix = fixOf(machine);
	return (
		<CommandItem
			value={itemValue}
			aria-current={current}
			label={machine.name}
			disabled={!ready && fix === null}
			onSelect={onSelect}
			{...(onPointerEnter === undefined ? {} : { onPointerEnter })}
			title={fix?.label ?? machine.host ?? undefined}
			className={row}
		>
			<MachineIcon machine={machine} className="size-3.5 text-ink-muted" />
			<span className={`min-w-0 flex-1 truncate ${ready ? "" : "text-ink-muted"}`}>{machine.name}</span>
			{reason !== null && <span className="shrink-0 text-2xs text-ink-muted tabular-nums">{reason}</span>}
			{/* This computer's own is always about nothing; a paired machine's says how far away it is. */}
			{ready && machine.relation !== "local" && machine.rtt !== null && (
				<span className="shrink-0 text-2xs text-ink-muted tabular-nums" title="Round trip at the last check">
					{machine.rtt} ms
				</span>
			)}
			{current && <Check strokeWidth={2.25} className="size-3.5 shrink-0 text-ink" aria-hidden />}
		</CommandItem>
	);
}

/** A row that opens a section: its name, how many machines it holds, and a caret. */
function SectionItem({
	section,
	title,
	count,
	open,
	onSelect,
	onPointerEnter,
	itemRef,
}: {
	readonly section: Section;
	readonly title: string;
	readonly count: number;
	readonly open: boolean;
	readonly onSelect: () => void;
	readonly onPointerEnter: () => void;
	readonly itemRef: Ref<HTMLDivElement>;
}) {
	return (
		<CommandItem
			ref={itemRef}
			value={`section:${section}`}
			label={title}
			onSelect={onSelect}
			onPointerEnter={onPointerEnter}
			data-open={open ? "" : undefined}
			className={`${row} data-open:bg-accent data-open:text-accent-foreground`}
		>
			<span className="min-w-0 flex-1 truncate">{title}</span>
			<span className="shrink-0 text-xs text-ink-muted tabular-nums">{count}</span>
			<ChevronRight strokeWidth={2} className="size-3.5 shrink-0 text-ink-muted opacity-80" aria-hidden />
		</CommandItem>
	);
}

function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
	return (
		<CommandGroup heading={title} className={heading}>
			{children}
		</CommandGroup>
	);
}

/**
 * Picks the machine a new session starts on: a search, this computer, the recent machines, then
 * yours and those shared with you each in a submenu beside their row. A machine that can't run a
 * session is listed with the reason; choosing it opens what fixes it, when something does.
 */
export function MachinePicker({
	machines,
	value,
	onChange,
}: {
	readonly machines: Machines;
	readonly value: MachineEntry;
	readonly onChange: (machine: MachineEntry) => void;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState<string | null>("");
	const [sub, setSub] = useState<{ section: Section; top: number; maxHeight: number; flip: boolean } | null>(null);
	const content = useRef<HTMLDivElement>(null);
	const search = useRef<HTMLInputElement>(null);
	const subInput = useRef<HTMLInputElement>(null);
	const rows = useRef<Partial<Record<Section, HTMLDivElement | null>>>({});
	const timer = useRef<number>(undefined);

	const needle = query.trim().toLowerCase();
	const sections = [
		{ section: "own" as const, title: "Your Machines", items: machines.own },
		{ section: "shared" as const, title: "Shared with You", items: machines.shared },
	].filter((each) => each.items.length > 0);
	const shown = sections.find((each) => each.section === sub?.section);

	const close = () => {
		setOpen(false);
		setQuery("");
		setSub(null);
	};
	const pick = (machine: MachineEntry) => {
		const fix = fixOf(machine);
		if (isReady(machine)) onChange(machine);
		else if (fix !== null) openInShell(`codework://settings/machines/${fix.page}`, { smart: true, focus: true });
		else return;
		close();
	};
	const openSub = (section: Section, focus: boolean) => {
		window.clearTimeout(timer.current);
		const at = rows.current[section];
		const box = content.current?.getBoundingClientRect();
		const count = sections.find((each) => each.section === section)?.items.length ?? 0;
		if (at === null || at === undefined || box === undefined) return;
		// Its first row lines up with the row that opened it: up by its padding and border. One that
		// would run past the window moves up, and scrolls once taller than the window itself.
		const atRect = at.getBoundingClientRect();
		const maxHeight = Math.max(ROW_HEIGHT + 8, Math.min(SUB_LIST, window.innerHeight - 2 * EDGE - SUB_CHROME));
		const estimated = Math.min(count * Math.max(atRect.height, ROW_HEIGHT), maxHeight) + SUB_CHROME;
		const idealTop = atRect.top - SUB_CHROME / 2;
		const clampedTop = Math.max(EDGE, Math.min(idealTop, window.innerHeight - EDGE - estimated));
		const flip = box.right + SUB_WIDTH + EDGE > window.innerWidth && box.left - SUB_WIDTH - EDGE >= 0;
		setSub({ section, top: clampedTop - box.top - (content.current?.clientTop ?? 0), maxHeight, flip });
		if (focus) requestAnimationFrame(() => subInput.current?.focus());
	};
	// Hovering moves the submenu only once the pointer settles, so a diagonal path keeps it.
	const hover = (section: Section | null) => {
		window.clearTimeout(timer.current);
		if (section !== null && sub === null) return openSub(section, false);
		timer.current = window.setTimeout(
			() => (section === null ? setSub(null) : openSub(section, false)),
			SWITCH_DELAY,
		);
	};
	const back = () => {
		setSub(null);
		search.current?.focus();
	};

	// While searching: every match once, under where it lives.
	const results: ReadonlyArray<readonly [string, ReadonlyArray<MachineEntry>]> = [
		["This Machine", machines.local],
		["Your Machines", machines.own],
		["Shared with You", machines.shared],
	];

	const button =
		"flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-ink-muted transition-[scale,background-color,color] duration-150 ease-out outline-none hover:bg-selection hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]";

	return (
		<Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
			<PopoverTrigger className={headerTrigger} title={value.host ?? value.name}>
				<MachineIcon machine={value} />
				<span className="truncate">{value.name}</span>
				<span
					aria-hidden
					className={`size-1.5 shrink-0 rounded-full ${isReady(value) ? "bg-[var(--machine-ready,var(--cw-ink-muted))]" : "bg-ink-muted"}`}
				/>
				<ChevronDown className="size-3 shrink-0 text-ink-muted group-data-open:rotate-180" aria-hidden />
			</PopoverTrigger>
			<PopoverContent
				ref={content}
				align="start"
				collisionPadding={8}
				initialFocus={() => search.current}
				onKeyDown={(event) => {
					if (event.key !== "Escape" || sub === null) return;
					event.preventDefault();
					event.stopPropagation();
					back();
				}}
				className="cw-picker w-60 overflow-visible p-0"
			>
				<Command
					filter={false}
					value={active}
					onValueChange={setActive}
					query={query}
					onQueryChange={(next) => {
						setQuery(next);
						setSub(null);
					}}
					onKeyDown={(event) => {
						if (event.key !== "ArrowRight" || active === null || !active.startsWith("section:")) return;
						event.preventDefault();
						openSub(active.slice("section:".length) as Section, true);
					}}
					className="flex flex-col"
				>
					<div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge px-2.5 text-ink-muted">
						<Search className="size-3.5 shrink-0" aria-hidden />
						<CommandInput
							ref={search}
							aria-label="Search machines"
							placeholder="Search machines…"
							className="h-full min-w-0 flex-1 border-none bg-transparent p-0 text-[12px] text-ink outline-none placeholder:text-ink-muted"
						/>
					</div>
					<CommandList className="max-h-80 overflow-y-auto p-1 [scrollbar-width:thin]">
						<CommandEmpty className="px-2 py-3 text-[12px] text-ink-muted">No Machines Match</CommandEmpty>
						{needle !== "" ? (
							results.map(([title, list]) => {
								const found = list.filter((machine) => matches(machine, needle));
								return found.length === 0 ? null : (
									<Group key={title} title={title}>
										{found.map((machine) => (
											<MachineItem
												key={`${title}:${machine.id}`}
												itemValue={`${title}:${machine.id}`}
												machine={machine}
												current={machine.id === value.id}
												onSelect={() => pick(machine)}
											/>
										))}
									</Group>
								);
							})
						) : (
							<>
								<Group title="This Machine">
									{machines.local.map((machine) => (
										<MachineItem
											key={`local:${machine.id}`}
											itemValue={`local:${machine.id}`}
											machine={machine}
											current={machine.id === value.id}
											onSelect={() => pick(machine)}
											onPointerEnter={() => hover(null)}
										/>
									))}
								</Group>
								{machines.recent.length > 0 && (
									<Group title="Recent">
										{machines.recent.map((machine) => (
											<MachineItem
												key={`recent:${machine.id}`}
												itemValue={`recent:${machine.id}`}
												machine={machine}
												current={machine.id === value.id}
												onSelect={() => pick(machine)}
												onPointerEnter={() => hover(null)}
											/>
										))}
									</Group>
								)}
								{sections.length > 0 && (
									<CommandGroup className="mt-1 border-t border-edge pt-1">
										{sections.map((each) => (
											<SectionItem
												key={each.section}
												itemRef={(node) => {
													rows.current[each.section] = node;
												}}
												section={each.section}
												title={each.title}
												count={each.items.length}
												open={sub?.section === each.section}
												onSelect={() => openSub(each.section, true)}
												onPointerEnter={() => hover(each.section)}
											/>
										))}
									</CommandGroup>
								)}
							</>
						)}
					</CommandList>
				</Command>
				{/* Outside Command's root, which would turn Enter on these into the highlighted row's. */}
				<div className="flex items-center gap-1 border-t border-edge p-1">
					<button
						type="button"
						onClick={() => {
							close();
							openInShell("codework://settings/machines?register=true", { smart: true, focus: true });
						}}
						className={`${button} flex-1`}
					>
						<Plus className="size-3.5" aria-hidden />
						Add Machine
					</button>
					<button
						type="button"
						aria-label="Manage Machines"
						title="Manage Machines"
						onClick={() => {
							close();
							openInShell("codework://settings/machines", { smart: true, focus: true });
						}}
						className={`${button} w-7 justify-center px-0`}
					>
						<Settings className="size-3.5" aria-hidden />
					</button>
				</div>
				{sub !== null && shown !== undefined && (
					<div
						onPointerEnter={() => window.clearTimeout(timer.current)}
						style={{ top: sub.top }}
						className={cn(
							menuSurfaceClass,
							"absolute w-64 p-0 before:absolute before:inset-y-0 before:w-2",
							sub.flip ? "right-full mr-1 before:-right-2" : "left-full ml-1 before:-left-2",
						)}
					>
						<Command
							key={sub.section}
							className="overflow-hidden rounded-lg"
							onKeyDown={(event) => {
								if (event.key !== "ArrowLeft") return;
								event.preventDefault();
								back();
							}}
						>
							{/* Holds focus for keyboard navigation; the main search does the searching. */}
							<CommandInput ref={subInput} className="sr-only" aria-label={shown.title} />
							<CommandList
								style={{ maxHeight: sub.maxHeight }}
								className="overflow-y-auto p-1 [scrollbar-width:thin]"
							>
								{shown.items.map((machine) => (
									<MachineItem
										key={machine.id}
										itemValue={machine.id}
										machine={machine}
										current={machine.id === value.id}
										onSelect={() => pick(machine)}
									/>
								))}
							</CommandList>
						</Command>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
