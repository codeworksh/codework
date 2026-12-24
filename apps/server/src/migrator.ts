import { type MigrationStatus, syncTopics } from "@codeworksh/contract";
import {
	Cause,
	Clock,
	Context,
	Deferred,
	Effect,
	Layer,
	Option,
	Schema,
	Semaphore,
	Stream,
	SubscriptionRef,
} from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import * as Event from "./event.ts";
import * as Kv from "./kv.ts";

const KV_PACKAGE = "migrator";
const SESSION_PAGE_SIZE = 200;
const STATUS_BROADCAST_INTERVAL_MS = 150;

export type DataMigrationError = SqlError.SqlError | Schema.SchemaError | Error;

export interface SessionDataMigration {
	readonly kind: "session";
	readonly id: string;
	readonly label: string;
	/**
	 * Seeds `migration_session` rows with `status = 'pending'` once for this migration.
	 * Defaults to inserting every row currently in `session`.
	 */
	readonly seed?: (
		sql: SqlClient.SqlClient,
		migrationId: string,
		now: number,
	) => Effect.Effect<void, SqlError.SqlError>;
	/** Migrates one session inside a single SQLite transaction. Must be idempotent. */
	readonly migrateSession: (sessionId: string, sql: SqlClient.SqlClient) => Effect.Effect<void, DataMigrationError>;
}

export interface GlobalDataMigration {
	readonly kind: "global";
	readonly id: string;
	readonly label: string;
	readonly batchSize?: number;
	readonly total: (sql: SqlClient.SqlClient) => Effect.Effect<number, SqlError.SqlError>;
	/** Runs one resumable chunk from `cursor`; return `nextCursor: null` once complete. */
	readonly runChunk: (
		cursor: string | null,
		batchSize: number,
		sql: SqlClient.SqlClient,
	) => Effect.Effect<{ readonly nextCursor: string | null; readonly processed: number }, DataMigrationError>;
}

export type DataMigration = SessionDataMigration | GlobalDataMigration;

const GlobalJobState = Schema.Struct({
	status: Schema.Literals(["running", "done", "failed"]),
	cursor: Schema.NullOr(Schema.String),
	completed: Schema.Int,
	total: Schema.Int,
	error: Schema.NullOr(Schema.String),
});
type GlobalJobState = typeof GlobalJobState.Type;
const decodeGlobalJobState = Schema.decodeUnknownOption(GlobalJobState);

const IDLE: MigrationStatus = { status: "idle", completed: 0, total: 0, failed: 0 };

const sameStatus = (a: MigrationStatus, b: MigrationStatus) =>
	a.status === b.status &&
	a.completed === b.completed &&
	a.total === b.total &&
	a.failed === b.failed &&
	a.label === b.label &&
	a.error === b.error;

const errorMessage = (cause: unknown): string => {
	if (cause instanceof Error && cause.message) return cause.message;
	if (typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string") {
		return cause.message;
	}
	return String(cause);
};

export interface Interface {
	/** Current background migration progress snapshot. */
	readonly status: Effect.Effect<MigrationStatus>;
	/** Live stream of migration progress transitions, starting with the current snapshot. */
	readonly watch: Stream.Stream<MigrationStatus>;
	/** Ensures all pending session data migrations have completed for `sessionId`, jumping the queue if needed. */
	readonly ensureSession: (sessionId: string) => Effect.Effect<void>;
	/** Resets failed sessions/jobs to pending and wakes the background worker. */
	readonly retry: Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/server/migrator/Service") {}

/** Registered production background data migrations (empty until a heavy data backfill is needed). */
const defaultMigrations: ReadonlyArray<DataMigration> = [];

/**
 * Resumable background data migrator: runs chunked global jobs and per-session backfills off the
 * startup path while allowing any read/mutation to jump the queue atomically via a per-session lock.
 */
export const layer = (tasks: ReadonlyArray<DataMigration> = defaultMigrations) =>
	Layer.effect(
		Service,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const kv = yield* Kv.Service;
			const events = yield* Event.Service;
			const stateRef = yield* SubscriptionRef.make<MigrationStatus>(IDLE);

			const sessionTasks = tasks.filter((task): task is SessionDataMigration => task.kind === "session");
			const globalTasks = tasks.filter((task): task is GlobalDataMigration => task.kind === "global");

			// Per-session lock so concurrent background drain and on-demand opens share one migration run.
			const locks = new Map<string, Semaphore.Semaphore>();
			const lockFor = (key: string) => {
				let sem = locks.get(key);
				if (sem === undefined) {
					sem = Semaphore.makeUnsafe(1);
					locks.set(key, sem);
				}
				return sem;
			};

			// Final per process once a session is confirmed migrated; avoids repeated DB checks on hot paths.
			const confirmed = new Set<string>();
			const seededTasks = new Set<string>();
			const activeSessionTasks = new Set<string>(sessionTasks.map((task) => task.id));

			const clearTaskMemory = (taskId: string) => {
				const prefix = `${taskId}:`;
				for (const key of confirmed) {
					if (key.startsWith(prefix)) confirmed.delete(key);
				}
				for (const key of locks.keys()) {
					if (key.startsWith(prefix)) locks.delete(key);
				}
			};

			let wake = yield* Deferred.make<void>();
			const signalWake = () => Deferred.succeed(wake, undefined).pipe(Effect.asVoid);

			let lastBroadcastAt = 0;
			const shouldBroadcast = (now: number, force: boolean) =>
				force || now - lastBroadcastAt >= STATUS_BROADCAST_INTERVAL_MS;
			const publishStatus = (next: MigrationStatus, now: number) =>
				Effect.gen(function* () {
					const current = yield* SubscriptionRef.get(stateRef);
					if (sameStatus(current, next)) return;
					lastBroadcastAt = now;
					yield* SubscriptionRef.set(stateRef, next);
				});

			const seedSessionTask = Effect.fn("Migrator.seedSessionTask")(function* (task: SessionDataMigration) {
				if (seededTasks.has(task.id)) return;
				const seedKey = `seeded:${task.id}`;
				const already = yield* kv.get(KV_PACKAGE, seedKey);
				if (Option.isSome(already)) {
					seededTasks.add(task.id);
					return;
				}
				const now = yield* Clock.currentTimeMillis;
				yield* sql.withTransaction(
					Effect.gen(function* () {
						if (task.seed !== undefined) {
							yield* task.seed(sql, task.id, now);
						} else {
							yield* sql`
								INSERT OR IGNORE INTO migration_session (migration_id, session_id, status, updated_at)
								SELECT ${task.id}, id, 'pending', ${now} FROM session
							`;
						}
						yield* kv.set(KV_PACKAGE, seedKey, true);
					}),
				);
				seededTasks.add(task.id);
			});

			const sessionCounts = Effect.fn("Migrator.sessionCounts")(function* (migrationId: string) {
				const rows = yield* sql<{ readonly status: string; readonly count: number }>`
					SELECT status, COUNT(*) AS count
					FROM migration_session
					WHERE migration_id = ${migrationId}
					GROUP BY status
				`;
				let pending = 0;
				let done = 0;
				let failed = 0;
				for (const row of rows) {
					if (row.status === "pending") pending = Number(row.count);
					else if (row.status === "done") done = Number(row.count);
					else if (row.status === "failed") failed = Number(row.count);
				}
				return { pending, done, failed, total: pending + done + failed };
			});

			const firstFailedError = (migrationId: string) =>
				sql<{ readonly error: string | null }>`
					SELECT error FROM migration_session
					WHERE migration_id = ${migrationId} AND status = 'failed' AND error IS NOT NULL
					LIMIT 1
				`.pipe(
					Effect.map((rows) => rows[0]?.error ?? undefined),
					Effect.orElseSucceed(() => undefined),
				);

			const refreshAggregateStatus = (label: string | undefined, force = false) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (!shouldBroadcast(now, force)) return;

					let completed = 0;
					let total = 0;
					let failed = 0;
					let pending = 0;
					let error: string | undefined;
					let runningLabel = label;
					let failedLabel = label;

					for (const task of sessionTasks) {
						const counts = yield* sessionCounts(task.id).pipe(Effect.orDie);
						completed += counts.done;
						total += counts.total;
						failed += counts.failed;
						pending += counts.pending;
						if (counts.pending > 0 && runningLabel === undefined) runningLabel = task.label;
						if (counts.failed > 0) {
							if (failedLabel === undefined) failedLabel = task.label;
							if (error === undefined) error = yield* firstFailedError(task.id);
						}
					}

					for (const task of globalTasks) {
						const stored = yield* kv.get(KV_PACKAGE, `global:${task.id}`);
						const parsed = Option.flatMap(stored, decodeGlobalJobState);
						if (Option.isNone(parsed)) continue;
						const job = parsed.value;
						completed += job.completed;
						total += job.total;
						if (job.status === "running") {
							pending += Math.max(1, job.total - job.completed);
							if (runningLabel === undefined) runningLabel = task.label;
						} else if (job.status === "failed") {
							failed += 1;
							if (failedLabel === undefined) failedLabel = task.label;
							if (error === undefined && job.error !== null) error = job.error;
						}
					}

					if (pending > 0) {
						yield* publishStatus(
							{
								status: "running",
								completed,
								total,
								failed,
								...(runningLabel === undefined ? {} : { label: runningLabel }),
							},
							now,
						);
						return;
					}
					if (failed > 0) {
						yield* publishStatus(
							{
								status: "failed",
								completed,
								total,
								failed,
								...(failedLabel === undefined ? {} : { label: failedLabel }),
								...(error === undefined ? {} : { error }),
							},
							now,
						);
						return;
					}
					yield* publishStatus(IDLE, now);
				});

			const announceMigratedSessions = Effect.fn("Migrator.announceMigratedSessions")(function* (
				sessionIds: ReadonlyArray<string>,
			) {
				if (sessionIds.length === 0) return;
				const sessions = yield* sql<{ readonly id: string; readonly machineId: string }>`
					SELECT id, machine_id FROM session WHERE id IN ${sql.in(sessionIds)}
				`.pipe(
					Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly id: string; readonly machineId: string }>),
				);
				if (sessions.length === 0) return;
				// Uses the partial index thread_session_idx (session_id, updated_at) WHERE deleted_at IS NULL.
				const threads = yield* sql<{ readonly id: string; readonly sessionId: string }>`
					SELECT id, session_id FROM thread WHERE session_id IN ${sql.in(sessionIds)} AND deleted_at IS NULL
				`.pipe(
					Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly id: string; readonly sessionId: string }>),
				);
				const threadsBySession = new Map<string, Array<string>>();
				for (const thread of threads) {
					const list = threadsBySession.get(thread.sessionId) ?? [];
					list.push(thread.id);
					threadsBySession.set(thread.sessionId, list);
				}
				const byMachine = new Map<string, { readonly sessions: Array<string>; readonly threads: Array<string> }>();
				for (const row of sessions) {
					let entry = byMachine.get(row.machineId);
					if (entry === undefined) {
						entry = { sessions: [], threads: [] };
						byMachine.set(row.machineId, entry);
					}
					entry.sessions.push(row.id);
					const sessionThreads = threadsBySession.get(row.id);
					if (sessionThreads !== undefined) entry.threads.push(...sessionThreads);
				}
				for (const [machineId, batch] of byMachine) {
					yield* events.publish({
						topic: syncTopics.changed,
						source: "migrator",
						payload: {
							machineId,
							full: false,
							items: batch.sessions.length,
							project: [],
							space: [],
							session: batch.sessions,
							thread: batch.threads,
							entry: [],
							inbox: [],
							removed: [],
						},
					});
				}
			});

			const migrateOneSession = Effect.fn("Migrator.migrateOneSession")(function* (
				task: SessionDataMigration,
				sessionId: string,
			): Effect.fn.Return<"migrated" | "failed" | "skipped"> {
				const key = `${task.id}:${sessionId}`;
				if (confirmed.has(key)) return "skipped";
				return yield* lockFor(key).withPermits(1)(
					Effect.gen(function* () {
						if (confirmed.has(key)) return "skipped" as const;
						const rows = yield* sql<{ readonly status: string }>`
							SELECT status FROM migration_session
							WHERE migration_id = ${task.id} AND session_id = ${sessionId}
							LIMIT 1
						`.pipe(Effect.orDie);
						const row = rows[0];
						if (row === undefined || row.status === "done") {
							confirmed.add(key);
							locks.delete(key);
							return "skipped" as const;
						}
						const now = yield* Clock.currentTimeMillis;
						const outcome = yield* sql
							.withTransaction(
								Effect.gen(function* () {
									yield* task.migrateSession(sessionId, sql);
									yield* sql`
										UPDATE migration_session
										SET status = 'done', error = NULL, updated_at = ${now}
										WHERE migration_id = ${task.id} AND session_id = ${sessionId}
									`;
								}),
							)
							.pipe(
								Effect.as("migrated" as const),
								Effect.catchCause((cause) =>
									Cause.hasInterrupts(cause)
										? Effect.interrupt
										: Effect.gen(function* () {
												const reason = errorMessage(Cause.squash(cause));
												const failedAt = yield* Clock.currentTimeMillis;
												yield* Effect.logWarning("Background session migration failed", {
													migrationId: task.id,
													sessionId,
													reason,
												});
												yield* sql`
													UPDATE migration_session
													SET status = 'failed', error = ${reason}, updated_at = ${failedAt}
													WHERE migration_id = ${task.id} AND session_id = ${sessionId}
												`.pipe(Effect.ignore);
												return "failed" as const;
											}),
								),
							);

						if (outcome === "migrated") {
							confirmed.add(key);
							locks.delete(key);
						}
						return outcome;
					}),
				);
			});

			const initializeGlobalTask = Effect.fn("Migrator.initializeGlobalTask")(function* (task: GlobalDataMigration) {
				const key = `global:${task.id}`;
				const existing = Option.flatMap(yield* kv.get(KV_PACKAGE, key), decodeGlobalJobState);
				if (Option.isSome(existing)) return;
				const total = yield* task.total(sql).pipe(Effect.orDie);
				yield* kv.set(KV_PACKAGE, key, {
					status: total === 0 ? "done" : "running",
					cursor: null,
					completed: 0,
					total,
					error: null,
				});
			});

			const runGlobalTask = Effect.fn("Migrator.runGlobalTask")(function* (task: GlobalDataMigration) {
				yield* initializeGlobalTask(task);
				const key = `global:${task.id}`;
				const existing = Option.flatMap(yield* kv.get(KV_PACKAGE, key), decodeGlobalJobState);
				if (Option.isNone(existing) || existing.value.status === "done" || existing.value.status === "failed") {
					return;
				}

				const batchSize = task.batchSize ?? 500;
				let job: GlobalJobState = existing.value;
				yield* refreshAggregateStatus(task.label, true);

				while (job.status === "running") {
					const currentJob = job;
					const step = yield* sql
						.withTransaction(
							Effect.gen(function* () {
								const result = yield* task.runChunk(currentJob.cursor, batchSize, sql);
								const completed = Math.min(currentJob.total, currentJob.completed + result.processed);
								const nextJob: GlobalJobState =
									result.nextCursor === null
										? {
												status: "done",
												cursor: null,
												completed: Math.max(completed, currentJob.total),
												total: currentJob.total,
												error: null,
											}
										: {
												status: "running",
												cursor: result.nextCursor,
												completed,
												total: currentJob.total,
												error: null,
											};
								yield* kv.set(KV_PACKAGE, key, nextJob);
								return nextJob;
							}),
						)
						.pipe(
							Effect.map((nextJob) => ({ ok: true as const, job: nextJob })),
							Effect.catchCause((cause) =>
								Cause.hasInterrupts(cause)
									? Effect.interrupt
									: Effect.succeed({ ok: false as const, error: errorMessage(Cause.squash(cause)) }),
							),
						);

					if (!step.ok) {
						yield* Effect.logWarning("Background global migration failed", {
							migrationId: task.id,
							error: step.error,
						});
						job = { ...currentJob, status: "failed", error: step.error };
						yield* kv.set(KV_PACKAGE, key, job);
						yield* refreshAggregateStatus(task.label, true);
						return;
					}

					job = step.job;
					yield* refreshAggregateStatus(task.label, job.status === "done");
					yield* Effect.yieldNow;
				}
			});

			const drainOnce = Effect.gen(function* () {
				for (const task of sessionTasks) {
					yield* seedSessionTask(task).pipe(Effect.orDie);
				}
				if (tasks.length > 0) {
					yield* refreshAggregateStatus(undefined, true);
				}

				for (const task of sessionTasks) {
					let cursor: string | undefined;
					while (true) {
						const page = yield* (
							cursor === undefined
								? sql<{ readonly sessionId: string }>`
								SELECT session_id FROM migration_session
								WHERE migration_id = ${task.id} AND status = 'pending'
								ORDER BY session_id
								LIMIT ${SESSION_PAGE_SIZE}
							`
								: sql<{ readonly sessionId: string }>`
								SELECT session_id FROM migration_session
								WHERE migration_id = ${task.id} AND status = 'pending' AND session_id > ${cursor}
								ORDER BY session_id
								LIMIT ${SESSION_PAGE_SIZE}
							`
						).pipe(Effect.orDie);
						if (page.length === 0) break;

						const migratedPage: Array<string> = [];
						for (const row of page) {
							cursor = row.sessionId;
							const outcome = yield* migrateOneSession(task, row.sessionId);
							if (outcome === "migrated") migratedPage.push(row.sessionId);
							yield* refreshAggregateStatus(task.label, false);
							yield* Effect.yieldNow;
						}
						yield* announceMigratedSessions(migratedPage);
					}
					const counts = yield* sessionCounts(task.id).pipe(Effect.orDie);
					if (counts.pending === 0 && counts.failed === 0) {
						activeSessionTasks.delete(task.id);
						clearTaskMemory(task.id);
					}
				}

				for (const task of globalTasks) {
					yield* runGlobalTask(task);
				}

				yield* refreshAggregateStatus(undefined, true);
			});

			if (tasks.length > 0) {
				// Seed pending state synchronously before forking so subscribers immediately observe "running"
				// (or "failed" from an earlier run) instead of flashing "idle" on the first tick.
				for (const task of sessionTasks) {
					yield* seedSessionTask(task).pipe(Effect.orDie);
				}
				for (const task of globalTasks) {
					yield* initializeGlobalTask(task);
				}
				yield* refreshAggregateStatus(undefined, true);
				yield* Effect.gen(function* () {
					while (true) {
						wake = yield* Deferred.make<void>();
						yield* drainOnce;
						yield* Deferred.await(wake);
					}
				}).pipe(Effect.forkScoped);
			}

			const ensureSession = Effect.fn("Migrator.ensureSession")(function* (sessionId: string) {
				if (activeSessionTasks.size === 0) return;
				let anyMigrated = false;
				let anyChanged = false;
				let forceRefresh = false;
				let lastLabel: string | undefined;
				for (const task of sessionTasks) {
					if (!activeSessionTasks.has(task.id)) continue;
					yield* seedSessionTask(task).pipe(Effect.orDie);
					const outcome = yield* migrateOneSession(task, sessionId);
					if (outcome === "skipped") continue;
					anyChanged = true;
					if (outcome === "migrated") {
						anyMigrated = true;
						lastLabel = task.label;
					}
					const counts = yield* sessionCounts(task.id).pipe(Effect.orDie);
					if (counts.pending === 0) {
						forceRefresh = true;
						if (counts.failed === 0) {
							activeSessionTasks.delete(task.id);
							clearTaskMemory(task.id);
						}
					}
				}
				if (anyMigrated) {
					yield* announceMigratedSessions([sessionId]);
				}
				if (anyChanged) {
					yield* refreshAggregateStatus(forceRefresh ? undefined : lastLabel, forceRefresh);
				}
			});

			const retry = Effect.fn("Migrator.retry")(function* () {
				const now = yield* Clock.currentTimeMillis;
				for (const task of sessionTasks) {
					const reset = yield* sql<{ readonly sessionId: string }>`
						UPDATE migration_session
						SET status = 'pending', error = NULL, updated_at = ${now}
						WHERE migration_id = ${task.id} AND status = 'failed'
						RETURNING session_id
					`.pipe(Effect.orDie);
					if (reset.length > 0) {
						activeSessionTasks.add(task.id);
						for (const row of reset) confirmed.delete(`${task.id}:${row.sessionId}`);
					}
				}
				for (const task of globalTasks) {
					const key = `global:${task.id}`;
					const existing = Option.flatMap(yield* kv.get(KV_PACKAGE, key), decodeGlobalJobState);
					if (Option.isSome(existing) && existing.value.status === "failed") {
						yield* kv.set(KV_PACKAGE, key, { ...existing.value, status: "running", error: null });
					}
				}
				yield* refreshAggregateStatus(undefined, true);
				yield* signalWake();
			});

			return Service.of({
				status: SubscriptionRef.get(stateRef),
				watch: SubscriptionRef.changes(stateRef).pipe(Stream.changesWith(sameStatus)),
				ensureSession,
				retry: retry(),
			});
		}),
	);
