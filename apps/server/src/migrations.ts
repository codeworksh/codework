/* @effect-diagnostics nodeBuiltinImport:off -- offline pre-open database inspection reads SQLite synchronously before the pool starts. */
import { SqliteMigrator } from "@effect/sql-sqlite-node";
import { Clock, Effect, Predicate, Schema } from "effect";
import { Migrator, SqlClient, type SqlError } from "effect/sql";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type MigrationEffect = Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
export type MigrationRecord = Readonly<Record<string, MigrationEffect>>;
export type ManifestEntry = readonly [id: number, name: string];

export interface MigrationProgress {
	readonly current: number;
	readonly total: number;
	readonly id: number;
	readonly name: string;
}

export interface RecordedMigration {
	readonly id: number;
	readonly name: string;
}

export class DatabaseNewerError extends Schema.TaggedError<DatabaseNewerError>()("Migrations.DatabaseNewerError", {
	dbHead: Schema.Int,
	buildHead: Schema.Int,
	newer: Schema.Array(Schema.String),
}) {
	override get message(): string {
		return `This database has migrations this version of CodeWork does not support (${this.newer.join(", ")}). Update CodeWork or restore an earlier backup.`;
	}
}

export class MigrationDivergedError extends Schema.TaggedError<MigrationDivergedError>()(
	"Migrations.MigrationDivergedError",
	{
		details: Schema.Array(Schema.String),
	},
) {
	override get message(): string {
		return `This database's migration history does not match this build (${this.details.join(", ")}). Start the build that wrote it or move the database aside to recreate it.`;
	}
}

export class DatabaseCorruptError extends Schema.TaggedError<DatabaseCorruptError>()(
	"Migrations.DatabaseCorruptError",
	{
		dbPath: Schema.String,
	},
) {
	override get message(): string {
		return `The CodeWork database at ${this.dbPath} is damaged or is not a SQLite database. Quit CodeWork, move that file (and any -wal/-shm files beside it) aside or replace it with a backup, then start CodeWork again.`;
	}
}

export class DatabaseOpenError extends Schema.TaggedError<DatabaseOpenError>()("Migrations.DatabaseOpenError", {
	dbPath: Schema.String,
	reason: Schema.String,
}) {
	override get message(): string {
		return `Could not open the CodeWork database at ${this.dbPath}: ${this.reason}`;
	}
}

// SQLITE_CORRUPT (11) and SQLITE_NOTADB (26); node:sqlite exposes extended codes whose low byte is primary.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);
const DAMAGED_SQLITE_TAG_RE = /SQLITE_CORRUPT|SQLITE_NOTADB/i;
const DAMAGED_SQLITE_MSG_RE = /file is not a database|database disk image is malformed/i;

export const isDamagedSqliteError = (error: unknown): boolean => {
	const seen = new Set<unknown>();
	const queue: Array<unknown> = [error];
	while (queue.length > 0) {
		const current = queue.pop();
		if (!Predicate.isObject(current) || seen.has(current)) continue;
		seen.add(current);
		if (typeof current.errcode === "number" && DAMAGED_SQLITE_CODES.has(current.errcode & 0xff)) return true;
		if (typeof current.errstr === "string" && DAMAGED_SQLITE_TAG_RE.test(current.errstr)) return true;
		if (typeof current.code === "string" && DAMAGED_SQLITE_TAG_RE.test(current.code)) return true;
		if (typeof current.message === "string" && DAMAGED_SQLITE_MSG_RE.test(current.message)) return true;
		if ("cause" in current && current.cause !== undefined) queue.push(current.cause);
		if ("reason" in current && current.reason !== undefined) queue.push(current.reason);
	}
	return false;
};

/**
 * Schema migrations for `app.db`, keyed as `"<id>_<name>"` with strictly contiguous integer ids
 * starting at 1. Effect's migrator runs by high-water mark (`id > MAX(migration_id)`), so shipped
 * migrations are immutable and new changes always append the next integer id.
 */
export const migrations: MigrationRecord = {
	"1_init": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`
			CREATE TABLE kv (
				package TEXT NOT NULL,
				key TEXT NOT NULL,
				value TEXT NOT NULL,
				updated INTEGER NOT NULL,
				PRIMARY KEY (package, key)
			)
		`;
		// `label` is what the tab last read, so a tab not yet opened since a restart names what it shows.
		yield* sql`
			CREATE TABLE tab (
				id TEXT PRIMARY KEY,
				bit INTEGER NOT NULL UNIQUE,
				pos INTEGER NOT NULL,
				name TEXT NOT NULL,
				layout TEXT NOT NULL,
				mfact REAL NOT NULL,
				auto INTEGER NOT NULL DEFAULT 0,
				created INTEGER NOT NULL,
				label TEXT
			)
		`;
		// AUTOINCREMENT so a seq is never reused, even after the newest rows are deleted.
		yield* sql`
			CREATE TABLE event (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				id TEXT NOT NULL UNIQUE,
				topic TEXT NOT NULL,
				source TEXT NOT NULL,
				cause TEXT,
				payload TEXT NOT NULL,
				created INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE INDEX event_topic_seq ON event (topic, seq)`;
		yield* sql`CREATE INDEX event_cause ON event (cause)`;
		yield* sql`
			CREATE TABLE widget (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				tags INTEGER NOT NULL,
				tile_pos INTEGER NOT NULL,
				focus_pos INTEGER NOT NULL,
				pinned INTEGER NOT NULL DEFAULT 0,
				props TEXT NOT NULL,
				title TEXT,
				address TEXT,
				params TEXT,
				opened_by TEXT,
				created INTEGER NOT NULL
			)
		`;

		// The sync's copy of each machine's CodeWork: core columns are written only by the sync,
		// desktop columns only by this app.
		yield* sql`
			CREATE TABLE machine (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				name TEXT,
				host TEXT,
				executable TEXT,
				home TEXT,
				args TEXT NOT NULL DEFAULT '',
				env TEXT NOT NULL DEFAULT '[]',
				url TEXT,
				namespace TEXT NOT NULL,
				is_default INTEGER NOT NULL DEFAULT 0,
				pos INTEGER NOT NULL,
				store_id TEXT UNIQUE,
				cursor INTEGER NOT NULL DEFAULT 0,
				boot TEXT,
				rollup INTEGER NOT NULL DEFAULT 0,
				rollup_store TEXT,
				rollup_boot TEXT,
				created_at INTEGER NOT NULL,
				label TEXT,
				version TEXT,
				seen_at INTEGER,
				identity TEXT,
				workspaces TEXT,
				device TEXT,
				machine_key TEXT,
				iroh_endpoint_id TEXT,
				iroh_relay_url TEXT,
				access_mode TEXT NOT NULL DEFAULT 'paired',
				scope TEXT,
				secure_transport INTEGER NOT NULL DEFAULT 0
			)
		`;
		yield* sql`
			CREATE TABLE grouping (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				color TEXT,
				ordering REAL NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE INDEX grouping_ordering_idx ON grouping (ordering)`;
		// Core ids are repo hashes, so the same repo on two machines collides: keyed by machine too.
		yield* sql`
			CREATE TABLE project (
				machine_id TEXT NOT NULL REFERENCES machine(id) ON DELETE CASCADE,
				id TEXT NOT NULL,
				namespace TEXT NOT NULL,
				name TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (machine_id, id)
			)
		`;
		yield* sql`CREATE INDEX project_status_idx ON project (status)`;
		yield* sql`
			CREATE TABLE space (
				machine_id TEXT NOT NULL,
				id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				location TEXT NOT NULL,
				kind TEXT NOT NULL,
				env TEXT,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (machine_id, id),
				FOREIGN KEY (machine_id, project_id) REFERENCES project(machine_id, id) ON DELETE CASCADE
			)
		`;
		yield* sql`CREATE INDEX space_project_idx ON space (machine_id, project_id)`;
		// What each space's daemons last published (git status, skills), mirrored from CodeWork's event
		// stream: a stopped sandbox is shown from here, never woken.
		yield* sql`
			CREATE TABLE machine_space_state (
				machine_id TEXT NOT NULL,
				space_id TEXT NOT NULL,
				type TEXT NOT NULL,
				data TEXT NOT NULL,
				observed_at INTEGER NOT NULL,
				PRIMARY KEY (machine_id, space_id, type),
				FOREIGN KEY (machine_id, space_id) REFERENCES space(machine_id, id) ON DELETE CASCADE
			)
		`;
		yield* sql`
			CREATE TABLE session (
				id TEXT PRIMARY KEY,
				machine_id TEXT NOT NULL REFERENCES machine(id) ON DELETE CASCADE,
				space_id TEXT NOT NULL,
				slug TEXT NOT NULL,
				dir TEXT NOT NULL,
				hostdir TEXT,
				tag TEXT,
				metadata TEXT,
				color TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				deleted_at INTEGER,
				FOREIGN KEY (machine_id, space_id) REFERENCES space(machine_id, id)
			)
		`;
		yield* sql`CREATE INDEX session_space_idx ON session (machine_id, space_id)`;
		yield* sql`CREATE INDEX session_list_idx ON session (updated_at) WHERE deleted_at IS NULL`;
		// Tracks per-session background data migrations so large backfills resume cleanly and jump the queue on open.
		yield* sql`
			CREATE TABLE migration_session (
				migration_id TEXT NOT NULL,
				session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
				status TEXT NOT NULL,
				error TEXT,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (migration_id, session_id)
			)
		`;
		yield* sql`CREATE INDEX migration_session_pending_idx ON migration_session (migration_id, status, session_id)`;
		// No FK on origin_thread_id: a source can arrive after its fork.
		yield* sql`
			CREATE TABLE thread (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
				origin_kind TEXT NOT NULL,
				origin_thread_id TEXT,
				origin_entry_id TEXT,
				origin_call_id TEXT,
				origin_committed_seq INTEGER,
				title TEXT,
				model_provider TEXT,
				model_id TEXT,
				thinking_level TEXT,
				foundation TEXT,
				placement_space_id TEXT,
				placement_dir TEXT,
				parked INTEGER NOT NULL DEFAULT 0,
				restarts INTEGER NOT NULL DEFAULT 0,
				attempt INTEGER,
				run_state TEXT NOT NULL DEFAULT 'idle',
				run_state_at INTEGER,
				run_started_at INTEGER,
				run_ended_at INTEGER,
				run_outcome TEXT,
				run_error TEXT,
				cost REAL NOT NULL DEFAULT 0,
				tokens_input INTEGER NOT NULL DEFAULT 0,
				tokens_output INTEGER NOT NULL DEFAULT 0,
				tokens_cache_read INTEGER NOT NULL DEFAULT 0,
				tokens_cache_write INTEGER NOT NULL DEFAULT 0,
				status TEXT NOT NULL,
				status_at INTEGER NOT NULL,
				priority INTEGER NOT NULL DEFAULT 0,
				grouping_id TEXT REFERENCES grouping(id) ON DELETE SET NULL,
				ordering REAL NOT NULL,
				color TEXT,
				cursor INTEGER,
				floor INTEGER,
				created_seq INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				deleted_at INTEGER
			)
		`;
		yield* sql`CREATE UNIQUE INDEX thread_main_idx ON thread (session_id) WHERE origin_kind = 'main'`;
		yield* sql`CREATE INDEX thread_session_idx ON thread (session_id, updated_at) WHERE deleted_at IS NULL`;
		yield* sql`CREATE INDEX thread_origin_idx ON thread (origin_thread_id) WHERE origin_thread_id IS NOT NULL`;
		yield* sql`CREATE INDEX thread_status_idx ON thread (status, ordering) WHERE deleted_at IS NULL`;
		yield* sql`CREATE INDEX thread_grouping_idx ON thread (grouping_id, ordering) WHERE deleted_at IS NULL`;
		yield* sql`CREATE INDEX thread_priority_idx ON thread (priority, ordering) WHERE deleted_at IS NULL`;
		yield* sql`
			CREATE TABLE entry (
				id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
				seq INTEGER NOT NULL,
				type TEXT NOT NULL,
				state TEXT NOT NULL,
				error TEXT,
				size INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE UNIQUE INDEX entry_thread_idx ON entry (thread_id, seq)`;
		yield* sql`CREATE INDEX entry_draft_idx ON entry (thread_id) WHERE state = 'draft'`;
		yield* sql`
			CREATE TABLE part (
				entry_id TEXT NOT NULL REFERENCES entry(id) ON DELETE CASCADE,
				part_index INTEGER NOT NULL,
				type TEXT NOT NULL,
				status TEXT,
				call_id TEXT,
				tool_name TEXT,
				data TEXT NOT NULL,
				PRIMARY KEY (entry_id, part_index)
			)
		`;
		yield* sql`CREATE UNIQUE INDEX part_call_idx ON part (entry_id, call_id) WHERE call_id IS NOT NULL`;
		yield* sql`CREATE INDEX part_unsettled_idx ON part (entry_id) WHERE status IN ('pending', 'running')`;
		yield* sql`
			CREATE TABLE inbox (
				id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
				delivery TEXT NOT NULL,
				text TEXT NOT NULL,
				admitted_seq INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE UNIQUE INDEX inbox_thread_idx ON inbox (thread_id, admitted_seq)`;
		// Each machine's usage rollup, as `usage.sync` sends it, keyed by store: a recreated store starts
		// new rows and keeps the old ones as history, and a removed server re-added later replaces its own.
		yield* sql`
			CREATE TABLE usage (
				machine_id TEXT NOT NULL,
				store_id TEXT NOT NULL,
				hour INTEGER NOT NULL,
				thread_id TEXT NOT NULL,
				provider TEXT NOT NULL,
				model TEXT NOT NULL,
				thinking TEXT NOT NULL,
				session_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				requests INTEGER NOT NULL,
				input INTEGER NOT NULL,
				output INTEGER NOT NULL,
				cache_read INTEGER NOT NULL,
				cache_write INTEGER NOT NULL,
				reasoning INTEGER NOT NULL,
				cost REAL NOT NULL,
				cost_input REAL NOT NULL,
				cost_output REAL NOT NULL,
				cost_cache_read REAL NOT NULL,
				cost_cache_write REAL NOT NULL,
				duration REAL NOT NULL,
				timed INTEGER NOT NULL,
				durations TEXT NOT NULL,
				rev INTEGER NOT NULL,
				PRIMARY KEY (store_id, hour, thread_id, provider, model, thinking)
			)
		`;
		yield* sql`
			CREATE TABLE tally (
				machine_id TEXT NOT NULL,
				store_id TEXT NOT NULL,
				hour INTEGER NOT NULL,
				thread_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				name TEXT NOT NULL,
				session_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				count INTEGER NOT NULL,
				rev INTEGER NOT NULL,
				PRIMARY KEY (store_id, hour, thread_id, kind, name)
			)
		`;
		// This app's one pairing key (a private JWK); every remote machine keeps the public half.
		yield* sql`CREATE TABLE device (key TEXT NOT NULL)`;

		const now = yield* Clock.currentTimeMillis;
		// The built-in local machine runs the CLI home's CodeWork: a null executable and home are the ones found.
		yield* sql`INSERT INTO machine ${sql.insert({
			id: "local",
			kind: "local",
			namespace: "codework",
			isDefault: 1,
			pos: 0,
			createdAt: now,
		})}`;
	}),
	"2_shell": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`DROP TABLE widget`;
		yield* sql`DROP TABLE tab`;
		yield* sql`
			CREATE TABLE tab (
				id TEXT PRIMARY KEY,
				pos INTEGER NOT NULL,
				pinned INTEGER NOT NULL,
				label TEXT,
				layout TEXT NOT NULL,
				focused TEXT NOT NULL,
				zoomed TEXT,
				updated INTEGER NOT NULL
			)
		`;
		yield* sql`
			CREATE TABLE dock (
				context TEXT PRIMARY KEY,
				rp TEXT NOT NULL,
				bp TEXT NOT NULL,
				updated INTEGER NOT NULL
			)
		`;
		yield* sql`
			CREATE TABLE prefs (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				value TEXT NOT NULL,
				updated INTEGER NOT NULL
			)
		`;
		yield* sql`DELETE FROM kv WHERE key LIKE 'widget/%'`;
	}),
	"3_entry_model": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE entry ADD COLUMN model_provider TEXT`;
		yield* sql`ALTER TABLE entry ADD COLUMN model_id TEXT`;
	}),
	"4_inbox_skills": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE inbox ADD COLUMN skills TEXT`;
	}),
	"5_project_space_deleted": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE project ADD COLUMN deleted_at INTEGER`;
		yield* sql`ALTER TABLE space ADD COLUMN deleted_at INTEGER`;
		// Clear store_id + cursor + boot once so Sync treats the next connect as a full resync and prunes orphaned projects/spaces.
		yield* sql`UPDATE machine SET store_id = NULL, cursor = 0, boot = NULL`;
	}),
	"6_machine_pty": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`ALTER TABLE machine ADD COLUMN pty_supported INTEGER`;
	}),
};

/** Parses and validates a migration record, requiring contiguous positive integer ids starting at 1. */
export const parseManifest = (record: MigrationRecord): ReadonlyArray<ManifestEntry> => {
	if (record === migrations && defaultManifest !== undefined) return defaultManifest;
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

let defaultManifest: ReadonlyArray<ManifestEntry> | undefined;
defaultManifest = parseManifest(migrations);

/** Validates recorded migration rows against `expectedManifest`, catching history divergence before downgrades. */
export const validateHistory = (
	recorded: ReadonlyArray<RecordedMigration>,
	expectedManifest: ReadonlyArray<ManifestEntry>,
): DatabaseNewerError | MigrationDivergedError | undefined => {
	const head = expectedManifest.at(-1)?.[0] ?? 0;
	const latestRecordedId = recorded.length === 0 ? 0 : Math.max(...recorded.map((row) => row.id));
	const prefixCeiling = Math.min(head, latestRecordedId);
	const recordedNames = new Map(recorded.map((row) => [row.id, row.name]));
	const diverged: Array<string> = [];
	for (const [id, name] of expectedManifest) {
		if (id > prefixCeiling) continue;
		const got = recordedNames.get(id);
		if (got !== name) diverged.push(`${id}_${name} (recorded: ${got ?? "missing"})`);
	}
	if (diverged.length > 0) return new MigrationDivergedError({ details: diverged });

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
 * Inspects a SQLite file read-only before `SqliteClient` opens it, catching corruption and reading
 * its recorded migration history without modifying WAL or acquiring a write lock.
 */
export const inspectOffline = (
	dbPath: string,
	busyTimeoutMs = 5000,
): Effect.Effect<OfflineInspection, DatabaseCorruptError | DatabaseOpenError> =>
	Effect.try({
		try: (): OfflineInspection => {
			if (!existsSync(dbPath)) return { exists: false, recorded: [], head: 0 };
			let db: DatabaseSync | undefined;
			try {
				db = new DatabaseSync(dbPath, { readOnly: true });
				db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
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
		catch: (error) => {
			if (isDamagedSqliteError(error)) return new DatabaseCorruptError({ dbPath });
			const reason = error instanceof Error && error.message ? error.message : String(error);
			return new DatabaseOpenError({ dbPath, reason });
		},
	});

/** Reads `effect_sql_migrations` via the live `SqlClient`. */
export const readRecorded = Effect.fn("Migrations.readRecorded")(function* () {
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
export const run = Effect.fn("Migrations.run")(function* (options: RunOptions = {}) {
	const record = options.record ?? migrations;
	const expected = parseManifest(record);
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
