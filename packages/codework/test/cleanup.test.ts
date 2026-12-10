/* @effect-diagnostics nodeBuiltinImport:off -- E2E CLI test creates throwaway homes and inspects SQLite store files. */
import { Database } from "@codeworksh/harness/effect";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { renderError } from "../src/cli/error.ts";
import { models, runCli, serveCli } from "./fixtures/cli.ts";

const tempHome = (name: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `codework-cleanup-${name}-`)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const cliEnv = (dir: string): NodeJS.ProcessEnv => ({
	...process.env,
	HOME: dir,
	CODEWORK_MODELS_FILE: models,
});

it("cleans only SQLite store files with --force, refuses without --force or while server is running, and recovers from a newer DB", async () => {
	const dir = tempHome("store");
	const env = cliEnv(dir);

	// 1. Clean home reports no store found (both JSON and human output).
	const empty = await runCli(["--home", dir, "cleanup", "store", "--json"], { cwd: dir, env });
	expect(empty.status).toBe(0);
	expect(JSON.parse(empty.stdout).removed).toEqual([]);
	const emptyHuman = await runCli(["--home", dir, "cleanup", "store"], { cwd: dir, env });
	expect(emptyHuman.status).toBe(0);
	expect(emptyHuman.stdout).toContain(`No SQLite store found at ${join(dir, "data", "codework.db")}`);

	// 2. Start a real server so it creates codework.db + machine.json, then write non-store home files.
	const running = await serveCli(["--home", dir], { cwd: dir, env });
	const authFile = join(dir, "aikit", "auth.json");
	const settingsFile = join(dir, "settings.jsonc");
	mkdirSync(join(dir, "aikit"), { recursive: true });
	writeFileSync(authFile, '{"keep":"auth"}');
	writeFileSync(settingsFile, "{}\n");

	// Refuses while server is running.
	const whileRunning = await runCli(["--home", dir, "cleanup", "store", "--force"], { cwd: dir, env });
	expect(whileRunning.status).toBe(1);
	expect(whileRunning.stderr).toContain("codework service stop");

	await running.stop();

	// 3. Put a newer migration in codework.db and verify `codework serve` reports a typed BootError with hint.
	const dbPath = join(dir, "data", "codework.db");
	const db = new DatabaseSync(dbPath);
	db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'future_schema')");
	db.close();
	const backupRoot = `${dbPath}.backups`;
	mkdirSync(join(backupRoot, "0-to-1-1700000000000"), { recursive: true });
	writeFileSync(join(backupRoot, "0-to-1-1700000000000", "database"), "snap");

	const bootFail = await runCli(["--home", dir, "serve", "--port", "0"], { cwd: dir, env });
	expect(bootFail.status).toBe(1);
	expect(bootFail.stderr).toContain("error[database-newer]");
	expect(bootFail.stderr).toContain("codework cleanup store");

	// 4. Without --force, refuses and keeps the store intact.
	const withoutForce = await runCli(["--home", dir, "cleanup", "store"], { cwd: dir, env });
	expect(withoutForce.status).toBe(1);
	expect(withoutForce.stderr).toContain("codework cleanup store --force");
	expect(existsSync(dbPath)).toBe(true);

	// 5. With --force, removes only the SQLite store + scoped backups and leaves auth, settings, and machine.json intact.
	const cleaned = await runCli(["--home", dir, "cleanup", "store", "--force", "--json"], { cwd: dir, env });
	expect(cleaned.status).toBe(0);
	const parsed = JSON.parse(cleaned.stdout) as { readonly dbPath: string; readonly removed: ReadonlyArray<string> };
	expect(parsed.dbPath).toBe(dbPath);
	expect(parsed.removed.length).toBeGreaterThanOrEqual(2);
	expect(existsSync(dbPath)).toBe(false);
	expect(existsSync(backupRoot)).toBe(false);
	expect(existsSync(authFile)).toBe(true);
	expect(existsSync(settingsFile)).toBe(true);
	expect(existsSync(join(dir, "machine.json"))).toBe(true);

	// 6. Server boots cleanly onto a fresh 1_init store after cleanup, and human cleanup output reports count.
	const recovered = await serveCli(["--home", dir], { cwd: dir, env });
	await recovered.stop();
	expect(existsSync(dbPath)).toBe(true);
	const cleanedHuman = await runCli(["--home", dir, "cleanup", "store", "--force"], { cwd: dir, env });
	expect(cleanedHuman.status).toBe(0);
	expect(cleanedHuman.stdout).toContain(`Removed SQLite store at ${dbPath}`);

	// 7. Refuses :memory: database.
	const memory = await runCli(["--home", dir, "--database", ":memory:", "cleanup", "store", "--force"], {
		cwd: dir,
		env,
	});
	expect(memory.status).toBe(1);

	const normalize = (value: string) => value.replaceAll(dir, "<home>");
	await expect(
		`${JSON.stringify(
			{
				empty: { status: empty.status, removed: JSON.parse(empty.stdout).removed },
				whileRunning: { status: whileRunning.status, stderr: normalize(whileRunning.stderr) },
				bootFail: { status: bootFail.status, stderr: normalize(bootFail.stderr) },
				withoutForce: { status: withoutForce.status, stderr: normalize(withoutForce.stderr) },
				cleaned: {
					status: cleaned.status,
					dbPath: normalize(parsed.dbPath),
					removed: parsed.removed.map(normalize).toSorted(),
					kept: {
						auth: existsSync(authFile),
						settings: existsSync(settingsFile),
						machine: existsSync(join(dir, "machine.json")),
					},
				},
				memory: { status: memory.status, stderr: memory.stderr },
			},
			null,
			"\t",
		)}\n`,
	).toMatchFileSnapshot("./__artifacts__/cleanup.store.json");
}, 60_000);

it("scopes custom --database / CODEWORK_DB, refuses traversal paths, and preserves BootError across service start and acp", async () => {
	const dir = tempHome("custom-and-surfaces");
	const env = cliEnv(dir);

	// 1. Custom absolute --database in a folder containing an unrelated `backups/` directory.
	const customFolder = join(dir, "shared");
	const unrelatedBackups = join(customFolder, "backups");
	mkdirSync(join(unrelatedBackups, "user-folder"), { recursive: true });
	writeFileSync(join(unrelatedBackups, "user-folder", "precious.txt"), "keep");
	const customDb = join(customFolder, "custom.db");

	const customServer = await serveCli(["--home", dir, "--database", customDb], { cwd: dir, env });
	await customServer.stop();
	expect(existsSync(customDb)).toBe(true);
	expect(existsSync(join(unrelatedBackups, "user-folder", "precious.txt"))).toBe(true);

	const customCleanup = await runCli(["--home", dir, "--database", customDb, "cleanup", "store", "--force"], {
		cwd: dir,
		env,
	});
	expect(customCleanup.status).toBe(0);
	expect(existsSync(customDb)).toBe(false);
	expect(existsSync(join(unrelatedBackups, "user-folder", "precious.txt"))).toBe(true);

	// 2. Relative --database and CODEWORK_DB env var.
	const relServer = await serveCli(["--home", dir, "--database", "alt.db"], { cwd: dir, env });
	await relServer.stop();
	expect(existsSync(join(dir, "data", "alt.db"))).toBe(true);
	const envCleanup = await runCli(["--home", dir, "cleanup", "store", "--force", "--json"], {
		cwd: dir,
		env: { ...env, CODEWORK_DB: "alt.db" },
	});
	expect(envCleanup.status).toBe(0);
	expect(existsSync(join(dir, "data", "alt.db"))).toBe(false);

	// 3. Refuses `--database ..` and directory paths without touching the home directory.
	const keepMarker = join(dir, "keep.txt");
	writeFileSync(keepMarker, "safe");
	const dotDot = await runCli(["--home", dir, "--database", "..", "cleanup", "store", "--force"], { cwd: dir, env });
	expect(dotDot.status).toBe(1);
	expect(dotDot.stderr).toContain("must point to a file, not a directory");
	expect(existsSync(keepMarker)).toBe(true);

	const dirTarget = await runCli(["--home", dir, "--database", customFolder, "cleanup", "store", "--force"], {
		cwd: dir,
		env,
	});
	expect(dirTarget.status).toBe(1);
	expect(dirTarget.stderr).toContain("is a directory");
	expect(existsSync(customFolder)).toBe(true);

	// 4. `codework service start` and `codework acp` preserve full multi-line BootError output.
	const defaultServer = await serveCli(["--home", dir], { cwd: dir, env });
	await defaultServer.stop();
	const defaultDb = join(dir, "data", "codework.db");
	const db = new DatabaseSync(defaultDb);
	db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'future_schema')");
	db.close();

	const serviceStart = await runCli(["--home", dir, "service", "start", "--port", "0"], { cwd: dir, env });
	expect(serviceStart.status).toBe(1);
	expect(serviceStart.stderr).toContain("error[database-newer]");
	expect(serviceStart.stderr).toContain(`database: ${defaultDb}`);
	expect(serviceStart.stderr).toContain("hint: update codework");

	const acpFail = await runCli(["--home", dir, "acp"], { cwd: dir, env });
	expect(acpFail.status).toBe(1);
	expect(acpFail.stderr).toContain("error[database-newer]");
	expect(acpFail.stderr).toContain(`database: ${defaultDb}`);

	// 5. renderError formats migration-failed (with backup), disk-space, and database-unavailable accurately.
	const migRendered = renderError(
		new Database.BootError({
			code: "migration-failed",
			message: "Database migration failed: boom",
			dbPath: "/tmp/test.db",
			backupPath: "/tmp/test.db.backups/1-to-2-1700000000000",
		}),
	);
	expect(migRendered).toContain("error[migration-failed]: Database migration failed: boom");
	expect(migRendered).toContain("backup: /tmp/test.db.backups/1-to-2-1700000000000");
	expect(migRendered).toContain("restored from the backup above");

	const spaceRendered = renderError(
		new Database.BootError({
			code: "disk-space",
			message: "Not enough free disk space",
			dbPath: "/tmp/test.db",
		}),
	);
	expect(spaceRendered).toContain("error[disk-space]: Not enough free disk space");
	expect(spaceRendered).toContain("hint: free up disk space and retry");

	const unavailableRendered = renderError(
		new Database.BootError({
			code: "database-unavailable",
			message: "Could not open database: database is locked",
			dbPath: "/tmp/test.db",
		}),
	);
	expect(unavailableRendered).toContain("error[database-unavailable]: Could not open database: database is locked");
	expect(unavailableRendered).not.toContain("cleanup store");
}, 60_000);
