import { SqliteClient } from "@effect/sql-sqlite-node";
import { Cause, Config, Effect, Layer, Predicate, Schedule, Schema, String as Str } from "effect";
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

const BootErrorCode = Schema.Literals([
	"database-newer",
	"database-corrupt",
	"database-unavailable",
	"migration-diverged",
	"migration-failed",
	"disk-space",
]);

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
	const parts: Array<string> = [];
	const seen = new Set<unknown>();
	const queue: Array<unknown> = [error];
	while (queue.length > 0) {
		const current = queue.shift();
		if (current == null || seen.has(current)) continue;
		seen.add(current);
		let message: string | undefined;
		if (current instanceof Error && current.message.trim().length > 0) {
			message = current.message.trim();
		} else if (
			typeof current === "object" &&
			"message" in current &&
			typeof current.message === "string" &&
			current.message.trim().length > 0
		) {
			message = current.message.trim();
		} else if (typeof current === "string" && current.trim().length > 0) {
			message = current.trim();
		}
		if (message !== undefined && !parts.some((existing) => existing.includes(message))) {
			parts.push(message);
		}
		if (typeof current === "object") {
			const record = current as Record<string, unknown>;
			if ("reason" in record) queue.push(record.reason);
			if ("cause" in record) queue.push(record.cause);
			if ("error" in record) queue.push(record.error);
		}
	}
	return parts.length > 0 ? parts.join(": ") : String(error);
};

const isSqliteBusyError = (error: unknown): boolean => {
	const stack: Array<unknown> = [error];
	const seen = new Set<unknown>();
	while (stack.length > 0) {
		const current = stack.pop();
		if (current == null || seen.has(current)) continue;
		seen.add(current);
		if (typeof current === "object") {
			const record = current as Record<string, unknown>;
			const errcode = record.errcode;
			if (typeof errcode === "number" && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)) return true;
			const code = typeof record.code === "string" ? record.code : "";
			if (
				code === "SQLITE_BUSY" ||
				code.startsWith("SQLITE_BUSY_") ||
				code === "SQLITE_LOCKED" ||
				code.startsWith("SQLITE_LOCKED_")
			) {
				return true;
			}
			const tag = typeof record._tag === "string" ? record._tag : "";
			if (tag === "LockTimeoutError") return true;
			const errstr = typeof record.errstr === "string" ? record.errstr : "";
			const message = typeof record.message === "string" ? record.message : "";
			const text = `${errstr} ${message}`.toLowerCase();
			if (text.includes("database is locked") || text.includes("database table is locked")) return true;
			if ("cause" in record) stack.push(record.cause);
			if ("reason" in record) stack.push(record.reason);
			if ("error" in record) stack.push(record.error);
		} else if (typeof current === "string") {
			const lower = current.toLowerCase();
			if (lower.includes("database is locked") || lower.includes("database table is locked")) return true;
		}
	}
	return false;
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
	// SQLite does not apply busy_timeout to journal_mode transitions; retry brief lock contention up to 5s.
	yield* sql`PRAGMA journal_mode = WAL`.pipe(
		Effect.retry({
			while: isSqliteBusyError,
			times: 100,
			schedule: Schedule.spaced("50 millis"),
		}),
	);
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
			const expected = Migrations.resolveManifest(record);
			const head = expected.at(-1)?.[0] ?? 0;
			const isMemory = location === ":memory:";
			const backupRoot = options.backupRoot ?? Backup.defaultBackupRoot(location);

			if (!isMemory) {
				if (Backup.isInvalidDatabasePath(location)) {
					return yield* new BootError({
						code: "database-unavailable",
						message: `Database path "${location}" must point to a file, not a directory.`,
						dbPath: location,
					});
				}
				const existingInfo = yield* fileSystem.stat(location).pipe(Effect.option);
				if (existingInfo._tag === "Some" && existingInfo.value.type === "Directory") {
					return yield* new BootError({
						code: "database-unavailable",
						message: `Database path "${location}" is a directory.`,
						dbPath: location,
					});
				}
				yield* fileSystem.makeDirectory(posix.dirname(location), { recursive: true }).pipe(
					Effect.mapError(
						(error) =>
							new BootError({
								code: "database-unavailable",
								message: `Could not create database directory for ${location}: ${failureMessage(error)}`,
								dbPath: location,
							}),
					),
				);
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
								code: Predicate.isTagged(error, "Database.DatabaseCorruptError")
									? "database-corrupt"
									: "database-unavailable",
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
										code: Predicate.isTagged(error, "Database.DiskSpaceError")
											? "disk-space"
											: "migration-failed",
										message: error.message,
										dbPath: location,
									}),
							),
						);
					}
				}
			}

			let setupCompleted = false;
			let rollbackAttempted = false;
			if (backupPath !== undefined) {
				const rollbackTarget = backupPath;
				// Registered before SqliteClient so LIFO scope teardown closes SQLite first,
				// then restores the backup even when layer construction is interrupted.
				yield* Effect.addFinalizer(() =>
					setupCompleted || rollbackAttempted
						? Effect.void
						: Effect.suspend(() => {
								rollbackAttempted = true;
								return Backup.restore(location, rollbackTarget).pipe(Effect.ignore);
							}),
				);
			}

			const setup = Effect.gen(function* () {
				yield* applyPragmas;
				yield* Migrations.run({
					record,
					...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
				});
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO boot (id, rev) SELECT ${uuidv7()}, rev FROM store`;
				setupCompleted = true;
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
					failSqlite(
						Effect.uninterruptible(
							Effect.gen(function* () {
								let restoreError: string | undefined;
								if (backupPath !== undefined && !rollbackAttempted) {
									rollbackAttempted = true;
									restoreError = yield* Backup.restore(location, backupPath).pipe(
										Effect.as(undefined),
										Effect.catch((error) => Effect.succeed(error.message)),
									);
								}
								if (Cause.hasInterruptsOnly(cause)) {
									return yield* Effect.interrupt;
								}
								const rollbackNote =
									restoreError === undefined ? "" : ` (automatic rollback also failed: ${restoreError})`;
								const error = Cause.squash(cause);
								if (Predicate.isTagged(error, "Database.DatabaseNewerError")) {
									return yield* new BootError({
										code: "database-newer",
										message: `${failureMessage(error)}${rollbackNote}`,
										dbPath: location,
										...(backupPath === undefined ? {} : { backupPath }),
									});
								}
								if (Predicate.isTagged(error, "Database.MigrationDivergedError")) {
									return yield* new BootError({
										code: "migration-diverged",
										message: `${failureMessage(error)}${rollbackNote}`,
										dbPath: location,
										...(backupPath === undefined ? {} : { backupPath }),
									});
								}
								if (Migrations.isDamagedSqliteError(error)) {
									return yield* new BootError({
										code: "database-corrupt",
										message: `${Migrations.corruptDatabaseMessage(location)}${rollbackNote}`,
										dbPath: location,
										...(backupPath === undefined ? {} : { backupPath }),
									});
								}
								if (backupPath === undefined && isSqliteBusyError(error)) {
									return yield* new BootError({
										code: "database-unavailable",
										message: `Database at ${location} is busy or locked: ${failureMessage(error)}`,
										dbPath: location,
									});
								}
								return yield* new BootError({
									code: "migration-failed",
									message: `Database migration failed: ${failureMessage(error)}${rollbackNote}`,
									dbPath: location,
									...(backupPath === undefined ? {} : { backupPath }),
								});
							}),
						),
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
