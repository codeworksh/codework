/* @effect-diagnostics nodeBuiltinImport:off -- tests create throwaway directories for real zigpty shells. */
import { Effect, Fiber, type Layer, ManagedRuntime, Stream } from "effect";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { Harness, Sandbox, Session, TerminalManager } from "../src/effect.ts";
import * as VercelDriver from "../src/sandboxes/vercel/index.ts";
import type { TerminalEvent } from "@codeworksh/schema/terminal";

const enc = new TextEncoder();
const dec = new TextDecoder();

const waitForOutput = async (events: Array<TerminalEvent>, needle: string, timeoutMs = 8000): Promise<string> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const joined = events
			.filter(
				(e): e is Extract<TerminalEvent, { readonly _tag: "Snapshot" | "Output" }> =>
					e._tag === "Snapshot" || e._tag === "Output",
			)
			.map((e) => dec.decode(e.data))
			.join("");
		if (joined.includes(needle)) return joined;
		await new Promise((r) => setTimeout(r, 30));
	}
	const joined = events
		.filter(
			(e): e is Extract<TerminalEvent, { readonly _tag: "Snapshot" | "Output" }> =>
				e._tag === "Snapshot" || e._tag === "Output",
		)
		.map((e) => dec.decode(e.data))
		.join("");
	throw new Error(`Timed out waiting for ${JSON.stringify(needle)}; got:\n${joined}`);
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
});
