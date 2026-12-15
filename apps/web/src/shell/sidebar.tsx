import type { SidebarProject, SidebarSession } from "@codeworksh/contract";
import { cn } from "@codeworksh/ui";
import { isMac, useInteract, useRegistry } from "@codeworksh/widget/view";
import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
	ArrowsDownUpIcon,
	CaretRightIcon,
	DotsThreeIcon,
	FolderIcon,
	FolderOpenIcon,
	MagnifyingGlassIcon,
	PlusIcon,
	SquaresFourIcon,
	XIcon,
} from "@phosphor-icons/react";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { memo, type MouseEvent, type PointerEvent, useCallback, useRef, useState } from "react";

import { DisplayMenu } from "@/components/display";
import { marked, MenuChoice } from "@/components/menu";
import { OpenMachineSettings } from "@/components/offline";
import { ProviderIcon } from "@/components/provider";
import { problemAtom, serversAtom } from "../kernel/servers";
import { Empty, EmptyAction } from "../landing/empty";
import { type Entry, type Group, groupLabel, GROUPS, groupsOf, ORDERS, useDisplay } from "../landing/groups";
import { machineAtom, placeAtom } from "../landing/place";
import { sessionAddress } from "../widgets/session/address";
import { useRunDisplay } from "../widgets/session/display";
import { projectsAtom } from "../widgets/session/projects";
import { RunMark } from "../widgets/session/run";
import { PriorityIcon, StatusIcon } from "../widgets/threads/marks";
import { Ago } from "../widgets/time";
import { SidebarFooterBar } from "./footer-controls";
import { buildSessionMenu } from "./menus";
import { useAddProject } from "./palette";
import {
	activeTabIdAtom,
	findPane,
	highestStatus,
	listPanes,
	NEWTAB_ADDRESS,
	prefsAtom,
	type ScopedStatus,
	type ShellController,
	statusStoreAtom,
	tabsListAtom,
	unreadSessionsAtom,
	workspaceViewAtom,
} from "./store";
import { WorkspaceSwitcher } from "./workspace";

const NAV_ROW =
	"flex h-7 w-full items-center gap-2 rounded-[var(--cw-radius-md)] px-2 text-left text-[13px] font-medium outline-none hover:bg-[var(--cw-selection-subtle)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]";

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
	return expanded ? <FolderOpenIcon size={14} aria-hidden /> : <FolderIcon size={14} aria-hidden />;
}

export function ShellSidebar({ controller }: { readonly controller: ShellController }) {
	const prefs = useAtomValue(prefsAtom);
	const tabs = useAtomValue(tabsListAtom);
	const activeTabId = useAtomValue(activeTabIdAtom);
	const statusStore = useAtomValue(statusStoreAtom);
	const unreadSessions = useAtomValue(unreadSessionsAtom);
	const workspaceView = useAtomValue(workspaceViewAtom);
	const registry = useRegistry();
	const interact = useInteract();

	const result = useAtomValue(projectsAtom);
	const problem = useAtomValue(problemAtom);
	const servers = useAtomValue(serversAtom);
	const [place, setPlace] = useAtom(placeAtom);
	const setMachine = useAtomSet(machineAtom);
	const addProject = useAddProject();

	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const [collapsed, setCollapsed] = useState(savedCollapsed);
	const [display, changeDisplay] = useDisplay();

	const defaultId = AsyncResult.isSuccess(servers) ? servers.value.find((server) => server.isDefault)?.id : undefined;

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

	// Derive currently focused & open addresses across active tab for highlighting.
	const activeTab = tabs.find((t) => t.id === activeTabId);
	const focusedPane = activeTab !== undefined ? findPane(activeTab.layout, activeTab.focused) : undefined;
	const focusedAddress = workspaceView !== null ? workspaceView.split("?")[0] : focusedPane?.address.split("?")[0];
	const openAddresses = new Set<string>();
	if (activeTab !== undefined) {
		for (const pane of listPanes(activeTab.layout)) {
			openAddresses.add(pane.address.split("?")[0] ?? pane.address);
		}
	}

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
			// Default #1: plain click focuses existing MP tab/pane -> else loads into focused newtab -> else opens new MP tab.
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

	// Resize LP width smoothly via rAF CSS variable mutation, committing to prefs on pointerup.
	const onResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		const startX = event.clientX;
		const startWidth = prefs.lpWidth;
		let latestWidth = startWidth;
		let raf = 0;
		controller.setResizing(true);
		document.documentElement.setAttribute("data-resizing", "true");

		const onMove = (move: globalThis.PointerEvent) => {
			latestWidth = Math.round(Math.max(180, Math.min(420, startWidth + (move.clientX - startX))));
			if (raf === 0) {
				raf = requestAnimationFrame(() => {
					raf = 0;
					document.documentElement.style.setProperty("--cw-lp-width", `${latestWidth}px`);
				});
			}
		};
		const onUp = () => {
			if (raf !== 0) cancelAnimationFrame(raf);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			document.documentElement.removeAttribute("data-resizing");
			controller.setResizing(false);
			controller.setLpWidth(latestWidth);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	const needle = query.trim().toLowerCase();
	const groups = AsyncResult.isSuccess(result) ? groupsOf(result.value, display, needle) : [];
	const primaryNav = registry.navItems("primary");
	const viewNav = registry.navItems("views");

	if (!prefs.lpOpened) return null;

	return (
		<aside
			data-slot="shell-sidebar"
			aria-label="Sidebar"
			onPointerDown={() => controller.setActiveRegion("lp")}
			style={{ width: "var(--cw-lp-width)" }}
			className="relative flex h-full shrink-0 flex-col overflow-hidden border-r border-edge bg-[var(--cw-desktop)] select-none"
		>
			{/* Top: Workspace Switcher, Primary & Views Nav, Search */}
			<div className="flex shrink-0 flex-col gap-1 px-[var(--cw-space-2)] pt-[var(--cw-space-1)] pb-[var(--cw-space-2)]">
				<WorkspaceSwitcher />
				{primaryNav.map((item) => {
					const Icon = item.icon;
					const active = item.opens !== undefined && focusedAddress === item.opens;
					return (
						<button
							key={item.id}
							type="button"
							onClick={() => {
								if (item.onSelect) item.onSelect();
								else if (item.opens) controller.openAddress(item.opens, { where: "tab", focus: true });
							}}
							className={cn(
								NAV_ROW,
								active ? "bg-[var(--cw-selection-hover)] text-[var(--cw-ink)]" : "text-[var(--cw-ink)]",
							)}
						>
							<Icon size={15} className="shrink-0" aria-hidden />
							<span className="min-w-0 flex-1 truncate">{item.title}</span>
							{item.badge?.()}
						</button>
					);
				})}
				<div className="relative">
					<MagnifyingGlassIcon
						size={14}
						className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--cw-ink-muted)]"
						aria-hidden
					/>
					<input
						ref={searchRef}
						type="search"
						placeholder="Search"
						aria-label="Search sessions"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape" && query !== "") {
								event.preventDefault();
								setQuery("");
							}
						}}
						className="h-7 w-full rounded-[var(--cw-radius-md)] border-0 bg-transparent pr-7 pl-8 text-[13px] text-[var(--cw-ink)] placeholder:text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-subtle)] focus-visible:bg-[var(--cw-selection-subtle)] focus-visible:ring-1 focus-visible:ring-[var(--cw-edge)] [&::-webkit-search-cancel-button]:appearance-none"
					/>
					{query !== "" && (
						<button
							type="button"
							aria-label="Clear search"
							onClick={() => {
								setQuery("");
								searchRef.current?.focus();
							}}
							className="absolute top-1/2 right-1 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
						>
							<XIcon size={12} aria-hidden />
						</button>
					)}
				</div>
				{viewNav.map((item) => {
					const Icon = item.icon;
					const active = item.opens !== undefined && focusedAddress === item.opens;
					return (
						<button
							key={item.id}
							type="button"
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
							className={cn(
								NAV_ROW,
								active ? "bg-[var(--cw-selection-hover)] text-[var(--cw-ink)]" : "text-[var(--cw-ink-muted)]",
							)}
						>
							<Icon size={15} className="shrink-0" aria-hidden />
							<span className="min-w-0 flex-1 truncate">{item.title}</span>
							{item.badge?.()}
						</button>
					);
				})}
			</div>

			{/* Scrollable Sessions List */}
			<div className="min-h-0 flex-1 overflow-y-auto px-[var(--cw-space-2)] pb-[var(--cw-space-2)]">
				{problem !== undefined ? (
					<OpenMachineSettings
						problem={problem}
						className="w-full font-normal text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-subtle)] hover:text-[var(--cw-ink)]"
					/>
				) : AsyncResult.isFailure(result) ? (
					<p className="px-2 py-2 text-[12px] text-[var(--cw-ink-muted)]">Could Not Load Sessions</p>
				) : AsyncResult.isSuccess(result) && groups.length === 0 ? (
					needle !== "" ? (
						<p className="px-2 py-2 text-[12px] text-[var(--cw-ink-muted)]">No Sessions Match “{query}”</p>
					) : (
						<Empty>
							{place.kind === "none" && result.value.length === 0 ? (
								<>
									<span>No Projects Yet</span>
									<EmptyAction
										icon={<PlusIcon size={12} weight="bold" className="-mx-0.5 size-3" aria-hidden />}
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
					<div aria-label="Sessions" className="flex flex-col gap-1">
						<div className="flex h-6 items-center justify-between pr-1 pl-2">
							<span className="text-[11px] font-medium text-[var(--cw-ink-muted)]">Sessions</span>
							<DisplayMenu align="start" side="right" triggerClassName="size-5 text-[var(--cw-ink-muted)]">
								<MenuChoice
									label="Grouping"
									mark={<SquaresFourIcon aria-hidden />}
									value={display.group}
									current={GROUPS.find(({ value }) => value === display.group)?.label}
									options={marked(GROUPS)}
									onChange={(group) => changeDisplay({ group })}
								/>
								<MenuChoice
									label="Ordering"
									mark={<ArrowsDownUpIcon aria-hidden />}
									value={display.order}
									current={ORDERS.find(({ value }) => value === display.order)?.label}
									options={marked(ORDERS)}
									onChange={(order) => changeDisplay({ order })}
								/>
							</DisplayMenu>
						</div>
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
									onToggle={() => toggleGroup(group.key)}
									onStartNew={group.kind === "project" ? () => startInProject(group.project) : undefined}
									onSessionClick={handleSessionClick}
									onSessionMenu={openSessionContext}
								/>
							);
						})}
					</div>
				)}
			</div>

			<SidebarFooterBar />

			{/* Right-edge LP resize handle */}
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label="Resize sidebar"
				onPointerDown={onResizePointerDown}
				className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize hover:bg-[var(--ui-foreground)]/20"
			/>
		</aside>
	);
}

function GroupSection({
	group,
	expanded,
	omitProjectPrefix,
	focusedAddress,
	openAddresses,
	statusStore,
	unreadSessions,
	onToggle,
	onStartNew,
	onSessionClick,
	onSessionMenu,
}: {
	readonly group: Group;
	readonly expanded: boolean;
	readonly omitProjectPrefix: boolean;
	readonly focusedAddress: string | undefined;
	readonly openAddresses: ReadonlySet<string>;
	readonly statusStore: ReadonlyMap<string, ReadonlyArray<ScopedStatus>>;
	readonly unreadSessions: ReadonlySet<string>;
	readonly onToggle: () => void;
	readonly onStartNew: (() => void) | undefined;
	readonly onSessionClick: (sessionId: string, event: MouseEvent) => void;
	readonly onSessionMenu: (
		sessionId: string,
		anchor: { readonly x: number; readonly y: number } | HTMLElement,
	) => void;
}) {
	const label = groupLabel(group);
	const currentEntry = expanded
		? undefined
		: group.entries.find(({ session }) => sessionAddress(session.id) === focusedAddress);

	const renderRow = ({ session, project }: Entry) => {
		const addr = sessionAddress(session.id);
		const state = addr === focusedAddress ? "current" : openAddresses.has(addr) ? "shown" : undefined;
		const explicit = statusStore.get(`session:${session.id}`) ?? [];
		const derived: Array<ScopedStatus> = [...explicit];
		if (session.runState !== "idle") {
			derived.push({ id: "run", state: "working", updatedAt: session.updated });
		} else if (session.runOutcome === "failed") {
			const errorMsg =
				session.runError === undefined
					? undefined
					: session.runError._tag === "failed"
						? session.runError.error.message
						: session.runError._tag === "runFailed"
							? session.runError.message
							: `Interrupted (${session.runError.reason})`;
			derived.push({
				id: "run",
				state: "error",
				...(errorMsg !== undefined ? { msg: errorMsg } : {}),
				updatedAt: session.updated,
			});
		} else if (unreadSessions.has(session.id)) {
			derived.push({ id: "run", state: "done", updatedAt: session.updated });
		}
		const badge = highestStatus(derived);
		return (
			<SessionRow
				key={session.id}
				session={session}
				projectName={project.name}
				machineName={project.machine.name}
				omitProjectPrefix={omitProjectPrefix}
				state={state}
				badge={badge}
				onClick={onSessionClick}
				onMenu={onSessionMenu}
			/>
		);
	};

	return (
		<section className="flex flex-col">
			<div className="group/project relative flex h-[26px] items-center">
				<button
					type="button"
					aria-expanded={expanded}
					title={group.kind === "project" ? `${group.project.path} on ${group.project.machine.name}` : undefined}
					onClick={onToggle}
					className={cn(
						"group/toggle flex h-[26px] w-full min-w-0 items-center gap-2 rounded-[var(--cw-radius-sm)] pl-2 text-left text-[12px] text-[var(--cw-ink-muted)] outline-none",
						"group-hover/project:bg-[var(--cw-selection-subtle)] group-hover/project:text-[var(--cw-ink)]",
						onStartNew === undefined ? "pr-2" : "pr-7",
					)}
				>
					<span className="relative flex size-[15px] shrink-0 items-center justify-center text-[var(--cw-ink-muted)]">
						<span className="flex transition-opacity duration-100 group-hover/project:opacity-0">
							<GroupMark group={group} expanded={expanded} />
						</span>
						<CaretRightIcon
							size={12}
							className={cn(
								"absolute opacity-0 transition-[opacity,transform] duration-150 group-hover/project:opacity-100",
								expanded && "rotate-90",
							)}
							aria-hidden
						/>
					</span>
					<span className="min-w-0 truncate">{label}</span>
					{group.kind !== "project" && (
						<span className="text-[11px] tabular-nums text-[var(--cw-ink-muted)]">{group.entries.length}</span>
					)}
				</button>
				{onStartNew !== undefined && (
					<button
						type="button"
						aria-label={`New session in ${label}`}
						title={`New session in ${label}`}
						onClick={onStartNew}
						className="absolute right-1 inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] opacity-0 outline-none group-hover/project:opacity-100 hover:bg-[var(--cw-selection-strong)] hover:text-[var(--cw-ink)] focus-visible:opacity-100"
					>
						<PlusIcon size={13} aria-hidden />
					</button>
				)}
			</div>
			{(expanded ? group.entries.length > 0 : currentEntry !== undefined) && (
				<ul aria-label={label} className="mt-px flex flex-col gap-px">
					{expanded ? group.entries.map(renderRow) : currentEntry !== undefined && renderRow(currentEntry)}
				</ul>
			)}
		</section>
	);
}

const SessionRow = memo(function SessionRow({
	session,
	projectName,
	machineName,
	omitProjectPrefix,
	state,
	badge,
	onClick,
	onMenu,
}: {
	readonly session: SidebarSession;
	readonly projectName: string;
	readonly machineName: string;
	readonly omitProjectPrefix: boolean;
	readonly state: "current" | "shown" | undefined;
	readonly badge: ScopedStatus | undefined;
	readonly onClick: (sessionId: string, event: MouseEvent) => void;
	readonly onMenu: (sessionId: string, anchor: { readonly x: number; readonly y: number } | HTMLElement) => void;
}) {
	const display = useRunDisplay([{ key: session.id, runState: session.runState }]);
	const fullLabel = `${projectName} / ${session.title}`;
	return (
		<li className="group/row relative [contain-intrinsic-size:auto_26px] [content-visibility:auto]">
			<button
				type="button"
				title={`${fullLabel}\n${session.path} on ${machineName}\nShift-click splits right · ${isMac ? "⌘" : "Ctrl"}-click opens in new tab`}
				aria-current={state === "current" ? "true" : undefined}
				data-state={state}
				onClick={(event) => onClick(session.id, event)}
				onAuxClick={(event) => onClick(session.id, event)}
				onContextMenu={(event) => {
					event.preventDefault();
					onMenu(session.id, { x: event.clientX, y: event.clientY });
				}}
				className={cn(
					"relative flex h-[26px] w-full min-w-0 items-center gap-2 rounded-[var(--cw-radius-sm)] px-2 text-left text-[13px] text-[var(--cw-ink-muted)] outline-none",
					"hover:bg-[var(--cw-selection-subtle)] hover:text-[var(--cw-ink)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]",
					state === "current" && "bg-[var(--cw-selection-hover)] text-[var(--cw-ink)]",
					state === "shown" && "text-[var(--cw-ink)]",
				)}
			>
				{session.color !== null && (
					<span
						aria-hidden
						className="pointer-events-none absolute inset-y-0 right-0 w-2/5 rounded-r-[var(--cw-radius-sm)]"
						style={{
							backgroundImage: `linear-gradient(to left, color-mix(in srgb, ${session.color} 22%, transparent), transparent)`,
						}}
					/>
				)}
				<span className="flex size-[15px] shrink-0 items-center justify-center text-[var(--cw-ink-muted)]">
					{badge?.state === "blocked" ? (
						<span className="size-2 rounded-full bg-[var(--cw-warning)]" aria-label="Blocked" />
					) : badge?.state === "error" ? (
						<span className="size-2 rounded-full bg-[var(--cw-danger)]" aria-label="Error" />
					) : badge?.state === "done" ? (
						<span className="size-2 rounded-full bg-[var(--cw-success)]" aria-label="Unread completion" />
					) : (
						<RunMark display={display} />
					)}
				</span>
				<span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap">
					{!omitProjectPrefix && (
						<>
							<span className="max-w-[78px] shrink-0 truncate text-[var(--cw-ink-muted)]">{projectName}</span>
							<span className="shrink-0 opacity-40">/</span>
						</>
					)}
					<span className="truncate">{session.title}</span>
				</span>
				<span className="relative flex shrink-0 items-center justify-end pl-1 text-[11px] tabular-nums text-[var(--cw-ink-muted)]/75 group-hover/row:opacity-0">
					<Ago time={session.updated} />
				</span>
				{session.model !== undefined && (
					<span
						title={session.model.id}
						className="pointer-events-none absolute right-6 flex items-center text-[var(--cw-ink-muted)] opacity-0 group-hover/row:opacity-75"
					>
						<ProviderIcon id={session.model.provider} name={session.model.provider} className="size-3 shrink-0" />
					</span>
				)}
			</button>
			<button
				type="button"
				aria-label={`Session actions for ${fullLabel}`}
				onClick={(event) => {
					event.stopPropagation();
					onMenu(session.id, event.currentTarget);
				}}
				className="absolute top-1/2 right-1 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] opacity-0 outline-none group-hover/row:opacity-100 hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:opacity-100"
			>
				<DotsThreeIcon size={14} weight="bold" aria-hidden />
			</button>
		</li>
	);
});
