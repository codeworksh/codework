/* @effect-diagnostics nodeBuiltinImport:off -- tests create throwaway directories for real zigpty shells. */
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Queue, Schema, Stream } from "effect";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { Harness, Sandbox, Session, TerminalManager } from "../src/effect.ts";
import { buildTerminalEnv, shellArgsFor } from "../src/sandbox/pty/host.ts";
import * as VercelDriver from "../src/sandboxes/vercel/index.ts";
import * as SandboxDriver from "@codeworksh/plugin/sandbox/driver";
import { SandboxIO } from "@codeworksh/plugin/sandbox/io";
import { ShellError } from "@codeworksh/plugin/sandbox/shell";
import { TerminalID, type TerminalEvent } from "@codeworksh/schema/terminal";

const enc = new TextEncoder();
const dec = new TextDecoder();

const waitForOutput = async (
	events: Array<TerminalEvent>,
	needle: string | RegExp,
	timeoutMs = 8000,
): Promise<string> => {
	const matches = (text: string) => (typeof needle === "string" ? text.includes(needle) : needle.test(text));
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const joined = events
			.filter(
				(e): e is Extract<TerminalEvent, { readonly _tag: "Snapshot" | "Output" }> =>
					e._tag === "Snapshot" || e._tag === "Output",
			)
			.map((e) => dec.decode(e.data))
			.join("");
		if (matches(joined)) return joined;
		await new Promise((r) => setTimeout(r, 30));
	}
	const joined = events
		.filter(
			(e): e is Extract<TerminalEvent, { readonly _tag: "Snapshot" | "Output" }> =>
				e._tag === "Snapshot" || e._tag === "Output",
		)
		.map((e) => dec.decode(e.data))
		.join("");
	throw new Error(`Timed out waiting for ${String(needle)}; got:\n${joined}`);
};

describe("TerminalManager + zigpty + capabilities E2E", () => {
	let root = "";
	let runtime: ManagedRuntime.ManagedRuntime<Layer.Success<ReturnType<typeof Harness.layer>>, unknown>;
	let localSpaceId = "";
	let memSpaceId = "";
	let sqldbSpaceId = "";

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "cw-term-e2e-")));
		const home = join(root, "home");
		const layer = Harness.layer({
			database: ":memory:",
			home,
			hostCwd: root,
			plugins: [],
			sandboxes: [VercelDriver.make()],
		});
		runtime = ManagedRuntime.make(layer);

		const localSession = await runtime.runPromise(
			Session.create({ directory: root, hostDir: root }).pipe(Effect.flatMap((h) => h.info)),
		);
		localSpaceId = localSession.spaceId;

		const memSb = await runtime.runPromise(Sandbox.create({ driver: "memory", config: {} }));
		const memSession = await runtime.runPromise(
			Session.create({ sandbox: memSb, directory: "/" }).pipe(Effect.flatMap((h) => h.info)),
		);
		memSpaceId = memSession.spaceId;

		const sqldbSb = await runtime.runPromise(Sandbox.create({ driver: "sqldb", config: {} }));
		const sqldbSession = await runtime.runPromise(
			Session.create({ sandbox: sqldbSb, directory: "/" }).pipe(Effect.flatMap((h) => h.info)),
		);
		sqldbSpaceId = sqldbSession.spaceId;
	}, 30_000);

	afterAll(async () => {
		await runtime?.dispose();
		if (root) rmSync(root, { recursive: true, force: true });
	}, 30_000);

	it("reports accurate PTY capabilities and refuses unsupported sandboxes (memory, sqldb, vercel)", async () => {
		const hostSupported = await runtime.runPromise(Sandbox.supportsPty());
		expect(hostSupported).toBe(true);

		const drivers = await runtime.runPromise(Sandbox.drivers());
		expect(drivers.find((d) => d.name === "memory")?.capabilities.pty).toBe(false);
		expect(drivers.find((d) => d.name === "sqldb")?.capabilities.pty).toBe(false);
		expect(drivers.find((d) => d.name === "vercel")?.capabilities.pty).toBe(false);

		for (const spaceId of [memSpaceId, sqldbSpaceId]) {
			const openRes = await runtime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					tm.open({ spaceId, cols: 80, rows: 24 }).pipe(
						Effect.map(() => ({ ok: true as const })),
						Effect.catchTag("TerminalError", (e) => Effect.succeed({ ok: false as const, reason: e.reason })),
					),
				),
			);
			expect(openRes).toEqual({ ok: false, reason: "unsupported" });
		}
	});

	it("runs full local zigpty lifecycle: open, attach, write, resize, 2nd viewer snapshot, clear, restart, close", async () => {
		const info = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.open({ spaceId: localSpaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
			),
		);
		expect(info.status).toBe("running");
		expect(info.cols).toBe(80);
		expect(info.rows).toBe(24);

		const events1: Array<TerminalEvent> = [];
		const sub1 = runtime.runFork(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Stream.runForEach(tm.attach({ terminalId: info.id }), (ev) =>
					Effect.sync(() => {
						events1.push(ev);
					}),
				),
			),
		);

		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: info.id, data: enc.encode("echo ZIGPTY_E2E_MARKER_1\n") }),
			),
		);
		await waitForOutput(events1, "ZIGPTY_E2E_MARKER_1");

		// Resize -> verify SIGWINCH reaches child PTY (`stty size`)
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.resize({ terminalId: info.id, cols: 105, rows: 31 })),
		);
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: info.id, data: enc.encode("stty size\n") }),
			),
		);
		await waitForOutput(events1, "31 105");

		// 2nd viewer attaches late -> receives authoritative VT snapshot containing prior output!
		const snap2 = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => Stream.runHead(tm.attach({ terminalId: info.id }))),
		);
		expect(snap2._tag).toBe("Some");
		if (snap2._tag === "Some") {
			expect(snap2.value._tag).toBe("Snapshot");
			if (snap2.value._tag === "Snapshot") {
				expect(dec.decode(snap2.value.data)).toContain("ZIGPTY_E2E_MARKER_1");
			}
		}

		// Clear bumps clearEpoch and emits Cleared
		await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.clear(info.id)));
		await new Promise((r) => setTimeout(r, 40));
		expect(events1.some((e) => e._tag === "Cleared" && e.epoch === 1)).toBe(true);

		// Restart spawns fresh shell in same slot
		const restarted = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.restart({ terminalId: info.id })),
		);
		expect(restarted.id).toBe(info.id);
		expect(restarted.clearEpoch).toBeGreaterThanOrEqual(2);

		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: info.id, data: enc.encode("echo AFTER_RESTART_OK\n") }),
			),
		);
		await waitForOutput(events1, "AFTER_RESTART_OK");

		// Close kills PTY and removes from list
		const closed = await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.close(info.id)));
		expect(closed).toBe(true);
		const remaining = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.list(localSpaceId)),
		);
		expect(remaining).toEqual([]);

		await runtime.runPromise(Fiber.interrupt(sub1)).catch(() => undefined);
	}, 20_000);

	it("sanitizes host launcher/AppImage env, sets UTF-8 locale fallback, and computes login shell args", () => {
		const env = buildTerminalEnv(
			{
				PATH: "/tmp/.mount_CW/usr/bin:/tmp/.mount_CW:/usr/local/bin:/usr/bin",
				LD_LIBRARY_PATH: "/tmp/.mount_CW/usr/lib:/usr/lib",
				APPIMAGE: "/opt/CodeWork.AppImage",
				APPDIR: "/tmp/.mount_CW",
				ARGV0: "/opt/CodeWork.AppImage",
				OWD: "/home/user",
				PORT: "5173",
				VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
				CODEWORK_HOME_DIR: "/tmp/scratch-home",
				ELECTRON_RUN_AS_NODE: "1",
				TMUX: "/tmp/tmux-1000/default,1,0",
				TMUX_PANE: "%2",
				ZELLIJ_SESSION_NAME: "dev",
				TERM_PROGRAM: "Apple_Terminal",
				TERM_PROGRAM_VERSION: "453",
				USER_KEEP: "keep-me",
			},
			{ TMUX_PANE: "%override" },
			"darwin",
		);
		expect(env.PORT).toBeUndefined();
		expect(env.VITE_DEV_SERVER_URL).toBeUndefined();
		expect(env.CODEWORK_HOME_DIR).toBeUndefined();
		expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
		expect(env.TMUX).toBeUndefined();
		expect(env.ZELLIJ_SESSION_NAME).toBeUndefined();
		expect(env.APPIMAGE).toBeUndefined();
		expect(env.APPDIR).toBeUndefined();
		expect(env.PATH).toBe("/usr/local/bin:/usr/bin");
		expect(env.LD_LIBRARY_PATH).toBe("/usr/lib");
		expect(env.TERM_PROGRAM).toBe("CodeWork");
		expect(env.TERM_PROGRAM_VERSION).toBeUndefined();
		expect(env.LC_CTYPE).toBe("en_US.UTF-8");
		expect(env.fish_features).toBe("no-query-term");
		expect(env.USER_KEEP).toBe("keep-me");
		expect(env.TMUX_PANE).toBe("%override");

		const linuxEnv = buildTerminalEnv({ PATH: "/usr/bin" }, undefined, "linux");
		expect(linuxEnv.LANG).toBe("C.UTF-8");

		expect(shellArgsFor("/bin/zsh", "darwin")).toEqual(["-l", "-o", "nopromptsp"]);
		expect(shellArgsFor("/usr/bin/zsh", "linux")).toEqual(["-o", "nopromptsp"]);
		expect(shellArgsFor("/bin/bash", "darwin")).toEqual(["-l"]);
		expect(shellArgsFor("powershell.exe", "win32")).toEqual([]);
	});

	it("handles missing targets, bad cwd, exited terminals, stubborn SIGHUP/SIGTERM processes, clear-during-flood, and stopSpace", async () => {
		// 1. Missing terminal IDs return typed not_found errors across all operations.
		const missingId = TerminalID.make("term_missing_00000000000000000000");
		const missingReasons = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Effect.all([
					tm.write({ terminalId: missingId, data: enc.encode("hi") }).pipe(
						Effect.flip,
						Effect.map((e) => e.reason),
					),
					tm.resize({ terminalId: missingId, cols: 80, rows: 24 }).pipe(
						Effect.flip,
						Effect.map((e) => e.reason),
					),
					tm.clear(missingId).pipe(
						Effect.flip,
						Effect.map((e) => e.reason),
					),
					tm.restart({ terminalId: missingId }).pipe(
						Effect.flip,
						Effect.map((e) => e.reason),
					),
					Stream.runHead(tm.attach({ terminalId: missingId })).pipe(
						Effect.flip,
						Effect.map((e) => e.reason),
					),
					tm.close(missingId),
				]),
			),
		);
		expect(missingReasons).toEqual(["not_found", "not_found", "not_found", "not_found", "not_found", false]);

		// 2. Non-existent cwd fails cleanly with typed error and leaves zero ghost slots.
		const badCwd = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm
					.open({
						spaceId: localSpaceId,
						cwd: join(root, "does-not-exist-dir"),
						cols: 80,
						rows: 24,
						shell: "/bin/sh",
					})
					.pipe(Effect.exit),
			),
		);
		expect(Exit.isFailure(badCwd)).toBe(true);
		if (Exit.isFailure(badCwd)) {
			expect(Cause.squash(badCwd.cause)).toMatchObject({ _tag: "TerminalError", reason: "failed" });
		}
		expect(await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.list(localSpaceId)))).toEqual(
			[],
		);

		// 3. Exited terminal: late attach delivers Snapshot + Exited without respawning; write fails cleanly.
		const exiting = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.open({ spaceId: localSpaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
			),
		);
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: exiting.id, data: enc.encode("echo EXIT_MARKER_42; exit 7\n") }),
			),
		);
		const exitDeadline = Date.now() + 5000;
		let exitedInfo = exiting;
		while (Date.now() < exitDeadline) {
			const listed = await runtime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.list(localSpaceId)),
			);
			const found = listed.find((t) => t.id === exiting.id);
			if (found?.status === "exited") {
				exitedInfo = found;
				break;
			}
			await new Promise((r) => setTimeout(r, 30));
		}
		expect(exitedInfo.status).toBe("exited");
		expect(exitedInfo.exitCode).toBe(7);

		const exitedEvents: Array<TerminalEvent> = [];
		const exitedAttach = runtime.runFork(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Stream.runForEach(tm.attach({ terminalId: exiting.id }), (ev) =>
					Effect.sync(() => {
						exitedEvents.push(ev);
					}),
				),
			),
		);
		const lateDeadline = Date.now() + 3000;
		while (Date.now() < lateDeadline && !exitedEvents.some((e) => e._tag === "Exited")) {
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(exitedEvents[0]?._tag).toBe("Snapshot");
		expect(exitedEvents.some((e) => e._tag === "Exited" && e.exitCode === 7)).toBe(true);
		const writeExited = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: exiting.id, data: enc.encode("nope\n") }).pipe(
					Effect.flip,
					Effect.map((e) => e.reason),
				),
			),
		);
		expect(writeExited).toBe("unavailable");
		await runtime.runPromise(Fiber.interrupt(exitedAttach)).catch(() => undefined);
		await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.close(exiting.id)));

		// 4. Stubborn process trapping SIGHUP and SIGTERM is escalated to SIGKILL on close.
		if (process.platform !== "win32") {
			const stubborn = await runtime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					tm.open({ spaceId: localSpaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
				),
			);
			const stubEvents: Array<TerminalEvent> = [];
			const stubSub = runtime.runFork(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					Stream.runForEach(tm.attach({ terminalId: stubborn.id }), (ev) =>
						Effect.sync(() => {
							stubEvents.push(ev);
						}),
					),
				),
			);
			await runtime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					tm.write({
						terminalId: stubborn.id,
						data: enc.encode("trap '' HUP TERM; echo STUBBORN_PID=$$; sleep 30\n"),
					}),
				),
			);
			const out = await waitForOutput(stubEvents, /STUBBORN_PID=\d+/);
			const pidMatch = /STUBBORN_PID=(\d+)/.exec(out);
			expect(pidMatch).not.toBeNull();
			const childPid = Number(pidMatch![1]);

			const closedStubborn = await runtime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.close(stubborn.id)),
			);
			expect(closedStubborn).toBe(true);
			await runtime.runPromise(Fiber.interrupt(stubSub)).catch(() => undefined);

			// Poll briefly for OS process table to reap the SIGKILLed shell.
			const reapDeadline = Date.now() + 2000;
			let alive = true;
			while (Date.now() < reapDeadline) {
				try {
					process.kill(childPid, 0);
					await new Promise((r) => setTimeout(r, 40));
				} catch {
					alive = false;
					break;
				}
			}
			expect(alive).toBe(false);
		}

		// 5. Clear during flood + stale-epoch resync + stopSpace tears down multiple sibling terminals.
		const t1 = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.open({ spaceId: localSpaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
			),
		);
		const t2 = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.open({ spaceId: localSpaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
			),
		);
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({
					terminalId: t1.id,
					data: enc.encode("i=0; while [ $i -lt 50 ]; do echo PRE_CLEAR_$i; i=$((i+1)); done\n"),
				}),
			),
		);
		await new Promise((r) => setTimeout(r, 150));
		await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.clear(t1.id)));
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: t1.id, data: enc.encode("echo POST_CLEAR_ONLY\n") }),
			),
		);

		// Reattach with stale epoch 0 after clear bumped epoch to 1 -> must receive fresh Snapshot.
		const resyncHead = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Stream.runHead(tm.attach({ terminalId: t1.id, afterEpoch: 0, afterSeq: 0 })),
			),
		);
		expect(resyncHead._tag).toBe("Some");
		if (resyncHead._tag === "Some") {
			expect(resyncHead.value._tag).toBe("Snapshot");
			if (resyncHead.value._tag === "Snapshot") {
				expect(resyncHead.value.epoch).toBe(1);
			}
		}

		// stopSpace tears down both sibling terminals cleanly.
		expect(
			(await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.list(localSpaceId)))).length,
		).toBe(2);
		await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.stopSpace(localSpaceId)));
		expect(await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.list(localSpaceId)))).toEqual(
			[],
		);
		expect(t2.id).not.toBe(t1.id);
	}, 25_000);

	it("arbitrates multi-viewer minimum PTY size (restoring on detach) and reports active foreground processes", async () => {
		const info = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.open({ spaceId: localSpaceId, cols: 120, rows: 35, shell: "/bin/sh" }),
			),
		);

		const wideEvents: Array<TerminalEvent> = [];
		const wideSub = runtime.runFork(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Stream.runForEach(tm.attach({ terminalId: info.id, viewerId: "wide", cols: 120, rows: 35 }), (ev) =>
					Effect.sync(() => {
						wideEvents.push(ev);
					}),
				),
			),
		);
		await new Promise((r) => setTimeout(r, 80));

		// Narrow viewer attaches -> shared PTY shrinks to min(120, 60) x min(35, 20) = 60x20.
		const narrowSub = runtime.runFork(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Stream.runDrain(tm.attach({ terminalId: info.id, viewerId: "narrow", cols: 60, rows: 20 })),
			),
		);
		const shrinkDeadline = Date.now() + 3000;
		while (
			Date.now() < shrinkDeadline &&
			!wideEvents.some((e) => e._tag === "Resized" && e.cols === 60 && e.rows === 20)
		) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(wideEvents.some((e) => e._tag === "Resized" && e.cols === 60 && e.rows === 20)).toBe(true);

		// Narrow viewer detaches -> shared PTY automatically restores to wide viewer's 120x35!
		await runtime.runPromise(Fiber.interrupt(narrowSub)).catch(() => undefined);
		const restoreDeadline = Date.now() + 3000;
		while (
			Date.now() < restoreDeadline &&
			!wideEvents.some((e) => e._tag === "Resized" && e.cols === 120 && e.rows === 35)
		) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(wideEvents.some((e) => e._tag === "Resized" && e.cols === 120 && e.rows === 35)).toBe(true);

		// Foreground subprocess probe detects active non-shell command (`sleep`) and broadcasts Meta { busy: true }.
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: info.id, data: enc.encode("sleep 3\n") }),
			),
		);
		const busyDeadline = Date.now() + 4000;
		while (Date.now() < busyDeadline && !wideEvents.some((e) => e._tag === "Meta" && e.busy === true)) {
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(wideEvents.some((e) => e._tag === "Meta" && e.busy === true)).toBe(true);

		await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.close(info.id)));
		await runtime.runPromise(Fiber.interrupt(wideSub)).catch(() => undefined);
	}, 20_000);

	it("hardens viewer sizing, DSR bursts, output flood, exited cleanup, atomic attach/restart, and bounded scope close", async () => {
		// Part 1: Real local zigpty hardening (ghost resize, DSR burst, backpressure flood, natural exit + restart).
		const info = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.open({ spaceId: localSpaceId, cols: 100, rows: 30, shell: "/bin/sh" }),
			),
		);

		const wideEvents: Array<TerminalEvent> = [];
		const wideSub = runtime.runFork(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				Stream.runForEach(tm.attach({ terminalId: info.id, viewerId: "v-wide", cols: 100, rows: 30 }), (ev) =>
					Effect.sync(() => {
						wideEvents.push(ev);
					}),
				),
			),
		);
		await new Promise((r) => setTimeout(r, 80));

		// 1. Late resize RPC from an already-detached (or never-attached) viewer must not pin terminal size.
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.resize({ terminalId: info.id, viewerId: "v-ghost", cols: 40, rows: 12 }),
			),
		);
		const listedAfterGhost = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.list(localSpaceId)),
		);
		const ghostSlot = listedAfterGhost.find((t) => t.id === info.id);

		// 2. Output flood through HostPty backpressure completes cleanly with monotonic (epoch, seq).
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({
					terminalId: info.id,
					data: enc.encode("yes FLOOD_LINE_0123456789 | head -n 40000 && echo FLOOD_DONE_OK\n"),
				}),
			),
		);
		await waitForOutput(wideEvents, "FLOOD_DONE_OK", 15_000);
		let monotonic = true;
		let prevEpoch = -1;
		let prevSeq = -1;
		for (const ev of wideEvents) {
			if (ev._tag === "Snapshot" || ev._tag === "Output") {
				if (ev.epoch < prevEpoch || (ev.epoch === prevEpoch && ev.seq <= prevSeq)) {
					monotonic = false;
				}
				prevEpoch = ev.epoch;
				prevSeq = ev.seq;
			}
		}

		// 3. Burst of 100 DSR queries (\x1b[6n]) is coalesced/capped without flooding or wedging the shell.
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({
					terminalId: info.id,
					data: enc.encode("i=0; while [ $i -lt 100 ]; do printf '\\033[6n'; i=$((i+1)); done; echo DSR_OK\n"),
				}),
			),
		);
		const dsrRead = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.read({ terminalId: info.id, waitMs: 4000, idleMs: 200 })),
		);
		// Clear the capped DSR reply bytes from the shell's line buffer before issuing the exit command.
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.write({ terminalId: info.id, data: enc.encode("\x03\n") })),
		);

		// 4. Natural process exit closes ptyScope while read() + restart() continue working cleanly.
		await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) =>
				tm.write({ terminalId: info.id, data: enc.encode("echo BYE_EXIT && exit 3\n") }),
			),
		);
		const exitDeadline = Date.now() + 8_000;
		while (Date.now() < exitDeadline && !wideEvents.some((e) => e._tag === "Exited")) {
			await new Promise((r) => setTimeout(r, 30));
		}
		const exitedRead = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.read({ terminalId: info.id })),
		);
		const restarted = await runtime.runPromise(
			Effect.flatMap(TerminalManager.Service, (tm) => tm.restart({ terminalId: info.id })),
		);

		await runtime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.close(info.id)));
		await runtime.runPromise(Fiber.interrupt(wideSub)).catch(() => undefined);

		// Part 2: Deterministic remote PTY stub for concurrent resize, interrupt, dead transport, and hung finalizer.
		const EmptyConfig = Schema.Struct({});
		const RuntimeCfg = SandboxDriver.RuntimeConfigBase;
		let ptyScopeClosed = 0;
		let hangNextClose = false;
		let resizeGate:
			| { started: Deferred.Deferred<void>; release: Deferred.Deferred<void>; failDead: boolean }
			| undefined;
		let closeGate: { started: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;
		let currentQueue: Queue.Queue<Uint8Array, Cause.Done> | undefined;
		let currentExit: Deferred.Deferred<{ readonly exitCode: number }> | undefined;

		const mockDriver = SandboxDriver.driver({
			name: SandboxDriver.Name.make("mock-pty"),
			kind: "remote",
			capabilities: {
				inspect: true,
				reattach: false,
				wake: true,
				stop: true,
				destroy: true,
				cancels: false,
				pty: true,
			},
			createConfigCodec: EmptyConfig,
			runtimeConfigCodec: RuntimeCfg,
			create: () =>
				Effect.succeed({
					providerResourceId: "mock-1",
					runtimeConfig: { defaultCwd: SandboxDriver.AbsolutePath.make("/work") },
				}),
			inspect: () => Effect.succeed({ status: "online" as const }),
			wake: () => Effect.succeed({ status: "online" as const }),
			stop: () => Effect.succeed({ status: "offline" as const }),
			destroy: () => Effect.void,
			attach: () =>
				Layer.mergeAll(
					Layer.succeed(SandboxIO.FileSystem, {
						exists: (p: string) => Effect.succeed(p === "/work" || p === "/"),
						stat: () =>
							Effect.succeed({
								type: "Directory",
								isFile: false,
								isDirectory: true,
								isSymbolicLink: false,
								size: 0,
							}),
						readFile: () => Effect.fail(new Error("ENOENT")),
						readFileBuffer: () => Effect.fail(new Error("ENOENT")),
						readdir: () => Effect.succeed([]),
						realpath: (p: string) => Effect.succeed(p),
					} as unknown as (typeof SandboxIO.FileSystem)["Service"]),
					Layer.succeed(SandboxIO.Shell, {
						exec: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
						execArgv: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
						stream: () => Stream.empty,
						pty: {
							open: () =>
								Effect.acquireRelease(
									Effect.gen(function* () {
										const q = yield* Queue.bounded<Uint8Array, Cause.Done>(64);
										const ex = yield* Deferred.make<{ readonly exitCode: number }>();
										currentQueue = q;
										currentExit = ex;
										return { q, ex };
									}),
									({ q, ex }) =>
										Effect.gen(function* () {
											if (hangNextClose) {
												hangNextClose = false;
												return yield* Effect.never;
											}
											if (closeGate !== undefined) {
												const g = closeGate;
												closeGate = undefined;
												Deferred.doneUnsafe(g.started, Effect.void);
												yield* Deferred.await(g.release);
											}
											ptyScopeClosed += 1;
											Deferred.doneUnsafe(ex, Effect.succeed({ exitCode: 129 }));
											yield* Queue.end(q);
										}),
								).pipe(
									Effect.map(({ q, ex }) => ({
										output: Stream.fromQueue(q),
										exit: Deferred.await(ex),
										write: () => Effect.void,
										resize: () =>
											Effect.gen(function* () {
												if (resizeGate !== undefined) {
													const g = resizeGate;
													resizeGate = undefined;
													Deferred.doneUnsafe(g.started, Effect.void);
													yield* Deferred.await(g.release);
													if (g.failDead) {
														return yield* new ShellError({
															command: "mock.pty.resize",
															cause: new Error("502 Bad Gateway: sandbox stopped"),
														});
													}
												}
											}),
										kill: () => Effect.void,
									})),
								),
						},
					} as unknown as (typeof SandboxIO.Shell)["Service"]),
				),
		});

		const mockRoot = realpathSync(mkdtempSync(join(tmpdir(), "cw-term-mock-")));
		const mockRuntime = ManagedRuntime.make(
			Harness.layer({
				database: ":memory:",
				home: join(mockRoot, "home"),
				hostCwd: mockRoot,
				plugins: [],
				sandboxes: [mockDriver],
			}),
		);
		let snapshotFirstDuringResize = false;
		let wideRestoredOnNarrowInterrupt = false;
		let naturalExitClosedPtyScope = false;
		let restartRecoveredAfterInterrupt = false;
		let deadResizeDetached = false;
		let hungFinalizerBounded = false;
		try {
			const sb = await mockRuntime.runPromise(Sandbox.create({ driver: "mock-pty", config: {} }));
			const sess = await mockRuntime.runPromise(
				Session.create({ sandbox: sb, directory: "/work" }).pipe(Effect.flatMap((h) => h.info)),
			);
			const spaceId = sess.spaceId;
			await mockRuntime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.wake(spaceId)));

			// 5. Live output arriving during handle.resize delivers initial Snapshot first.
			const tOrder = await mockRuntime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.open({ spaceId, cols: 100, rows: 30 })),
			);
			resizeGate = {
				started: Deferred.makeUnsafe<void>(),
				release: Deferred.makeUnsafe<void>(),
				failDead: false,
			};
			const gateOrder = resizeGate;
			const orderEvents: Array<TerminalEvent> = [];
			const orderSub = mockRuntime.runFork(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					Stream.runForEach(tm.attach({ terminalId: tOrder.id, viewerId: "v-wide", cols: 90, rows: 28 }), (ev) =>
						Effect.sync(() => {
							orderEvents.push(ev);
						}),
					),
				),
			);
			await mockRuntime.runPromise(Deferred.await(gateOrder.started));
			Queue.offerUnsafe(currentQueue!, enc.encode("DURING_RESIZE\n"));
			await new Promise((r) => setTimeout(r, 30));
			Deferred.doneUnsafe(gateOrder.release, Effect.void);
			await waitForOutput(orderEvents, "DURING_RESIZE");
			snapshotFirstDuringResize = orderEvents[0]?._tag === "Snapshot";

			// 6. Interrupting a narrow viewer mid-resize restores the surviving wide viewer's dimensions (90x28).
			resizeGate = {
				started: Deferred.makeUnsafe<void>(),
				release: Deferred.makeUnsafe<void>(),
				failDead: false,
			};
			const narrowGate = resizeGate;
			const narrowAttach = mockRuntime.runFork(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					Stream.runDrain(tm.attach({ terminalId: tOrder.id, viewerId: "v-narrow", cols: 50, rows: 16 })),
				),
			);
			await mockRuntime.runPromise(Deferred.await(narrowGate.started));
			await mockRuntime.runPromise(Fiber.interrupt(narrowAttach)).catch(() => undefined);
			const afterNarrowInterrupt = (
				await mockRuntime.runPromise(Effect.flatMap(TerminalManager.Service, (tm) => tm.list(spaceId)))
			).find((t) => t.id === tOrder.id);
			wideRestoredOnNarrowInterrupt = afterNarrowInterrupt?.cols === 90 && afterNarrowInterrupt?.rows === 28;
			await mockRuntime.runPromise(Fiber.interrupt(orderSub)).catch(() => undefined);

			// 7. Natural exit immediately closes ptyScope while exited tab stays open.
			const closedBeforeExit = ptyScopeClosed;
			Queue.offerUnsafe(currentQueue!, enc.encode("NATURAL_EXIT\n"));
			Queue.endUnsafe(currentQueue!);
			Deferred.doneUnsafe(currentExit!, Effect.succeed({ exitCode: 0 }));
			const exitWaitDeadline = Date.now() + 3000;
			while (Date.now() < exitWaitDeadline && ptyScopeClosed === closedBeforeExit) {
				await new Promise((r) => setTimeout(r, 20));
			}
			naturalExitClosedPtyScope = ptyScopeClosed === closedBeforeExit + 1;

			// 8. Interrupting restart during prevPtyScope close must not wedge slot in "restarting".
			const restartedOk = await mockRuntime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.restart({ terminalId: tOrder.id })),
			);
			expect(restartedOk.status).toBe("running");
			closeGate = {
				started: Deferred.makeUnsafe<void>(),
				release: Deferred.makeUnsafe<void>(),
			};
			const cGate = closeGate;
			const interruptedRestart = mockRuntime.runFork(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.restart({ terminalId: tOrder.id })),
			);
			await mockRuntime.runPromise(Deferred.await(cGate.started));
			const interruptFiber = mockRuntime.runFork(Fiber.interrupt(interruptedRestart));
			await new Promise((r) => setTimeout(r, 20));
			Deferred.doneUnsafe(cGate.release, Effect.void);
			await mockRuntime.runPromise(Fiber.join(interruptFiber)).catch(() => undefined);
			const recoveredRestart = await mockRuntime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.restart({ terminalId: tOrder.id })),
			);
			restartRecoveredAfterInterrupt = recoveredRestart.status === "running";

			// 9. Hung PTY finalizer does not wedge TerminalManager.close (closeScopeBounded returns after ~3s).
			const tHung = await mockRuntime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.open({ spaceId, cols: 80, rows: 24 })),
			);
			hangNextClose = true;
			const closeStart = Date.now();
			const closedHung = await mockRuntime.runPromise(
				Effect.flatMap(TerminalManager.Service, (tm) => tm.close(tHung.id)),
			);
			const closeElapsed = Date.now() - closeStart;
			hungFinalizerBounded = closedHung === true && closeElapsed < 5500;

			// 10. Dead-transport handle.resize during attach fails cleanly with TerminalError("detached").
			resizeGate = {
				started: Deferred.makeUnsafe<void>(),
				release: Deferred.makeUnsafe<void>(),
				failDead: true,
			};
			const deadGate = resizeGate;
			const deadAttachFiber = mockRuntime.runFork(
				Effect.flatMap(TerminalManager.Service, (tm) =>
					Stream.runDrain(tm.attach({ terminalId: tOrder.id, viewerId: "v-dead", cols: 60, rows: 18 })),
				),
			);
			await mockRuntime.runPromise(Deferred.await(deadGate.started));
			Deferred.doneUnsafe(deadGate.release, Effect.void);
			const deadExit = await mockRuntime.runPromise(Fiber.await(deadAttachFiber));
			if (Exit.isFailure(deadExit)) {
				const err = Cause.squash(deadExit.cause) as { _tag?: string; reason?: string };
				deadResizeDetached = err._tag === "TerminalError" && err.reason === "detached";
			}
		} finally {
			await mockRuntime.dispose();
			rmSync(mockRoot, { recursive: true, force: true });
		}

		const artifact = {
			ghostResizeIgnored: ghostSlot?.cols === 100 && ghostSlot?.rows === 30,
			dsrBurstOk: dsrRead.text.includes("DSR_OK"),
			floodMonotonic: monotonic,
			exitedStatus: exitedRead.status,
			exitedCode: exitedRead.exitCode,
			exitedTextHasBye: exitedRead.text.includes("BYE_EXIT"),
			restartedRunning: restarted.status === "running",
			restartedEpochAdvanced: restarted.clearEpoch > info.clearEpoch,
			snapshotFirstDuringResize,
			wideRestoredOnNarrowInterrupt,
			naturalExitClosedPtyScope,
			restartRecoveredAfterInterrupt,
			hungFinalizerBounded,
			deadResizeDetached,
		};
		expect(artifact).toEqual({
			ghostResizeIgnored: true,
			dsrBurstOk: true,
			floodMonotonic: true,
			exitedStatus: "exited",
			exitedCode: 3,
			exitedTextHasBye: true,
			restartedRunning: true,
			restartedEpochAdvanced: true,
			snapshotFirstDuringResize: true,
			wideRestoredOnNarrowInterrupt: true,
			naturalExitClosedPtyScope: true,
			restartRecoveredAfterInterrupt: true,
			hungFinalizerBounded: true,
			deadResizeDetached: true,
		});
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/terminal.hardening.json",
		);
	}, 45_000);
});
