/* @effect-diagnostics nodeBuiltinImport:off -- offline read-only inspection uses node:sqlite and node:fs before opening the live SqliteClient. */
import { SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Schema } from "effect";
import { Migrator, SqlClient, type SqlError } from "effect/sql";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { uuidv7 } from "uuidv7";

export type MigrationEffect = Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
export type MigrationRecord = Readonly<Record<string, MigrationEffect>>;
export type ManifestEntry = readonly [id: number, name: string];

export interface RecordedMigration {
	readonly id: number;
	readonly name: string;
}

export interface MigrationProgress {
	readonly current: number;
	readonly total: number;
	readonly id: number;
	readonly name: string;
}

class DatabaseNewerError extends Schema.TaggedError<DatabaseNewerError>()("Database.DatabaseNewerError", {
	dbHead: Schema.Finite,
	buildHead: Schema.Finite,
	newer: Schema.Array(Schema.String),
}) {
	override get message(): string {
		return `This database has migrations this version of CodeWork does not support (${this.newer.join(", ")}).`;
	}
}

class MigrationDivergedError extends Schema.TaggedError<MigrationDivergedError>()("Database.MigrationDivergedError", {
	id: Schema.Finite,
	recordedName: Schema.String,
	expectedName: Schema.String,
}) {
	override get message(): string {
		return `Database migration history diverged at ${this.id} (database has "${this.recordedName}", this version expects "${this.expectedName}").`;
	}
}

class DatabaseCorruptError extends Schema.TaggedError<DatabaseCorruptError>()("Database.DatabaseCorruptError", {
	dbPath: Schema.String,
}) {
	override get message(): string {
		return `Database at ${this.dbPath} appears damaged or is not a valid SQLite file.`;
	}
}

class DatabaseUnavailableError extends Schema.TaggedError<DatabaseUnavailableError>()(
	"Database.DatabaseUnavailableError",
	{
		dbPath: Schema.String,
		reason: Schema.String,
	},
) {
	override get message(): string {
		return `Could not open database at ${this.dbPath}: ${this.reason}`;
	}
}

export const corruptDatabaseMessage = (dbPath: string): string => new DatabaseCorruptError({ dbPath }).message;

export const isDamagedSqliteError = (error: unknown): boolean => {
	const stack: Array<unknown> = [error];
	const seen = new Set<unknown>();
	while (stack.length > 0) {
		const current = stack.pop();
		if (current == null || seen.has(current)) continue;
		seen.add(current);
		if (typeof current === "object") {
			const record = current as Record<string, unknown>;
			const errcode = record.errcode;
			if (typeof errcode === "number" && ((errcode & 0xff) === 11 || (errcode & 0xff) === 26)) return true;
			const code = typeof record.code === "string" ? record.code : "";
			if (
				code === "SQLITE_CORRUPT" ||
				code.startsWith("SQLITE_CORRUPT_") ||
				code === "SQLITE_NOTADB" ||
				code.startsWith("SQLITE_NOTADB_")
			) {
				return true;
			}
			const errstr = typeof record.errstr === "string" ? record.errstr : "";
			const message = typeof record.message === "string" ? record.message : "";
			const text = `${errstr} ${message}`.toLowerCase();
			if (
				text.includes("database disk image is malformed") ||
				text.includes("file is not a database") ||
				text.includes("file is encrypted or is not a database")
			) {
				return true;
			}
			if ("cause" in record) stack.push(record.cause);
			if ("reason" in record) stack.push(record.reason);
			if ("error" in record) stack.push(record.error);
		} else if (typeof current === "string") {
			const lower = current.toLowerCase();
			if (lower.includes("database disk image is malformed") || lower.includes("file is not a database")) {
				return true;
			}
		}
	}
	return false;
};

// Sequential migrations keyed as "<id>_<snake_case>" ("1_init", "2_...", ...).
// Migrations ship as code rather than .sql files on disk so they survive bundling and SEA builds.
export const migrations: MigrationRecord = {
	"1_init": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// One row: the store's identity and its last revision taken (db/store.ts). A recreated database
		// gets a new id; a restored backup keeps its id with a lower rev.
		yield* sql`
			CREATE TABLE store (
				id  TEXT NOT NULL,
				rev INTEGER NOT NULL
			)
		`;
		yield* sql`INSERT INTO store (id, rev) VALUES (${uuidv7()}, 0)`;

		// A deleted row, at the revision that deleted it. Kept, never pruned.
		yield* sql`
			CREATE TABLE removed (
				kind TEXT NOT NULL,
				id   TEXT NOT NULL,
				rev  INTEGER NOT NULL,
				PRIMARY KEY (kind, id)
			)
		`;
		yield* sql`CREATE INDEX removed_rev_idx ON removed (rev)`;

		// Head of one aggregate's log (aggregate = session), and who holds it.
		yield* sql`
			CREATE TABLE sequence (
				aggregate_id TEXT PRIMARY KEY,
				seq          INTEGER NOT NULL,
				owner_id     TEXT
			)
		`;

		// The durable log. Seq is contiguous per aggregate, from 1.
		yield* sql`
			CREATE TABLE event (
				id           TEXT PRIMARY KEY,
				aggregate_id TEXT NOT NULL REFERENCES sequence(aggregate_id) ON DELETE CASCADE,
				seq          INTEGER NOT NULL,
				type         TEXT NOT NULL,
				data         TEXT NOT NULL
			)
		`;
		yield* sql`CREATE UNIQUE INDEX event_seq_idx ON event (aggregate_id, seq)`;
		yield* sql`CREATE INDEX event_type_idx ON event (aggregate_id, type, seq)`;

		// A provisioned filesystem namespace. The host is never a row: NULL is its storage form.
		yield* sql`
			CREATE TABLE sandbox (
				id                   TEXT PRIMARY KEY CHECK (id <> 'local'),
				driver               TEXT NOT NULL,
				kind                 TEXT NOT NULL,
				provider_resource_id TEXT,
				runtime_config       TEXT,
				ownership            TEXT NOT NULL,
				status               TEXT NOT NULL,
				provider_status      TEXT,
				state_observed_at    INTEGER NOT NULL,
				metadata             TEXT,
				last_error           TEXT,
				last_mounted_at      INTEGER,
				last_unmounted_at    INTEGER,
				last_used_at         INTEGER,
				removed_at           INTEGER,
				created_at           INTEGER NOT NULL,
				updated_at           INTEGER NOT NULL
			)
		`;
		// One live row per driver resource; tombstones excluded.
		yield* sql`
			CREATE UNIQUE INDEX sandbox_resource_idx ON sandbox (driver, provider_resource_id)
			WHERE provider_resource_id IS NOT NULL AND status <> 'removed'
		`;

		// A logical codebase, env-independent. Archived, never deleted.
		yield* sql`
			CREATE TABLE project (
				id         TEXT PRIMARY KEY,
				name       TEXT NOT NULL,
				status     TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				rev        INTEGER NOT NULL
			)
		`;

		// One directory in one env. id = hash(env | 'local', location).
		yield* sql`
			CREATE TABLE space (
				id         TEXT PRIMARY KEY,
				project_id TEXT NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
				location   TEXT NOT NULL,
				kind       TEXT NOT NULL,
				env        TEXT REFERENCES sandbox(id) ON DELETE RESTRICT CHECK (env IS NULL OR env <> 'local'),
				status     TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				rev        INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE UNIQUE INDEX space_location_idx ON space (coalesce(env, 'local'), location)`;
		yield* sql`
			CREATE UNIQUE INDEX space_primary_idx ON space (project_id, coalesce(env, 'local')) WHERE kind = 'primary'
		`;
		yield* sql`CREATE INDEX space_project_idx ON space (project_id)`;

		yield* sql`
			CREATE TABLE session (
				id         TEXT PRIMARY KEY,
				space_id   TEXT NOT NULL REFERENCES space(id) ON DELETE RESTRICT,
				slug       TEXT NOT NULL,
				directory  TEXT NOT NULL,
				host_dir   TEXT,
				tag        TEXT,
				metadata   TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				rev        INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE UNIQUE INDEX session_slug_idx ON session (slug)`;
		yield* sql`CREATE INDEX session_space_idx ON session (space_id)`;
		yield* sql`CREATE INDEX session_tag_idx ON session (tag)`;

		yield* sql`
			CREATE TABLE thread (
				id                 TEXT PRIMARY KEY,
				session_id         TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
				origin_kind        TEXT NOT NULL,
				origin_thread_id   TEXT,
				origin_entry_id    TEXT,
				origin_call_id     TEXT,
				title              TEXT,
				-- the run lifecycle, projected from the execution.* events; times are the events'
				run_state          TEXT NOT NULL DEFAULT 'idle',
				run_state_at       INTEGER,
				run_started_at     INTEGER,
				run_ended_at       INTEGER,
				run_outcome        TEXT,
				run_error          TEXT,
				restarts           INTEGER NOT NULL DEFAULT 0,
				attempt            INTEGER,
				-- the seq of the last run end that parks the queue; a pending prompt past it is runnable
				head               INTEGER NOT NULL DEFAULT 0,
				cost               REAL NOT NULL DEFAULT 0,
				tokens_input       INTEGER NOT NULL DEFAULT 0,
				tokens_output      INTEGER NOT NULL DEFAULT 0,
				tokens_cache_read  INTEGER NOT NULL DEFAULT 0,
				tokens_cache_write INTEGER NOT NULL DEFAULT 0,
				created_seq        INTEGER NOT NULL,
				created_at         INTEGER NOT NULL,
				updated_at         INTEGER NOT NULL,
				rev                INTEGER NOT NULL,
				UNIQUE (session_id, id),
				-- the source thread lives in the same session
				FOREIGN KEY (session_id, origin_thread_id) REFERENCES thread(session_id, id),
				-- the fork point lives in the source thread
				FOREIGN KEY (origin_thread_id, origin_entry_id) REFERENCES entry(thread_id, id),
				-- main is the only root: the context walk ends there, thread_main_idx counts it
				CHECK ((origin_kind = 'main') = (origin_thread_id IS NULL)),
				-- a fork always has a cut; without it the context walk silently returns nothing
				CHECK (origin_kind <> 'fork' OR origin_entry_id IS NOT NULL),
				-- exactly the subagents carry a call
				CHECK ((origin_kind = 'subagent') = (origin_call_id IS NOT NULL))
			)
		`;
		yield* sql`CREATE UNIQUE INDEX thread_main_idx ON thread (session_id) WHERE origin_kind = 'main'`;
		yield* sql`CREATE INDEX thread_origin_idx ON thread (origin_thread_id) WHERE origin_thread_id IS NOT NULL`;
		// A session's threads by activity, which also orders sessions (session/session.ts).
		yield* sql`CREATE INDEX thread_session_idx ON thread (session_id, updated_at)`;
		// Call ids are unique per entry, not globally: one subagent per call of a thread.
		yield* sql`
			CREATE UNIQUE INDEX thread_call_idx ON thread (origin_thread_id, origin_call_id)
			WHERE origin_call_id IS NOT NULL
		`;

		yield* sql`
			CREATE TABLE entry (
				id            TEXT PRIMARY KEY,
				session_id    TEXT NOT NULL,
				thread_id     TEXT NOT NULL,
				seq           INTEGER NOT NULL,
				committed_seq INTEGER,
				type          TEXT NOT NULL,
				state         TEXT NOT NULL,
				data          TEXT NOT NULL,
				label         TEXT,
				metadata      TEXT,
				created_at    INTEGER NOT NULL,
				updated_at    INTEGER NOT NULL,
				rev           INTEGER NOT NULL,
				UNIQUE (thread_id, id),
				FOREIGN KEY (session_id, thread_id) REFERENCES thread(session_id, id) ON DELETE CASCADE,
				-- the fork cut reads committed_seq: set exactly when the entry stops changing
				CHECK ((state = 'draft') = (committed_seq IS NULL)),
				CHECK (committed_seq IS NULL OR committed_seq >= seq)
			)
		`;
		yield* sql`CREATE INDEX entry_seq_idx ON entry (session_id, seq)`;
		// One entry per thread per event: seq alone orders a thread, and a cut at a seq is exact.
		yield* sql`CREATE UNIQUE INDEX entry_thread_idx ON entry (thread_id, seq)`;
		yield* sql`CREATE INDEX entry_type_idx ON entry (thread_id, type, seq)`;
		yield* sql`CREATE INDEX entry_draft_idx ON entry (thread_id) WHERE state = 'draft'`;
		yield* sql`CREATE INDEX entry_label_idx ON entry (thread_id, seq) WHERE label IS NOT NULL`;

		yield* sql`
			CREATE TABLE part (
				id         TEXT PRIMARY KEY,
				entry_id   TEXT NOT NULL,
				thread_id  TEXT NOT NULL,
				part_index INTEGER NOT NULL,
				type       TEXT NOT NULL,
				status     TEXT,
				call_id    TEXT,
				tool_name  TEXT,
				data       TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY (thread_id, entry_id) REFERENCES entry(thread_id, id) ON DELETE CASCADE
			)
		`;
		yield* sql`CREATE UNIQUE INDEX part_index_idx ON part (entry_id, part_index)`;
		yield* sql`CREATE UNIQUE INDEX part_call_idx ON part (entry_id, call_id) WHERE call_id IS NOT NULL`;
		yield* sql`CREATE INDEX part_call_lookup_idx ON part (thread_id, call_id) WHERE call_id IS NOT NULL`;
		yield* sql`
			CREATE INDEX part_unsettled_idx ON part (thread_id, status) WHERE status IN ('pending', 'running')
		`;

		yield* sql`
			CREATE TABLE inbox (
				id            TEXT PRIMARY KEY,
				session_id    TEXT NOT NULL,
				thread_id     TEXT NOT NULL,
				kind          TEXT NOT NULL,
				data          TEXT NOT NULL,
				delivery      TEXT NOT NULL,
				admitted_seq  INTEGER NOT NULL,
				-- the seq of its admission or latest move to steer: what wakes it
				tail          INTEGER NOT NULL,
				promoted_seq  INTEGER,
				cancelled_seq INTEGER,
				created_at    INTEGER NOT NULL,
				rev           INTEGER NOT NULL,
				FOREIGN KEY (session_id, thread_id) REFERENCES thread(session_id, id) ON DELETE CASCADE
			)
		`;
		yield* sql`CREATE UNIQUE INDEX inbox_admitted_idx ON inbox (session_id, admitted_seq)`;
		yield* sql`CREATE UNIQUE INDEX inbox_promoted_idx ON inbox (session_id, promoted_seq)`;
		// Pending lanes per thread, drained in admission order.
		yield* sql`CREATE INDEX inbox_pending_idx ON inbox (thread_id, promoted_seq, delivery, admitted_seq)`;

		yield* sql`
			CREATE TABLE document (
				id          TEXT PRIMARY KEY,
				session_id  TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
				thread_id   TEXT,
				kind        TEXT NOT NULL,
				history     TEXT,
				fork        TEXT,
				created_seq INTEGER NOT NULL,
				retired_seq INTEGER,
				FOREIGN KEY (session_id, thread_id) REFERENCES thread(session_id, id) ON DELETE CASCADE
			)
		`;
		// One live document per kind and scope.
		yield* sql`
			CREATE UNIQUE INDEX document_live_idx ON document (session_id, coalesce(thread_id, ''), kind)
			WHERE retired_seq IS NULL
		`;

		yield* sql`
			CREATE TABLE revision (
				document_id TEXT NOT NULL REFERENCES document(id) ON DELETE CASCADE,
				seq         INTEGER NOT NULL,
				version     INTEGER NOT NULL,
				value       TEXT NOT NULL,
				PRIMARY KEY (document_id, seq)
			)
		`;

		yield* sql`
			CREATE TABLE usage (
				hour             INTEGER NOT NULL,
				thread_id        TEXT NOT NULL,
				provider         TEXT NOT NULL,
				model            TEXT NOT NULL,
				thinking         TEXT NOT NULL,
				session_id       TEXT NOT NULL,
				project_id       TEXT NOT NULL,
				requests         INTEGER NOT NULL,
				input            INTEGER NOT NULL,
				output           INTEGER NOT NULL,
				cache_read       INTEGER NOT NULL,
				cache_write      INTEGER NOT NULL,
				reasoning        INTEGER NOT NULL,
				cost             REAL NOT NULL,
				cost_input       REAL NOT NULL,
				cost_output      REAL NOT NULL,
				cost_cache_read  REAL NOT NULL,
				cost_cache_write REAL NOT NULL,
				duration         REAL NOT NULL,
				timed            INTEGER NOT NULL,
				durations        TEXT NOT NULL,
				rev              INTEGER NOT NULL,
				PRIMARY KEY (hour, thread_id, provider, model, thinking)
			)
		`;

		yield* sql`
			CREATE TABLE tally (
				hour       INTEGER NOT NULL,
				thread_id  TEXT NOT NULL,
				kind       TEXT NOT NULL,
				name       TEXT NOT NULL,
				session_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				count      INTEGER NOT NULL,
				rev        INTEGER NOT NULL,
				PRIMARY KEY (hour, thread_id, kind, name)
			)
		`;

		// Each open of the database (db.ts), with the revision it opened at: a client that remembers the
		// latest one beside its cursor can tell a restored backup from a store that only moved on.
		yield* sql`
			CREATE TABLE boot (
				seq INTEGER PRIMARY KEY,
				id  TEXT NOT NULL UNIQUE,
				rev INTEGER NOT NULL
			)
		`;

		// The last event of each type a space's daemons published, as they encoded it: the replay a client
		// subscribing after a restart reads, before the space mounts again.
		yield* sql`
			CREATE TABLE space_state (
				space_id TEXT NOT NULL REFERENCES space(id) ON DELETE CASCADE,
				type     TEXT NOT NULL,
				id       TEXT NOT NULL,
				data     TEXT NOT NULL,
				PRIMARY KEY (space_id, type)
			)
		`;

		// The soft layers over mcp.json (Project Settings, This Session), and the accounts a thread's run
		// is pinned to. Not synced: the app reads them from the host that runs the session.
		yield* sql`
			CREATE TABLE project_mcp (
				project_id TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
				layer      TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`;
		yield* sql`
			CREATE TABLE session_mcp (
				session_id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
				layer      TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`;
		yield* sql`
			CREATE TABLE mcp_account (
				thread_id  TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
				connector  TEXT NOT NULL,
				connection TEXT NOT NULL,
				PRIMARY KEY (thread_id, connector)
			)
		`;

		yield* sql`CREATE INDEX project_rev_idx ON project (rev)`;
		yield* sql`CREATE INDEX space_rev_idx ON space (rev)`;
		yield* sql`CREATE INDEX session_rev_idx ON session (rev)`;
		yield* sql`CREATE INDEX thread_rev_idx ON thread (rev)`;
		yield* sql`CREATE INDEX entry_thread_rev_idx ON entry (thread_id, rev)`;
		yield* sql`CREATE INDEX inbox_thread_rev_idx ON inbox (thread_id, rev)`;
		// What a write touched, for the threads it moves (db/store.ts).
		yield* sql`CREATE INDEX entry_rev_idx ON entry (rev)`;
		yield* sql`CREATE INDEX inbox_rev_idx ON inbox (rev)`;
		yield* sql`CREATE INDEX usage_rev_idx ON usage (rev)`;
		yield* sql`CREATE INDEX tally_rev_idx ON tally (rev)`;

		// Every insert and update carries the current transaction's revision, so a write path that
		// forgets fails loudly. A row written twice in one transaction keeps its rev, which this allows.
		for (const table of ["project", "space", "session", "thread", "entry", "inbox", "usage", "tally"]) {
			for (const event of ["insert", "update"]) {
				yield* sql.unsafe(`
					CREATE TRIGGER ${table}_rev_${event} BEFORE ${event.toUpperCase()} ON ${table}
					WHEN NEW.rev <> (SELECT rev FROM store)
					BEGIN SELECT RAISE(ABORT, 'rev is not the current revision'); END
				`);
			}
		}
	}),
	"2_document_thread_indexes": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`
			CREATE INDEX document_thread_idx ON document (thread_id, kind)
			WHERE thread_id IS NOT NULL AND retired_seq IS NULL
		`;
		yield* sql`CREATE INDEX thread_updated_idx ON thread (updated_at)`;
	}),
	"3_multimodal_usage": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`
			CREATE TABLE multimodal_usage (
				id               TEXT PRIMARY KEY,
				session_id       TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
				thread_id        TEXT NOT NULL,
				call_id          TEXT,
				capability       TEXT NOT NULL,
				provider         TEXT NOT NULL,
				model            TEXT NOT NULL,
				input            INTEGER NOT NULL DEFAULT 0,
				output           INTEGER NOT NULL DEFAULT 0,
				image_input      INTEGER NOT NULL DEFAULT 0,
				image_output     INTEGER NOT NULL DEFAULT 0,
				cache_read       INTEGER NOT NULL DEFAULT 0,
				cache_write      INTEGER NOT NULL DEFAULT 0,
				reasoning        INTEGER NOT NULL DEFAULT 0,
				cost             REAL NOT NULL DEFAULT 0,
				cost_input       REAL NOT NULL DEFAULT 0,
				cost_output      REAL NOT NULL DEFAULT 0,
				cost_cache_read  REAL NOT NULL DEFAULT 0,
				cost_cache_write REAL NOT NULL DEFAULT 0,
				duration_ms      INTEGER NOT NULL DEFAULT 0,
				response_id      TEXT,
				created_at       INTEGER NOT NULL,
				FOREIGN KEY (session_id, thread_id) REFERENCES thread(session_id, id) ON DELETE CASCADE
			)
		`;
		yield* sql`CREATE INDEX multimodal_usage_session_idx ON multimodal_usage (session_id, thread_id, call_id)`;
		yield* sql`CREATE INDEX multimodal_usage_thread_idx ON multimodal_usage (thread_id, created_at)`;
		yield* sql`CREATE INDEX multimodal_usage_created_idx ON multimodal_usage (created_at)`;
	}),
	"4_thread_stop_seq": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE thread ADD COLUMN run_started_seq INTEGER NOT NULL DEFAULT 0`;
		yield* sql`ALTER TABLE thread ADD COLUMN stop_seq INTEGER NOT NULL DEFAULT 0`;
		// Preserve any in-flight stopping or run-start positions from existing logs without churning `rev`
		// on untouched idle rows. `thread_rev_update` requires `rev = (SELECT rev FROM store)`.
		yield* sql`
			UPDATE thread SET
				run_started_seq = COALESCE(
					(SELECT MAX(seq) FROM event
					 WHERE aggregate_id = thread.session_id
						AND type = 'session.execution.started.1'
						AND json_extract(data, '$.threadId') = thread.id),
					0
				),
				stop_seq = COALESCE(
					(SELECT MAX(seq) FROM event
					 WHERE aggregate_id = thread.session_id
						AND type = 'session.execution.stopping.1'
						AND json_extract(data, '$.threadId') = thread.id),
					0
				),
				run_error = CASE
					WHEN run_state <> 'idle' AND json_extract(run_error, '$.reason') = 'user' THEN NULL
					ELSE run_error
				END,
				rev = (SELECT rev FROM store)
			WHERE run_state <> 'idle'
				OR EXISTS (
					SELECT 1 FROM event
					WHERE aggregate_id = thread.session_id
						AND type IN ('session.execution.started.1', 'session.execution.stopping.1')
						AND json_extract(data, '$.threadId') = thread.id
				)
		`;
	}),
	"5_loop_durability": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE thread ADD COLUMN turns INTEGER NOT NULL DEFAULT 0`;
		yield* sql`ALTER TABLE part ADD COLUMN replay TEXT`;
	}),
};

/** Parses and validates a migration record, requiring contiguous positive integer ids starting at 1. */
const parseManifest = (record: MigrationRecord): ReadonlyArray<ManifestEntry> => {
	const parsed: Array<ManifestEntry> = [];
	for (const key of Object.keys(record)) {
		const match = /^(\d+)_(.+)$/.exec(key);
		if (match === null) throw new Error(`Invalid migration key "${key}"; expected "<id>_<name>".`);
		parsed.push([Number(match[1]), match[2]!]);
	}
	parsed.sort((a, b) => a[0] - b[0]);
	for (let i = 0; i < parsed.length; i++) {
		if (parsed[i]![0] !== i + 1) {
			throw new Error(`Migration ids must be contiguous starting at 1; expected ${i + 1}, got ${parsed[i]![0]}.`);
		}
	}
	return parsed;
};

const manifest = parseManifest(migrations);

/** Returns the validated manifest for `record`, reusing the pre-parsed default manifest. */
export const resolveManifest = (record: MigrationRecord): ReadonlyArray<ManifestEntry> =>
	record === migrations ? manifest : parseManifest(record);

/** Validates recorded migration rows against `expectedManifest`, catching history divergence before downgrades. */
export const validateHistory = (
	recorded: ReadonlyArray<RecordedMigration>,
	expectedManifest: ReadonlyArray<ManifestEntry>,
): DatabaseNewerError | MigrationDivergedError | undefined => {
	if (recorded.length === 0) return undefined;
	const head = expectedManifest.at(-1)?.[0] ?? 0;
	const latestRecordedId = Math.max(...recorded.map((row) => row.id));
	const prefixEnd = Math.min(head, latestRecordedId);
	const expectedById = new Map<number, string>(expectedManifest);

	for (const row of recorded) {
		if (row.id > head) continue;
		const expectedName = expectedById.get(row.id);
		if (expectedName === undefined || expectedName !== row.name) {
			return new MigrationDivergedError({
				id: row.id,
				recordedName: row.name,
				expectedName: expectedName ?? "<none>",
			});
		}
	}

	const recordedIds = new Set(recorded.map((row) => row.id));
	for (const [id, name] of expectedManifest) {
		if (id > prefixEnd) break;
		if (!recordedIds.has(id)) {
			return new MigrationDivergedError({ id, recordedName: "<missing>", expectedName: name });
		}
	}

	const newer = recorded.filter((row) => row.id > head).map((row) => `${row.id}_${row.name}`);
	if (newer.length > 0) {
		return new DatabaseNewerError({ dbHead: latestRecordedId, buildHead: head, newer });
	}
	return undefined;
};

export interface OfflineInspection {
	readonly exists: boolean;
	readonly recorded: ReadonlyArray<RecordedMigration>;
	readonly head: number;
}

/**
 * Inspects an on-disk SQLite database read-only before opening `SqliteClient`, so we can refuse
 * newer/corrupt files and snapshot existing databases before any write or WAL creation.
 */
export const inspectOffline = (
	dbPath: string,
): Effect.Effect<OfflineInspection, DatabaseCorruptError | DatabaseUnavailableError> =>
	Effect.try({
		try: () => {
			if (!existsSync(dbPath)) return { exists: false, recorded: [], head: 0 };
			let db: DatabaseSync | undefined;
			try {
				db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
				const hasTable = db
					.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'")
					.get();
				if (hasTable === undefined) return { exists: true, recorded: [], head: 0 };
				const rows = db
					.prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
					.all() as Array<{ readonly migration_id: number; readonly name: string }>;
				const recorded = rows.map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
				const head = recorded.length === 0 ? 0 : Math.max(...recorded.map((row) => row.id));
				return { exists: true, recorded, head };
			} finally {
				try {
					db?.close();
				} catch {
					// Read-only handle has nothing to flush.
				}
			}
		},
		catch: (error) =>
			isDamagedSqliteError(error)
				? new DatabaseCorruptError({ dbPath })
				: new DatabaseUnavailableError({
						dbPath,
						reason: error instanceof Error ? error.message : String(error),
					}),
	});

/** Reads `effect_sql_migrations` via the live `SqlClient`. */
export const readRecorded = Effect.fn("Database.Migrations.readRecorded")(function* () {
	const sql = yield* SqlClient.SqlClient;
	const tables = yield* sql`
		SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
	`;
	if (tables.length === 0) return [] as ReadonlyArray<RecordedMigration>;
	const rows = yield* sql<{ readonly migrationId: number; readonly name: string }>`
		SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
	`;
	return rows.map((row) => ({ id: Number(row.migrationId), name: String(row.name) }));
});

export interface RunOptions {
	readonly record?: MigrationRecord;
	readonly onProgress?: (progress: MigrationProgress) => Effect.Effect<void>;
}

/**
 * Validates migration history and runs pending migrations one transaction per step so interrupted
 * long migrations resume after the last committed id instead of rolling all work back.
 */
export const run = Effect.fn("Database.Migrations.run")(function* (options: RunOptions = {}) {
	const record = options.record ?? migrations;
	const expected = resolveManifest(record);
	const recorded = yield* readRecorded();
	const problem = validateHistory(recorded, expected);
	if (problem !== undefined) return yield* problem;

	const latestRecordedId = recorded.length === 0 ? 0 : Math.max(...recorded.map((row) => row.id));
	const pending = expected.filter(([id]) => id > latestRecordedId);
	if (pending.length === 0) return [] as ReadonlyArray<ManifestEntry>;

	const executed: Array<ManifestEntry> = [];
	for (const [index, [id, name]] of pending.entries()) {
		if (options.onProgress !== undefined) {
			yield* options.onProgress({ current: index + 1, total: pending.length, id, name });
		}
		const subset = Object.fromEntries(
			expected
				.filter(([entryId]) => entryId <= id)
				.map(([entryId, entryName]) => {
					const key = `${entryId}_${entryName}`;
					return [key, record[key]!];
				}),
		);
		const applied = yield* SqliteMigrator.run({ loader: Migrator.fromRecord(subset) });
		for (const [appliedId, appliedName] of applied) {
			executed.push([appliedId, appliedName]);
		}
	}
	return executed;
});
