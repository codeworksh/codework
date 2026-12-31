/* @effect-diagnostics nodeBuiltinImport:off -- tests inspect SQLite backup files and raw databases in temp directories. */
import { Effect, Exit, Fiber, Layer } from "effect";
import { SqlClient } from "effect/sql";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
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

const extractFail = <E>(exit: Exit.Exit<unknown, E>): E | undefined =>
	Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error : undefined;

const currentManifest = Migrations.resolveManifest(Migrations.migrations);
const currentHead = currentManifest.at(-1)![0];
const next1 = currentHead + 1;
const next2 = currentHead + 2;
const currentRecorded = currentManifest.map(([id, name]) => ({ id, name }));
const currentSqliteRows = currentManifest.map(([id, name]) => ({ migration_id: id, name }));

describe("Database migrations and backups", () => {
	it("sets incremental auto_vacuum and WAL on fresh DBs, snapshots before upgrades, and reports progress", async () => {
		const dir = tempDir("upgrade");
		const dbPath = path.join(dir, "codework.db");
		const backupRoot = Backup.defaultBackupRoot(dbPath);

		// 1. Fresh DB at current head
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

		// 2. Multi-step upgrade currentHead -> next1 -> next2
		const events: Array<MigrationProgress> = [];
		const upgraded: MigrationRecord = {
			...Migrations.migrations,
			[`${next1}_add_project_note`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN note TEXT`;
			}),
			[`${next2}_add_project_note_idx`]: Effect.gen(function* () {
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
				...currentRecorded,
				{ id: next1, name: "add_project_note" },
				{ id: next2, name: "add_project_note_idx" },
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
			{ current: 1, total: 2, id: next1, name: "add_project_note" },
			{ current: 2, total: 2, id: next2, name: "add_project_note_idx" },
		]);
		expect(backupRoot).toBe(`${dbPath}.backups`);
		const snapshots = readdirSync(backupRoot);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]).toMatch(new RegExp(`^${currentHead}-to-${next2}-\\d+$`));
		expect(existsSync(path.join(backupRoot, snapshots[0]!, "database"))).toBe(true);
	});

	it("rolls back automatically on failure, preserves newer writes across retry upgrades, and recovers interrupted restores", async () => {
		const dir = tempDir("rollback");
		const dbPath = path.join(dir, "codework.db");
		const backupRoot = Backup.defaultBackupRoot(dbPath);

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
			[`${next1}_partial_ok`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN temp_col TEXT`;
			}),
			[`${next2}_boom`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`SELECT * FROM nonexistent_table_boom`;
			}),
		};

		const firstExit = await Effect.scoped(Layer.build(Database.layer(dbPath, { migrations: failing }))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		const firstErr = extractFail(firstExit);
		expect(firstErr?._tag).toBe("Database.BootError");
		expect(firstErr?.code).toBe("migration-failed");
		expect(firstErr?.message).toContain("nonexistent_table_boom");
		expect(firstErr?.backupPath).toMatch(
			new RegExp(`^${backupRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${currentHead}-to-${next2}-\\d+$`),
		);

		// Write newer user data at currentHead after the first failed upgrade.
		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rev = (yield* sql<{ readonly rev: number }>`UPDATE store SET rev = rev + 1 RETURNING rev`)[0]!.rev;
			yield* sql`
				INSERT INTO project (id, name, status, created_at, updated_at, rev)
				VALUES ('prj_after_rollback', 'written-later', 'active', 2000, 2000, ${rev})
			`;
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);

		// Retry the same failing upgrade: must take a fresh snapshot, never reusing the stale one.
		const secondExit = await Effect.scoped(Layer.build(Database.layer(dbPath, { migrations: failing }))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		const secondErr = extractFail(secondExit);
		expect(secondErr?.code).toBe("migration-failed");
		expect(secondErr?.backupPath).toBeDefined();
		expect(secondErr?.backupPath).not.toBe(firstErr?.backupPath);

		// Verify DB rolled back to clean currentHead with BOTH prj_keep and prj_after_rollback intact and no temp_col.
		const checkDb = new DatabaseSync(dbPath, { readOnly: true });
		try {
			expect(checkDb.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
			expect(
				checkDb.prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id").all(),
			).toEqual(currentSqliteRows);
			expect(checkDb.prepare("SELECT id, name FROM project ORDER BY id").all()).toEqual([
				{ id: "prj_after_rollback", name: "written-later" },
				{ id: "prj_keep", name: "keep-me" },
			]);
			const cols = checkDb.prepare("PRAGMA table_info(project)").all() as Array<{ readonly name: string }>;
			expect(cols.some((col) => col.name === "temp_col")).toBe(false);
		} finally {
			checkDb.close();
		}

		// Empty/corrupt .restore-pending must fail loudly instead of silently opening a half-restored DB.
		writeFileSync(`${dbPath}.restore-pending`, "   ");
		const emptyMarkerExit = await Effect.scoped(Layer.build(Database.layer(dbPath))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		expect(extractFail(emptyMarkerExit)?.code).toBe("migration-failed");
		expect(extractFail(emptyMarkerExit)?.message).toContain("empty or corrupt");

		// Simulate an interrupted restore: corrupt the live DB and leave `.restore-pending` pointing at the latest backup.
		writeFileSync(dbPath, "corrupted mid-restore");
		writeFileSync(`${dbPath}.restore-pending`, secondErr!.backupPath!);

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rows = yield* sql<{ readonly id: string }>`SELECT id FROM project ORDER BY id`;
			expect(rows).toEqual([{ id: "prj_after_rollback" }, { id: "prj_keep" }]);
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);

		expect(existsSync(`${dbPath}.restore-pending`)).toBe(false);
	});

	it("preserves uncheckpointed WAL writes and cleans stray journal across rollback, and rolls back on interrupt", async () => {
		const dir = tempDir("wal-and-interrupt");
		const sourcePath = path.join(dir, "source.db");

		// Bootstrap source DB at 1_init.
		await Effect.void.pipe(Effect.provide(Database.layer(sourcePath)), Effect.runPromise);

		// Write an uncheckpointed row into source.db's WAL and copy db + -wal + -shm while still uncheckpointed.
		const targetPath = path.join(dir, "target.db");
		const raw = new DatabaseSync(sourcePath);
		try {
			raw.exec("PRAGMA wal_autocheckpoint = 0");
			raw.exec("UPDATE store SET rev = rev + 1");
			raw.exec(
				"INSERT INTO project (id, name, status, created_at, updated_at, rev) VALUES ('prj_wal', 'in-wal', 'active', 1000, 1000, (SELECT rev FROM store))",
			);
			expect(existsSync(`${sourcePath}-wal`)).toBe(true);
			copyFileSync(sourcePath, targetPath);
			copyFileSync(`${sourcePath}-wal`, `${targetPath}-wal`);
			if (existsSync(`${sourcePath}-shm`)) copyFileSync(`${sourcePath}-shm`, `${targetPath}-shm`);
		} finally {
			raw.close();
		}

		const failing: MigrationRecord = {
			...Migrations.migrations,
			[`${next1}_partial`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN bad_col TEXT`;
				// Plant a stray -journal file during migration that restore must clean up.
				writeFileSync(`${targetPath}-journal`, "stray journal");
			}),
			[`${next2}_fail`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`SELECT * FROM missing_table_wal`;
			}),
		};

		const failExit = await Effect.scoped(Layer.build(Database.layer(targetPath, { migrations: failing }))).pipe(
			Effect.exit,
			Effect.runPromise,
		);
		expect(extractFail(failExit)?.code).toBe("migration-failed");
		expect(existsSync(`${targetPath}-journal`)).toBe(false);

		// Uncheckpointed WAL row must survive snapshot + failed upgrade + rollback.
		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rows = yield* sql<{ readonly id: string }>`SELECT id FROM project`;
			expect(rows).toEqual([{ id: "prj_wal" }]);
		}).pipe(Effect.provide(Database.layer(targetPath)), Effect.runPromise);

		// Interrupting mid-migration after step next1 commits must roll back to currentHead (not strand at next1).
		let enteredStep3 = false;
		const interruptible: MigrationRecord = {
			...Migrations.migrations,
			[`${next1}_committed_before_interrupt`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN stranded_col TEXT`;
			}),
			[`${next2}_wait`]: Effect.suspend(() => {
				enteredStep3 = true;
				return Effect.never as Migrations.MigrationEffect;
			}),
		};

		const interrupted = await Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.scoped(Layer.build(Database.layer(targetPath, { migrations: interruptible }))),
			);
			while (!enteredStep3) {
				yield* Effect.sleep("10 millis");
			}
			yield* Fiber.interrupt(fiber);
			return yield* Fiber.await(fiber);
		}).pipe(Effect.runPromise);

		expect(Exit.isFailure(interrupted)).toBe(true);
		const afterInterrupt = new DatabaseSync(targetPath, { readOnly: true });
		try {
			expect(
				afterInterrupt.prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id").all(),
			).toEqual(currentSqliteRows);
			const cols = afterInterrupt.prepare("PRAGMA table_info(project)").all() as Array<{ readonly name: string }>;
			expect(cols.some((col) => col.name === "stranded_col")).toBe(false);
		} finally {
			afterInterrupt.close();
		}
	});

	it("blocks boot with typed BootError on newer DB, divergent/pre-reset/gap history, corrupt files, and unavailable paths", async () => {
		const dir = tempDir("guards");

		// 1. Newer DB (valid prefix through HEAD + migration_id > HEAD)
		const newerPath = path.join(dir, "newer.db");
		const newerDb = new DatabaseSync(newerPath);
		newerDb.exec(
			"CREATE TABLE effect_sql_migrations (migration_id integer primary key not null, created_at datetime not null default current_timestamp, name varchar(255) not null)",
		);
		for (const [id, name] of currentManifest) {
			newerDb.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(id, name);
		}
		newerDb.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'future')");
		newerDb.close();

		expect(
			extractFail(await Effect.scoped(Layer.build(Database.layer(newerPath))).pipe(Effect.exit, Effect.runPromise))
				?.code,
		).toBe("database-newer");

		// 2. Pre-reset date-prefixed DB (202610290001_init) must classify as migration-diverged, NOT database-newer.
		const preResetPath = path.join(dir, "prereset.db");
		const preResetDb = new DatabaseSync(preResetPath);
		preResetDb.exec(
			"CREATE TABLE effect_sql_migrations (migration_id integer primary key not null, created_at datetime not null default current_timestamp, name varchar(255) not null)",
		);
		preResetDb.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (202610290001, 'init')");
		preResetDb.close();

		const preResetErr = extractFail(
			await Effect.scoped(Layer.build(Database.layer(preResetPath))).pipe(Effect.exit, Effect.runPromise),
		);
		expect(preResetErr?.code).toBe("migration-diverged");
		expect(preResetErr?.message).toContain("<missing>");

		// 3. Diverged prefix with extra newer row ((1, 'other'), (2, 'extra')) -> migration-diverged, NOT database-newer.
		const divergedPath = path.join(dir, "diverged.db");
		const divergedDb = new DatabaseSync(divergedPath);
		divergedDb.exec(
			"CREATE TABLE effect_sql_migrations (migration_id integer primary key not null, created_at datetime not null default current_timestamp, name varchar(255) not null)",
		);
		divergedDb.exec(
			"INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'different_init'), (2, 'extra')",
		);
		divergedDb.close();

		expect(
			extractFail(
				await Effect.scoped(Layer.build(Database.layer(divergedPath))).pipe(Effect.exit, Effect.runPromise),
			)?.code,
		).toBe("migration-diverged");

		// 4. Missing migration gap (1_init, 3_third against manifest 1..3) -> migration-diverged (<missing>).
		const gapProblem = Migrations.validateHistory(
			[
				{ id: 1, name: "init" },
				{ id: 3, name: "third" },
			],
			[
				[1, "init"],
				[2, "second"],
				[3, "third"],
			],
		);
		expect(gapProblem?._tag).toBe("Database.MigrationDivergedError");
		expect(gapProblem?.message).toContain("<missing>");

		// 5. Corrupt file
		const corruptPath = path.join(dir, "corrupt.db");
		writeFileSync(corruptPath, "not a sqlite database at all");
		expect(
			extractFail(await Effect.scoped(Layer.build(Database.layer(corruptPath))).pipe(Effect.exit, Effect.runPromise))
				?.code,
		).toBe("database-corrupt");

		// 6. Extended SQLite corruption codes and nested reason objects in isDamagedSqliteError
		expect(Migrations.isDamagedSqliteError({ errcode: 267 })).toBe(true); // SQLITE_CORRUPT_VTAB
		expect(Migrations.isDamagedSqliteError({ errcode: 779 })).toBe(true); // SQLITE_CORRUPT_INDEX
		expect(Migrations.isDamagedSqliteError({ code: "SQLITE_CORRUPT_SEQUENCE" })).toBe(true);
		expect(Migrations.isDamagedSqliteError({ reason: { cause: { errcode: 26 } } })).toBe(true);
		expect(Migrations.isDamagedSqliteError({ errcode: 5, message: "database is locked" })).toBe(false);

		// 7. Directory path or unreadable DB must surface database-unavailable, NOT database-corrupt.
		const dirAsDb = path.join(dir, "a-directory");
		mkdirSync(dirAsDb);
		expect(
			extractFail(await Effect.scoped(Layer.build(Database.layer(dirAsDb))).pipe(Effect.exit, Effect.runPromise))
				?.code,
		).toBe("database-unavailable");

		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const unreadablePath = path.join(dir, "unreadable.db");
			await Effect.void.pipe(Effect.provide(Database.layer(unreadablePath)), Effect.runPromise);
			chmodSync(unreadablePath, 0o000);
			onTestFinished(() => chmodSync(unreadablePath, 0o600));
			expect(
				extractFail(
					await Effect.scoped(Layer.build(Database.layer(unreadablePath))).pipe(Effect.exit, Effect.runPromise),
				)?.code,
			).toBe("database-unavailable");
		}
	});

	it("checks disk space, tolerates unsupported statfs, and handles :memory: migrations with zero FS side effects", async () => {
		const dir = tempDir("space-memory");
		const dbPath = path.join(dir, "codework.db");
		const backupRoot = Backup.defaultBackupRoot(dbPath);
		writeFileSync(dbPath, "x".repeat(4096));

		// Insufficient free space -> DiskSpaceError
		const lowSpaceExit = await Backup.checkSpace(dbPath, backupRoot, {
			marginBytes: Number.MAX_SAFE_INTEGER,
		}).pipe(Effect.exit, Effect.runPromise);
		expect(extractFail(lowSpaceExit)?._tag).toBe("Database.DiskSpaceError");

		// Uses frsize over bsize when present
		const frsizeExit = await Backup.checkSpace(dbPath, backupRoot, {
			marginBytes: 0,
			readStatfs: async () => ({ bavail: 1, bsize: 1024 * 1024, frsize: 512 }),
		}).pipe(Effect.exit, Effect.runPromise);
		expect(extractFail(frsizeExit)?._tag).toBe("Database.DiskSpaceError");

		// Unsupported statfs (ENOSYS/EOPNOTSUPP/EPERM) does not brick boot
		for (const code of ["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"]) {
			const err = Object.assign(new Error(code), { code });
			await Effect.runPromise(
				Backup.checkSpace(dbPath, backupRoot, {
					readStatfs: async () => {
						throw err;
					},
				}),
			);
		}

		// :memory: multi-step and failing migrations leave zero FS side effects
		const beforeCwd = readdirSync(process.cwd()).toSorted();
		const memMigrations: MigrationRecord = {
			...Migrations.migrations,
			[`${next1}_mem_col`]: Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`ALTER TABLE project ADD COLUMN mem_col TEXT`;
			}),
		};
		await Effect.gen(function* () {
			const recorded = yield* Migrations.readRecorded();
			expect(recorded).toEqual([...currentRecorded, { id: next1, name: "mem_col" }]);
		}).pipe(Effect.provide(Database.layer(":memory:", { migrations: memMigrations })), Effect.runPromise);

		const memFailExit = await Effect.scoped(
			Layer.build(
				Database.layer(":memory:", {
					migrations: {
						...Migrations.migrations,
						[`${next1}_fail`]: Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient;
							yield* sql`SELECT * FROM missing_mem_table`;
						}),
					},
				}),
			),
		).pipe(Effect.exit, Effect.runPromise);
		expect(extractFail(memFailExit)?.code).toBe("migration-failed");
		expect(existsSync(path.join(process.cwd(), ":memory:.backups"))).toBe(false);
		expect(readdirSync(process.cwd()).toSorted()).toEqual(beforeCwd);
	});

	it("prunes old backups deterministically and cleanupStore scopes strictly to dbPath", async () => {
		const dir = tempDir("prune-cleanup");
		const dbPath = path.join(dir, "codework.db");
		const backupRoot = Backup.defaultBackupRoot(dbPath);
		const unrelatedBackups = path.join(dir, "backups");
		mkdirSync(backupRoot, { recursive: true });
		mkdirSync(path.join(unrelatedBackups, "keep-me"), { recursive: true });

		// Create 5 backups with identical mtimeMs to verify deterministic name-descending tie-breaking,
		// plus a non-backup subdir (without `database`) and a stray staging dot-dir.
		const sameTime = Date.now() / 1000;
		for (let i = 1; i <= 5; i++) {
			const b = path.join(backupRoot, `1-to-2-170000000000${i}`);
			mkdirSync(b, { recursive: true });
			writeFileSync(path.join(b, "database"), `snap-${i}`);
			utimesSync(b, sameTime, sameTime);
		}
		mkdirSync(path.join(backupRoot, "not-a-backup"), { recursive: true });
		mkdirSync(path.join(backupRoot, ".stray.tmp-123"), { recursive: true });

		await Effect.runPromise(Backup.pruneOld(backupRoot, 3));
		expect(readdirSync(backupRoot).toSorted()).toEqual([
			"1-to-2-1700000000003",
			"1-to-2-1700000000004",
			"1-to-2-1700000000005",
			"not-a-backup",
		]);

		// Create store files + sibling DB + unrelated backups/ dir + keep.json
		writeFileSync(dbPath, "db");
		writeFileSync(`${dbPath}-wal`, "wal");
		writeFileSync(`${dbPath}-shm`, "shm");
		writeFileSync(`${dbPath}-journal`, "journal");
		const otherDb = path.join(dir, "other.db");
		writeFileSync(otherDb, "other");
		const keepFile = path.join(dir, "keep.json");
		writeFileSync(keepFile, '{"keep":true}');

		const cleaned = await Effect.runPromise(Backup.cleanupStore(dbPath));
		expect(cleaned.removed).toHaveLength(5);
		expect(existsSync(dbPath)).toBe(false);
		expect(existsSync(`${dbPath}-wal`)).toBe(false);
		expect(existsSync(`${dbPath}-shm`)).toBe(false);
		expect(existsSync(`${dbPath}-journal`)).toBe(false);
		expect(existsSync(backupRoot)).toBe(false);
		expect(existsSync(unrelatedBackups)).toBe(true);
		expect(existsSync(otherDb)).toBe(true);
		expect(existsSync(keepFile)).toBe(true);

		// cleanupStore refuses directories and traversal segments
		const dirExit = await Backup.cleanupStore(dir).pipe(Effect.exit, Effect.runPromise);
		expect(Exit.isFailure(dirExit)).toBe(true);
		const dotDotExit = await Backup.cleanupStore(path.join(dir, "..")).pipe(Effect.exit, Effect.runPromise);
		expect(Exit.isFailure(dotDotExit)).toBe(true);
	});

	it("upgrades a 1_init database with existing rows to 2_document_thread_indexes", async () => {
		const dir = tempDir("v1-to-v2");
		const dbPath = path.join(dir, "codework.db");
		const v1Only: MigrationRecord = { "1_init": Migrations.migrations["1_init"]! };

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rev = (yield* sql<{ readonly rev: number }>`UPDATE store SET rev = rev + 1 RETURNING rev`)[0]!.rev;
			yield* sql`
				INSERT INTO project (id, name, status, created_at, updated_at, rev)
				VALUES ('prj_1', 'demo', 'active', 1000, 1000, ${rev})
			`;
			yield* sql`
				INSERT INTO space (id, project_id, location, kind, env, status, created_at, updated_at, rev)
				VALUES ('spc_1', 'prj_1', '/tmp/demo', 'primary', NULL, 'active', 1000, 1000, ${rev})
			`;
			yield* sql`
				INSERT INTO session (id, space_id, slug, directory, created_at, updated_at, rev)
				VALUES ('ses_1', 'spc_1', 'demo-1', '/tmp/demo', 1000, 1000, ${rev})
			`;
			yield* sql`
				INSERT INTO thread (id, session_id, origin_kind, created_seq, created_at, updated_at, rev)
				VALUES ('thr_1', 'ses_1', 'main', 1, 1000, 2000, ${rev})
			`;
			yield* sql`
				INSERT INTO document (id, session_id, thread_id, kind, created_seq, retired_seq)
				VALUES
					('doc_live', 'ses_1', 'thr_1', 'agent', 1, NULL),
					('doc_retired', 'ses_1', 'thr_1', 'agent', 1, 2),
					('doc_session', 'ses_1', NULL, 'note', 1, NULL)
			`;
		}).pipe(Effect.provide(Database.layer(dbPath, { migrations: v1Only })), Effect.runPromise);

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const recorded = yield* Migrations.readRecorded();
			expect(recorded).toEqual(currentRecorded);
			const indexes = yield* sql<{ readonly name: string }>`
				SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('document_thread_idx', 'thread_updated_idx')
				ORDER BY name
			`;
			expect(indexes.map((row) => row.name)).toEqual(["document_thread_idx", "thread_updated_idx"]);
			const liveDocs = yield* sql<{ readonly id: string }>`
				SELECT id FROM document WHERE thread_id = 'thr_1' AND kind = 'agent' AND retired_seq IS NULL
			`;
			expect(liveDocs).toEqual([{ id: "doc_live" }]);
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);
	});

	it("upgrades a 3_multimodal_usage database to 4_thread_stop_seq and backfills run_started_seq and stop_seq", async () => {
		const dir = tempDir("v3-to-v4");
		const dbPath = path.join(dir, "codework.db");
		const v3Only: MigrationRecord = {
			"1_init": Migrations.migrations["1_init"]!,
			"2_document_thread_indexes": Migrations.migrations["2_document_thread_indexes"]!,
			"3_multimodal_usage": Migrations.migrations["3_multimodal_usage"]!,
		};

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rev1 = (yield* sql<{ readonly rev: number }>`UPDATE store SET rev = rev + 1 RETURNING rev`)[0]!.rev;
			yield* sql`
				INSERT INTO project (id, name, status, created_at, updated_at, rev)
				VALUES ('prj_1', 'demo', 'active', 1000, 1000, ${rev1})
			`;
			yield* sql`
				INSERT INTO space (id, project_id, location, kind, env, status, created_at, updated_at, rev)
				VALUES ('spc_1', 'prj_1', '/tmp/demo', 'primary', NULL, 'active', 1000, 1000, ${rev1})
			`;
			yield* sql`
				INSERT INTO session (id, space_id, slug, directory, created_at, updated_at, rev)
				VALUES
					('ses_1', 'spc_1', 'demo-1', '/tmp/demo', 1000, 1000, ${rev1}),
					('ses_idle', 'spc_1', 'demo-2', '/tmp/demo', 1000, 1000, ${rev1})
			`;
			yield* sql`INSERT INTO sequence (aggregate_id, seq) VALUES ('ses_1', 4), ('ses_idle', 1)`;
			// Untouched idle thread stamped at rev1; active stopping thread stamped at rev2.
			yield* sql`
				INSERT INTO thread (id, session_id, origin_kind, created_seq, created_at, updated_at, rev)
				VALUES ('thr_idle', 'ses_idle', 'main', 1, 1000, 1000, ${rev1})
			`;
			const rev2 = (yield* sql<{ readonly rev: number }>`UPDATE store SET rev = rev + 1 RETURNING rev`)[0]!.rev;
			yield* sql`
				INSERT INTO thread (id, session_id, origin_kind, run_state, run_error, created_seq, created_at, updated_at, rev)
				VALUES ('thr_stopping', 'ses_1', 'main', 'running', '{"_tag":"interrupted","reason":"user"}', 1, 1000, 2000, ${rev2})
			`;
			yield* sql`
				INSERT INTO event (id, aggregate_id, seq, type, data)
				VALUES
					('evt_1', 'ses_1', 2, 'session.execution.started.1', '{"threadId":"thr_stopping"}'),
					('evt_2', 'ses_1', 4, 'session.execution.stopping.1', '{"threadId":"thr_stopping"}')
			`;
		}).pipe(Effect.provide(Database.layer(dbPath, { migrations: v3Only })), Effect.runPromise);

		await Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rows = yield* sql<{
				readonly id: string;
				readonly runStartedSeq: number;
				readonly stopSeq: number;
				readonly runError: string | null;
				readonly rev: number;
			}>`SELECT id, run_started_seq, stop_seq, run_error, rev FROM thread ORDER BY id`;
			expect(rows).toEqual([
				{ id: "thr_idle", runStartedSeq: 0, stopSeq: 0, runError: null, rev: 1 },
				{ id: "thr_stopping", runStartedSeq: 2, stopSeq: 4, runError: null, rev: 2 },
			]);
		}).pipe(Effect.provide(Database.layer(dbPath)), Effect.runPromise);
	});
});
