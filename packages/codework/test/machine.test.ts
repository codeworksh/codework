/* @effect-diagnostics nodeBuiltinImport:off -- the suite inspects home files and spawns the CLI in temporary homes. */
import { NodeServices } from "@effect/platform-node";
import { Clock, Effect, Option } from "effect";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vite-plus/test";
import * as MachineFile from "../src/machine/file.ts";
import { models, runCli, serveCli } from "./fixtures/cli.ts";

const home = (name: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `codework-machine-${name}-`)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const cliEnv = (dir: string): NodeJS.ProcessEnv => ({
	...process.env,
	HOME: dir,
	CODEWORK_MODELS_FILE: models,
});

it("recovers stale machine.json locks and resets a copied home's identity with one command", async () => {
	const now = await Effect.runPromise(Clock.currentTimeMillis);
	// 1. Stale lock left by a dead PID does not wedge the home.
	const deadPidHome = home("dead-pid");
	const deadLock = join(deadPidHome, "machine.json.lock");
	mkdirSync(deadLock, { recursive: true });
	writeFileSync(
		join(deadLock, "owner.json"),
		JSON.stringify({ pid: 999_999, createdAt: now, token: "dead-process-token" }),
	);
	const deadId = await Effect.runPromise(MachineFile.identity(deadPidHome).pipe(Effect.provide(NodeServices.layer)));
	expect(existsSync(deadLock)).toBe(false);

	// 2. Stale lock older than the bound is recovered even when its PID is alive.
	const expiredHome = home("expired-lock");
	const expiredLock = join(expiredHome, "machine.json.lock");
	mkdirSync(expiredLock, { recursive: true });
	writeFileSync(
		join(expiredLock, "owner.json"),
		JSON.stringify({ pid: process.pid, createdAt: now - 60_000, token: "old-lock-token" }),
	);
	const expiredId = await Effect.runPromise(
		MachineFile.identity(expiredHome).pipe(Effect.provide(NodeServices.layer)),
	);
	expect(existsSync(expiredLock)).toBe(false);

	// 3. Bare legacy lock directory with no owner.json is recovered once past the grace window.
	const bareHome = home("bare-lock");
	const bareLock = join(bareHome, "machine.json.lock");
	mkdirSync(bareLock, { recursive: true });
	const fiveSecondsAgo = (now - 5_000) / 1000;
	utimesSync(bareLock, fiveSecondsAgo, fiveSecondsAgo);
	const bareId = await Effect.runPromise(MachineFile.identity(bareHome).pipe(Effect.provide(NodeServices.layer)));
	expect(existsSync(bareLock)).toBe(false);

	// 4. Copied home takes a fresh identity with `codework machine reset`, clearing Relay and devices.json.
	const originalHome = home("original");
	const original = await Effect.runPromise(
		MachineFile.update(originalHome, {}, (machine) =>
			Effect.succeed({
				...machine,
				givenName: "Work Laptop",
				relay: { url: "https://relay.codework.sh" },
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
	writeFileSync(join(originalHome, "devices.json"), JSON.stringify([{ id: "dev_copied" }]));

	const copiedHome = home("copied");
	cpSync(originalHome, copiedHome, { recursive: true });

	// Without --force, refuses to overwrite an existing identity and leaves files intact.
	const withoutForce = await runCli(["--home", copiedHome, "machine", "reset"], {
		cwd: copiedHome,
		env: cliEnv(copiedHome),
	});
	const beforeForce = Option.getOrUndefined(
		await Effect.runPromise(MachineFile.read(copiedHome).pipe(Effect.provide(NodeServices.layer))),
	);
	const devicesBeforeForce = existsSync(join(copiedHome, "devices.json"));

	// With --force, replaces the identity and clears Relay + devices.json.
	const resetRun = await runCli(["--home", copiedHome, "machine", "reset", "--force"], {
		cwd: copiedHome,
		env: cliEnv(copiedHome),
	});
	const afterReset = Option.getOrUndefined(
		await Effect.runPromise(MachineFile.read(copiedHome).pipe(Effect.provide(NodeServices.layer))),
	);
	const originalAfter = Option.getOrUndefined(
		await Effect.runPromise(MachineFile.read(originalHome).pipe(Effect.provide(NodeServices.layer))),
	);

	// 5. Refuses to reset while a server is running on that home (even with --force).
	const served = await serveCli(["--home", copiedHome], { cwd: copiedHome, env: cliEnv(copiedHome) });
	const whileRunning = await runCli(["--home", copiedHome, "machine", "reset", "--force"], {
		cwd: copiedHome,
		env: cliEnv(copiedHome),
	});
	await served.stop();

	const artifact = {
		staleLockRecovery: {
			deadPidRecovered: deadId.keyId.length > 0 && !existsSync(deadLock),
			expiredBoundRecovered: expiredId.keyId.length > 0 && !existsSync(expiredLock),
			bareLockRecovered: bareId.keyId.length > 0 && !existsSync(bareLock),
		},
		refusedWithoutForce: {
			status: withoutForce.status,
			stderr: withoutForce.stderr.replaceAll(original.id, "<old-machine-id>").replaceAll(copiedHome, "<home>"),
			unchanged: beforeForce?.id === original.id && devicesBeforeForce,
		},
		copiedHomeReset: {
			status: resetRun.status,
			stdout: resetRun.stdout
				.replaceAll(original.id, "<old-machine-id>")
				.replaceAll(afterReset?.id ?? "", "<new-machine-id>"),
			idChanged: afterReset !== undefined && afterReset.id !== original.id,
			keyChanged: afterReset?.identity !== undefined && afterReset.identity.keyId !== original.identity.keyId,
			relayCleared: afterReset?.relay === undefined,
			givenNameCleared: afterReset?.givenName === undefined,
			devicesCleared: !existsSync(join(copiedHome, "devices.json")),
			originalUntouched:
				originalAfter?.id === original.id &&
				originalAfter?.relay?.url === "https://relay.codework.sh" &&
				existsSync(join(originalHome, "devices.json")),
		},
		refusedWhileRunning: {
			status: whileRunning.status,
			stderr: whileRunning.stderr.replaceAll(copiedHome, "<home>"),
		},
	};
	await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/machine.reset.json");
}, 60_000);
