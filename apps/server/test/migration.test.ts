/* @effect-diagnostics nodeBuiltinImport:off -- tests inspect SQLite files, backups, and child-process stdout directly. */
import { Contract, type MigrationStatus } from "@codeworksh/contract";
import { NodeServices } from "@effect/platform-node";
import { Context, Deferred, Effect, Layer, Queue, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { Backup } from "../src/backup.ts";
import { Codework } from "../src/codework.ts";
import { Db } from "../src/db.ts";
import { Event } from "../src/event.ts";
import { Handlers } from "../src/handlers.ts";
import { Health } from "../src/health.ts";
import { Kv } from "../src/kv.ts";
import { Migrations } from "../src/migrations.ts";
import { Migrator, type DataMigration } from "../src/migrator.ts";
import { Servers } from "../src/servers.ts";
import { Sync } from "../src/sync.ts";
import { cleanup, tempDir } from "./fixtures/apps.ts";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

afterEach(cleanup);

const seedSessions = (dbPath: string, count: number) => {
	const db = new DatabaseSync(dbPath);
	db.exec("PRAGMA foreign_keys = ON");
	const now = Date.now();
	db.prepare(
		`INSERT INTO project (machine_id, id, namespace, name, status, created_at, updated_at)
		 VALUES ('local', 'prj_1', 'codework', 'repo', 'active', ?, ?)`,
	).run(now, now);
	db.prepare(
		`INSERT INTO space (machine_id, id, project_id, location, kind, status, created_at, updated_at)
		 VALUES ('local', 'spc_1', 'prj_1', '/repo', 'primary', 'active', ?, ?)`,
	).run(now, now);
	const insertSession = db.prepare(
		`INSERT INTO session (id, machine_id, space_id, slug, dir, created_at, updated_at)
		 VALUES (?, 'local', 'spc_1', ?, '/repo', ?, ?)`,
	);
	const insertThread = db.prepare(
		`INSERT INTO thread (id, session_id, origin_kind, status, status_at, ordering, created_seq, created_at, updated_at)
		 VALUES (?, ?, 'main', 'settled', ?, ?, 1, ?, ?)`,
	);
	const insertEntry = db.prepare(
		`INSERT INTO entry (id, thread_id, seq, type, state, size, created_at, updated_at)
		 VALUES (?, ?, 1, 'user', 'committed', 5, ?, ?)`,
	);
	const insertPart = db.prepare(`INSERT INTO part (entry_id, part_index, type, data) VALUES (?, 0, 'text', ?)`);
	db.exec("BEGIN");
	for (let i = 0; i < count; i++) {
		const id = String(i).padStart(4, "0");
		insertSession.run(`ses_${id}`, `slug-${id}`, now, now);
		insertThread.run(`thr_${id}`, `ses_${id}`, now, i, now, now);
		insertEntry.run(`ent_${id}`, `thr_${id}`, now, now);
		insertPart.run(`ent_${id}`, JSON.stringify({ type: "text", text: `hello ${id}` }));
	}
	db.exec("COMMIT");
	db.close();
};

const spawnAppExpectBootError = (dbPath: string, home: string) =>
	new Promise<{ readonly code: number | null; readonly bootError: Record<string, unknown> | undefined }>((resolve) => {
		const proc = spawn(process.execPath, ["--conditions=development", entry], {
			env: {
				...process.env,
				CODEWORK_DATABASE: dbPath,
				CODEWORK_HOME_DIR: home,
				CODEWORK_INSTALL_DIR: join(home, "bin"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let bootError: Record<string, unknown> | undefined;
		createInterface({ input: proc.stdout }).on("line", (line) => {
			if (line.startsWith('{"type":"boot-error"')) {
				bootError = JSON.parse(line) as Record<string, unknown>;
			}
		});
		proc.once("exit", (code) => resolve({ code, bootError }));
	});

describe("schema migrations, backups, and boot guards", () => {
	it("runs multi-step upgrades one transaction per step, snapshots once, and emits ordered progress", async () => {
		const dir = tempDir("mig-upgrade");
		const dbPath = join(dir, "app.db");

		// Initial open at migration 1.
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);

		// Upgrade to migration 3 with progress tracking.
		const progress: Array<Migrations.MigrationProgress> = [];
		const upgradedRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"2_extra_col": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE grouping ADD COLUMN note TEXT`;
			}),
			"3_extra_idx": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`CREATE INDEX grouping_note_idx ON grouping (note)`;
			}),
		};

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(
				Db.layer(dbPath, {
					record: upgradedRecord,
					onProgress: (p) => Effect.sync(() => void progress.push(p)),
				}),
			);
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const recorded = yield* Migrations.readRecorded().pipe(Effect.provideService(SqlClient.SqlClient, sql));
			expect(recorded).toEqual([
				{ id: 1, name: "init" },
				{ id: 2, name: "extra_col" },
				{ id: 3, name: "extra_idx" },
			]);
		}).pipe(Effect.scoped, Effect.runPromise);

		expect(progress).toEqual([
			{ current: 1, total: 2, id: 2, name: "extra_col" },
			{ current: 2, total: 2, id: 3, name: "extra_idx" },
		]);
		const backups = readdirSync(Backup.rootOf(dbPath));
		expect(backups).toContain("1-to-3");

		// Subsequent no-op open emits no progress.
		progress.length = 0;
		await Effect.gen(function* () {
			yield* Layer.build(
				Db.layer(dbPath, {
					record: upgradedRecord,
					onProgress: (p) => Effect.sync(() => void progress.push(p)),
				}),
			);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(progress).toEqual([]);
	});

	it("rolls back to the pre-migration snapshot when a migration fails and recovers interrupted restores", async () => {
		const dir = tempDir("mig-rollback");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			yield* sql`INSERT INTO grouping (id, name, ordering, created_at, updated_at) VALUES ('g1', 'KeepMe', 1, 1, 1)`;
		}).pipe(Effect.scoped, Effect.runPromise);

		const failingRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"2_mutates": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE grouping SET name = 'Mutated' WHERE id = 'g1'`;
			}),
			"3_fails": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO nonexistent_table VALUES (1)`;
			}),
		};

		const error = await Effect.gen(function* () {
			return yield* Layer.build(Db.layer(dbPath, { record: failingRecord, announceProgress: false })).pipe(
				Effect.flip,
			);
		}).pipe(Effect.scoped, Effect.runPromise);

		expect(error._tag).toBe("Db.BootError");
		expect(error.code).toBe("migration-failed");
		expect(error.backupPath).toBeDefined();

		// Live DB must be restored to pre-migration state (migration 1, original 'KeepMe' row).
		const db = new DatabaseSync(dbPath);
		const row = db.prepare("SELECT name FROM grouping WHERE id = 'g1'").get() as { readonly name: string };
		const ids = db.prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id").all() as Array<{
			readonly migration_id: number;
		}>;
		expect(row.name).toBe("KeepMe");
		expect(ids.map((r) => r.migration_id)).toEqual([1]);

		// Simulate an interrupted restore: corrupt the live row and leave `.restore-pending` in the backup.
		db.prepare("UPDATE grouping SET name = 'HalfRestored' WHERE id = 'g1'").run();
		db.close();
		writeFileSync(join(error.backupPath!, ".restore-pending"), "");

		// Next boot finishes the interrupted restore before opening SQLite.
		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const restored = yield* sql<{ readonly name: string }>`SELECT name FROM grouping WHERE id = 'g1'`;
			expect(restored[0]?.name).toBe("KeepMe");
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(existsSync(join(error.backupPath!, ".restore-pending"))).toBe(false);
	});

	it("blocks boot with structured stdout boot-error on newer DB, divergent history, and corrupt files", async () => {
		const dir = tempDir("mig-guards");

		// 1. Corrupt DB
		const corruptPath = join(dir, "corrupt.db");
		writeFileSync(corruptPath, "not a sqlite database");
		const corrupt = await spawnAppExpectBootError(corruptPath, dir);
		expect(corrupt.code).toBe(1);
		expect(corrupt.bootError?.code).toBe("database-corrupt");

		// 2. Newer DB (downgrade)
		const newerPath = join(dir, "newer.db");
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(newerPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);
		const newerDb = new DatabaseSync(newerPath);
		newerDb
			.prepare("INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES (99, 'future_feature', 1)")
			.run();
		newerDb.close();

		const newer = await spawnAppExpectBootError(newerPath, dir);
		expect(newer.code).toBe(1);
		expect(newer.bootError?.code).toBe("database-newer");
		expect(String(newer.bootError?.message)).toContain("99_future_feature");

		// 3. Divergent history (colliding id with different name)
		const divergedPath = join(dir, "diverged.db");
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(divergedPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);
		const divergedDb = new DatabaseSync(divergedPath);
		divergedDb.prepare("UPDATE effect_sql_migrations SET name = 'other_branch_init' WHERE migration_id = 1").run();
		divergedDb.close();

		const diverged = await spawnAppExpectBootError(divergedPath, dir);
		expect(diverged.code).toBe(1);
		expect(diverged.bootError?.code).toBe("migration-diverged");
		expect(String(diverged.bootError?.message)).toContain("1_init");
	});

	it("prunes old backups and abandoned staging directories after clean boot", async () => {
		const dir = tempDir("mig-prune");
		const dbPath = join(dir, "app.db");
		const backupRoot = Backup.rootOf(dbPath);
		mkdirSync(join(backupRoot, "0-to-1.staging"), { recursive: true });
		for (const name of ["1-to-2", "2-to-3", "3-to-4", "4-to-5"]) {
			mkdirSync(join(backupRoot, name), { recursive: true });
			writeFileSync(join(backupRoot, name, "database"), name);
		}

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false, keepBackups: 2 }));
		}).pipe(Effect.scoped, Effect.runPromise);

		const remaining = readdirSync(backupRoot);
		expect(remaining.some((name) => name.endsWith(".staging"))).toBe(false);
		expect(remaining.length).toBe(2);
	});
});

describe("background data migrator", () => {
	it("drains sessions in the background, jumps the queue on demand without double-running, and isolates/retries failures", async () => {
		const dir = tempDir("migrator-sessions");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);
		seedSessions(dbPath, 12);

		const runCounts = new Map<string, number>();
		const runOrder: Array<string> = [];
		let failSession3 = true;
		const gate = Deferred.makeUnsafe<void>();

		const sessionTask: DataMigration = {
			kind: "session",
			id: "backfill_metadata_v1",
			label: "Updating Session Data",
			migrateSession: (sessionId, sql) =>
				Effect.gen(function* () {
					// Hold session 0 briefly so on-demand calls for session 11 jump ahead while drain is active.
					if (sessionId === "ses_0000") yield* Deferred.await(gate);
					if (sessionId === "ses_0003" && failSession3) {
						return yield* Effect.fail(new Error("simulated bad session"));
					}
					runCounts.set(sessionId, (runCounts.get(sessionId) ?? 0) + 1);
					runOrder.push(sessionId);
					yield* sql`UPDATE session SET metadata = ${JSON.stringify({ migrated: true })} WHERE id = ${sessionId}`;
				}),
		};

		const buildApp = (tasks: ReadonlyArray<DataMigration>) => {
			const db = Db.layer(dbPath, { announceProgress: false });
			const core = Health.layer.pipe(
				Layer.provideMerge(Sync.layer),
				Layer.provideMerge(Migrator.layer(tasks)),
				Layer.provideMerge(Layer.mergeAll(Event.layer, Kv.layer, Codework.layer)),
			);
			return Handlers.layer.pipe(
				Layer.provideMerge(core),
				Layer.provideMerge(Servers.layer),
				Layer.provideMerge(db),
				Layer.provide(NodeServices.layer),
			);
		};

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(buildApp([sessionTask]));
			const migrator = Context.get(ctx, Migrator.Service);
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const rpc = yield* RpcTest.makeClient(Contract.Api).pipe(Effect.provideContext(ctx));

			const statuses = yield* Queue.unbounded<MigrationStatus>();
			yield* rpc["migration.watch"](undefined).pipe(
				Stream.runForEach((s) => Queue.offer(statuses, s)),
				Effect.forkScoped,
			);

			// Race 3 concurrent on-demand reads for ses_0011 while ses_0000 is held at the gate.
			yield* Effect.all(
				[
					migrator.ensureSession("ses_0011"),
					migrator.ensureSession("ses_0011"),
					rpc["threads.line"]({ sessionId: "ses_0011", limit: 10 }),
				],
				{ concurrency: "unbounded" },
			);

			// ses_0011 must have jumped the queue and run exactly once.
			expect(runCounts.get("ses_0011")).toBe(1);
			expect(runOrder[0]).toBe("ses_0011");

			// Release background drain; ses_0003 fails while all other 11 succeed.
			yield* Deferred.succeed(gate, undefined);

			// Wait until status transitions to "failed" (1 failed, 11 completed).
			let latest = yield* migrator.status;
			for (let i = 0; i < 200 && latest.status !== "failed"; i++) {
				yield* Effect.sleep("20 millis");
				latest = yield* migrator.status;
			}
			expect(latest.status).toBe("failed");
			expect(latest.completed).toBe(11);
			expect(latest.failed).toBe(1);
			expect(latest.error).toContain("simulated bad session");

			// Fix the fault and call migration.retry RPC; ses_0003 completes and status returns to idle.
			failSession3 = false;
			yield* rpc["migration.retry"](undefined);

			for (let i = 0; i < 200 && latest.status !== "idle"; i++) {
				yield* Effect.sleep("20 millis");
				latest = yield* migrator.status;
			}
			expect(latest.status).toBe("idle");

			// Every single session was migrated exactly once and has updated metadata.
			for (let i = 0; i < 12; i++) {
				const id = `ses_${String(i).padStart(4, "0")}`;
				expect(runCounts.get(id)).toBe(1);
			}
			const rows = yield* sql<{ readonly n: number }>`
				SELECT COUNT(*) AS n FROM session WHERE metadata = '{"migrated":true}'
			`;
			expect(Number(rows[0]?.n)).toBe(12);
		}).pipe(Effect.scoped, Effect.runPromise);
	});

	it("resumes chunked global data migrations from the saved kv cursor across restarts", async () => {
		const dir = tempDir("migrator-global");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);
		seedSessions(dbPath, 10);

		const seenCursors: Array<string | null> = [];
		let failOnSecondChunk = true;

		const makeTask = (): DataMigration => ({
			kind: "global",
			id: "global_entry_tag_v1",
			label: "Reindexing Entries",
			batchSize: 4,
			total: (sql) =>
				sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM entry`.pipe(Effect.map((r) => Number(r[0]?.n ?? 0))),
			runChunk: (cursor, batchSize, sql) =>
				Effect.gen(function* () {
					seenCursors.push(cursor);
					if (cursor !== null && failOnSecondChunk) {
						return yield* Effect.fail(new Error("interrupted chunk"));
					}
					const rows = yield* cursor === null
						? sql<{ readonly id: string }>`SELECT id FROM entry ORDER BY id LIMIT ${batchSize}`
						: sql<{
								readonly id: string;
							}>`SELECT id FROM entry WHERE id > ${cursor} ORDER BY id LIMIT ${batchSize}`;
					if (rows.length === 0) return { nextCursor: null, processed: 0 };
					for (const row of rows) {
						yield* sql`UPDATE entry SET error = 'checked' WHERE id = ${row.id}`;
					}
					const nextCursor = rows.length < batchSize ? null : rows.at(-1)!.id;
					return { nextCursor, processed: rows.length };
				}),
		});

		const runOnce = (retryFirst: boolean) =>
			Effect.gen(function* () {
				const db = Db.layer(dbPath, { announceProgress: false });
				const layer = Migrator.layer([makeTask()]).pipe(
					Layer.provideMerge(Layer.mergeAll(Event.layer, Kv.layer)),
					Layer.provideMerge(db),
					Layer.provide(NodeServices.layer),
				);
				const ctx = yield* Layer.build(layer);
				const migrator = Context.get(ctx, Migrator.Service);
				if (retryFirst) yield* migrator.retry;
				let current = yield* migrator.status;
				for (
					let i = 0;
					i < 200 && (current.status === "running" || (retryFirst && current.status === "failed"));
					i++
				) {
					yield* Effect.sleep("20 millis");
					current = yield* migrator.status;
				}
				return current;
			}).pipe(Effect.scoped, Effect.runPromise);

		// First run fails on chunk 2 (after committing chunk 1 with cursor ent_0003).
		const first = await runOnce(false);
		expect(first.status).toBe("failed");
		expect(first.completed).toBe(4);

		// Restart with fault cleared and retry: resumes directly from ent_0003 (never re-runs null cursor!).
		failOnSecondChunk = false;
		const second = await runOnce(true);
		expect(second.status).toBe("idle");
		expect(seenCursors[0]).toBeNull();
		expect(seenCursors.filter((c) => c === null).length).toBe(1);

		const db = new DatabaseSync(dbPath);
		const checked = db.prepare("SELECT COUNT(*) AS n FROM entry WHERE error = 'checked'").get() as {
			readonly n: number;
		};
		db.close();
		expect(checked.n).toBe(10);
	});
});
