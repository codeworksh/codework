/* @effect-diagnostics nodeBuiltinImport:off -- tests inspect SQLite files, backups, and child-process stdout directly. */
import { Contract, type MigrationStatus, type SyncChanged, syncTopics } from "@codeworksh/contract";
import { NodeServices } from "@effect/platform-node";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { copyFileSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Backup from "../src/backup.ts";
import * as Codework from "../src/codework.ts";
import * as Db from "../src/db.ts";
import * as Event from "../src/event.ts";
import * as Handlers from "../src/handlers.ts";
import * as Health from "../src/health.ts";
import * as Kv from "../src/kv.ts";
import * as Migrations from "../src/migrations.ts";
import * as Migrator from "../src/migrator.ts";
import { type DataMigration } from "../src/migrator.ts";
import * as Servers from "../src/servers.ts";
import * as Sync from "../src/sync.ts";
import * as UiMcp from "../src/uimcp.ts";
import { cleanup, tempDir } from "./fixtures/apps.ts";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

afterEach(() => {
	vi.restoreAllMocks();
	return cleanup();
});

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
		proc.once("close", (code) => resolve({ code, bootError }));
	});

const buildMigratorApp = (dbPath: string, tasks: ReadonlyArray<DataMigration>) => {
	const db = Db.layer(dbPath, { announceProgress: false });
	const core = Layer.merge(Health.layer, UiMcp.layer).pipe(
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

describe("schema migrations, backups, and boot guards", () => {
	it("runs multi-step upgrades one transaction per step, snapshots with timestamp, and emits stdout progress lines", async () => {
		const dir = tempDir("mig-upgrade");
		const dbPath = join(dir, "app.db");

		// Initial open at migration 1.
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);

		// Upgrade to migration 3 and capture default stdout progress JSON lines.
		const stdoutLines: Array<string> = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			stdoutLines.push(String(chunk));
			return true;
		});

		const upgradedRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"6_extra_col": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE grouping ADD COLUMN note TEXT`;
			}),
			"7_extra_idx": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`CREATE INDEX grouping_note_idx ON grouping (note)`;
			}),
		};

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { record: upgradedRecord }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const recorded = yield* Migrations.readRecorded().pipe(Effect.provideService(SqlClient.SqlClient, sql));
			expect(recorded).toEqual([
				{ id: 1, name: "init" },
				{ id: 2, name: "shell" },
				{ id: 3, name: "entry_model" },
				{ id: 4, name: "inbox_skills" },
				{ id: 5, name: "project_space_deleted" },
				{ id: 6, name: "extra_col" },
				{ id: 7, name: "extra_idx" },
			]);
		}).pipe(Effect.scoped, Effect.runPromise);

		writeSpy.mockRestore();

		const parsedStdout = stdoutLines
			.join("")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(parsedStdout).toEqual([
			{ type: "migration", current: 1, total: 2, id: 6, name: "6_extra_col" },
			{ type: "migration", current: 2, total: 2, id: 7, name: "7_extra_idx" },
		]);

		const backups = readdirSync(Backup.rootOf(dbPath));
		expect(backups.some((name) => name.startsWith("5-to-7-"))).toBe(true);

		// Subsequent no-op open emits no progress.
		const progress: Array<Migrations.MigrationProgress> = [];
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

	it("rolls back failed upgrades, recovers interrupted restores, and rejects corrupt restore markers", async () => {
		const dir = tempDir("mig-rollback");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			yield* sql`INSERT INTO grouping (id, name, ordering, created_at, updated_at) VALUES ('g1', 'KeepMe', 1, 1, 1)`;
		}).pipe(Effect.scoped, Effect.runPromise);

		const failingRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"6_mutates": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE grouping SET name = 'Mutated' WHERE id = 'g1'`;
			}),
			"7_fails": Effect.gen(function* () {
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

		// Live DB must be restored to pre-migration state (migration 5, original 'KeepMe' row).
		const db = new DatabaseSync(dbPath);
		const row = db.prepare("SELECT name FROM grouping WHERE id = 'g1'").get() as { readonly name: string };
		const ids = db.prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id").all() as Array<{
			readonly migration_id: number;
		}>;
		expect(row.name).toBe("KeepMe");
		expect(ids.map((r) => r.migration_id)).toEqual([1, 2, 3, 4, 5]);

		// Simulate a valid interrupted restore: mutate live row and leave valid `.restore-pending`.
		db.prepare("UPDATE grouping SET name = 'HalfRestored' WHERE id = 'g1'").run();
		db.close();
		writeFileSync(
			join(error.backupPath!, ".restore-pending"),
			JSON.stringify({ version: 1, backupDir: error.backupPath! }),
		);

		// Next boot finishes the interrupted restore before opening SQLite.
		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const restored = yield* sql<{ readonly name: string }>`SELECT name FROM grouping WHERE id = 'g1'`;
			expect(restored[0]?.name).toBe("KeepMe");
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(existsSync(join(error.backupPath!, ".restore-pending"))).toBe(false);

		// An empty/corrupt `.restore-pending` fails cleanly with a typed BootError instead of silently succeeding.
		writeFileSync(join(error.backupPath!, ".restore-pending"), "");
		const corruptMarker = await Effect.gen(function* () {
			return yield* Layer.build(Db.layer(dbPath, { announceProgress: false })).pipe(Effect.flip);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(corruptMarker._tag).toBe("Db.BootError");
		expect(corruptMarker.code).toBe("migration-failed");
	});

	it("preserves uncheckpointed WAL frames across snapshot/rollback and takes fresh snapshots on retry", async () => {
		const dir = tempDir("mig-wal");
		const srcPath = join(dir, "src.db");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(srcPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);

		// Leave uncheckpointed rows in -wal and clone the live trio to dbPath before closing src.
		const writer = new DatabaseSync(srcPath);
		writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
		writer
			.prepare(
				"INSERT INTO grouping (id, name, ordering, created_at, updated_at) VALUES ('g_wal', 'FromWal', 1, 1, 1)",
			)
			.run();
		copyFileSync(srcPath, dbPath);
		copyFileSync(`${srcPath}-wal`, `${dbPath}-wal`);
		if (existsSync(`${srcPath}-shm`)) copyFileSync(`${srcPath}-shm`, `${dbPath}-shm`);
		writer.close();
		expect(existsSync(`${dbPath}-wal`)).toBe(true);

		const failingRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"6_mutates": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE grouping SET name = 'Clobbered' WHERE id = 'g_wal'`;
			}),
			"7_fails": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO nonexistent_table VALUES (1)`;
			}),
		};

		const firstFail = await Effect.gen(function* () {
			return yield* Layer.build(Db.layer(dbPath, { record: failingRecord, announceProgress: false })).pipe(
				Effect.flip,
			);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(firstFail.code).toBe("migration-failed");

		// Rollback preserved the uncheckpointed WAL row; now write new user data at head 1 before retrying.
		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const rows = yield* sql<{ readonly name: string }>`SELECT name FROM grouping WHERE id = 'g_wal'`;
			expect(rows[0]?.name).toBe("FromWal");
			yield* sql`INSERT INTO grouping (id, name, ordering, created_at, updated_at) VALUES ('g_new', 'NewAfterRollback', 2, 2, 2)`;
		}).pipe(Effect.scoped, Effect.runPromise);

		// Second failed upgrade must snapshot fresh data rather than reusing the earlier 1-to-3 backup.
		const secondFail = await Effect.gen(function* () {
			return yield* Layer.build(Db.layer(dbPath, { record: failingRecord, announceProgress: false })).pipe(
				Effect.flip,
			);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(secondFail.code).toBe("migration-failed");
		expect(secondFail.backupPath).not.toBe(firstFail.backupPath);

		const db = new DatabaseSync(dbPath);
		const preserved = db.prepare("SELECT name FROM grouping WHERE id = 'g_new'").get() as
			| { readonly name: string }
			| undefined;
		db.close();
		expect(preserved?.name).toBe("NewAfterRollback");
	});

	it("rolls back multi-step upgrades on fiber interrupt and on resumed failure after an abrupt mid-upgrade crash", async () => {
		const dir = tempDir("mig-interrupt");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			yield* sql`INSERT INTO grouping (id, name, ordering, created_at, updated_at) VALUES ('g1', 'Original', 1, 1, 1)`;
		}).pipe(Effect.scoped, Effect.runPromise);

		// Case A: clean fiber interrupt after step 6 commits rolls back to head 5 immediately.
		const step6Entered = Deferred.makeUnsafe<void>();
		const interruptedRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"6_step6": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE grouping SET name = 'Step6' WHERE id = 'g1'`;
			}),
			"7_hangs": Effect.gen(function* () {
				yield* Deferred.succeed(step6Entered, undefined);
				return yield* Effect.never;
			}),
		};

		const exit = await Effect.gen(function* () {
			const fiber = yield* Layer.build(
				Db.layer(dbPath, { record: interruptedRecord, announceProgress: false }),
			).pipe(Effect.scoped, Effect.forkChild);
			yield* Deferred.await(step6Entered);
			yield* Fiber.interrupt(fiber);
			return yield* Fiber.await(fiber);
		}).pipe(Effect.runPromise);
		expect(Exit.isFailure(exit)).toBe(true);

		const afterInterrupt = new DatabaseSync(dbPath);
		const afterInterruptRow = afterInterrupt.prepare("SELECT name FROM grouping WHERE id = 'g1'").get() as {
			readonly name: string;
		};
		const afterInterruptIds = afterInterrupt
			.prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id")
			.all() as Array<{ readonly migration_id: number }>;
		afterInterrupt.close();
		expect(afterInterruptRow.name).toBe("Original");
		expect(afterInterruptIds.map((r) => r.migration_id)).toEqual([1, 2, 3, 4, 5]);

		// Case B: abrupt crash (e.g. SIGKILL) leaves DB at head 6 with `.upgrade-baseline` pointing to head 5 snapshot;
		// next launch fails on step 7 and must roll back all the way to head 5 ('Original').
		const backupRoot = Backup.rootOf(dbPath);
		const preUpgradeBackup = await Backup.snapshot(dbPath, backupRoot, "5-to-7-baseline").pipe(Effect.runPromise);
		await Backup.writeUpgradeBaseline(backupRoot, { fromHead: 5, backupDir: preUpgradeBackup }).pipe(
			Effect.runPromise,
		);
		const step6OnlyRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"6_step6": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE grouping SET name = 'CommittedStep6' WHERE id = 'g1'`;
			}),
		};
		await Effect.gen(function* () {
			const ctx = yield* Layer.build(Db.layer(dbPath, { record: step6OnlyRecord, announceProgress: false }));
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const rows = yield* sql<{ readonly name: string }>`SELECT name FROM grouping WHERE id = 'g1'`;
			expect(rows[0]?.name).toBe("CommittedStep6");
		}).pipe(Effect.scoped, Effect.runPromise);
		// Re-write baseline to simulate process killed right after step 6 committed (before clean boot cleared it).
		await Backup.writeUpgradeBaseline(backupRoot, { fromHead: 5, backupDir: preUpgradeBackup }).pipe(
			Effect.runPromise,
		);

		const resumeFailingRecord: Migrations.MigrationRecord = {
			...step6OnlyRecord,
			"7_fails": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`INSERT INTO nonexistent_table VALUES (1)`;
			}),
		};
		const resumeErr = await Effect.gen(function* () {
			return yield* Layer.build(Db.layer(dbPath, { record: resumeFailingRecord, announceProgress: false })).pipe(
				Effect.flip,
			);
		}).pipe(Effect.scoped, Effect.runPromise);

		expect(resumeErr.code).toBe("migration-failed");
		expect(resumeErr.backupPath).toBe(preUpgradeBackup);

		const afterResumeFail = new DatabaseSync(dbPath);
		const finalRow = afterResumeFail.prepare("SELECT name FROM grouping WHERE id = 'g1'").get() as {
			readonly name: string;
		};
		const finalIds = afterResumeFail
			.prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id")
			.all() as Array<{ readonly migration_id: number }>;
		afterResumeFail.close();
		expect(finalRow.name).toBe("Original");
		expect(finalIds.map((r) => r.migration_id)).toEqual([1, 2, 3, 4, 5]);
	});

	it("maps disk-space exhaustion, ignores unsupported statfs, and classifies SQLITE_BUSY as non-corrupt database-open", async () => {
		const dir = tempDir("mig-disk-busy");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);

		const upgradedRecord: Migrations.MigrationRecord = {
			...Migrations.migrations,
			"6_extra": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE grouping ADD COLUMN note TEXT`;
			}),
		};

		// 1. Low free disk space produces typed `disk-space` BootError.
		const statfsSpy = vi.spyOn(fs.promises, "statfs").mockResolvedValue({
			type: 0,
			bsize: 4096,
			frsize: 4096,
			blocks: 1000,
			bfree: 1,
			bavail: 1,
			files: 100,
			ffree: 10,
		});
		const diskErr = await Effect.gen(function* () {
			return yield* Layer.build(Db.layer(dbPath, { record: upgradedRecord, announceProgress: false })).pipe(
				Effect.flip,
			);
		}).pipe(Effect.scoped, Effect.runPromise);
		expect(diskErr._tag).toBe("Db.BootError");
		expect(diskErr.code).toBe("disk-space");

		// 2. Filesystems without statfs (ENOSYS) skip the free-space check and upgrade cleanly.
		const enosys = Object.assign(new Error("statfs not supported"), { code: "ENOSYS" });
		statfsSpy.mockRejectedValue(enosys);
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { record: upgradedRecord, announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);
		statfsSpy.mockRestore();

		// 3. SQLITE_BUSY during offline inspection returns DatabaseOpenError (NOT DatabaseCorruptError).
		const lockHolder = new DatabaseSync(dbPath);
		lockHolder.exec("PRAGMA locking_mode = EXCLUSIVE");
		lockHolder.exec("BEGIN EXCLUSIVE");
		lockHolder
			.prepare(
				"INSERT INTO grouping (id, name, ordering, created_at, updated_at) VALUES ('lock_g', 'Lock', 9, 1, 1)",
			)
			.run();
		try {
			const openErr = await Migrations.inspectOffline(dbPath, 50).pipe(Effect.flip, Effect.runPromise);
			expect(openErr._tag).toBe("Migrations.DatabaseOpenError");
			expect(openErr.message).not.toContain("damaged");
		} finally {
			lockHolder.exec("ROLLBACK");
			lockHolder.close();
		}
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

		// 4. Divergent prefix with higher id (e.g. pre-reset date-prefixed id) reports migration-diverged, not database-newer.
		const preReset = Migrations.validateHistory(
			[{ id: 202610290001, name: "init" }],
			Migrations.parseManifest(Migrations.migrations),
		);
		expect(preReset?._tag).toBe("Migrations.MigrationDivergedError");
	});

	it("prunes old backups deterministically even with equal mtimes and removes abandoned staging dirs", async () => {
		const dir = tempDir("mig-prune");
		const dbPath = join(dir, "app.db");
		const backupRoot = Backup.rootOf(dbPath);
		mkdirSync(join(backupRoot, "0-to-1.staging"), { recursive: true });
		const sameTime = new Date(1_700_000_000_000);
		for (const name of ["1-to-2", "2-to-3", "3-to-4", "4-to-5"]) {
			const folder = join(backupRoot, name);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, "database"), name);
			utimesSync(folder, sameTime, sameTime);
		}

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false, keepBackups: 2 }));
		}).pipe(Effect.scoped, Effect.runPromise);

		const remaining = readdirSync(backupRoot).sort();
		expect(remaining).toEqual(["3-to-4", "4-to-5"]);
	});
});

describe("background data migrator", () => {
	it("drains sessions in the background, jumps the queue on demand, publishes watch/sync events, and isolates/retries failures", async () => {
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

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(buildMigratorApp(dbPath, [sessionTask]));
			const migrator = Context.get(ctx, Migrator.Service);
			const sql = Context.get(ctx, SqlClient.SqlClient);
			const rpc = yield* RpcTest.makeClient(Contract.Api).pipe(Effect.provideContext(ctx));

			const statuses = yield* Queue.unbounded<MigrationStatus>();
			yield* rpc["migration.watch"](undefined).pipe(
				Stream.runForEach((s) => Queue.offer(statuses, s)),
				Effect.forkScoped,
			);
			const syncEvents = yield* Queue.unbounded<SyncChanged>();
			yield* rpc["event.subscribe"]({ topics: [syncTopics.changed], after: 0 }).pipe(
				Stream.runForEach((item) =>
					"payload" in item ? Queue.offer(syncEvents, item.payload as SyncChanged) : Effect.void,
				),
				Effect.forkScoped,
			);

			// Race concurrent on-demand reads & mutations for ses_0011 while ses_0000 is held at the gate.
			yield* Effect.all(
				[
					migrator.ensureSession("ses_0011"),
					rpc["threads.line"]({ sessionId: "ses_0011", limit: 10 }),
					rpc["sessions.setColor"]({ sessionId: "ses_0011", color: "#ff0000" }),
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
			expect(latest.label).toBe("Updating Session Data");
			expect(latest.error).toContain("simulated bad session");

			// Fix the fault and call migration.retry RPC; ses_0003 completes and status returns to idle.
			failSession3 = false;
			yield* rpc["migration.retry"](undefined);

			for (let i = 0; i < 200 && latest.status !== "idle"; i++) {
				yield* Effect.sleep("20 millis");
				latest = yield* migrator.status;
			}
			expect(latest.status).toBe("idle");
			yield* Effect.sleep("30 millis");

			// Assert migration.watch actually emitted running -> failed -> idle transitions.
			const watched = yield* Queue.takeAll(statuses);
			const watchedKinds = watched.map((s) => s.status);
			expect(watchedKinds).toContain("running");
			expect(watchedKinds).toContain("failed");
			expect(watchedKinds.at(-1)).toBe("idle");

			// Assert sync/changed events were published for both ensureSession (ses_0011) and background drain.
			const published = yield* Queue.takeAll(syncEvents);
			const announcedSessions = new Set(published.flatMap((e) => e.session));
			const announcedThreads = new Set(published.flatMap((e) => e.thread));
			expect(announcedSessions.has("ses_0011")).toBe(true);
			expect(announcedSessions.has("ses_0000")).toBe(true);
			expect(announcedSessions.has("ses_0003")).toBe(true);
			expect(announcedThreads.has("thr_0011")).toBe(true);
			expect(announcedThreads.has("thr_0003")).toBe(true);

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

	it("wakes and re-drains when retry() is called while drainOnce is still mid-flight", async () => {
		const dir = tempDir("migrator-retry-midflight");
		const dbPath = join(dir, "app.db");

		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);
		seedSessions(dbPath, 2);

		let failFirst = true;
		const secondEntered = Deferred.makeUnsafe<void>();
		const releaseSecond = Deferred.makeUnsafe<void>();

		const task: DataMigration = {
			kind: "session",
			id: "midflight_retry_v1",
			label: "Midflight Retry",
			migrateSession: (sessionId, sql) =>
				Effect.gen(function* () {
					if (sessionId === "ses_0000" && failFirst) {
						return yield* Effect.fail(new Error("transient failure"));
					}
					if (sessionId === "ses_0001") {
						yield* Deferred.succeed(secondEntered, undefined);
						yield* Deferred.await(releaseSecond);
					}
					yield* sql`UPDATE session SET metadata = '{"ok":true}' WHERE id = ${sessionId}`;
				}),
		};

		await Effect.gen(function* () {
			const ctx = yield* Layer.build(buildMigratorApp(dbPath, [task]));
			const migrator = Context.get(ctx, Migrator.Service);
			const sql = Context.get(ctx, SqlClient.SqlClient);

			// Wait until ses_0000 has failed and drainOnce is parked mid-flight inside ses_0001.
			yield* Deferred.await(secondEntered);

			// Fix ses_0000 and fork retry() so it runs while drainOnce is still mid-flight after ses_0001 commits!
			failFirst = false;
			const retryFiber = yield* Effect.forkChild(migrator.retry);
			yield* Effect.yieldNow;

			// Now release ses_0001; worker must NOT lose the wakeup and must immediately re-drain ses_0000.
			yield* Deferred.succeed(releaseSecond, undefined);
			yield* Fiber.join(retryFiber);

			let current = yield* migrator.status;
			for (let i = 0; i < 200 && current.status !== "idle"; i++) {
				yield* Effect.sleep("20 millis");
				current = yield* migrator.status;
			}
			expect(current.status).toBe("idle");

			const rows = yield* sql<{ readonly n: number }>`
				SELECT COUNT(*) AS n FROM session WHERE metadata = '{"ok":true}'
			`;
			expect(Number(rows[0]?.n)).toBe(2);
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
		expect(first.label).toBe("Reindexing Entries");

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
