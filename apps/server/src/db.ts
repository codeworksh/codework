/* @effect-diagnostics nodeBuiltinImport:off -- stdout progress messages use process.stdout directly before the RPC server listens. */
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Cause, Effect, Layer, Predicate, Schema, String as Str } from "effect";
import { SqlClient } from "effect/sql";
import { Backup } from "./backup.ts";
import { Migrations } from "./migrations.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export type BootErrorCode =
	| "database-newer"
	| "database-corrupt"
	| "migration-diverged"
	| "migration-failed"
	| "disk-space";

export class BootError extends Schema.TaggedError<BootError>()("Db.BootError", {
	code: Schema.Literals([
		"database-newer",
		"database-corrupt",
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

const emitMigrationProgress = (progress: Migrations.MigrationProgress) =>
	Effect.sync(() => {
		process.stdout.write(
			`${JSON.stringify({
				type: "migration",
				current: progress.current,
				total: progress.total,
				id: progress.id,
				name: `${progress.id}_${progress.name}`,
			})}\n`,
		);
	});

const applyPragmas = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	yield* sql`PRAGMA busy_timeout = 5000`;
	yield* sql`PRAGMA foreign_keys = ON`;
	const tables = yield* sql<{ readonly count: number }>`
		SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'
	`;
	if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
	yield* sql`PRAGMA journal_mode = WAL`;
	yield* sql`PRAGMA synchronous = NORMAL`;
	yield* sql`PRAGMA checkpoint_fullfsync = ON`;
	yield* sql`PRAGMA temp_store = MEMORY`;
	yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
});

const failureMessage = (error: unknown): string => {
	if (error instanceof Error && error.message) return error.message;
	if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
		return error.message;
	}
	return String(error);
};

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
				yield* Backup.recoverInterruptedRestore(filename, backupRoot);
				const offline = yield* Migrations.inspectOffline(filename).pipe(
					Effect.mapError(
						(error) =>
							new BootError({
								code: "database-corrupt",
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
					yield* Backup.checkSpace(filename, backupRoot).pipe(
						Effect.mapError(
							(error) =>
								new BootError({
									code: "disk-space",
									message: error.message,
									dbPath: filename,
								}),
						),
					);
					backupPath = yield* Backup.snapshotOnce(filename, backupRoot, `${offline.head}-to-${head}`);
				}
			}

			const onProgress =
				options.onProgress ??
				(!isMemory && existingDb && options.announceProgress !== false ? emitMigrationProgress : undefined);

			const setup = Effect.gen(function* () {
				yield* applyPragmas;
				yield* Migrations.run({ record, ...(onProgress === undefined ? {} : { onProgress }) });
			});

			return SqliteClient.layer({
				filename,
				// Set auto_vacuum = INCREMENTAL on empty databases before enabling WAL, which writes page 1.
				disableWAL: true,
				transformQueryNames: Str.camelToSnake,
				transformResultNames: Str.snakeToCamel,
			}).pipe(
				Layer.tap((context) => setup.pipe(Effect.provide(context))),
				Layer.catchCause((cause) =>
					Cause.hasInterrupts(cause)
						? Layer.effect(SqlClient.SqlClient, Effect.interrupt)
						: Layer.effect(
								SqlClient.SqlClient,
								Effect.gen(function* () {
									if (backupPath !== undefined) {
										yield* Backup.restore(filename, backupPath).pipe(Effect.ignore);
									}
									const error = Cause.squash(cause);
									if (Predicate.isTagged(error, "Migrations.DatabaseNewerError")) {
										return yield* new BootError({
											code: "database-newer",
											message: failureMessage(error),
											dbPath: filename,
											...(backupPath === undefined ? {} : { backupPath }),
										});
									}
									if (Predicate.isTagged(error, "Migrations.MigrationDivergedError")) {
										return yield* new BootError({
											code: "migration-diverged",
											message: failureMessage(error),
											dbPath: filename,
											...(backupPath === undefined ? {} : { backupPath }),
										});
									}
									if (Migrations.isDamagedSqliteError(error)) {
										return yield* new BootError({
											code: "database-corrupt",
											message: new Migrations.DatabaseCorruptError({ dbPath: filename }).message,
											dbPath: filename,
											...(backupPath === undefined ? {} : { backupPath }),
										});
									}
									return yield* new BootError({
										code: "migration-failed",
										message: `Database migration failed: ${failureMessage(error)}`,
										dbPath: filename,
										...(backupPath === undefined ? {} : { backupPath }),
									});
								}),
							),
				),
				Layer.tap(() =>
					backupRoot === undefined ? Effect.void : Backup.pruneOld(backupRoot, options.keepBackups ?? 3),
				),
			);
		}),
	);
};

export * as Db from "./db.ts";
