import type { SidebarProject, SidebarSession } from "@codeworksh/contract";
import { cn, Input, Tooltip, TooltipContent, TooltipTrigger } from "@codeworksh/ui";
import { isMac, useInteract, useRegistry } from "@codeworksh/widget/view";
import { RegistryContext as AtomRegistryContext, useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
	ArrowUpDown,
	ChevronRight,
	EllipsisVertical,
	Folder,
	FolderOpen,
	LayoutGrid,
	Plus,
	Search,
	SquarePen,
	X,
} from "lucide-react";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
	memo,
	type MouseEvent,
	type PointerEvent,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { DisplayMenu } from "@/components/display";
import { marked, MenuChoice } from "@/components/menu";
import { OpenMachineSettings } from "@/components/offline";
import { useResizeDrag } from "../hooks/resize";
import { defaultMachineIdAtom, problemAtom } from "../kernel/servers";
import { Empty, EmptyAction } from "../landing/empty";
import { type Entry, type Group, groupLabel, GROUPS, groupsOf, ORDERS, useDisplay } from "../landing/groups";
import { machineAtom, placeAtom } from "../landing/place";
import { sessionAddress } from "../widgets/session/address";
import { useRunDisplay } from "../widgets/session/display";
import { projectsAtom } from "../widgets/session/projects";
import { RunMark } from "../widgets/session/run";
import { prefetchSession } from "../widgets/session/view";
import { PriorityIcon, StatusIcon } from "../widgets/threads/marks";
import { Ago } from "../widgets/time";
import { SidebarFooterBar } from "./footer-controls";
import { buildSessionMenu } from "./menus";
import { useAddProject } from "./palette";
import {
	activeFocusedAddressAtom,
	activeOpenAddressesAtom,
	highestStatus,
	LP_DEFAULT_WIDTH,
	LP_MAX_WIDTH,
	LP_MIN_WIDTH,
	lpOpenedAtom,
	NEWTAB_ADDRESS,
	prefsAtom,
	type ScopedStatus,
	type ShellController,
	statusStoreAtom,
	unreadSessionsAtom,
} from "./store";
import { WorkspaceSwitcher } from "./workspace";

const NAV_ROW =
	"group/nav flex h-8 w-full items-center gap-2 rounded-[var(--cw-radius-md)] px-2 text-left text-ui font-medium outline-none transition-colors duration-75 hover:bg-selection-subtle hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

const collapsedKey = "codework.sidebar.collapsed";
const decodeCollapsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

function savedCollapsed(): ReadonlySet<string> {
	try {
		return new Set(Option.getOrElse(decodeCollapsed(localStorage.getItem(collapsedKey)), () => []));
	} catch {
		return new Set();
	}
}

function GroupMark({ group, expanded }: { readonly group: Group; readonly expanded: boolean }) {
	if (group.kind === "status") return <StatusIcon status={group.status} />;
	if (group.kind === "priority") return <PriorityIcon priority={group.priority} />;
	return expanded ? <FolderOpen size={14} aria-hidden /> : <Folder size={14} aria-hidden />;
}

export function ShellSidebar({ controller }: { readonly controller: ShellController }) {
	const atomRegistry = useContext(AtomRegistryContext);
	const lpOpened = useAtomValue(lpOpenedAtom);
	const focusedAddress = useAtomValue(activeFocusedAddressAtom);
	const openAddresses = useAtomValue(activeOpenAddressesAtom);
	const statusStore = useAtomValue(statusStoreAtom);
	const unreadSessions = useAtomValue(unreadSessionsAtom);
	const registry = useRegistry();
	const interact = useInteract();

	const result = useAtomValue(projectsAtom);
	const problem = useAtomValue(problemAtom);
	const defaultId = useAtomValue(defaultMachineIdAtom);
	const [place, setPlace] = useAtom(placeAtom);
	const setMachine = useAtomSet(machineAtom);
	const addProject = useAddProject();

	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const asideRef = useRef<HTMLElement>(null);
	const startResize = useResizeDrag();
	const [collapsed, setCollapsed] = useState(savedCollapsed);
	const [display, changeDisplay] = useDisplay();

	const startOn = useCallback(
		(project: Pick<SidebarProject, "path" | "name" | "onHost" | "machine">) => {
			setMachine(project.machine.id === defaultId ? undefined : project.machine.id);
			setPlace(
				project.onHost
					? { kind: "folder", path: project.path, name: project.name, machineId: project.machine.id }
					: { kind: "none" },
			);
		},
		[defaultId, setMachine, setPlace],
	);

	const toggleGroup = useCallback((key: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			try {
				localStorage.setItem(collapsedKey, JSON.stringify([...next]));
			} catch {
				// Ignore storage errors.
			}
			return next;
		});
	}, []);

	const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const scheduleSessionPrefetch = useCallback(
		(sessionId: string, immediate: boolean) => {
			if (prefetchTimerRef.current !== undefined) {
				clearTimeout(prefetchTimerRef.current);
				prefetchTimerRef.current = undefined;
			}
			if (immediate) {
				prefetchSession(atomRegistry, { sessionId });
				return;
			}
			prefetchTimerRef.current = setTimeout(() => {
				prefetchTimerRef.current = undefined;
				prefetchSession(atomRegistry, { sessionId });
			}, 150);
		},
		[atomRegistry],
	);
	const cancelSessionPrefetch = useCallback(() => {
		if (prefetchTimerRef.current !== undefined) {
			clearTimeout(prefetchTimerRef.current);
			prefetchTimerRef.current = undefined;
		}
	}, []);
	useEffect(() => cancelSessionPrefetch, [cancelSessionPrefetch]);

	const handleSessionClick = useCallback(
		(sessionId: string, event: MouseEvent) => {
			if (event.button > 1) return;
			const address = sessionAddress(sessionId);
			controller.clearSessionUnread(sessionId);
			if (event.shiftKey) {
				controller.openAddress(address, { where: "split-right", focus: true });
				return;
			}
			if (event.button === 1 || event.metaKey || event.ctrlKey) {
				controller.openAddress(address, { where: "tab", focus: true });
				return;
			}
			controller.openAddress(address, { smart: true, focus: true });
		},
		[controller],
	);

	const openSessionContext = useCallback(
		(sessionId: string, anchor: { readonly x: number; readonly y: number } | HTMLElement) => {
			const address = sessionAddress(sessionId);
			interact.menu(buildSessionMenu({ address, controller }), anchor);
		},
		[controller, interact],
	);

	const startInProject = useCallback(
		(project: Pick<SidebarProject, "path" | "name" | "onHost" | "machine">) => {
			startOn(project);
			controller.newTab(`${NEWTAB_ADDRESS}?project=${encodeURIComponent(project.path)}`);
		},
		[controller, startOn],
	);

	// 120fps leaf-DOM resize drag: mutates ONLY aside + lp-rail widths mid-drag (zero `:root` style recalc).
	const onResizePointerDown = useCallback(
		(event: PointerEvent<HTMLDivElement>) => {
			const aside = asideRef.current;
			if (aside === null) return;
			const startWidth = atomRegistry.get(prefsAtom).lpWidth;
			const lpRail = document.querySelector<HTMLElement>('[data-slot="lp-rail"]');
			let latestWidth = startWidth;
			startResize(event, {
				startX: event.clientX,
				startY: event.clientY,
				onResizingChange: (active) => controller.setResizing(active),
				onFrame: (dx) => {
					latestWidth = Math.round(Math.max(LP_MIN_WIDTH, Math.min(LP_MAX_WIDTH, startWidth + dx)));
					const px = `${latestWidth}px`;
					aside.style.width = px;
					if (lpRail !== null) lpRail.style.width = px;
				},
				onCommit: () => {
					aside.style.width = "var(--cw-lp-width)";
					if (lpRail !== null) lpRail.style.width = "var(--cw-lp-width)";
					controller.setLpWidth(latestWidth);
				},
			});
		},
		[atomRegistry, controller, startResize],
	);

	const onResizeDoubleClick = useCallback(() => {
		controller.setLpWidth(LP_DEFAULT_WIDTH);
	}, [controller]);

	const needle = query.trim().toLowerCase();
	const groups = useMemo(
		() => (AsyncResult.isSuccess(result) ? groupsOf(result.value, display, needle) : []),
		[result, display, needle],
	);
	const primaryNav = registry.navItems("primary");
	const viewNav = registry.navItems("views");

	if (!lpOpened) return null;

	return (
		<aside
			ref={asideRef}
			data-slot="shell-sidebar"
			data-workspace-region="lp"
			aria-label="Sidebar"
			onPointerDown={() => controller.setActiveRegion("lp")}
			style={{ width: "var(--cw-lp-width)" }}
			className="relative flex h-full shrink-0 flex-col bg-[var(--cw-desktop)] pr-px select-none"
		>
			{/* Top: Workspace Switcher & Primary/View Navigation */}
			<div className="flex shrink-0 flex-col gap-0.5 px-[var(--cw-space-2)] pt-[var(--cw-space-1)] pb-[var(--cw-space-2)]">
				<div className="pb-1">
					<WorkspaceSwitcher />
				</div>
				{primaryNav.map((item) => {
					const Icon = item.icon;
					const active = item.opens !== undefined && focusedAddress === item.opens;
					return (
						<button
							key={item.id}
							type="button"
							aria-current={active ? "page" : undefined}
							onClick={() => {
								if (item.onSelect) item.onSelect();
								else if (item.opens) controller.openAddress(item.opens, { where: "tab", focus: true });
							}}
							className={cn(NAV_ROW, active ? "bg-selection-hover text-ink" : "text-ink/85")}
						>
							<span
								className={cn(
									"flex size-4 shrink-0 items-center justify-center transition-colors duration-75",
									active ? "text-ink" : "text-ink-muted group-hover/nav:text-ink",
								)}
							>
								<Icon size={14} aria-hidden />
							</span>
							<span className="min-w-0 flex-1 truncate">{item.title}</span>
							{item.badge?.()}
						</button>
					);
				})}
				{viewNav.map((item) => {
					const Icon = item.icon;
					const active = item.opens !== undefined && focusedAddress === item.opens;
					return (
						<button
							key={item.id}
							type="button"
							aria-current={active ? "page" : undefined}
							onPointerEnter={() => {
								if (item.opens === "codework://threads") void import("../widgets/threads/threads");
							}}
							onClick={(event) => {
								if (item.onSelect) {
									item.onSelect();
								} else if (item.opens) {
									if (event.shiftKey) {
										controller.openAddress(item.opens, { where: "split-right", focus: true });
									} else if (event.metaKey || event.ctrlKey) {
										controller.openAddress(item.opens, { where: "tab", focus: true });
									} else {
										controller.openAddress(item.opens, { smart: true, focus: true });
									}
								}
							}}
							onAuxClick={(event) => {
								if (event.button === 1 && item.opens) {
									event.preventDefault();
									controller.openAddress(item.opens, { where: "tab", focus: true });
								}
							}}
							className={cn(NAV_ROW, active ? "bg-selection-hover text-ink" : "text-ink/85")}
						>
							<span
								className={cn(
									"flex size-4 shrink-0 items-center justify-center transition-colors duration-75",
									active ? "text-ink" : "text-ink-muted group-hover/nav:text-ink",
								)}
							>
								<Icon size={14} aria-hidden />
							</span>
							<span className="min-w-0 flex-1 truncate">{item.title}</span>
							{item.badge?.()}
						</button>
					);
				})}
				<div className="mt-1.5 flex items-center gap-1.5">
					<div className="relative min-w-0 flex-1">
						<span
							aria-hidden
							className="pointer-events-none absolute top-1/2 left-2 flex size-4 -translate-y-1/2 items-center justify-center text-ink-muted"
						>
							<Search size={14} />
						</span>
						<Input
							ref={searchRef}
							type="search"
							placeholder="Search"
							aria-label="Search sessions"
							autoComplete="off"
							spellCheck={false}
							data-1p-ignore=""
							data-lpignore="true"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Escape" && query !== "") {
									event.preventDefault();
									setQuery("");
								}
							}}
							className="h-8 bg-frame-top/80 pr-7 pl-8 text-ui focus-visible:bg-frame-top"
						/>
						{query !== "" && (
							<button
								type="button"
								aria-label="Clear search"
								onClick={() => {
									setQuery("");
									searchRef.current?.focus();
								}}
								className="absolute top-1/2 right-0.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-[var(--cw-radius-xs)] text-ink-muted transition-colors duration-75 hover:bg-selection-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
							>
								<X size={12} aria-hidden />
							</button>
						)}
					</div>
					<Tooltip>
						<TooltipTrigger
							type="button"
							aria-label="New Session"
							onClick={() => controller.newTab(NEWTAB_ADDRESS)}
							className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-input bg-frame-top/80 text-ink-muted shadow-xs/5 outline-none transition-[background-color,color,scale] duration-100 not-dark:bg-clip-padding hover:bg-selection-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-[0.97]"
						>
							<SquarePen size={14} aria-hidden />
						</TooltipTrigger>
						<TooltipContent>New Session ({isMac ? "⌘T" : "Ctrl+T"})</TooltipContent>
					</Tooltip>
				</div>
			</div>

			{/* Sessions Header (pinned above scrollable list) */}
			{problem === undefined &&
				!AsyncResult.isFailure(result) &&
				(!AsyncResult.isSuccess(result) || groups.length > 0) && (
					<div className="flex h-8 shrink-0 items-center justify-between border-t border-edge/70 pr-2.5 pl-4">
						<span className="text-2xs font-medium tracking-wide text-ink-muted uppercase">Sessions</span>
						<DisplayMenu align="start" side="right" triggerClassName="size-6 text-ink-muted hover:text-ink">
							<MenuChoice
								label="Grouping"
								mark={<LayoutGrid aria-hidden />}
								value={display.group}
								current={GROUPS.find(({ value }) => value === display.group)?.label}
								options={marked(GROUPS)}
								onChange={(group) => changeDisplay({ group })}
							/>
							<MenuChoice
								label="Ordering"
								mark={<ArrowUpDown aria-hidden />}
								value={display.order}
								current={ORDERS.find(({ value }) => value === display.order)?.label}
								options={marked(ORDERS)}
								onChange={(order) => changeDisplay({ order })}
							/>
						</DisplayMenu>
					</div>
				)}

			{/* Scrollable Sessions List */}
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[var(--cw-space-2)] pb-[var(--cw-space-2)] [scrollbar-gutter:stable]">
				{problem !== undefined ? (
					<OpenMachineSettings
						problem={problem}
						className="w-full font-normal text-ink-muted hover:bg-selection-subtle hover:text-ink"
					/>
				) : AsyncResult.isFailure(result) ? (
					<p className="px-2 py-2 text-xs text-ink-muted">Could Not Load Sessions</p>
				) : AsyncResult.isSuccess(result) && groups.length === 0 ? (
					needle !== "" ? (
						<p className="px-2 py-3 text-xs wrap-anywhere text-ink-muted">No sessions match “{query}”</p>
					) : (
						<Empty>
							{place.kind === "none" && result.value.length === 0 ? (
								<>
									<span>No Projects Yet</span>
									<EmptyAction
										icon={<Plus size={12} strokeWidth={2.25} className="-mx-0.5 size-3" aria-hidden />}
										onClick={addProject}
									>
										Add project
									</EmptyAction>
								</>
							) : (
								<span>No Sessions Yet</span>
							)}
						</Empty>
					)
				) : (
					<div aria-label="Sessions" className="flex flex-col gap-1.5">
						{groups.map((group) => {
							const expanded = needle !== "" || !collapsed.has(group.key);
							const omitProjectPrefix = group.kind === "project" && expanded;
							return (
								<GroupSection
									key={group.key}
									group={group}
									expanded={expanded}
									omitProjectPrefix={omitProjectPrefix}
									focusedAddress={focusedAddress}
									openAddresses={openAddresses}
									statusStore={statusStore}
									unreadSessions={unreadSessions}
									onToggleGroup={toggleGroup}
									onStartInProject={startInProject}
									onSessionClick={handleSessionClick}
									onSessionMenu={openSessionContext}
									onSessionPrefetch={scheduleSessionPrefetch}
									onSessionPrefetchCancel={cancelSessionPrefetch}
								/>
							);
						})}
					</div>
				)}
			</div>

			<SidebarFooterBar />

			{/* Right-edge LP resize handle (double-click resets to default width) */}
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label="Resize sidebar"
				title="Drag to resize · Double-click to reset"
				onPointerDown={onResizePointerDown}
				onDoubleClick={onResizeDoubleClick}
				className="cw-column-resizer absolute inset-y-0 right-0"
			/>
		</aside>
	);
}

const GroupSection = memo(function GroupSection({
	group,
	expanded,
	omitProjectPrefix,
	focusedAddress,
	openAddresses,
	statusStore,
	unreadSessions,
	onToggleGroup,
	onStartInProject,
	onSessionClick,
	onSessionMenu,
	onSessionPrefetch,
	onSessionPrefetchCancel,
}: {
	readonly group: Group;
	readonly expanded: boolean;
	readonly omitProjectPrefix: boolean;
	readonly focusedAddress: string | undefined;
	readonly openAddresses: ReadonlySet<string>;
	readonly statusStore: ReadonlyMap<string, ReadonlyArray<ScopedStatus>>;
	readonly unreadSessions: ReadonlySet<string>;
	readonly onToggleGroup: (key: string) => void;
	readonly onStartInProject: (project: Pick<SidebarProject, "path" | "name" | "onHost" | "machine">) => void;
	readonly onSessionClick: (sessionId: string, event: MouseEvent) => void;
	readonly onSessionMenu: (
		sessionId: string,
		anchor: { readonly x: number; readonly y: number } | HTMLElement,
	) => void;
	readonly onSessionPrefetch: (sessionId: string, immediate: boolean) => void;
	readonly onSessionPrefetchCancel: () => void;
}) {
	const label = groupLabel(group);
	const currentEntry = expanded
		? undefined
		: group.entries.find(({ session }) => sessionAddress(session.id) === focusedAddress);

	const renderRow = ({ session, project }: Entry) => {
		const addr = sessionAddress(session.id);
		const state = addr === focusedAddress ? "current" : openAddresses.has(addr) ? "shown" : undefined;
		const explicit = statusStore.get(`session:${session.id}`);
		let badgeState: ScopedStatus["state"] | undefined;
		if (explicit !== undefined && explicit.length > 0) {
			const derived: Array<ScopedStatus> = [...explicit];
			if (session.runState !== "idle") derived.push({ id: "run", state: "working", updatedAt: 0 });
			else if (session.runOutcome === "failed") derived.push({ id: "run", state: "error", updatedAt: 0 });
			else if (unreadSessions.has(session.id)) derived.push({ id: "run", state: "done", updatedAt: 0 });
			badgeState = highestStatus(derived)?.state;
		} else if (session.runState !== "idle") {
			badgeState = "working";
		} else if (session.runOutcome === "failed") {
			badgeState = "error";
		} else if (unreadSessions.has(session.id)) {
			badgeState = "done";
		}
		return (
			<SessionRow
				key={session.id}
				session={session}
				projectName={project.name}
				machineName={project.machine.name}
				omitProjectPrefix={omitProjectPrefix}
				state={state}
				badgeState={badgeState}
				onClick={onSessionClick}
				onMenu={onSessionMenu}
				onPrefetch={onSessionPrefetch}
				onPrefetchCancel={onSessionPrefetchCancel}
			/>
		);
	};

	const isProject = group.kind === "project";

	return (
		<section className="flex flex-col">
			<div className="group/project relative flex h-8 items-center">
				<button
					type="button"
					aria-expanded={expanded}
					title={isProject ? `${group.project.path} on ${group.project.machine.name}` : undefined}
					onClick={() => onToggleGroup(group.key)}
					className={cn(
						"group/toggle flex h-8 w-full min-w-0 items-center gap-2 rounded-md pl-2.5 text-left text-ui font-medium text-ink transition-colors duration-75 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
						"group-hover/project:bg-selection-subtle group-hover/project:text-ink",
						!isProject ? "pr-2.5" : "pr-8",
					)}
				>
					<span className="relative flex size-4 shrink-0 items-center justify-center text-ink-muted">
						<span className="flex transition-opacity duration-100 group-hover/project:opacity-0">
							<GroupMark group={group} expanded={expanded} />
						</span>
						<ChevronRight
							size={12}
							className={cn(
								"absolute opacity-0 transition-[opacity,transform] duration-150 ease-(--ease-out) motion-reduce:transition-none group-hover/project:opacity-100",
								expanded && "rotate-90",
							)}
							aria-hidden
						/>
					</span>
					<span className="min-w-0 truncate">{label}</span>
					{!isProject && <span className="text-2xs tabular-nums text-ink-muted">{group.entries.length}</span>}
				</button>
				{isProject && (
					<button
						type="button"
						aria-label={`New session in ${label}`}
						title={`New session in ${label}`}
						onClick={() => onStartInProject(group.project)}
						className="absolute right-0 inline-flex size-7 items-center justify-center rounded-[var(--cw-radius-xs)] text-ink-muted opacity-0 transition-[opacity,background-color,color] duration-100 outline-none focus-visible:opacity-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring group-hover/project:opacity-100 hover:bg-selection-strong hover:text-ink [@media(hover:none)]:opacity-100"
					>
						<SquarePen size={14} aria-hidden />
					</button>
				)}
			</div>
			{(expanded ? group.entries.length > 0 : currentEntry !== undefined) && (
				<ul aria-label={label} className="mt-0.5 flex flex-col gap-0.5">
					{expanded ? group.entries.map(renderRow) : currentEntry !== undefined && renderRow(currentEntry)}
				</ul>
			)}
		</section>
	);
});

const SessionRow = memo(function SessionRow({
	session,
	projectName,
	machineName,
	omitProjectPrefix,
	state,
	badgeState,
	onClick,
	onMenu,
	onPrefetch,
	onPrefetchCancel,
}: {
	readonly session: SidebarSession;
	readonly projectName: string;
	readonly machineName: string;
	readonly omitProjectPrefix: boolean;
	readonly state: "current" | "shown" | undefined;
	readonly badgeState: ScopedStatus["state"] | undefined;
	readonly onClick: (sessionId: string, event: MouseEvent) => void;
	readonly onMenu: (sessionId: string, anchor: { readonly x: number; readonly y: number } | HTMLElement) => void;
	readonly onPrefetch: (sessionId: string, immediate: boolean) => void;
	readonly onPrefetchCancel: () => void;
}) {
	const display = useRunDisplay([{ key: session.id, runState: session.runState }]);
	const fullLabel = `${projectName} / ${session.title}`;
	return (
		<li className="group/row relative [contain-intrinsic-block-size:56px] [content-visibility:auto]">
			<button
				type="button"
				title={`${fullLabel}\n${session.path} on ${machineName}\nShift-click splits right · ${isMac ? "⌘" : "Ctrl"}-click opens in new tab`}
				aria-current={state === "current" ? "true" : undefined}
				data-state={state}
				onPointerEnter={() => onPrefetch(session.id, false)}
				onPointerLeave={onPrefetchCancel}
				onPointerDown={() => onPrefetch(session.id, true)}
				onClick={(event) => onClick(session.id, event)}
				onAuxClick={(event) => onClick(session.id, event)}
				onContextMenu={(event) => {
					event.preventDefault();
					onMenu(session.id, { x: event.clientX, y: event.clientY });
				}}
				className={cn(
					"relative flex w-full min-w-0 items-start gap-2 rounded-md px-2.5 py-2 text-left text-sm text-ink/90 transition-colors duration-75 outline-none",
					"hover:bg-selection-subtle hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
					state === "current" && "bg-selection-hover text-ink",
					state === "shown" && "text-ink",
				)}
			>
				{session.color !== null && (
					<span
						aria-hidden
						className="pointer-events-none absolute inset-y-0 right-0 w-2/5 rounded-r-md"
						style={{
							backgroundImage: `linear-gradient(to left, color-mix(in srgb, ${session.color} 22%, transparent), transparent)`,
						}}
					/>
				)}
				<span className="flex h-5 w-4 shrink-0 items-center justify-center text-[var(--cw-ink-muted)]">
					{badgeState === "blocked" ? (
						<span className="size-2.5 rounded-full bg-[var(--cw-warning)]" aria-label="Blocked" />
					) : badgeState === "error" ? (
						<span className="size-2.5 rounded-full bg-[var(--cw-danger)]" aria-label="Error" />
					) : badgeState === "done" ? (
						<span className="size-2.5 rounded-full bg-[var(--cw-success)]" aria-label="Unread completion" />
					) : (
						<RunMark display={display} />
					)}
				</span>
				<span className="flex min-w-0 flex-1 flex-col gap-1">
					<span className="flex min-w-0 items-center gap-1 overflow-hidden leading-5 font-medium whitespace-nowrap">
						{!omitProjectPrefix && (
							<>
								<span className="max-w-[78px] shrink-0 truncate font-normal text-[var(--cw-ink-muted)]">
									{projectName}
								</span>
								<span className="shrink-0 opacity-40">/</span>
							</>
						)}
						<span className="truncate">{session.title}</span>
					</span>
					<span className="truncate text-xs leading-4 font-normal text-ink-muted">{machineName}</span>
				</span>
				<span className="relative flex h-5 min-w-9 shrink-0 items-center justify-end text-xs tabular-nums text-ink-muted group-hover/row:opacity-0 group-has-[button:last-child:focus-visible]/row:opacity-0">
					<Ago time={session.updated} />
				</span>
			</button>
			<button
				type="button"
				aria-label={`Session actions for ${fullLabel}`}
				onClick={(event) => {
					event.stopPropagation();
					onMenu(session.id, event.currentTarget);
				}}
				className="absolute top-1.5 right-0.5 inline-flex size-6 items-center justify-center rounded-[var(--cw-radius-xs)] text-ink-muted opacity-0 transition-[opacity,background-color,color] duration-100 outline-none focus-visible:opacity-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring group-hover/row:opacity-100 hover:bg-selection-hover hover:text-ink [@media(hover:none)]:opacity-100"
			>
				<EllipsisVertical size={14} strokeWidth={2} aria-hidden />
			</button>
		</li>
	);
});
