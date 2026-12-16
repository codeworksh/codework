import { ProviderIcon } from "@/components/provider";
import {
	ArrowLeft,
	ChevronRight,
	CornerDownLeft,
	CornerLeftUp,
	Folder,
	FolderGit2,
	FolderOpen,
	GitBranch,
	Link,
	Search,
} from "lucide-react";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Cause, Option, Predicate } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { createContext, type KeyboardEvent, type ReactNode, useContext, useRef, useState } from "react";

import { Button, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@codeworksh/ui";
import { useLast } from "@/hooks/last";
import { messageOf } from "@/lib/utils";
import { isMac, useShell } from "@codeworksh/widget/view";
import type { SidebarProject } from "@codeworksh/contract";
import { type MachineEntry, useRowId } from "@/components/machine";
import { infoAtom } from "../kernel/host-info";
import { runQuery, Server } from "../kernel/rpc";
import { machineAtom, type Place, placeAtom } from "../landing/place";
import { useWatchClones } from "./clones";
import { NEWTAB_ADDRESS } from "./store";
import { projectsAtom } from "../widgets/session/projects";
import {
	cloneName,
	cloneTarget,
	cloneUrl,
	complete,
	directoryOf,
	filterFolders,
	isBrowseQuery,
	leafOf,
	ownerOnly,
	parentOf,
	pastedPath,
	projectFolder,
	tilde,
} from "./paths";

/** The palette's Add Project steps, after the root list. */
export type View =
	| { kind: "sources" }
	| { kind: "browse" }
	| { kind: "create" }
	| { kind: "remote"; source: "url" | "github" }
	| { kind: "destination"; remote: string; title: string; detail: string; name: string };

/** One step on the palette's stack and what was typed in it, kept for coming back. */
export interface Step {
	readonly view: View;
	readonly query: string;
}

export interface Nav {
	readonly step: Step;
	readonly setQuery: (query: string) => void;
	readonly push: (view: View, query?: string) => void;
	readonly pop: () => void;
	readonly close: () => void;
}

/** The palette's list fills what its input, summary and footer leave. */
const PALETTE_LIST = "max-h-none min-h-0 flex-1";

const BROWSE_START = "~/";
const LISTING_TTL = "5 seconds";
const bridge = window.desktopBridge;
const fileManager = isMac ? "Finder" : "Files";

// Keyed by machine, `""` being the default one: each machine has its own home, folders and gh.
const on = (machineId: string | undefined) => (machineId === undefined ? {} : { machineId });
// gh checks its login over the network: kept a while, so opening the palette again does not ask anew.
const githubAtom = Atom.family((machineId: string) =>
	Server.query("github.status", on(machineId || undefined), { timeToLive: "5 minutes" }),
);
const listing = (path: string, machineId: string | undefined) =>
	Server.query("host.browse", { ...on(machineId), path }, { timeToLive: LISTING_TTL });
const addAtom = Server.mutation("host.add");
const createAtom = Server.mutation("host.create");
const cloneAtom = Server.mutation("host.clone");
const lookupAtom = Server.mutation("github.lookup");

const failureOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	AsyncResult.isFailure(result) ? messageOf(result.cause) : undefined;

/** Why a listing failed, when the host says: a path that is not there, or is a file. */
const reasonOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) => {
	if (!AsyncResult.isFailure(result)) return undefined;
	const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
	return Predicate.hasProperty(error, "reason") && (error.reason === "missing" || error.reason === "file")
		? error.reason
		: undefined;
};

type FolderPlace = Extract<Place, { kind: "folder" }>;

/** The machine Add Project adds to: the start page's when it opened, none being the default one. */
const AddMachine = createContext<MachineEntry | undefined>(undefined);
const OnProjectPicked = createContext<((place: FolderPlace) => void) | undefined>(undefined);

/** The flow's machine, and what host calls name it by: none for the default machine. */
function useAddMachine() {
	const machine = useContext(AddMachine);
	return { machine, machineId: machine === undefined || machine.isDefault ? undefined : machine.id };
}

/** The palette's Add Project steps: pick a source, then browse, name, or clone into a folder. */
export function AddProject({
	machine,
	onProjectPicked,
	...nav
}: Nav & {
	readonly machine: MachineEntry | undefined;
	readonly onProjectPicked?: ((place: FolderPlace) => void) | undefined;
}) {
	return (
		<AddMachine.Provider value={machine}>
			<OnProjectPicked.Provider value={onProjectPicked}>{step(nav)}</OnProjectPicked.Provider>
		</AddMachine.Provider>
	);
}

function step(nav: Nav) {
	switch (nav.step.view.kind) {
		case "sources":
			return <Sources {...nav} />;
		case "browse":
			return <Browse {...nav} />;
		case "create":
			return <Create {...nav} />;
		case "remote":
			return <Remote {...nav} source={nav.step.view.source} />;
		case "destination":
			return <Destination {...nav} target={nav.step.view} />;
	}
}

/** Applies the chosen folder to the invoking New Session pane, or opens a New Session tab for it. */
function useFinish(close: () => void) {
	const setPlace = useAtomSet(placeAtom);
	const setMachine = useAtomSet(machineAtom);
	const shell = useShell();
	const onProjectPicked = useContext(OnProjectPicked);
	const { machineId } = useAddMachine();
	const rowId = useRowId(machineId);
	return (path: string, name?: string) => {
		if (rowId !== undefined) {
			const next: FolderPlace = { kind: "folder", path, machineId: rowId, ...(name === undefined ? {} : { name }) };
			setMachine(machineId);
			setPlace(next);
			if (onProjectPicked !== undefined) {
				onProjectPicked(next);
			} else {
				shell.open(`${NEWTAB_ADDRESS}?project=${encodeURIComponent(path)}`, { where: "tab", focus: true });
			}
		}
		close();
	};
}

/** The native folder dialog, opening at `from`; finishes on a pick. Absent outside the desktop app and on Windows. */
function usePick(close: () => void) {
	const finish = useFinish(close);
	const { machineId } = useAddMachine();
	const pickFolder = bridge?.pickFolder;
	// The native dialog shows this computer's folders: of no use for another machine.
	if (pickFolder === undefined || machineId !== undefined) return undefined;
	return (from: string) =>
		void pickFolder(from).then((picked) => {
			if (picked !== null) finish(picked);
		});
}

const RECENT = 3;

/** When a project was last worked in: its newest session's activity, else when it was first seen. */
const lastActive = (project: SidebarProject) =>
	Math.max(project.created, ...project.sessions.map((session) => session.updated));

/** The flow machine's projects with a folder on it, from the sidebar's synced list, last worked in first. */
function useRecentProjects() {
	const projects = useAtomValue(projectsAtom);
	const machineId = useAddMachine().machine?.id;
	if (machineId === undefined || !AsyncResult.isSuccess(projects)) return [];
	return projects.value
		.filter((project) => project.machine.id === machineId && project.onHost)
		.toSorted((a, b) => lastActive(b) - lastActive(a));
}

function Sources({ step, setQuery, push, pop, close }: Nav) {
	const pick = usePick(close);
	const finish = useFinish(close);
	const { machine, machineId } = useAddMachine();
	const github = useAtomValue(githubAtom(machineId ?? ""));
	const status = AsyncResult.isSuccess(github) ? github.value : undefined;
	const info = useAtomValue(infoAtom(machineId ?? ""));
	const home = AsyncResult.isSuccess(info) ? info.value.home : undefined;
	const recent = useRecentProjects();
	// A few at rest; searching reaches every one.
	const shown = step.query.trim() === "" ? recent.slice(0, RECENT) : recent;
	return (
		<>
			<StepHeader
				crumbs={["Add Project"]}
				pop={pop}
				end={machine !== undefined && <span className="truncate text-2xs text-ink-muted">{machine.name}</span>}
			/>
			<StepInput
				value={step.query}
				onValueChange={(next) => {
					const path = pastedPath(step.query, next);
					if (isBrowseQuery(path)) push({ kind: "browse" }, path);
					else setQuery(next);
				}}
				placeholder="Search projects or paste a folder path…"
				icon={<Search size={15} />}
				pop={pop}
			/>
			<CommandList className={PALETTE_LIST}>
				<CommandEmpty>No matching projects or actions</CommandEmpty>
				{shown.length > 0 && (
					<CommandGroup heading="Recent Projects">
						{shown.map((project) => (
							<Row
								key={project.id}
								value={`recent:${project.id}`}
								keywords={[project.path]}
								icon={<Folder size={14} />}
								title={project.name}
								detail={tilde(project.path, home)}
								monoDetail
								onSelect={() => finish(project.path, project.name)}
							/>
						))}
					</CommandGroup>
				)}
				<CommandGroup heading="Open Local">
					{pick !== undefined && bridge !== undefined && (
						<Row
							value="source:finder"
							keywords={["finder", "folder", "open", "dialog", "files", "native"]}
							icon={<FolderOpen size={14} />}
							title={`Choose Folder in ${fileManager}…`}
							onSelect={() => pick(bridge.home)}
						/>
					)}
					<Row
						value="source:local"
						keywords={["local", "folder", "directory", "browse", "path"]}
						icon={<Folder size={14} />}
						title="Browse Folders by Path"
						drill
						onSelect={() => push({ kind: "browse" }, BROWSE_START)}
					/>
				</CommandGroup>
				<CommandGroup heading="Create or Clone">
					<Row
						value="source:new"
						keywords={["new project", "create", "empty", "repository", "git init"]}
						icon={<FolderGit2 size={14} />}
						title="New Git Project"
						drill
						onSelect={() => push({ kind: "create" })}
					/>
					<Row
						value="source:url"
						keywords={["clone", "remote", "repository", "repo", "git", "url"]}
						icon={<Link size={14} />}
						title="Clone from Git URL"
						detail="HTTPS or SSH"
						drill
						onSelect={() => push({ kind: "remote", source: "url" })}
					/>
					<Row
						value="source:github"
						keywords={["clone", "remote", "repository", "repo", "git", "github"]}
						icon={<ProviderIcon id="github" name="GitHub" className="size-3.5" />}
						title="Clone from GitHub"
						detail={status?.ready === false ? undefined : "owner/repo"}
						drill={status?.ready !== false}
						disabled={status?.ready === false}
						trailing={
							status?.ready === false ? (
								<span
									title={status.hint}
									className="ml-auto shrink-0 border border-edge bg-muted/60 px-1.5 py-0.5 text-2xs text-ink-muted"
								>
									Setup Required
								</span>
							) : undefined
						}
						onSelect={() => push({ kind: "remote", source: "github" })}
					/>
				</CommandGroup>
			</CommandList>
			<Footer
				note={status?.ready === false ? status.hint : "Paste a folder path to browse directly."}
				end={
					<KeyHints
						items={[
							{ keys: ["↵"], label: "Select" },
							{ keys: ["⌫"], label: "Back" },
							{ keys: ["Esc"], label: "Close" },
						]}
					/>
				}
			/>
		</>
	);
}

/**
 * Moves the query to another folder once that folder's listing is in, so its rows replace the old
 * ones in one step; a later move or keystroke drops an earlier move still waiting.
 */
function useEnter(type: (query: string) => void) {
	const registry = useContext(RegistryContext);
	const { machineId } = useAddMachine();
	const latest = useRef(0);
	return {
		enter: (next: string) => {
			const move = ++latest.current;
			void runQuery(registry, listing(directoryOf(next), machineId))
				.catch(() => undefined)
				.then(() => {
					if (latest.current === move) type(next);
				});
		},
		type: (next: string) => {
			latest.current++;
			type(next);
		},
	};
}

/** A folder listing for a browse query, and what the query points at within it. */
function useFolders(query: string, pinned?: string) {
	const browsing = isBrowseQuery(query);
	const directory = directoryOf(query);
	const leaf = leafOf(query);
	const { machineId } = useAddMachine();
	const result = useAtomValue(listing(browsing ? directory : BROWSE_START, machineId));
	const listed = AsyncResult.isSuccess(result) ? result.value : undefined;
	// The last folder's rows stay until the next folder's arrive, so the list never blinks empty.
	const last = useLast(listed);
	const loading = browsing && result._tag === "Initial";
	const entries = listed?.entries ?? (loading ? (last?.entries ?? []) : []);
	// A pinned clone name stays as the leaf while every sibling folder shows.
	const { visible } = filterFolders(entries, pinned !== undefined && leaf === pinned ? "" : leaf);
	const exact = leaf === "" ? undefined : listed?.entries.find((entry) => entry.name === leaf);
	const up = leaf === "" ? parentOf(directory) : null;
	return {
		browsing,
		directory,
		leaf,
		visible: browsing ? visible : [],
		exact,
		up: browsing ? up : null,
		resolved: listed?.path,
		// Unknown until it is listed; a folder the server may not read still lists, empty.
		readable: listed?.readable ?? true,
		loading,
		failure: browsing ? failureOf(result) : undefined,
		reason: browsing ? reasonOf(result) : undefined,
	};
}

function Browse({ step, setQuery, pop, close }: Nav) {
	const query = step.query;
	const folders = useFolders(query);
	const finish = useFinish(close);
	const pick = usePick(close);
	const add = useAtomSet(addAtom, { mode: "promise" });
	const { machineId } = useAddMachine();
	const [picked, setPicked] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();

	// Missing: a folder the host says is not there, or a leaf no folder has. Under a folder the server
	// may not read, a leaf's folder may exist unseen, so it is added as typed.
	const missing = folders.leaf === "" ? folders.reason === "missing" : folders.readable && folders.exact === undefined;
	const isFile = folders.leaf === "" && folders.reason === "file";
	const target = folders.leaf === "" ? (folders.resolved ?? query) : (folders.exact?.path ?? query.trim());

	const change = (next: string) => {
		setPicked(false);
		setError(undefined);
		setQuery(next);
	};
	const { enter, type } = useEnter(change);
	const submit = () => {
		if (!folders.browsing || pending) return;
		setPending(true);
		add({ payload: { ...on(machineId), path: target } })
			.then((added) => finish(added.path))
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => setPending(false));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Tab" && !event.nativeEvent.isComposing && folders.browsing) {
			event.preventDefault();
			const completion = complete(folders.visible, folders.leaf);
			if (completion !== null) enter(`${folders.directory}${completion.name}${completion.done ? "/" : ""}`);
			return;
		}
		if (event.key === "Enter" && !event.nativeEvent.isComposing && (!picked || event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			submit();
		}
	};

	const canComplete = folders.browsing && complete(folders.visible, folders.leaf) !== null;

	return (
		<>
			<StepHeader
				crumbs={["Add Project", "Browse"]}
				pop={pop}
				end={
					pick !== undefined && (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="text-ink-muted hover:text-ink"
							onClick={() => pick(folders.resolved ?? bridge?.home ?? "")}
						>
							<FolderOpen size={13} aria-hidden />
							Open in {fileManager}
						</Button>
					)
				}
			/>
			<StepInput
				value={query}
				onValueChange={(next) => (next === "" ? pop() : type(pastedPath(query, next)))}
				placeholder="Enter path (e.g. ~/projects/my-app)"
				icon={<Folder size={15} />}
				mono
				end={
					canComplete && (
						<kbd className="shrink-0 border-edge bg-muted/60 px-1.5 py-0.5 font-sans text-2xs leading-none text-ink-muted">
							Tab
						</kbd>
					)
				}
				pop={pop}
				onKeyDown={onKeyDown}
				onPick={() => setPicked(true)}
			/>
			<CommandList className={listClass(picked)}>
				{folders.browsing && (folders.up !== null || folders.visible.length > 0) ? (
					<CommandGroup heading="Folders">
						{folders.up !== null && (
							<Row
								value=".."
								icon={<CornerLeftUp size={14} />}
								title="Parent folder"
								detail=".."
								monoDetail
								onSelect={() => enter(folders.up ?? query)}
							/>
						)}
						{folders.visible.map((entry) => (
							<Row
								key={entry.path}
								value={`dir:${entry.name}`}
								icon={<Folder size={14} />}
								title={entry.name}
								drill
								subtleDrill
								onSelect={() => enter(`${folders.directory}${entry.name}/`)}
							/>
						))}
					</CommandGroup>
				) : (
					!folders.loading && (
						<div className="px-4 py-10 text-center text-ui text-ink-muted">
							{!folders.browsing
								? "Start a path with / or ~/"
								: !folders.readable
									? "Subfolders aren’t readable here"
									: missing
										? "Folder doesn’t exist yet — press Enter to create it"
										: "No subfolders"}
						</div>
					)
				)}
			</CommandList>
			<Footer
				note={
					error ??
					(!folders.browsing
						? "Paths start with / or ~/."
						: folders.loading
							? "Loading folders…"
							: folders.leaf === "" && folders.failure !== undefined
								? folders.failure
								: !folders.readable
									? "This folder can’t be read here, so its folders aren’t shown."
									: missing
										? "Press Enter to create this folder and add it."
										: "Click a folder to step in, or press Enter to add.")
				}
				failed={error !== undefined || (folders.leaf === "" && folders.failure !== undefined)}
				action={
					<Action disabled={!folders.browsing || pending || isFile} onClick={submit}>
						{pending ? "Adding…" : missing ? "Create & Add" : "Add Folder"}
					</Action>
				}
			/>
		</>
	);
}

function Create({ step, setQuery, pop, close }: Nav) {
	const name = step.query;
	const { machine, machineId } = useAddMachine();
	const info = useAtomValue(infoAtom(machineId ?? ""));
	const home = AsyncResult.isSuccess(info) ? info.value.home : undefined;
	const root = AsyncResult.isSuccess(info) ? tilde(info.value.projects, home) : undefined;
	const finish = useFinish(close);
	const create = useAtomSet(createAtom, { mode: "promise" });
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	// A project made without its first commit still opens, once that is read.
	const [made, setMade] = useState<{ path: string; warning: string }>();
	const submitting = useRef(false);

	const submit = () => {
		if (made !== undefined) return finish(made.path);
		if (name.trim() === "" || submitting.current) return;
		submitting.current = true;
		setPending(true);
		setError(undefined);
		create({ payload: { ...on(machineId), name: name.trim() } })
			.then((created) =>
				created.commitError === undefined
					? finish(created.path)
					: setMade({
							path: created.path,
							warning: `Created ${name.trim()} without a first commit: ${created.commitError}`,
						}),
			)
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => {
				submitting.current = false;
				setPending(false);
			});
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter" && !event.nativeEvent.isComposing) {
			event.preventDefault();
			submit();
		}
	};

	const trimmed = name.trim();
	const targetPath =
		root === undefined ? undefined : trimmed === "" ? `${root}/` : `${root}/${projectFolder(trimmed)}`;

	return (
		<>
			<StepHeader
				crumbs={["Add Project", "New Git Project"]}
				pop={pop}
				end={machine !== undefined && <span className="truncate text-2xs text-ink-muted">{machine.name}</span>}
			/>
			<StepInput
				value={name}
				onValueChange={(next) => {
					setError(undefined);
					setQuery(next);
				}}
				placeholder="Project name (e.g. my-app)"
				icon={<FolderGit2 size={15} />}
				pop={pop}
				onKeyDown={onKeyDown}
				disabled={made !== undefined}
			/>
			<CommandList className="hidden" />
			<div className="flex flex-col gap-1.5 px-4 py-3.5">
				<div className="flex items-center justify-between gap-2 text-2xs text-ink-muted">
					<span className="font-medium tracking-wide uppercase">Destination</span>
					<span>Initializes Git</span>
				</div>
				<div className="truncate font-mono text-xs text-ink">
					{targetPath ?? (trimmed === "" ? "Enter a project name…" : projectFolder(trimmed))}
				</div>
			</div>
			<Footer
				note={made?.warning ?? error ?? "Creates the directory and an initial Git repository."}
				failed={error !== undefined}
				action={
					<Action disabled={(trimmed === "" && made === undefined) || pending} onClick={submit}>
						{made !== undefined ? "Open Project" : pending ? "Creating…" : "Create Project"}
					</Action>
				}
			/>
		</>
	);
}

function Remote({ step, setQuery, push, pop, source }: Nav & { source: "url" | "github" }) {
	const input = step.query;
	const lookup = useAtomSet(lookupAtom, { mode: "promise" });
	const { machine, machineId } = useAddMachine();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const github = source === "github";

	const submit = () => {
		const trimmed = input.trim();
		if (trimmed === "" || pending) return;
		if (!github) {
			const name = cloneName(trimmed);
			const remote = cloneUrl(trimmed);
			return push(
				{ kind: "destination", remote, title: trimmed, detail: remote, name },
				cloneTarget(BROWSE_START, name),
			);
		}
		if (ownerOnly(trimmed)) return setError("Enter the full owner/repository name.");
		setPending(true);
		setError(undefined);
		lookup({ payload: { ...on(machineId), repository: trimmed } })
			.then((repo) => {
				const name = cloneName(repo.nameWithOwner);
				push(
					{ kind: "destination", remote: repo.url, title: repo.nameWithOwner, detail: repo.url, name },
					cloneTarget(BROWSE_START, name),
				);
			})
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => setPending(false));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter" && !event.nativeEvent.isComposing) {
			event.preventDefault();
			submit();
		}
	};

	return (
		<>
			<StepHeader
				crumbs={["Add Project", github ? "Clone from GitHub" : "Clone from Git URL"]}
				pop={pop}
				end={machine !== undefined && <span className="truncate text-2xs text-ink-muted">{machine.name}</span>}
			/>
			<StepInput
				value={input}
				onValueChange={(next) => {
					setError(undefined);
					setQuery(next);
				}}
				placeholder={github ? "owner/repository" : "https://github.com/org/repo.git"}
				icon={github ? <ProviderIcon id="github" name="GitHub" className="size-3.5" /> : <Link size={15} />}
				mono
				pop={pop}
				onKeyDown={onKeyDown}
			/>
			<CommandList className="hidden" />
			<Footer
				note={
					error ??
					(github ? "Enter a GitHub repository in owner/repo format." : "Supports HTTPS and SSH Git URLs.")
				}
				failed={error !== undefined}
				action={
					<Action disabled={input.trim() === "" || pending} onClick={submit}>
						{github ? (pending ? "Looking up…" : "Look Up") : "Continue"}
					</Action>
				}
			/>
		</>
	);
}

function Destination({ step, setQuery, pop, close, target }: Nav & { target: Extract<View, { kind: "destination" }> }) {
	const query = step.query;
	const folders = useFolders(query, target.name);
	const finish = useFinish(close);
	const clone = useAtomSet(cloneAtom, { mode: "promise" });
	const { machine, machineId } = useAddMachine();
	const watch = useWatchClones();
	const [picked, setPicked] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();

	const change = (next: string) => {
		setPicked(false);
		setError(undefined);
		setQuery(next);
	};
	const { enter, type } = useEnter(change);
	// Choosing a folder clones into it under the repository's name, unless it already is that folder.
	const into = (directory: string, name: string) =>
		name === target.name ? `${directory}${name}/` : cloneTarget(`${directory}${name}`, target.name);
	const path = folders.leaf === "" ? (folders.resolved ?? query) : query.trim();

	const submit = () => {
		if (!folders.browsing || pending) return;
		setPending(true);
		setError(undefined);
		watch(machineId);
		clone({ payload: { ...on(machineId), remote: target.remote, path } })
			.then((cloned) => finish(cloned.path))
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => setPending(false));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		// The clone keeps its name, so Tab doesn't complete the leaf here.
		if (event.key === "Tab") return event.preventDefault();
		if (event.key === "Enter" && !event.nativeEvent.isComposing && (!picked || event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			submit();
		}
	};

	return (
		<>
			<StepHeader
				crumbs={["Add Project", "Destination"]}
				pop={pop}
				end={machine !== undefined && <span className="truncate text-2xs text-ink-muted">{machine.name}</span>}
			/>
			<StepInput
				value={query}
				onValueChange={(next) => (next === "" ? pop() : type(pastedPath(query, next)))}
				placeholder="Where to clone"
				icon={<GitBranch size={15} />}
				mono
				pop={pop}
				onKeyDown={onKeyDown}
				onPick={() => setPicked(true)}
				disabled={pending}
			/>
			<div className="flex min-w-0 items-center gap-2 border-b border-edge bg-muted/25 px-3.5 py-2 text-xs">
				<span className="shrink-0 font-medium text-ink">{target.title}</span>
				<span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-muted" title={target.detail}>
					{target.detail}
				</span>
			</div>
			<CommandList className={listClass(picked)}>
				{folders.browsing && (folders.up !== null || folders.visible.length > 0) && (
					<CommandGroup heading="Clone Into">
						{folders.up !== null && (
							<Row
								value=".."
								icon={<CornerLeftUp size={14} />}
								title="Parent folder"
								detail=".."
								monoDetail
								onSelect={() => enter(cloneTarget(folders.up ?? query, target.name))}
							/>
						)}
						{folders.visible.map((entry) => (
							<Row
								key={entry.path}
								value={`dir:${entry.name}`}
								icon={<Folder size={14} />}
								title={entry.name}
								drill
								subtleDrill
								onSelect={() => enter(into(folders.directory, entry.name))}
							/>
						))}
					</CommandGroup>
				)}
			</CommandList>
			<Footer
				note={
					error ??
					(pending
						? `Cloning ${target.title}…`
						: !folders.browsing
							? "Paths start with / or ~/."
							: "Choose a destination folder and press Enter to clone.")
				}
				failed={error !== undefined}
				action={
					<Action disabled={!folders.browsing || pending} onClick={submit}>
						{pending ? "Cloning…" : folders.reason === "missing" ? "Create & Clone" : "Clone"}
					</Action>
				}
			/>
		</>
	);
}

// While Enter adds rather than picks, no row shows as highlighted.
const listClass = (picked: boolean) =>
	`${PALETTE_LIST} ${picked ? "" : "[&_[data-slot=command-item][data-highlighted]]:bg-transparent"}`;

function StepHeader({
	crumbs,
	pop,
	end,
}: {
	readonly crumbs: readonly string[];
	readonly pop: () => void;
	readonly end?: ReactNode;
}) {
	return (
		<div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-edge bg-muted/30 px-2.5 text-xs">
			<div className="flex min-w-0 items-center gap-1">
				<button
					type="button"
					aria-label="Back"
					title="Back"
					onClick={pop}
					className="relative grid size-6 shrink-0 place-items-center text-ink-muted transition-[background-color,color,transform] duration-100 ease-out before:absolute before:-inset-1 hover:bg-selection hover:text-ink focus-visible:outline-2 focus-visible:outline-ring motion-safe:active:scale-[0.95]"
				>
					<ArrowLeft size={13} aria-hidden />
				</button>
				<div className="flex min-w-0 items-center gap-1 text-ink-muted">
					{crumbs.map((crumb, idx) => {
						const isLast = idx === crumbs.length - 1;
						return (
							<span key={crumb} className="flex min-w-0 items-center gap-1">
								{idx > 0 && <ChevronRight size={11} className="shrink-0 opacity-60" aria-hidden />}
								<span className={isLast ? "truncate font-medium text-ink" : "truncate"}>{crumb}</span>
							</span>
						);
					})}
				</div>
			</div>
			{end !== undefined && end !== false && <div className="flex shrink-0 items-center gap-1.5">{end}</div>}
		</div>
	);
}

function claimDialogInputFocus(input: HTMLInputElement | null) {
	if (input === null || input.disabled) return;
	const active = input.ownerDocument.activeElement;
	const dialog = input.closest<HTMLElement>('[role="dialog"], [data-slot="dialog-content"]');
	if (active === null || active === input.ownerDocument.body || dialog?.contains(active)) {
		input.focus();
	}
}

function StepInput({
	value,
	onValueChange,
	placeholder,
	icon,
	mono = false,
	end,
	pop,
	onKeyDown,
	onPick,
	disabled,
}: {
	value: string;
	onValueChange: (value: string) => void;
	placeholder: string;
	icon: ReactNode;
	mono?: boolean;
	end?: ReactNode;
	pop: () => void;
	onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
	onPick?: () => void;
	disabled?: boolean;
}) {
	return (
		<CommandInput
			ref={claimDialogInputFocus}
			autoFocus
			placeholder={placeholder}
			aria-label={placeholder}
			className={mono ? "font-mono text-[13px]" : undefined}
			onChange={(event) => onValueChange(event.currentTarget.value)}
			disabled={disabled ?? false}
			start={
				<span aria-hidden className="grid size-4 shrink-0 place-items-center text-ink-muted">
					{icon}
				</span>
			}
			end={end}
			onKeyDown={(event) => {
				if (event.key === "Backspace" && value === "") {
					event.preventDefault();
					return pop();
				}
				if (event.key === "ArrowUp" || event.key === "ArrowDown") onPick?.();
				onKeyDown?.(event);
			}}
		/>
	);
}

function Row({
	value,
	keywords,
	icon,
	title,
	detail,
	monoDetail = false,
	drill = false,
	subtleDrill = false,
	trailing,
	disabled,
	onSelect,
}: {
	value: string;
	keywords?: string[] | undefined;
	icon: ReactNode;
	title: string;
	detail?: string | undefined;
	monoDetail?: boolean | undefined;
	drill?: boolean | undefined;
	subtleDrill?: boolean | undefined;
	trailing?: ReactNode | undefined;
	disabled?: boolean | undefined;
	onSelect: () => void;
}) {
	return (
		<CommandItem
			value={value}
			keywords={keywords === undefined ? [title] : [title, ...keywords]}
			disabled={disabled ?? false}
			onSelect={onSelect}
			className="group/row"
		>
			<span aria-hidden className="grid size-4 shrink-0 place-items-center text-ink-muted">
				{icon}
			</span>
			<span className="min-w-0 truncate">{title}</span>
			{detail !== undefined && (
				<span
					title={detail}
					className={`ml-auto max-w-[55%] truncate text-ink-muted ${monoDetail ? "font-mono text-2xs" : "text-xs"}`}
				>
					{detail}
				</span>
			)}
			{trailing}
			{!disabled && drill && (
				<ChevronRight
					size={13}
					aria-hidden
					className={`${detail !== undefined || trailing !== undefined ? "ml-1" : "ml-auto"} shrink-0 text-ink-muted ${subtleDrill ? "opacity-35 group-hover/row:opacity-100 [[data-highlighted]_&]:opacity-100" : "opacity-65"}`}
				/>
			)}
		</CommandItem>
	);
}

function Footer({
	note,
	failed = false,
	end,
	action,
}: {
	note?: string | undefined;
	failed?: boolean;
	end?: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div className="flex min-h-10 shrink-0 items-center justify-between gap-3 border-t border-edge bg-muted/35 px-3.5 py-2">
			<span
				role="status"
				title={note}
				data-shown={note !== undefined}
				className={`min-w-0 flex-1 truncate text-2xs transition-opacity duration-150 ease-out data-[shown=false]:opacity-0 motion-reduce:transition-none ${failed ? "text-destructive" : "text-ink-muted"}`}
			>
				{note}
			</span>
			{end}
			{action}
		</div>
	);
}

function KeyHints({
	items,
}: {
	readonly items: ReadonlyArray<{ readonly keys: readonly string[]; readonly label: string }>;
}) {
	return (
		<div className="flex shrink-0 items-center gap-3 text-2xs text-ink-muted">
			{items.map((item) => (
				<span key={item.label} className="inline-flex items-center gap-1">
					<span className="inline-flex items-center gap-0.5">
						{item.keys.map((key) => (
							<kbd
								key={key}
								className="inline-flex min-w-4 items-center justify-center border-edge bg-frame-top px-1 py-px font-sans text-3xs leading-none text-ink-muted"
							>
								{key}
							</kbd>
						))}
					</span>
					<span>{item.label}</span>
				</span>
			))}
		</div>
	);
}

function Action({ disabled, onClick, children }: { disabled: boolean; onClick: () => void; children: ReactNode }) {
	return (
		<Button size="sm" variant="primary" disabled={disabled} onClick={onClick}>
			<span>{children}</span>
			<CornerDownLeft size={12} className="opacity-75" aria-hidden />
		</Button>
	);
}
