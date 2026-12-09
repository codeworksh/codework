/* @effect-diagnostics nodeBuiltinImport:off -- tests inspect SQLite backup files and raw databases in temp directories. */
import { Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Backup from "../../src/db/backup.ts";
import * as Database from "../../src/db/db.ts";
import * as Migrations from "../../src/db/migrations.ts";
import type { MigrationProgress, MigrationRecord } from "../../src/db/migrations.ts";

const tempDir = (prefix: string) => {
	const dir = mkdtempSync(path.join(tmpdir(), `codework-harness-mig-${prefix}-`));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

describe("Database migrations and backups", () => {
	it("sets incremental auto_vacuum and WAL on fresh DBs, snapshots before upgrades, and reports progress", async () => {
		const dir = tempDir("upgrade");
		const dbPath = path.join(dir, "codework.db");

		// 1. Fresh DB at 1_init
		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const vacuum = yield* sql<{ readonly autoVacuum: number }>`PRAGMA auto_vacuum`;
			const journal = yield* sql<{ readonly journalMode: string }>`PRAGMA journal_mode`;
			expect(Number(vacuum[0]?.autoVacuum)).toBe(2);
			expect(journal[0]?.journalMode).toBe("wal");
			const rev = (yield* sql<{ readonly rev: number }>`UPDATE store SET rev = rev + 1 RETURNING rev`)[0]!.rev;
			yield* sql`
				INSERT INTO project (id, name, status, created_at, updated_at, rev)
				VALUES ('prj_1', 'demo', 'active', 1000, 1000, ${rev})
			`;
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);

		// 2. Multi-step upgrade 1 -> 2 -> 3
		const events: Array<MigrationProgress> = [];
		const upgraded: MigrationRecord = {
			...Migrations.migrations,
			"2_add_project_note": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN note TEXT`;
			}),
			"3_add_project_note_idx": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`CREATE INDEX project_note_idx ON project (note)`;
			}),
		};

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rows = yield* sql<{ readonly id: string; readonly note: string | null }>`
				SELECT id, note FROM project
			`;
			expect(rows).toEqual([{ id: "prj_1", note: null }]);
			const recorded = yield* Migrations.readRecorded();
			expect(recorded).toEqual([
				{ id: 1, name: "init" },
				{ id: 2, name: "add_project_note" },
				{ id: 3, name: "add_project_note_idx" },
			]);
		}).pipe(
			Effect.provide(
				Database.layer(dbPath, {
					migrations: upgraded,
					onProgress: (progress) =>
						Effect.sync(() => {
							events.push(progress);
						}),
				}),
			),
			Effect.runPromise,
		);

		expect(events).toEqual([
			{ current: 1, total: 2, id: 2, name: "add_project_note" },
			{ current: 2, total: 2, id: 3, name: "add_project_note_idx" },
		]);
		expect(existsSync(path.join(dir, "backups", "1-to-3", "database"))).toBe(true);
	});

	it("rolls back automatically when a migration fails and recovers interrupted restores on next boot", async () => {
		const dir = tempDir("rollback");
		const dbPath = path.join(dir, "codework.db");

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rev = (yield* sql<{ readonly rev: number }>`UPDATE store SET rev = rev + 1 RETURNING rev`)[0]!.rev;
			yield* sql`
				INSERT INTO project (id, name, status, created_at, updated_at, rev)
				VALUES ('prj_keep', 'keep-me', 'active', 1000, 1000, ${rev})
			`;
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);

		const failing: MigrationRecord = {
			...Migrations.migrations,
			"2_partial_ok": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN temp_col TEXT`;
			}),
			"3_boom": Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`SELECT * FROM nonexistent_table_boom`;
			}),
		};

		const exit = await Effect.scoped(Layer.build(Database.layer(dbPath, { migrations: failing }))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		expect(Exit.isFailure(exit)).toBe(true);
		if (Exit.isFailure(exit)) {
			const err = exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error : undefined;
			expect(err?._tag).toBe("Database.BootError");
			expect(err?.code).toBe("migration-failed");
			expect(err?.backupPath).toBe(path.join(dir, "backups", "1-to-3"));
		}

		// Verify DB rolled back to clean 1_init with original project intact and no temp_col
		const checkDb = new DatabaseSync(dbPath, { readOnly: true });
		try {
			expect(checkDb.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
			expect(checkDb.prepare("SELECT migration_id, name FROM effect_sql_migrations").all()).toEqual([
				{ migration_id: 1, name: "init" },
			]);
			expect(checkDb.prepare("SELECT id, name FROM project").all()).toEqual([{ id: "prj_keep", name: "keep-me" }]);
			const cols = checkDb.prepare("PRAGMA table_info(project)").all() as Array<{ readonly name: string }>;
			expect(cols.some((col) => col.name === "temp_col")).toBe(false);
		} finally {
			checkDb.close();
		}

		// Simulate an interrupted restore: corrupt the live DB and leave `.restore-pending` pointing at the backup.
		writeFileSync(dbPath, "corrupted mid-restore");
		writeFileSync(`${dbPath}.restore-pending`, path.join(dir, "backups", "1-to-3"));

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rows = yield* sql<{ readonly id: string }>`SELECT id FROM project`;
			expect(rows).toEqual([{ id: "prj_keep" }]);
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);

		expect(existsSync(`${dbPath}.restore-pending`)).toBe(false);
	});

	it("blocks boot with typed BootError on newer DB, divergent history, and corrupt files", async () => {
		const dir = tempDir("guards");

		// 1. Newer DB (migration_id > HEAD)
		const newerPath = path.join(dir, "newer.db");
		const newerDb = new DatabaseSync(newerPath);
		newerDb.exec(
			"CREATE TABLE effect_sql_migrations (migration_id integer primary key not null, created_at datetime not null default current_timestamp, name varchar(255) not null)",
		);
		newerDb.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'init'), (99, 'future')");
		newerDb.close();

		const newerExit = await Effect.scoped(Layer.build(Database.layer(newerPath))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		expect(Exit.isFailure(newerExit)).toBe(true);
		if (Exit.isFailure(newerExit)) {
			const err = newerExit.cause.reasons[0]?._tag === "Fail" ? newerExit.cause.reasons[0].error : undefined;
			expect(err?.code).toBe("database-newer");
		}

		// 2. Divergent history (id 1 renamed)
		const divergedPath = path.join(dir, "diverged.db");
		const divergedDb = new DatabaseSync(divergedPath);
		divergedDb.exec(
			"CREATE TABLE effect_sql_migrations (migration_id integer primary key not null, created_at datetime not null default current_timestamp, name varchar(255) not null)",
		);
		divergedDb.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'different_init')");
		divergedDb.close();

		const divergedExit = await Effect.scoped(Layer.build(Database.layer(divergedPath))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		expect(Exit.isFailure(divergedExit)).toBe(true);
		if (Exit.isFailure(divergedExit)) {
			const err = divergedExit.cause.reasons[0]?._tag === "Fail" ? divergedExit.cause.reasons[0].error : undefined;
			expect(err?.code).toBe("migration-diverged");
		}

		// 3. Corrupt file
		const corruptPath = path.join(dir, "corrupt.db");
		writeFileSync(corruptPath, "not a sqlite database at all");
		const corruptExit = await Effect.scoped(Layer.build(Database.layer(corruptPath))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		expect(Exit.isFailure(corruptExit)).toBe(true);
		if (Exit.isFailure(corruptExit)) {
			const err = corruptExit.cause.reasons[0]?._tag === "Fail" ? corruptExit.cause.reasons[0].error : undefined;
			expect(err?.code).toBe("database-corrupt");
		}
	});

	it("prunes old backups keeping the newest 3 and cleanupStore only deletes SQLite store files", async () => {
		const dir = tempDir("prune-cleanup");
		const dbPath = path.join(dir, "codework.db");
		const backupRoot = path.join(dir, "backups");
		mkdirSync(backupRoot, { recursive: true });

		for (let i = 1; i <= 5; i++) {
			const b = path.join(backupRoot, `0-to-${i}`);
			mkdirSync(b, { recursive: true });
			writeFileSync(path.join(b, "database"), `snap-${i}`);
			const t = (Date.now() - (6 - i) * 10_000) / 1000;
			utimesSync(b, t, t);
		}
		mkdirSync(path.join(backupRoot, ".stray.tmp-123"), { recursive: true });

		await Effect.runPromise(Backup.pruneOld(backupRoot, 3));
		expect(readdirSync(backupRoot).toSorted()).toEqual(["0-to-3", "0-to-4", "0-to-5"]);

		// Create store files + unrelated sibling file
		writeFileSync(dbPath, "db");
		writeFileSync(`${dbPath}-wal`, "wal");
		writeFileSync(`${dbPath}-shm`, "shm");
		const keepFile = path.join(dir, "keep.json");
		writeFileSync(keepFile, '{"keep":true}');

		const cleaned = await Effect.runPromise(Backup.cleanupStore(dbPath));
		expect(cleaned.removed).toHaveLength(4);
		expect(existsSync(dbPath)).toBe(false);
		expect(existsSync(`${dbPath}-wal`)).toBe(false);
		expect(existsSync(`${dbPath}-shm`)).toBe(false);
		expect(existsSync(backupRoot)).toBe(false);
		expect(existsSync(keepFile)).toBe(true);
	});
});
