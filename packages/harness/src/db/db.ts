import { SqliteClient } from "@effect/sql-sqlite-node";
import { Cause, Config, Effect, Layer, Predicate, Schema, String as Str } from "effect";
import { SqlClient } from "effect/sql";
import { uuidv7 } from "uuidv7";
import * as Global from "../global.ts";
import { fileSystem } from "../host.ts";
import { posix } from "../util/posix.ts";
import * as Backup from "./backup.ts";
import * as Migrations from "./migrations.ts";
import type { MigrationProgress, MigrationRecord } from "./migrations.ts";
import * as Store from "./store.ts";

export { SqlClient, SqlSchema } from "effect/sql";
export * as Backup from "./backup.ts";

export const BootErrorCode = Schema.Literals([
	"database-newer",
	"database-corrupt",
	"migration-diverged",
	"migration-failed",
	"disk-space",
]);
export type BootErrorCode = typeof BootErrorCode.Type;

export class BootError extends Schema.TaggedError<BootError>()("Database.BootError", {
	code: BootErrorCode,
	message: Schema.String,
	dbPath: Schema.String,
	backupPath: Schema.optional(Schema.String),
}) {}

export interface LayerOptions {
	readonly migrations?: MigrationRecord;
	readonly backupRoot?: string;
	readonly onProgress?: (progress: MigrationProgress) => Effect.Effect<void>;
}

const JOURNAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

const failureMessage = (error: unknown): string => {
	if (error instanceof Error && error.message.length > 0) return error.message;
	if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
		return error.message;
	}
	return String(error);
};

// PRAGMAs and migrations run once during layer construction; the node:sqlite client holds a single
// connection for the lifetime of the layer, so the settings apply to every query and a `:memory:`
// database stays intact across transactions.
const applyPragmas = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	yield* sql`PRAGMA busy_timeout = 5000`;
	yield* sql`PRAGMA foreign_keys = ON`;
	// auto_vacuum must be enabled before the first page is written on a fresh database.
	const pageCount = yield* sql<{ readonly pageCount: number }>`PRAGMA page_count`;
	if (Number(pageCount[0]?.pageCount ?? 0) === 0) {
		yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
	}
	yield* sql`PRAGMA journal_mode = WAL`;
	yield* sql`PRAGMA synchronous = NORMAL`;
	yield* sql`PRAGMA checkpoint_fullfsync = ON`;
	yield* sql`PRAGMA cache_size = -64000`;
	yield* sql`PRAGMA temp_store = MEMORY`;
	yield* sql.unsafe(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
});

// Provides `SqlClient` (and `SqliteClient`) for the database at `location`, with column-name
// transforms so camelCase fields map to snake_case columns, and the database's `Store`: one per
// database, so its doorbell hears every write.
export function layer(
	location: string,
	options: LayerOptions = {},
): Layer.Layer<Store.Service | SqlClient.SqlClient | SqliteClient.SqliteClient, BootError> {
	const sqlite = Layer.unwrap(
		Effect.gen(function* () {
			const record = options.migrations ?? Migrations.migrations;
			const expected = Migrations.parseManifest(record);
			const head = expected.at(-1)?.[0] ?? 0;
			const isMemory = location === ":memory:";
			const backupRoot = options.backupRoot ?? Backup.defaultBackupRoot(location);

			if (!isMemory) {
				yield* fileSystem.makeDirectory(posix.dirname(location), { recursive: true }).pipe(Effect.orDie);
			}

			let backupPath: string | undefined;

			if (!isMemory) {
				yield* Backup.recoverInterruptedRestore(location).pipe(
					Effect.mapError(
						(error) =>
							new BootError({
								code: "migration-failed",
								message: error.message,
								dbPath: location,
							}),
					),
				);

				const offline = yield* Migrations.inspectOffline(location).pipe(
					Effect.mapError(
						(error) =>
							new BootError({
								code: "database-corrupt",
								message: error.message,
								dbPath: location,
							}),
					),
				);

				if (offline.exists) {
					const problem = Migrations.validateHistory(offline.recorded, expected);
					if (problem !== undefined) {
						return yield* new BootError({
							code: Predicate.isTagged(problem, "Database.DatabaseNewerError")
								? "database-newer"
								: "migration-diverged",
							message: problem.message,
							dbPath: location,
						});
					}

					if (offline.head < head) {
						yield* Backup.checkSpace(location, backupRoot).pipe(
							Effect.mapError(
								(error) =>
									new BootError({
										code: Predicate.isTagged(error, "Database.DiskSpaceError")
											? "disk-space"
											: "migration-failed",
										message: error.message,
										dbPath: location,
									}),
							),
						);
						backupPath = yield* Backup.snapshotOnce(location, backupRoot, `${offline.head}-to-${head}`).pipe(
							Effect.mapError(
								(error) =>
									new BootError({
										code: "migration-failed",
										message: error.message,
										dbPath: location,
									}),
							),
						);
					}
				}
			}

			const setup = Effect.gen(function* () {
				yield* applyPragmas;
				yield* Migrations.run({
					record,
					...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
				});
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO boot (id, rev) SELECT ${uuidv7()}, rev FROM store`;
			});

			const failSqlite = (
				effect: Effect.Effect<Layer.Layer<SqlClient.SqlClient | SqliteClient.SqliteClient, BootError>, BootError>,
			): Layer.Layer<SqlClient.SqlClient | SqliteClient.SqliteClient, BootError> => Layer.unwrap(effect);

			return SqliteClient.layer({
				filename: location,
				// Set auto_vacuum = INCREMENTAL on empty databases before enabling WAL, which writes page 1.
				disableWAL: true,
				transformQueryNames: Str.camelToSnake,
				transformResultNames: Str.snakeToCamel,
			}).pipe(
				Layer.tap((context) => setup.pipe(Effect.provide(context))),
				Layer.catchCause((cause) =>
					Cause.hasInterrupts(cause)
						? failSqlite(Effect.interrupt)
						: failSqlite(
								Effect.gen(function* () {
									if (backupPath !== undefined) {
										yield* Backup.restore(location, backupPath).pipe(Effect.ignore);
									}
									const error = Cause.squash(cause);
									if (Predicate.isTagged(error, "Database.DatabaseNewerError")) {
										return yield* new BootError({
											code: "database-newer",
											message: failureMessage(error),
											dbPath: location,
											...(backupPath === undefined ? {} : { backupPath }),
										});
									}
									if (Predicate.isTagged(error, "Database.MigrationDivergedError")) {
										return yield* new BootError({
											code: "migration-diverged",
											message: failureMessage(error),
											dbPath: location,
											...(backupPath === undefined ? {} : { backupPath }),
										});
									}
									if (Migrations.isDamagedSqliteError(error)) {
										return yield* new BootError({
											code: "database-corrupt",
											message: new Migrations.DatabaseCorruptError({ dbPath: location }).message,
											dbPath: location,
											...(backupPath === undefined ? {} : { backupPath }),
										});
									}
									return yield* new BootError({
										code: "migration-failed",
										message: `Database migration failed: ${failureMessage(error)}`,
										dbPath: location,
										...(backupPath === undefined ? {} : { backupPath }),
									});
								}),
							),
				),
				Layer.tap(() => (isMemory ? Effect.void : Backup.pruneOld(backupRoot))),
			);
		}),
	);

	return Layer.provideMerge(Store.layer, sqlite);
}

export const locationConfig = Config.String("CODEWORK_DB").pipe(Config.withDefault("codework.db"));

export function resolveDatabaseLocation(configured: string, data: string) {
	if (configured === ":memory:" || posix.isAbsolute(configured)) return configured;
	return posix.join(data, configured);
}

export const path = Effect.fn("Database.path")(function* (data?: string) {
	const directory = data ?? (yield* Global.resolve()).data;
	return resolveDatabaseLocation(yield* locationConfig, directory);
});

export const defaultLayer = Layer.unwrap(path().pipe(Effect.map((location) => layer(location))));
