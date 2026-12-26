/* @effect-diagnostics nodeBuiltinImport:off -- tests create throwaway directories for app-server terminal RPCs. */
import type { TerminalEvent } from "@codeworksh/contract";
import { Effect, Fiber, Stream } from "effect";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
	addMachine,
	app,
	cleanup,
	type Codework,
	codework,
	freePort,
	snapshot,
	tempDir,
	waitFor,
} from "./fixtures/apps.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const waitForText = async (events: Array<TerminalEvent>, needle: string, timeoutMs = 10_000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const text = events
			.filter(
				(e): e is Extract<TerminalEvent, { readonly _tag: "Snapshot" | "Output" }> =>
					e._tag === "Snapshot" || e._tag === "Output",
			)
			.map((e) => dec.decode(e.data))
			.join("");
		if (text.includes(needle)) return;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`Timed out waiting for ${JSON.stringify(needle)}`);
};

describe("app server terminal proxy, capabilities, and member refusal", () => {
	let appHome = "";
	let local: Codework;
	let desk: Awaited<ReturnType<typeof app>>;
	let machineId = "";
	let localSpaceId = "";
	let memSpaceId = "";

	beforeAll(async () => {
		const cwHome = tempDir("term-app-cw");
		appHome = tempDir("term-app-home");
		const repoDir = tempDir("term-app-repo");

		local = await codework(cwHome, await freePort());
		desk = await app(appHome);
		machineId = await addMachine(appHome, local, desk.run);

		const created = await local.run((rpc) =>
			rpc["session.create"]({ directory: repoDir, hostDir: repoDir as never }),
		);
		localSpaceId = created.session.spaceId;

		const memSb = await local.run((rpc) => rpc["sandbox.create"]({ driver: "memory" }));
		const memCreated = await local.run((rpc) => rpc["session.create"]({ sandbox: { id: memSb.id }, directory: "/" }));
		memSpaceId = memCreated.session.spaceId;

		// Wait for app server mirror to sync both spaces + machine pty capability.
		await waitFor(
			async () => {
				const cap = await desk.run((rpc) => rpc["terminal.capability"]({ machineId, spaceId: localSpaceId }));
				return cap.supported ? cap : undefined;
			},
			"local space synced with pty capability",
			15_000,
		);
		await waitFor(
			async () => {
				const cap = await desk.run((rpc) => rpc["terminal.capability"]({ machineId, spaceId: memSpaceId }));
				return cap.sandboxDriver === "memory" ? cap : undefined;
			},
			"memory sandbox space synced",
			15_000,
		);
	}, 60_000);

	afterAll(async () => {
		await cleanup();
	}, 30_000);

	it("mirrors host & sandbox PTY capabilities and rejects read-only member rows before dialing", async () => {
		const localCap = await desk.run((rpc) => rpc["terminal.capability"]({ machineId, spaceId: localSpaceId }));
		expect(localCap.supported).toBe(true);

		const memCap = await desk.run((rpc) => rpc["terminal.capability"]({ machineId, spaceId: memSpaceId }));
		expect(memCap.supported).toBe(false);
		expect(memCap.sandboxDriver).toBe("memory");

		// Insert a read-only member machine row into app.db and verify capability + open both refuse locally.
		const db = new DatabaseSync(join(appHome, "app.db"));
		try {
			const now = Date.now();
			db.prepare(
				`INSERT INTO machine (id, kind, namespace, is_default, pos, created_at, access_mode, pty_supported)
				 VALUES ('m_member', 'remote', 'member', 0, 99, ?, 'member', 1)`,
			).run(now);
		} finally {
			db.close();
		}

		const memberCap = await desk.run((rpc) =>
			rpc["terminal.capability"]({ machineId: "m_member", spaceId: localSpaceId }),
		);
		expect(memberCap.supported).toBe(false);

		const memberOpen = await desk.run((rpc) =>
			rpc["terminal.open"]({ machineId: "m_member", spaceId: localSpaceId, cols: 80, rows: 24 }).pipe(
				Effect.map(() => ({ ok: true as const })),
				Effect.catchTag("TerminalError", (e) => Effect.succeed({ ok: false as const, reason: e.reason })),
			),
		);
		expect(memberOpen).toEqual({ ok: false, reason: "unsupported" });

		await snapshot("terminal.capabilities", {
			localSupported: localCap.supported,
			memorySupported: memCap.supported,
			memoryDriver: memCap.sandboxDriver,
			memberSupported: memberCap.supported,
			memberOpenRefusal: memberOpen,
		});
	});

	it("proxies full interactive terminal lifecycle over app server RPC", async () => {
		const opened = await desk.run((rpc) =>
			rpc["terminal.open"]({ machineId, spaceId: localSpaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
		);
		expect(opened.status).toBe("running");

		const listed = await desk.run((rpc) => rpc["terminal.list"]({ machineId, spaceId: localSpaceId }));
		expect(listed.some((t) => t.id === opened.id)).toBe(true);

		const events: Array<TerminalEvent> = [];
		const result = await desk.run((rpc) =>
			Effect.gen(function* () {
				const sub = yield* Effect.forkScoped(
					Stream.runForEach(rpc["terminal.attach"]({ machineId, terminalId: opened.id }), (ev) =>
						Effect.sync(() => {
							events.push(ev);
						}),
					),
				);
				yield* rpc["terminal.write"]({
					machineId,
					terminalId: opened.id,
					data: enc.encode("echo APP_SERVER_TERM_OK\n"),
				});
				yield* Effect.promise(() => waitForText(events, "APP_SERVER_TERM_OK"));

				yield* rpc["terminal.resize"]({ machineId, terminalId: opened.id, cols: 96, rows: 28 });
				yield* rpc["terminal.write"]({
					machineId,
					terminalId: opened.id,
					data: enc.encode("stty size\n"),
				});
				yield* Effect.promise(() => waitForText(events, "28 96"));

				yield* rpc["terminal.clear"]({ machineId, terminalId: opened.id });
				const restarted = yield* rpc["terminal.restart"]({ machineId, terminalId: opened.id });
				const closed = yield* rpc["terminal.close"]({ machineId, terminalId: opened.id });
				yield* Fiber.interrupt(sub);
				return { restarted, closed };
			}).pipe(Effect.scoped),
		);
		expect(result.restarted.clearEpoch).toBeGreaterThanOrEqual(2);
		expect(result.closed.closed).toBe(true);

		await snapshot("terminal.lifecycle", {
			openedStatus: opened.status,
			restartedEpochAtLeast2: result.restarted.clearEpoch >= 2,
			closed: result.closed.closed,
			sawSnapshot: events.some((e) => e._tag === "Snapshot"),
			sawCleared: events.some((e) => e._tag === "Cleared"),
		});
	}, 30_000);
});
