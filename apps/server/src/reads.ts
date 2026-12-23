import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
	type AllThreads,
	type ListedThread,
	type ThreadList,
	type ThreadsBy,
	type Grouping,
	type LineRequest,
	LineThread,
	type Priority,
	type ProjectSpace,
	type SidebarProject,
	type SidebarSession,
	SyncError,
	type ThreadLine,
	type ThreadStatus,
} from "@codeworksh/contract";
import { HistoryEntry, Part, QueuedPrompt, RunError, UNTITLED } from "@codeworksh/widget/codework";
import { Servers } from "./servers.ts";

/*
 * What the UI reads from app.db: the sidebar and a thread's line. Neither calls CodeWork, so both
 * answer from the copy while a machine is away.
 */

/** A first page's bytes, as `thread.sync`'s. */
const BUDGET = 1 << 20;

const decodePart = Schema.decodeUnknownEffect(Schema.fromJsonString(Part));
const decodeRunError = Schema.decodeUnknownEffect(Schema.fromJsonString(RunError));
const decodeEntry = Schema.decodeUnknownEffect(HistoryEntry);
const decodePrompt = Schema.decodeUnknownEffect(QueuedPrompt);
const decodeSkillsJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeThread = Schema.decodeUnknownEffect(LineThread);

const model = (provider: string | null, id: string | null) =>
	provider === null || id === null ? {} : { model: { provider, id } };

/** The machine columns a read selects to name it by {@link Servers.nameOf}. */
export const MACHINE =
	"machine.kind AS machine_kind, machine.name AS machine_override, machine.label AS machine_label, machine.host AS machine_host, machine.url AS machine_url, machine.iroh_endpoint_id AS machine_iroh_endpoint_id";
export interface MachineColumns {
	readonly machineKind: string;
	readonly machineOverride: string | null;
	readonly machineLabel: string | null;
	readonly machineHost: string | null;
	readonly machineUrl: string | null;
	readonly machineIrohEndpointId: string | null;
}
export const machineName = (row: MachineColumns) =>
	Servers.nameOf({
		kind: row.machineKind,
		override: row.machineOverride,
		label: row.machineLabel,
		host: row.machineHost,
		url: row.machineUrl,
		irohEndpointId: row.machineIrohEndpointId,
	});

/** The machine filter of `sidebar.list`. */
const onMachines = (sql: SqlClient.SqlClient, machines: "default" | "all") =>
	machines === "all" ? sql.literal("") : sql`AND machine.is_default = 1`;

export const sidebar = Effect.fn("Reads.sidebar")(function* ({ machines }: { readonly machines: "default" | "all" }) {
	const sql = yield* SqlClient.SqlClient;
	const projects = yield* sql<
		MachineColumns & {
			machineId: string;
			id: string;
			name: string;
			location: string | null;
			hostLocation: string | null;
			createdAt: number;
			updatedAt: number;
		}
	>`
		SELECT project.machine_id, ${sql.literal(MACHINE)}, project.id, project.name, project.created_at, project.updated_at,
			(SELECT location FROM space WHERE space.machine_id = project.machine_id AND space.project_id = project.id
				AND space.deleted_at IS NULL ORDER BY space.kind = 'primary' DESC, space.created_at LIMIT 1) AS location,
			(SELECT location FROM space WHERE space.machine_id = project.machine_id AND space.project_id = project.id
				AND space.env IS NULL AND space.deleted_at IS NULL ORDER BY space.kind = 'primary' DESC, space.created_at LIMIT 1) AS host_location
		FROM project JOIN machine ON machine.id = project.machine_id
		WHERE project.status = 'active' AND project.deleted_at IS NULL ${onMachines(sql, machines)}
		ORDER BY project.updated_at DESC
	`;
	const sessions = yield* sql<{
		id: string;
		machineId: string;
		projectId: string;
		spaceKind: SidebarSession["spaceKind"];
		color: string | null;
		dir: string;
		hostdir: string | null;
		onHost: number;
		threadId: string;
		title: string | null;
		modelProvider: string | null;
		modelId: string | null;
		runState: SidebarSession["runState"];
		runOutcome: NonNullable<SidebarSession["runOutcome"]> | null;
		runError: string | null;
		status: SidebarSession["status"];
		priority: SidebarSession["priority"];
		createdAt: number;
		updatedAt: number;
	}>`
		SELECT session.id, session.machine_id, space.project_id, space.kind AS space_kind,
			COALESCE(thread.color, session.color) AS color,
			session.dir, session.hostdir, space.env IS NULL AS on_host, thread.id AS thread_id, thread.title, thread.model_provider,
			thread.model_id, thread.run_state, thread.run_outcome, thread.run_error, thread.status, thread.priority, thread.created_at,
			(SELECT MAX(activity.updated_at) FROM thread AS activity
				WHERE activity.session_id = session.id AND activity.deleted_at IS NULL) AS updated_at
		FROM session
		JOIN space ON space.machine_id = session.machine_id AND space.id = session.space_id
		JOIN thread ON thread.session_id = session.id AND thread.origin_kind = 'main' AND thread.deleted_at IS NULL
		JOIN machine ON machine.id = session.machine_id
		WHERE session.deleted_at IS NULL ${onMachines(sql, machines)}
		ORDER BY updated_at DESC
	`;
	const byProject = new Map<string, Array<SidebarSession>>();
	// A session's folder on its machine, when its space is on the host. A sandbox session's host folder
	// is only where it was started from, such as the CLI's working directory, not its project's folder.
	const hostPaths = new Map<string, string>();
	for (const row of sessions) {
		const path = row.onHost ? (row.hostdir ?? row.dir) : row.dir;
		if (row.onHost) hostPaths.set(row.id, path);
		const key = `${row.machineId}/${row.projectId}`;
		const list = byProject.get(key) ?? [];
		list.push({
			id: row.id,
			threadId: row.threadId,
			spaceKind: row.spaceKind,
			color: row.color,
			title: row.title ?? UNTITLED,
			...model(row.modelProvider, row.modelId),
			runState: row.runState,
			...(row.runOutcome === null ? {} : { runOutcome: row.runOutcome }),
			...(row.runError === null ? {} : { runError: yield* decodeRunError(row.runError) }),
			status: row.status,
			priority: row.priority,
			created: row.createdAt,
			updated: row.updatedAt,
			path,
		});
		byProject.set(key, list);
	}
	const sessionsOf = (project: (typeof projects)[number]) => byProject.get(`${project.machineId}/${project.id}`) ?? [];
	// Newest activity first; a project without sessions by its own last change.
	const activity = (project: (typeof projects)[number]) => sessionsOf(project)[0]?.updated ?? project.updatedAt;
	return projects
		.toSorted((a, b) => activity(b) - activity(a))
		.map((project): SidebarProject => {
			const list = sessionsOf(project);
			const primary = list.find((session) => session.spaceKind === "primary");
			// A worktree session's folder is not the project's, so new threads start in the primary space.
			// A folder on the machine wins over a sandbox's, which a new session can't start in by path.
			const hostPath =
				(primary === undefined ? undefined : hostPaths.get(primary.id)) ??
				project.hostLocation ??
				list.map((session) => hostPaths.get(session.id)).find((path) => path !== undefined);
			return {
				machine: { id: project.machineId, name: machineName(project) },
				id: project.id,
				name: project.name,
				path: hostPath ?? primary?.path ?? project.location ?? list[0]?.path ?? project.name,
				onHost: hostPath !== undefined,
				created: project.createdAt,
				sessions: list,
			};
		});
}, Effect.orDie);

/** The status lists in the order All Threads shows them: Linear's workflow, unstarted to closed. */
const STATUSES: ReadonlyArray<ThreadStatus> = ["enqueued", "working", "review", "settled", "cancelled"];
/** Urgent first and none last, as Linear. */
const PRIORITIES: ReadonlyArray<Priority> = [1, 2, 3, 4, 0];

/** Each `by` reads its list column then `ordering`, as its index (`thread_<by>_idx`) holds them. */
const SPLIT = {
	status: "thread.status, thread.ordering",
	priority: "thread.priority, thread.ordering",
	grouping: "thread.grouping_id, thread.ordering",
} satisfies Record<ThreadsBy, string>;

interface Titled {
	readonly id: string;
	readonly title: string | null;
	readonly originThreadId: string | null;
}

/** Each thread's title among `rows`: an untitled fork reads as its nearest titled ancestor, as its line does. */
export const titles = <Row extends Titled>(rows: ReadonlyArray<Row>) => {
	const byId = new Map(rows.map((row) => [row.id, row]));
	return (row: Row) => {
		const seen = new Set<string>();
		for (let at: Row | undefined = row; at !== undefined && !seen.has(at.id);) {
			if (at.title !== null) return at.title;
			seen.add(at.id);
			at = at.originThreadId === null ? undefined : byId.get(at.originThreadId);
		}
		return undefined;
	};
};

export const threads = Effect.fn("Reads.threads")(function* ({ by }: { readonly by: ThreadsBy }) {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<
		MachineColumns & {
			id: string;
			sessionId: string;
			originKind: ListedThread["originKind"];
			originThreadId: string | null;
			title: string | null;
			machineId: string;
			projectId: string;
			projectName: string;
			runState: ListedThread["runState"];
			runOutcome: NonNullable<ListedThread["runOutcome"]> | null;
			runError: string | null;
			status: ThreadStatus;
			priority: Priority;
			groupingId: string | null;
			ordering: number;
			color: string | null;
			updatedAt: number;
		}
	>`
		SELECT thread.id, thread.session_id, thread.origin_kind, thread.origin_thread_id, thread.title,
			machine.id AS machine_id, ${sql.literal(MACHINE)}, project.id AS project_id, project.name AS project_name, thread.run_state, thread.run_outcome, thread.run_error, thread.status, thread.priority,
			thread.grouping_id, thread.ordering, COALESCE(thread.color, session.color) AS color, thread.updated_at
		FROM thread
		JOIN session ON session.id = thread.session_id
		JOIN space ON space.machine_id = session.machine_id AND space.id = session.space_id
		JOIN project ON project.machine_id = space.machine_id AND project.id = space.project_id
		JOIN machine ON machine.id = session.machine_id
		WHERE thread.deleted_at IS NULL AND thread.origin_kind <> 'subagent'
		ORDER BY ${sql.literal(SPLIT[by])}
	`;
	const groups = yield* sql<Grouping>`
		SELECT id, name, color, ordering FROM grouping ORDER BY ordering
	`;
	const titleOf = titles(rows);
	const listed = yield* Effect.forEach(rows, (row) =>
		Effect.gen(function* (): Effect.fn.Return<ListedThread, unknown, never> {
			return {
				id: row.id,
				sessionId: row.sessionId,
				originKind: row.originKind,
				originThreadId: row.originThreadId,
				title: titleOf(row) ?? UNTITLED,
				machine: { id: row.machineId, name: machineName(row) },
				project: { id: row.projectId, name: row.projectName },
				runState: row.runState,
				...(row.runOutcome === null ? {} : { runOutcome: row.runOutcome }),
				...(row.runError === null ? {} : { runError: yield* decodeRunError(row.runError) }),
				status: row.status,
				priority: row.priority,
				groupingId: row.groupingId,
				ordering: row.ordering,
				color: row.color,
				updatedAt: row.updatedAt,
			};
		}),
	);
	const lists: Array<ThreadList> =
		by === "status"
			? STATUSES.map((status) => ({
					_tag: "Status",
					status,
					threads: listed.filter((thread) => thread.status === status),
				}))
			: by === "priority"
				? PRIORITIES.map((priority) => ({
						_tag: "Priority",
						priority,
						threads: listed.filter((thread) => thread.priority === priority),
					}))
				: [...groups.map((group) => group.id), null].map((groupingId) => ({
						_tag: "Grouping",
						groupingId,
						threads: listed.filter((thread) => thread.groupingId === groupingId),
					}));
	return { lists, groups } satisfies AllThreads;
}, Effect.orDie);

/**
 * A thread and the sources its line inherits from, as `(thread_id, upto, depth)`: each source's
 * entries count up to the cut of the thread forked from it, as the harness walks it.
 */
const walk = (sql: SqlClient.SqlClient, threadId: string) => sql`
	WITH RECURSIVE line(thread_id, upto, depth) AS (
		SELECT ${threadId}, NULL, 0
		UNION ALL
		SELECT thread.origin_thread_id, thread.origin_committed_seq, line.depth + 1
		FROM line JOIN thread ON thread.id = line.thread_id
		WHERE thread.origin_thread_id IS NOT NULL AND thread.origin_committed_seq IS NOT NULL
	)
`;

interface EntryRow {
	readonly id: string;
	readonly threadId: string;
	readonly seq: number;
	readonly type: string;
	readonly state: string;
	readonly modelProvider: string | null;
	readonly modelId: string | null;
	readonly error: string | null;
	readonly size: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

const ENTRY_COLUMNS =
	"entry.id, entry.thread_id, entry.seq, entry.type, entry.state, entry.model_provider, entry.model_id, entry.error, entry.size, entry.created_at, entry.updated_at";

/** Entry rows as the wire's entries, with their parts. */
const withParts = (rows: ReadonlyArray<EntryRow>) =>
	Effect.gen(function* () {
		if (rows.length === 0) return [];
		const sql = yield* SqlClient.SqlClient;
		const parts = yield* sql<{ entryId: string; data: string }>`
			SELECT entry_id, data FROM part WHERE entry_id IN ${sql.in(rows.map((row) => row.id))}
			ORDER BY entry_id, part_index
		`;
		const byEntry = new Map<string, Array<Part>>();
		for (const part of parts) {
			const list = byEntry.get(part.entryId) ?? [];
			list.push(yield* decodePart(part.data));
			byEntry.set(part.entryId, list);
		}
		return yield* Effect.forEach(rows, ({ type, modelProvider, modelId, error, ...row }) =>
			decodeEntry({
				...row,
				role: type,
				parts: byEntry.get(row.id) ?? [],
				...(typeof modelProvider === "string" && typeof modelId === "string"
					? { model: { provider: modelProvider, id: modelId } }
					: {}),
				...(error === null ? {} : { error }),
			}),
		);
	});

/** The stored entries with these ids, oldest first. */
export const entries = Effect.fn("Reads.entries")(function* (ids: ReadonlyArray<string>) {
	if (ids.length === 0) return [];
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<EntryRow>`
		SELECT ${sql.literal(ENTRY_COLUMNS)} FROM entry WHERE entry.id IN ${sql.in(ids)} ORDER BY entry.seq
	`;
	return yield* withParts(rows);
}, Effect.orDie);

const head = (sql: SqlClient.SqlClient, { sessionId, threadId }: LineRequest) =>
	sql<{
		id: string;
		sessionId: string;
		machineId: string;
		spaceId: string;
		spaceKind: string;
		spaceStatus: string;
		title: string | null;
		modelProvider: string | null;
		modelId: string | null;
		thinkingLevel: string | null;
		runState: string;
		runStartedAt: number | null;
		runEndedAt: number | null;
		runOutcome: string | null;
		runError: string | null;
		parked: number;
		updatedAt: number;
		floor: number | null;
		dir: string;
		hostdir: string | null;
		projectId: string;
		projectName: string;
		removed: number;
	}>`
		SELECT thread.id, thread.session_id, session.machine_id,
			COALESCE(thread.placement_space_id, session.space_id) AS space_id,
			space.kind AS space_kind, space.status AS space_status,
			thread.title, thread.model_provider, thread.model_id,
			thread.thinking_level, thread.run_state, thread.run_started_at, thread.run_ended_at, thread.run_outcome,
			thread.run_error, thread.parked, thread.updated_at, thread.floor,
			COALESCE(thread.placement_dir, session.dir) AS dir, session.hostdir,
			project.id AS project_id, project.name AS project_name,
			thread.deleted_at IS NOT NULL OR session.deleted_at IS NOT NULL AS removed
		FROM thread
		JOIN session ON session.id = thread.session_id
		JOIN space ON space.machine_id = session.machine_id AND space.id = COALESCE(thread.placement_space_id, session.space_id)
		JOIN project ON project.machine_id = space.machine_id AND project.id = space.project_id
		WHERE thread.session_id = ${sessionId}
			AND ${threadId === undefined ? sql`thread.origin_kind = 'main'` : sql`thread.id = ${threadId}`}
	`;

export const line = Effect.fn("Reads.line")(function* (request: LineRequest) {
	const sql = yield* SqlClient.SqlClient;
	const [row] = yield* head(sql, request).pipe(Effect.orDie);
	const name = `thread ${request.threadId ?? "(main)"} of session ${request.sessionId}`;
	if (row === undefined) return yield* new SyncError({ message: `No ${name} is synced.` });
	if (row.removed === 1) return yield* new SyncError({ message: `The ${name} was deleted.`, removed: true });
	return yield* Effect.gen(function* () {
		const lineOf = walk(sql, row.id);
		const [titled] =
			row.title === null
				? yield* sql<{ title: string }>`
					${lineOf}
					SELECT thread.title FROM line JOIN thread ON thread.id = line.thread_id
					WHERE thread.title IS NOT NULL ORDER BY line.depth LIMIT 1
				`
				: [{ title: row.title }];
		const { before, limit, budget = BUDGET } = request;
		// The budget is a running total over the newest `limit` entries, so it reads no further; the newest always counts.
		const page =
			limit <= 0
				? []
				: yield* sql<EntryRow>`
					SELECT id, thread_id, seq, type, state, model_provider, model_id, error, size, created_at, updated_at FROM (
						SELECT *, SUM(size) OVER newest AS total, ROW_NUMBER() OVER newest AS n FROM (
							${lineOf}
							SELECT ${sql.literal(ENTRY_COLUMNS)}
							FROM line JOIN entry ON entry.thread_id = line.thread_id
								AND (line.upto IS NULL OR entry.seq <= line.upto)
							${before === undefined ? sql.literal("") : sql`WHERE entry.seq < ${before}`}
							ORDER BY entry.seq DESC LIMIT ${limit}
						)
						WINDOW newest AS (ORDER BY seq DESC)
					)
					WHERE n = 1 OR total <= ${budget}
					ORDER BY seq
				`;
		const below = page[0]?.seq ?? before;
		const [older] =
			below === undefined
				? [{ found: 0 }]
				: yield* sql<{ found: number }>`
					${lineOf}
					SELECT EXISTS (
						SELECT 1 FROM line JOIN entry ON entry.thread_id = line.thread_id
							AND (line.upto IS NULL OR entry.seq <= line.upto)
						WHERE entry.seq < ${below}
					) AS found
				`;
		const inbox = yield* sql<{
			id: string;
			delivery: string;
			text: string;
			skills: string | null;
			admittedSeq: number;
			createdAt: number;
		}>`SELECT id, delivery, text, skills, admitted_seq, created_at FROM inbox WHERE thread_id = ${row.id} ORDER BY admitted_seq`;
		const lastRun =
			row.runStartedAt === null
				? {}
				: {
						lastRun: {
							startedAt: row.runStartedAt,
							...(row.runEndedAt === null ? {} : { endedAt: row.runEndedAt }),
							...(row.runOutcome === null ? {} : { outcome: row.runOutcome }),
							...(row.runError === null ? {} : { error: yield* decodeRunError(row.runError) }),
						},
					};
		const thread = yield* decodeThread({
			id: row.id,
			sessionId: row.sessionId,
			machineId: row.machineId,
			spaceId: row.spaceId,
			spaceKind: row.spaceKind,
			spaceStatus: row.spaceStatus,
			...(titled === undefined ? {} : { title: titled.title }),
			...model(row.modelProvider, row.modelId),
			...(row.thinkingLevel === null ? {} : { thinkingLevel: row.thinkingLevel }),
			runState: row.runState,
			...lastRun,
			parked: row.parked === 1,
			updatedAt: row.updatedAt,
			directory: row.dir,
			...(row.hostdir === null ? {} : { hostDir: row.hostdir }),
			project: { id: row.projectId, name: row.projectName },
		});
		return {
			thread,
			entries: yield* withParts(page),
			inbox: yield* Effect.forEach(inbox, ({ skills, ...prompt }) => {
				const parsed = skills === null ? Option.none() : decodeSkillsJson(skills);
				return decodePrompt({
					...prompt,
					...(Option.isSome(parsed) && parsed.value.length > 0 ? { skills: parsed.value } : {}),
				});
			}),
			more: older !== undefined && older.found === 1,
			floor: row.floor,
		} satisfies ThreadLine;
	}).pipe(Effect.orDie);
});

/** A project's directories, its main checkout first, then by folder. */
export const spaces = Effect.fn("Reads.spaces")(function* ({
	machineId,
	projectId,
}: {
	readonly machineId: string;
	readonly projectId: string;
}) {
	const sql = yield* SqlClient.SqlClient;
	return yield* sql<ProjectSpace>`
		SELECT id, location, kind, env, status FROM space
		WHERE machine_id = ${machineId} AND project_id = ${projectId} AND deleted_at IS NULL
		ORDER BY kind <> 'primary', location
	`;
}, Effect.orDie);

export * as Reads from "./reads.ts";
