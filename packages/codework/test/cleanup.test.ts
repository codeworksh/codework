/* @effect-diagnostics nodeBuiltinImport:off -- E2E CLI test creates throwaway homes and inspects SQLite store files. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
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

	// 1. Clean home reports no store found.
	const empty = await runCli(["--home", dir, "cleanup", "store", "--json"], { cwd: dir, env });
	expect(empty.status).toBe(0);
	expect(JSON.parse(empty.stdout).removed).toEqual([]);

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
	mkdirSync(join(dir, "data", "backups", "0-to-1"), { recursive: true });
	writeFileSync(join(dir, "data", "backups", "0-to-1", "database"), "snap");

	const bootFail = await runCli(["--home", dir, "serve", "--port", "0"], { cwd: dir, env });
	expect(bootFail.status).toBe(1);
	expect(bootFail.stderr).toContain("error[database-newer]");
	expect(bootFail.stderr).toContain("codework cleanup store --force");

	// 4. Without --force, refuses and keeps the store intact.
	const withoutForce = await runCli(["--home", dir, "cleanup", "store"], { cwd: dir, env });
	expect(withoutForce.status).toBe(1);
	expect(withoutForce.stderr).toContain("codework cleanup store --force");
	expect(existsSync(dbPath)).toBe(true);

	// 5. With --force, removes only the SQLite store + backups and leaves auth, settings, and machine.json intact.
	const cleaned = await runCli(["--home", dir, "cleanup", "store", "--force", "--json"], { cwd: dir, env });
	expect(cleaned.status).toBe(0);
	const parsed = JSON.parse(cleaned.stdout) as { readonly dbPath: string; readonly removed: ReadonlyArray<string> };
	expect(parsed.dbPath).toBe(dbPath);
	expect(parsed.removed.length).toBeGreaterThanOrEqual(2);
	expect(existsSync(dbPath)).toBe(false);
	expect(existsSync(join(dir, "data", "backups"))).toBe(false);
	expect(existsSync(authFile)).toBe(true);
	expect(existsSync(settingsFile)).toBe(true);
	expect(existsSync(join(dir, "machine.json"))).toBe(true);

	// 6. Server boots cleanly onto a fresh 1_init store after cleanup.
	const recovered = await serveCli(["--home", dir], { cwd: dir, env });
	await recovered.stop();
	expect(existsSync(dbPath)).toBe(true);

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
