/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs CodeWork servers on OrbStack Linux machines. */
import type { TerminalEvent } from "@codeworksh/contract";
import { Effect, Fiber, type Layer, ManagedRuntime, Option, Stream } from "effect";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { Harness, Sandbox } from "../../../packages/harness/src/effect.ts";
import * as SandboxController from "../../../packages/harness/src/sandbox/control.ts";
import * as DaytonaDriver from "../../../packages/harness/src/sandboxes/daytona/index.ts";
import "../../../packages/harness/test/utils/env.ts";
import {
	addMachine,
	app,
	cleanup,
	type Codework,
	codework,
	freePort,
	snapshot as match,
	tempDir,
	waitFor,
} from "./fixtures/apps.ts";
import { available, ensure, machine, type Machine } from "./machines/orb.ts";

/*
 * Real-world multi-machine Terminal E2E across 1, 2, 3, 4, and 5 machines
 * (local Mac + 4 OrbStack Ubuntu Linux machines: ubuntu, cw-a, cw-b, cw-c) + live Daytona sandbox:
 * 1. Progressive scaling across 1, 2, 3, 4, and 5 machines (capability + open + interactive write + resize + close).
 * 2. Concurrency & multi-device attach: 2 terminals per machine (10 live PTYs), 2nd viewer VT snapshot replay,
 *    output flood + clearEpoch + restart across all 5 machines simultaneously.
 * 3. Remote network impairments: slow link (`cw-c`), network cut (`cw-c`), host KILL + restart (`cw-b`),
 *    isolation of unaffected machines, `not_found` restart detection, and clean recovery.
 * 4. Live Daytona sandbox via Orb machine `cw-a` (when DAYTONA_API_KEY is set): capability -> wake -> open ->
 *    interactive PTY -> external provider stop -> detached -> wake -> recover.
 */

const REPO = "https://github.com/codeworksh/69th";
const PINNED = "cdaec6762e3502f6aa3bbf851e855c9ba12b3a6b";
const enc = new TextEncoder();
const dec = new TextDecoder();

const ubuntu = machine("ubuntu");
const cwA = machine("cw-a");
const cwB = machine("cw-b");
const cwC = machine("cw-c");
const pool: ReadonlyArray<Machine> = [ubuntu, cwA, cwB, cwC];

let appHome = "";
let local: Codework;
let desk: Awaited<ReturnType<typeof app>>;
const machineIds = new Map<string, string>();
const spaceIds = new Map<string, string>();

let macRuntime: ManagedRuntime.ManagedRuntime<Layer.Success<ReturnType<typeof Harness.layer>>, unknown> | undefined;
const mac = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof Harness.layer>>>) => {
	macRuntime ??= ManagedRuntime.make(
		Harness.layer({
			database: ":memory:",
			home: mkdtempSync(join(tmpdir(), "term-orb-mac-")),
			plugins: [],
			sandboxes: [DaytonaDriver.make()],
		}),
	);
	return macRuntime.runPromise(effect);
};

const daytonaKey = process.env.DAYTONA_API_KEY?.trim();

const setupRepoOn = async (m: Machine, marker: string) => {
	const base = `${m.cwHome}/term-e2e`;
	await m.sh(
		[
			`rm -rf ${base} && mkdir -p ${base}`,
			`git clone -q ${REPO} ${base}/69th`,
			`git -C ${base}/69th checkout -q -B main ${PINNED}`,
			`printf 'TERM_HOST=${marker}\\n' > ${base}/69th/.term-marker`,
		].join(" && "),
	);
	return `${base}/69th`;
};

const textOf = (events: ReadonlyArray<TerminalEvent>): string =>
	events
		.filter(
			(e): e is Extract<TerminalEvent, { readonly _tag: "Snapshot" | "Output" }> =>
				e._tag === "Snapshot" || e._tag === "Output",
		)
		.map((e) => dec.decode(e.data))
		.join("");

const waitForText = async (events: ReadonlyArray<TerminalEvent>, needle: string, timeoutMs = 20_000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (textOf(events).includes(needle)) return;
		await new Promise((r) => setTimeout(r, 40));
	}
	throw new Error(`Timed out waiting for ${JSON.stringify(needle)}; got:\n${textOf(events).slice(-500)}`);
};

const describeMachines = available ? describe : describe.skip;

describeMachines("terminal across 1, 2, 3, 4, and 5 machines (local + 4 OrbStack Linux + Daytona)", () => {
	beforeAll(async () => {
		for (const m of pool) {
			await ensure(m.name);
			await m.setup();
			await m.net("restore").catch(() => undefined);
			await m.net("fast").catch(() => undefined);
			await m.stop("KILL").catch(() => undefined);
			await m.wipe();
			await m.start({
				CODEWORK_ALLOW_INSECURE_HTTP: "1",
				...(m === cwA && daytonaKey ? { DAYTONA_API_KEY: daytonaKey } : {}),
			});
		}

		const localCwHome = tempDir("term-orb-local-cw");
		appHome = tempDir("term-orb-app");
		const localRepo = join(tempDir("term-orb-local-repo"), "69th");
		execFileSync("git", ["clone", "-q", REPO, localRepo], { stdio: "pipe" });
		execFileSync("git", ["-C", localRepo, "checkout", "-q", "-B", "main", PINNED], { stdio: "pipe" });
		execFileSync("sh", ["-c", `printf 'TERM_HOST=local\\n' > "${localRepo}/.term-marker"`]);

		local = await codework(localCwHome, await freePort());
		desk = await app(appHome);
		const localMachineId = await addMachine(appHome, local, desk.run);
		machineIds.set("local", localMachineId);

		const localSession = await local.run((rpc) =>
			rpc["session.create"]({ directory: localRepo, hostDir: localRepo as never }),
		);
		spaceIds.set("local", localSession.session.spaceId);

		for (const m of pool) {
			const code = await m.pair();
			const id = await desk.run((rpc) => rpc["servers.add"]({ kind: "remote", url: m.url, code }));
			machineIds.set(m.name, id);
			const repo = await setupRepoOn(m, m.name);
			const created = await m.run((rpc) => rpc["session.create"]({ directory: repo, hostDir: repo as never }));
			spaceIds.set(m.name, created.session.spaceId);
		}

		// Wait until every machine's space + PTY capability is synced to app.db.
		for (const name of ["local", ...pool.map((m) => m.name)]) {
			await waitFor(
				async () => {
					const cap = await desk.run((rpc) =>
						rpc["terminal.capability"]({ machineId: machineIds.get(name)!, spaceId: spaceIds.get(name)! }),
					);
					return cap.supported ? cap : undefined;
				},
				`${name} terminal capability synced`,
				30_000,
			);
		}
	}, 1_800_000);

	afterAll(async () => {
		for (const m of pool) {
			await m.net("restore").catch(() => undefined);
			await m.net("fast").catch(() => undefined);
			await m.stop("KILL").catch(() => undefined);
		}
		await macRuntime?.dispose();
		await cleanup();
	}, 180_000);

	it("1. scales cleanly across 1, 2, 3, 4, and 5 machines progressively", async () => {
		const ordered = ["local", "ubuntu", "cw-a", "cw-b", "cw-c"];
		const tiers: Array<{ count: number; machines: Array<string>; allMatched: boolean }> = [];

		for (let count = 1; count <= ordered.length; count++) {
			const subset = ordered.slice(0, count);
			const outcomes = await Promise.all(
				subset.map(async (name) => {
					const machineId = machineIds.get(name)!;
					const spaceId = spaceIds.get(name)!;
					const opened = await desk.run((rpc) =>
						rpc["terminal.open"]({ machineId, spaceId, cols: 80, rows: 24, shell: "/bin/sh" }),
					);
					const events: Array<TerminalEvent> = [];
					const token = `TIER_${count}_${name.toUpperCase()}`;
					return await desk.run((rpc) =>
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
								data: enc.encode(`cat .term-marker && echo ${token}\n`),
							});
							yield* Effect.promise(() => waitForText(events, `TERM_HOST=${name}`));
							yield* Effect.promise(() => waitForText(events, token));
							yield* rpc["terminal.resize"]({ machineId, terminalId: opened.id, cols: 90 + count, rows: 25 });
							yield* rpc["terminal.write"]({
								machineId,
								terminalId: opened.id,
								data: enc.encode("stty size\n"),
							});
							yield* Effect.promise(() => waitForText(events, `25 ${90 + count}`));
							yield* Fiber.interrupt(sub);
							return true;
						}).pipe(
							Effect.scoped,
							Effect.ensuring(rpc["terminal.close"]({ machineId, terminalId: opened.id }).pipe(Effect.ignore)),
						),
					);
				}),
			);
			expect(outcomes.every(Boolean)).toBe(true);
			tiers.push({ count, machines: subset, allMatched: outcomes.every(Boolean) });
		}

		await match("terminal.machines.scaling", { tiers });
	}, 240_000);

	it("2. handles 10 concurrent terminals (2 per machine), multi-device attach snapshot, flood, clear, and restart", async () => {
		const names = ["local", ...pool.map((m) => m.name)];
		const results = await Promise.all(
			names.map(async (name) => {
				const machineId = machineIds.get(name)!;
				const spaceId = spaceIds.get(name)!;
				// Open 2 concurrent terminals per machine (10 total across 5 machines)
				const [t1, t2] = await Promise.all([
					desk.run((rpc) => rpc["terminal.open"]({ machineId, spaceId, cols: 80, rows: 24, shell: "/bin/sh" })),
					desk.run((rpc) => rpc["terminal.open"]({ machineId, spaceId, cols: 80, rows: 24, shell: "/bin/sh" })),
				]);

				const listed = await desk.run((rpc) => rpc["terminal.list"]({ machineId, spaceId }));
				const bothListed = listed.some((t) => t.id === t1.id) && listed.some((t) => t.id === t2.id);

				const events1: Array<TerminalEvent> = [];
				return await desk.run((rpc) =>
					Effect.gen(function* () {
						const sub1 = yield* Effect.forkScoped(
							Stream.runForEach(rpc["terminal.attach"]({ machineId, terminalId: t1.id }), (ev) =>
								Effect.sync(() => {
									events1.push(ev);
								}),
							),
						);
						// Flood 200 lines on t1 and verify completion
						yield* rpc["terminal.write"]({
							machineId,
							terminalId: t1.id,
							data: enc.encode("seq 1 200 && echo FLOOD_DONE_200\n"),
						});
						yield* Effect.promise(() => waitForText(events1, "FLOOD_DONE_200"));

						// Multi-device 2nd attach to t1: receives VT snapshot containing FLOOD_DONE_200!
						const snap2 = yield* Stream.runHead(rpc["terminal.attach"]({ machineId, terminalId: t1.id }));
						const secondViewerSawFlood =
							snap2._tag === "Some" &&
							snap2.value._tag === "Snapshot" &&
							dec.decode(snap2.value.data).includes("FLOOD_DONE_200");

						// Clear & Restart t1
						yield* rpc["terminal.clear"]({ machineId, terminalId: t1.id });
						const restarted = yield* rpc["terminal.restart"]({ machineId, terminalId: t1.id });
						yield* rpc["terminal.write"]({
							machineId,
							terminalId: t1.id,
							data: enc.encode("echo REBORN_OK\n"),
						});
						yield* Effect.promise(() => waitForText(events1, "REBORN_OK"));
						yield* Fiber.interrupt(sub1);

						return {
							name,
							bothListed,
							secondViewerSawFlood,
							restartedEpoch: restarted.clearEpoch >= 2,
						};
					}).pipe(
						Effect.scoped,
						Effect.ensuring(
							Effect.all([
								rpc["terminal.close"]({ machineId, terminalId: t1.id }).pipe(Effect.ignore),
								rpc["terminal.close"]({ machineId, terminalId: t2.id }).pipe(Effect.ignore),
							]),
						),
					),
				);
			}),
		);

		for (const r of results) {
			expect(r.bothListed).toBe(true);
			expect(r.secondViewerSawFlood).toBe(true);
			expect(r.restartedEpoch).toBe(true);
		}
		await match("terminal.machines.concurrency", results);
	}, 240_000);

	it("3. survives slow network, network cut/restore, and host KILL/restart (not_found recovery) with full isolation", async () => {
		// Step A: slow link on cw-c (150ms delay + jitter + loss)
		await cwC.net("slow");
		const mC = machineIds.get("cw-c")!;
		const sC = spaceIds.get("cw-c")!;
		const slowTerm = await desk.run((rpc) =>
			rpc["terminal.open"]({ machineId: mC, spaceId: sC, cols: 80, rows: 24, shell: "/bin/sh" }),
		);
		const slowEvents: Array<TerminalEvent> = [];
		await desk.run((rpc) =>
			Effect.gen(function* () {
				const slowSub = yield* Effect.forkScoped(
					Stream.runForEach(rpc["terminal.attach"]({ machineId: mC, terminalId: slowTerm.id }), (ev) =>
						Effect.sync(() => {
							slowEvents.push(ev);
						}),
					),
				);
				yield* rpc["terminal.write"]({
					machineId: mC,
					terminalId: slowTerm.id,
					data: enc.encode("echo SLOW_NET_OK\n"),
				});
				yield* Effect.promise(() => waitForText(slowEvents, "SLOW_NET_OK", 30_000));
				yield* Fiber.interrupt(slowSub);
			}).pipe(Effect.scoped),
		);
		await cwC.net("fast");

		// Step B: open terminal on cw-b, then KILL cw-b AND cut cw-c network while keeping local, ubuntu, cw-a alive
		const mB = machineIds.get("cw-b")!;
		const sB = spaceIds.get("cw-b")!;
		const killedTerm = await desk.run((rpc) =>
			rpc["terminal.open"]({ machineId: mB, spaceId: sB, cols: 80, rows: 24, shell: "/bin/sh" }),
		);

		await cwC.net("cut");
		await cwB.stop("KILL");

		const probeList = (name: string) =>
			desk.run((rpc) =>
				rpc["terminal.list"]({ machineId: machineIds.get(name)!, spaceId: spaceIds.get(name)! }).pipe(
					Effect.map(() => ({ ok: true as const })),
					Effect.catchTag("Server.CodeworkUnavailable", () =>
						Effect.succeed({ ok: false as const, error: "offline" }),
					),
					Effect.catchTag("TerminalError", (e) => Effect.succeed({ ok: false as const, error: e.reason })),
				),
			);

		const [localRes, ubuntuRes, cwARes, cwBRes, cwCRes] = await Promise.all([
			probeList("local"),
			probeList("ubuntu"),
			probeList("cw-a"),
			probeList("cw-b"),
			probeList("cw-c"),
		]);
		expect(localRes.ok).toBe(true);
		expect(ubuntuRes.ok).toBe(true);
		expect(cwARes.ok).toBe(true);
		expect(cwBRes.ok).toBe(false);
		expect(cwCRes.ok).toBe(false);

		// Step C: restore cw-c network -> existing terminal on cw-c is STILL ALIVE (server-first durable!)
		await cwC.net("restore");
		const cwCRecovered = await waitFor(
			async () => {
				const list = await desk
					.run((rpc) => rpc["terminal.list"]({ machineId: mC, spaceId: sC }))
					.catch(() => undefined);
				return list?.some((t) => t.id === slowTerm.id) ? true : undefined;
			},
			"cw-c terminal survived network cut and recovered",
			60_000,
		);
		await desk.run((rpc) => rpc["terminal.close"]({ machineId: mC, terminalId: slowTerm.id }));

		// Step D: restart cw-b -> stale terminalId returns `not_found` (drives UI [Server restarted] banner),
		// and a fresh terminal.open succeeds immediately!
		await cwB.start({ CODEWORK_ALLOW_INSECURE_HTTP: "1" });
		const staleAttachReason = await waitFor(
			async () => {
				const res = await desk.run((rpc) =>
					Stream.runHead(rpc["terminal.attach"]({ machineId: mB, terminalId: killedTerm.id })).pipe(
						Effect.map(() => "unexpected_ok"),
						Effect.catchTag("TerminalError", (e) => Effect.succeed(e.reason)),
						Effect.catchTag("Server.CodeworkUnavailable", () => Effect.succeed("offline")),
					),
				);
				return res === "not_found" ? res : undefined;
			},
			"cw-b stale terminalId reports not_found after host restart",
			60_000,
		);
		const freshB = await desk.run((rpc) =>
			rpc["terminal.open"]({ machineId: mB, spaceId: sB, cols: 80, rows: 24, shell: "/bin/sh" }),
		);
		await desk.run((rpc) => rpc["terminal.close"]({ machineId: mB, terminalId: freshB.id }));

		await match("terminal.machines.outage", {
			slowLinkWorked: true,
			duringOutage: {
				localOk: localRes.ok,
				ubuntuOk: ubuntuRes.ok,
				cwAOk: cwARes.ok,
				cwBFailed: !cwBRes.ok,
				cwCFailed: !cwCRes.ok,
			},
			cwCTerminalSurvivedNetCut: cwCRecovered,
			cwBStaleAttachAfterRestart: staleAttachReason,
			cwBFreshOpenStatus: freshB.status,
		});
	}, 240_000);

	(daytonaKey ? it : it.skip)(
		"4. Daytona sandbox via Orb machine cw-a: capability -> wake -> PTY -> external stop -> detached -> wake -> recover",
		async () => {
			const created = await mac(Sandbox.create({ driver: "daytona", config: { language: "typescript" } }));
			const providerResourceId = Option.getOrThrow(created.providerResourceId);
			try {
				const registered = await cwA.run((rpc) =>
					rpc["sandbox.register"]({ driver: "daytona", providerResourceId }),
				);
				const base = await mac(
					Effect.flatMap(SandboxController.Controller, (c) =>
						c.withMount(
							created.id,
							Effect.gen(function* () {
								const exe = yield* (yield* Effect.promise(
									() => import("../../../packages/harness/src/sandbox/io.ts"),
								)).SandboxIO.Shell;
								return (yield* exe.exec("pwd")).stdout.trim();
							}),
						),
					),
				);
				const sbSession = await cwA.run((rpc) =>
					rpc["session.create"]({ sandbox: { id: registered.id }, directory: base }),
				);
				const mA = machineIds.get("cw-a")!;
				const sId = sbSession.session.spaceId;

				const cap = await waitFor(
					async () => {
						const c = await desk.run((rpc) => rpc["terminal.capability"]({ machineId: mA, spaceId: sId }));
						return c.supported && c.sandboxDriver === "daytona" ? c : undefined;
					},
					"daytona capability reported true",
					30_000,
				);
				expect(cap.supported).toBe(true);

				await desk.run((rpc) => rpc["terminal.wake"]({ machineId: mA, spaceId: sId }));
				const opened = await desk.run((rpc) =>
					rpc["terminal.open"]({ machineId: mA, spaceId: sId, cols: 80, rows: 24 }),
				);
				const events: Array<TerminalEvent> = [];
				await desk.run((rpc) =>
					Effect.gen(function* () {
						const sub = yield* Effect.forkScoped(
							Stream.runForEach(rpc["terminal.attach"]({ machineId: mA, terminalId: opened.id }), (ev) =>
								Effect.sync(() => {
									events.push(ev);
								}),
							),
						);
						yield* rpc["terminal.write"]({
							machineId: mA,
							terminalId: opened.id,
							data: enc.encode("echo DAYTONA_ORB_PTY_OK\n"),
						});
						yield* Effect.promise(() => waitForText(events, "DAYTONA_ORB_PTY_OK", 30_000));
						yield* Fiber.interrupt(sub);
					}).pipe(Effect.scoped),
				);

				// Stop Daytona externally from Mac -> next open/write detects detached
				await mac(Sandbox.stop(created.id));
				const afterStop = await desk.run((rpc) =>
					rpc["terminal.open"]({ machineId: mA, spaceId: sId, cols: 80, rows: 24 }).pipe(
						Effect.map(() => ({ ok: true as const })),
						Effect.catchTag("TerminalError", (e) => Effect.succeed({ ok: false as const, reason: e.reason })),
					),
				);
				expect(afterStop.ok).toBe(false);

				// Wake & reopen recovers cleanly
				await desk.run((rpc) => rpc["terminal.wake"]({ machineId: mA, spaceId: sId }));
				const reopened = await desk.run((rpc) =>
					rpc["terminal.open"]({ machineId: mA, spaceId: sId, cols: 80, rows: 24 }),
				);
				await desk.run((rpc) => rpc["terminal.close"]({ machineId: mA, terminalId: reopened.id }));

				await match("terminal.machines.daytona", {
					capabilitySupported: cap.supported,
					sandboxDriver: cap.sandboxDriver,
					afterExternalStopOk: afterStop.ok,
					reopenedStatus: reopened.status,
				});
			} finally {
				await mac(Sandbox.stop(created.id).pipe(Effect.ignore, Effect.andThen(Sandbox.destroy(created.id)))).catch(
					(error: unknown) => console.warn(`daytona sandbox ${providerResourceId} may have leaked`, error),
				);
			}
		},
		600_000,
	);
});
