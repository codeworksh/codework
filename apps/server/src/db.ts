/* @effect-diagnostics nodeBuiltinImport:off -- stdout progress messages use process.stdout directly before the RPC server listens. */
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Cause, Clock, Context, Effect, Exit, Layer, Predicate, Schedule, Schema, Scope, String as Str } from "effect";
import { SqlClient } from "effect/sql";
import * as Backup from "./backup.ts";
import * as Migrations from "./migrations.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;
const WAL_BUSY_TIMEOUT_MS = 5000;

export class BootError extends Schema.TaggedError<BootError>()("Db.BootError", {
	code: Schema.Literals([
		"database-newer",
		"database-corrupt",
		"database-open",
		"migration-diverged",
		"migration-failed",
		"disk-space",
	]),
	message: Schema.String,
	dbPath: Schema.String,
	backupPath: Schema.optional(Schema.String),
}) {}

export interface LayerOptions {
	readonly record?: Migrations.MigrationRecord;
	readonly backupRoot?: string;
	readonly onProgress?: (progress: Migrations.MigrationProgress) => Effect.Effect<void>;
	/** Emits `{"type":"migration",...}` lines to stdout when upgrading an existing database. Defaults to true. */
	readonly announceProgress?: boolean;
	/** Keeps this many completed pre-migration backups after a clean boot. Defaults to 3. */
	readonly keepBackups?: number;
}

const encodeMigrationProgress = Schema.encodeEffect(
	Schema.fromJsonString(
		Schema.Struct({
			type: Schema.Literal("migration"),
			current: Schema.Int,
			total: Schema.Int,
			id: Schema.Int,
			name: Schema.String,
		}),
	),
);

const emitMigrationProgress = (progress: Migrations.MigrationProgress) =>
	encodeMigrationProgress({
		type: "migration",
		current: progress.current,
		total: progress.total,
		id: progress.id,
		name: `${progress.id}_${progress.name}`,
	}).pipe(
		Effect.orDie,
		Effect.flatMap((line) => Effect.sync(() => void process.stdout.write(`${line}\n`))),
	);

const enableWalWithRetry = (sql: SqlClient.SqlClient) =>
	Effect.gen(function* () {
		const deadline = (yield* Clock.currentTimeMillis) + WAL_BUSY_TIMEOUT_MS;
		yield* sql`PRAGMA journal_mode = WAL`.pipe(
			Effect.retry({
				while: (error) =>
					error.reason._tag === "LockTimeoutError"
						? Clock.currentTimeMillis.pipe(Effect.map((now) => now < deadline))
						: Effect.succeed(false),
				schedule: Schedule.spaced("10 millis"),
			}),
		);
	});

const applyPragmas = (enableWal: boolean) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`PRAGMA busy_timeout = 5000`;
		yield* sql`PRAGMA foreign_keys = ON`;
		if (enableWal) {
			const tables = yield* sql<{ readonly count: number }>`
				SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'
			`;
			if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
			yield* enableWalWithRetry(sql);
		}
		yield* sql`PRAGMA synchronous = NORMAL`;
		yield* sql`PRAGMA checkpoint_fullfsync = ON`;
		yield* sql`PRAGMA temp_store = MEMORY`;
		yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
	});

const failureMessage = (error: unknown): string => {
	const seen = new Set<unknown>();
	let current: unknown = error;
	let deepest: string | undefined;
	while (Predicate.isObject(current) && !seen.has(current)) {
		seen.add(current);
		if (current instanceof Error && current.message) {
			deepest = current.message;
		} else if ("message" in current && typeof current.message === "string" && current.message.length > 0) {
			deepest = current.message;
		}
		if ("reason" in current && current.reason !== undefined && !seen.has(current.reason)) {
			current = current.reason;
		} else if ("cause" in current && current.cause !== undefined && !seen.has(current.cause)) {
			current = current.cause;
		} else {
			break;
		}
	}
	return deepest ?? String(error);
};

const mapBackupError =
	(dbPath: string) =>
	(error: Backup.InsufficientDiskSpaceError | Backup.BackupError): BootError =>
		new BootError({
			code:
				error._tag === "Backup.InsufficientDiskSpaceError" || error.code === "ENOSPC"
					? "disk-space"
					: "migration-failed",
			message: error.message,
			dbPath,
		});

/** A JSON value stored as TEXT. */
export const JsonText = Schema.fromJsonString(Schema.Json);

/**
 * `SqlClient` for the database at `filename`, guarded against corruption, downgrades and history
 * divergence, backed up before pending migrations and automatically rolled back if a migration fails.
 */
export const layer = (filename: string, options: LayerOptions = {}): Layer.Layer<SqlClient.SqlClient, BootError> => {
	const record = options.record ?? Migrations.migrations;
	const expected = Migrations.parseManifest(record);
	const head = expected.at(-1)![0];
	const isMemory = filename === ":memory:";
	const backupRoot = options.backupRoot ?? (isMemory ? undefined : Backup.rootOf(filename));

	return Layer.unwrap(
		Effect.gen(function* () {
			let backupPath: string | undefined;
			let existingDb = false;

			if (!isMemory && backupRoot !== undefined) {
				yield* Backup.recoverInterruptedRestore(filename, backupRoot).pipe(
					Effect.mapError(mapBackupError(filename)),
				);
				const offline = yield* Migrations.inspectOffline(filename).pipe(
					Effect.mapError(
						(error) =>
							new BootError({
								code: error._tag === "Migrations.DatabaseCorruptError" ? "database-corrupt" : "database-open",
								message: error.message,
								dbPath: filename,
							}),
					),
				);
				existingDb = offline.exists;
				const historyProblem = Migrations.validateHistory(offline.recorded, expected);
				if (historyProblem !== undefined) {
					return yield* new BootError({
						code:
							historyProblem._tag === "Migrations.DatabaseNewerError" ? "database-newer" : "migration-diverged",
						message: historyProblem.message,
						dbPath: filename,
					});
				}
				const hasPending = expected.some(([id]) => id > offline.head);
				if (offline.exists && hasPending) {
					const baseline = yield* Backup.readUpgradeBaseline(backupRoot).pipe(
						Effect.mapError(mapBackupError(filename)),
					);
					if (baseline !== undefined && baseline.fromHead < offline.head) {
						backupPath = baseline.backupDir;
					} else {
						yield* Backup.checkSpace(filename, backupRoot).pipe(Effect.mapError(mapBackupError(filename)));
						const now = yield* Clock.currentTimeMillis;
						backupPath = yield* Backup.snapshot(filename, backupRoot, `${offline.head}-to-${head}-${now}`).pipe(
							Effect.mapError(mapBackupError(filename)),
						);
						yield* Backup.writeUpgradeBaseline(backupRoot, {
							fromHead: offline.head,
							backupDir: backupPath,
						}).pipe(Effect.mapError(mapBackupError(filename)));
					}
				}
			}

			const onProgress =
				options.onProgress ??
				(!isMemory && existingDb && options.announceProgress !== false ? emitMigrationProgress : undefined);

			const setup = Effect.gen(function* () {
				yield* applyPragmas(!existingDb);
				yield* Migrations.run({ record, ...(onProgress === undefined ? {} : { onProgress }) });
			});

			const rollback = Effect.gen(function* () {
				if (backupPath === undefined) return undefined;
				return yield* Backup.restore(filename, backupPath).pipe(
					Effect.tap(() => (backupRoot === undefined ? Effect.void : Backup.clearUpgradeBaseline(backupRoot))),
					Effect.as(undefined as string | undefined),
					Effect.catch((restoreErr) =>
						Effect.logError("Failed to roll back database backup after migration error", {
							dbPath: filename,
							backupPath,
							error: failureMessage(restoreErr),
						}).pipe(Effect.as(failureMessage(restoreErr))),
					),
				);
			});

			const clientLayer = SqliteClient.layer({
				filename,
				// Set auto_vacuum = INCREMENTAL on empty databases before enabling WAL, which writes page 1.
				// Existing databases let SqliteClient enable WAL using its built-in SQLITE_BUSY retry loop.
				disableWAL: !existingDb,
				transformQueryNames: Str.camelToSnake,
				transformResultNames: Str.snakeToCamel,
			}).pipe(Layer.tap((context) => setup.pipe(Effect.provide(context))));

			return Layer.effect(
				SqlClient.SqlClient,
				Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const scope = yield* Effect.scope;
						const clientScope = yield* Scope.fork(scope);
						const exit = yield* restore(Layer.buildWithScope(clientLayer, clientScope)).pipe(Effect.exit);
						if (Exit.isSuccess(exit)) {
							if (backupRoot !== undefined) {
								yield* Backup.clearUpgradeBaseline(backupRoot);
								yield* Backup.pruneOld(backupRoot, options.keepBackups ?? 3);
							}
							return Context.get(exit.value, SqlClient.SqlClient);
						}

						// Close SQLite completely before Backup.restore touches database / -wal / -shm files on disk.
						yield* Scope.close(clientScope, exit);
						const restoreError = yield* rollback;
						if (Cause.hasInterruptsOnly(exit.cause)) {
							return yield* Effect.interrupt;
						}
						const rollbackNote =
							restoreError === undefined
								? ""
								: ` Automatic rollback from backup failed (${restoreError}). Restore manually from ${backupPath}.`;
						const error = Cause.squash(exit.cause);
						if (Predicate.isTagged(error, "Migrations.DatabaseNewerError")) {
							return yield* new BootError({
								code: "database-newer",
								message: `${failureMessage(error)}${rollbackNote}`,
								dbPath: filename,
								...(backupPath === undefined ? {} : { backupPath }),
							});
						}
						if (Predicate.isTagged(error, "Migrations.MigrationDivergedError")) {
							return yield* new BootError({
								code: "migration-diverged",
								message: `${failureMessage(error)}${rollbackNote}`,
								dbPath: filename,
								...(backupPath === undefined ? {} : { backupPath }),
							});
						}
						if (Migrations.isDamagedSqliteError(error)) {
							return yield* new BootError({
								code: "database-corrupt",
								message: `${new Migrations.DatabaseCorruptError({ dbPath: filename }).message}${rollbackNote}`,
								dbPath: filename,
								...(backupPath === undefined ? {} : { backupPath }),
							});
						}
						return yield* new BootError({
							code: "migration-failed",
							message: `Database migration failed: ${failureMessage(error)}${rollbackNote}`,
							dbPath: filename,
							...(backupPath === undefined ? {} : { backupPath }),
						});
					}),
				),
			);
		}),
	);
};
