/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs CodeWork servers on OrbStack Linux machines. */
import { Effect, type Layer, ManagedRuntime, Option } from "effect";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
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
	normalizer,
	snapshot as match,
	tempDir,
	waitFor,
} from "./fixtures/apps.ts";
import { available, ensure, machine, type Machine } from "./machines/orb.ts";

/*
 * Real-world multi-machine File Explorer E2E across 5 machines (local Mac + 4 OrbStack Ubuntu
 * machines: ubuntu, cw-a, cw-b, cw-c) + live Daytona sandbox driven through an Orb machine:
 * 1. Concurrent files.list / read / stat / find across 5 paired machines (codeworksh/69th).
 * 2. Really large files (20 MiB text + 8 MiB binary) & 16 concurrent large open file reads.
 * 3. Clock skew (+2h / -2h timestamps across machines) without breaking stat/read/find SWR.
 * 4. Machine unavailable (network cut + process KILL), remote machine wipe/destroy, and recovery.
 * 5. External Daytona provider stop while remote Orb server thinks it is online -> detached -> wake.
 */

const REPO = "https://github.com/codeworksh/69th";
const PINNED = "cdaec6762e3502f6aa3bbf851e855c9ba12b3a6b";
const userHome = `/home/${userInfo().username}`;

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
			home: mkdtempSync(join(tmpdir(), "files-orb-mac-")),
			plugins: [],
			sandboxes: [DaytonaDriver.make()],
		}),
	);
	return macRuntime.runPromise(effect);
};

const daytonaKey = process.env.DAYTONA_API_KEY?.trim();

const setupRepoOn = async (m: Machine, marker: string) => {
	const base = `${m.cwHome}/files-e2e`;
	await m.sh(
		[
			`rm -rf ${base} && mkdir -p ${base}`,
			`git clone -q ${REPO} ${base}/69th`,
			`git -C ${base}/69th checkout -q -B main ${PINNED}`,
			`printf '.env\\n' >> ${base}/69th/.gitignore`,
			`printf 'MACHINE=${marker}\\n' > ${base}/69th/.env`,
			`printf 'hello from ${marker}\\n' > ${base}/69th/marker-${marker}.txt`,
			`ln -s README.md ${base}/69th/readme-link.md`,
			`mkdir -p ${base}/69th/empty-dir`,
		].join(" && "),
	);
	return `${base}/69th`;
};

const describeMachines = available ? describe : describe.skip;

describeMachines("file explorer across 5 machines (local + 4 OrbStack Linux + Daytona)", () => {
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

		const localCwHome = tempDir("files-orb-local-cw");
		appHome = tempDir("files-orb-app");
		const localRepo = join(tempDir("files-orb-local-repo"), "69th");
		execFileSync("git", ["clone", "-q", REPO, localRepo], { stdio: "pipe" });
		execFileSync("git", ["-C", localRepo, "checkout", "-q", "-B", "main", PINNED], { stdio: "pipe" });
		mkdirSync(join(localRepo, "empty-dir"), { recursive: true });
		writeFileSync(join(localRepo, ".gitignore"), ".env\n");
		writeFileSync(join(localRepo, ".env"), "MACHINE=local\n");
		writeFileSync(join(localRepo, "marker-local.txt"), "hello from local\n");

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

	it("1. concurrent browse, read, stat, and find across all 5 machines simultaneously", async () => {
		const names = ["local", ...pool.map((m) => m.name)];
		const results = await Promise.all(
			names.map(async (name) => {
				const machineId = machineIds.get(name)!;
				const spaceId = spaceIds.get(name)!;
				await desk.run((rpc) => rpc["files.wake"]({ machineId, spaceId }));
				const [listed, envRead, markerRead, found] = await Promise.all([
					desk.run((rpc) => rpc["files.list"]({ machineId, spaceId })),
					desk.run((rpc) => rpc["files.read"]({ machineId, spaceId, path: ".env" })),
					desk.run((rpc) => rpc["files.read"]({ machineId, spaceId, path: `marker-${name}.txt` })),
					desk.run((rpc) => rpc["files.find"]({ machineId, spaceId, query: `marker-${name}` })),
				]);
				return {
					name,
					envIgnored: listed.entries.find((e) => e.name === ".env")?.ignored === true,
					emptyNotIgnored: listed.entries.find((e) => e.name === "empty-dir")?.ignored === undefined,
					envContent: envRead.content.trim(),
					markerContent: markerRead.content.trim(),
					foundMarker: found.matches.some((m) => m.path === `marker-${name}.txt`),
					foundExcludesEnv: !found.matches.some((m) => m.path === ".env"),
				};
			}),
		);

		for (const r of results) {
			expect(r.envIgnored).toBe(true);
			expect(r.emptyNotIgnored).toBe(true);
			expect(r.envContent).toBe(`MACHINE=${r.name}`);
			expect(r.markerContent).toBe(`hello from ${r.name}`);
			expect(r.foundMarker).toBe(true);
			expect(r.foundExcludesEnv).toBe(true);
		}

		await match("files.machines.five-way", results);
	}, 180_000);

	it("2. handles really large files (20 MiB text + 8 MiB binary) and 16 concurrent large reads", async () => {
		const repoA = `${cwA.cwHome}/files-e2e/69th`;
		const repoB = `${cwB.cwHome}/files-e2e/69th`;
		await Promise.all([
			cwA.sh(
				[
					`yes 'line-A-0123456789abcdef' | head -c 21000000 > "${repoA}/huge-20mb.txt" || true`,
					`dd if=/dev/zero of="${repoA}/huge-8mb.bin" bs=1048576 count=8 status=none`,
					`for k in 0 1 2 3 4 5 6 7; do yes 'line-A-0123456789abcdef' | head -c 2200000 > "${repoA}/big-$k.txt" || true; done`,
				].join(" && "),
			),
			cwB.sh(
				`for k in 0 1 2 3 4 5 6 7; do yes 'line-B-fedcba9876543210' | head -c 2200000 > "${repoB}/big-$k.txt" || true; done`,
			),
		]);

		const mA = machineIds.get("cw-a")!;
		const sA = spaceIds.get("cw-a")!;
		const mB = machineIds.get("cw-b")!;
		const sB = spaceIds.get("cw-b")!;

		// Fire 16 concurrent reads across 2 MiB+ files on cw-a and cw-b + huge 20 MiB text + 8 MiB binary
		const [hugeP1, hugeP2, binAuto, binB64P1, binB64P2, ...manyLarge] = await Promise.all([
			desk.run((rpc) => rpc["files.read"]({ machineId: mA, spaceId: sA, path: "huge-20mb.txt" })),
			desk.run((rpc) => rpc["files.read"]({ machineId: mA, spaceId: sA, path: "huge-20mb.txt", offset: 1_048_576 })),
			desk.run((rpc) => rpc["files.read"]({ machineId: mA, spaceId: sA, path: "huge-8mb.bin", encoding: "auto" })),
			desk.run((rpc) =>
				rpc["files.read"]({
					machineId: mA,
					spaceId: sA,
					path: "huge-8mb.bin",
					encoding: "base64",
					maxBytes: 4_194_304,
				}),
			),
			desk.run((rpc) =>
				rpc["files.read"]({
					machineId: mA,
					spaceId: sA,
					path: "huge-8mb.bin",
					encoding: "base64",
					offset: 4_194_304,
					maxBytes: 4_194_304,
				}),
			),
			...Array.from({ length: 8 }, (_, k) =>
				desk.run((rpc) => rpc["files.read"]({ machineId: mA, spaceId: sA, path: `big-${k}.txt` })),
			),
			...Array.from({ length: 8 }, (_, k) =>
				desk.run((rpc) => rpc["files.read"]({ machineId: mB, spaceId: sB, path: `big-${k}.txt` })),
			),
		]);

		expect(hugeP1.truncated).toBe(true);
		expect(Buffer.byteLength(hugeP1.content)).toBe(1_048_576);
		expect(hugeP2.truncated).toBe(true);
		expect(Buffer.byteLength(hugeP2.content)).toBe(1_048_576);
		expect(binAuto.binary).toBe(true);
		expect(binAuto.content).toBe("");
		expect(binB64P1.truncated).toBe(true);
		expect(Buffer.from(binB64P1.content, "base64").length).toBe(4_194_304);
		expect(binB64P2.truncated).toBe(false);
		expect(Buffer.from(binB64P2.content, "base64").length).toBe(4_194_304);
		for (const r of manyLarge) {
			expect(r.truncated).toBe(true);
			expect(Buffer.byteLength(r.content)).toBe(1_048_576);
		}

		await match("files.machines.large", {
			huge20mbP1Bytes: Buffer.byteLength(hugeP1.content),
			huge20mbP2Bytes: Buffer.byteLength(hugeP2.content),
			binAuto: { binary: binAuto.binary, contentLen: binAuto.content.length, size: binAuto.size },
			binB64P1Bytes: Buffer.from(binB64P1.content, "base64").length,
			binB64P2Bytes: Buffer.from(binB64P2.content, "base64").length,
			concurrentLargeReads: manyLarge.length,
			allCappedAt1MiB: manyLarge.every((r) => r.truncated && Buffer.byteLength(r.content) === 1_048_576),
		});
	}, 180_000);

	it("3. survives clock skew (+2h / -2h timestamps) across remote machines", async () => {
		const repoA = `${cwA.cwHome}/files-e2e/69th`;
		const repoB = `${cwB.cwHome}/files-e2e/69th`;
		await Promise.all([
			cwA.sh(`printf 'future\\n' > ${repoA}/skew-future.txt && touch -d '+2 hours' ${repoA}/skew-future.txt`),
			cwB.sh(`printf 'past\\n' > ${repoB}/skew-past.txt && touch -d '-2 hours' ${repoB}/skew-past.txt`),
		]);
		const now = Date.now();
		const [futureStat, pastStat, futureRead, pastRead] = await Promise.all([
			desk.run((rpc) =>
				rpc["files.stat"]({
					machineId: machineIds.get("cw-a")!,
					spaceId: spaceIds.get("cw-a")!,
					path: "skew-future.txt",
				}),
			),
			desk.run((rpc) =>
				rpc["files.stat"]({
					machineId: machineIds.get("cw-b")!,
					spaceId: spaceIds.get("cw-b")!,
					path: "skew-past.txt",
				}),
			),
			desk.run((rpc) =>
				rpc["files.read"]({
					machineId: machineIds.get("cw-a")!,
					spaceId: spaceIds.get("cw-a")!,
					path: "skew-future.txt",
				}),
			),
			desk.run((rpc) =>
				rpc["files.read"]({
					machineId: machineIds.get("cw-b")!,
					spaceId: spaceIds.get("cw-b")!,
					path: "skew-past.txt",
				}),
			),
		]);

		expect(futureStat.mtime).toBeDefined();
		expect(pastStat.mtime).toBeDefined();
		expect(futureStat.mtime! - now).toBeGreaterThan(60 * 60 * 1000);
		expect(now - pastStat.mtime!).toBeGreaterThan(60 * 60 * 1000);
		expect(futureRead.content).toBe("future\n");
		expect(pastRead.content).toBe("past\n");

		await match("files.machines.skew", {
			futureSkewPositive: futureStat.mtime! > now + 60 * 60 * 1000,
			pastSkewNegative: pastStat.mtime! < now - 60 * 60 * 1000,
			futureRead: futureRead.content,
			pastRead: pastRead.content,
		});
	}, 120_000);

	it("4. isolates machine unavailability (net cut + kill), remote wipe/destroy, and recovers cleanly", async () => {
		// Cut cw-c network & KILL cw-b while keeping ubuntu, cw-a, local healthy
		await cwC.net("cut");
		await cwB.stop("KILL");

		const callStatus = (name: string) =>
			desk.run((rpc) =>
				rpc["files.list"]({ machineId: machineIds.get(name)!, spaceId: spaceIds.get(name)! }).pipe(
					Effect.map((out) => ({ ok: true as const, count: out.entries.length })),
					Effect.catchTag("Server.CodeworkUnavailable", () =>
						Effect.succeed({ ok: false as const, error: "offline" }),
					),
					Effect.catchTag("Server.FilesError", (e) => Effect.succeed({ ok: false as const, error: e.reason })),
				),
			);

		const [localRes, ubuntuRes, cwARes, cwBRes, cwCRes] = await Promise.all([
			callStatus("local"),
			callStatus("ubuntu"),
			callStatus("cw-a"),
			callStatus("cw-b"),
			callStatus("cw-c"),
		]);

		expect(localRes.ok).toBe(true);
		expect(ubuntuRes.ok).toBe(true);
		expect(cwARes.ok).toBe(true);
		expect(cwBRes.ok).toBe(false);
		expect(cwCRes.ok).toBe(false);

		// Restore cw-c network and verify automatic recovery
		await cwC.net("restore");
		const cwCRecovered = await waitFor(
			async () => {
				const res = await callStatus("cw-c");
				return res.ok ? res : undefined;
			},
			"cw-c files.list recovery after network restore",
			60_000,
		);

		// Wipe/destroy cw-b store & restart: old spaceId must cleanly fail unavailable (no ghost state),
		// and a newly created session on cw-b must work immediately.
		await cwB.wipe();
		await cwB.start({ CODEWORK_ALLOW_INSECURE_HTTP: "1" });
		const cwBStaleSpace = await waitFor(
			async () => {
				const res = await callStatus("cw-b");
				return !res.ok && res.error === "unavailable" ? res : undefined;
			},
			"cw-b stale space reports unavailable after wipe",
			60_000,
		);
		const freshRepoB = await setupRepoOn(cwB, "cw-b-reborn");
		const freshSessionB = await cwB.run((rpc) =>
			rpc["session.create"]({ directory: freshRepoB, hostDir: freshRepoB as never }),
		);
		const freshReadB = await desk.run((rpc) =>
			rpc["files.read"]({
				machineId: machineIds.get("cw-b")!,
				spaceId: freshSessionB.session.spaceId,
				path: "marker-cw-b-reborn.txt",
			}),
		);
		expect(freshReadB.content).toBe("hello from cw-b-reborn\n");

		await match(
			"files.machines.outage",
			normalizer([appHome, userHome])({
				duringOutage: {
					localOk: localRes.ok,
					ubuntuOk: ubuntuRes.ok,
					cwAOk: cwARes.ok,
					cwBFailed: !cwBRes.ok,
					cwCFailed: !cwCRes.ok,
				},
				cwCRecovered: cwCRecovered.ok,
				cwBStaleSpace,
				cwBRebornContent: freshReadB.content.trim(),
			}),
		);
	}, 240_000);

	(daytonaKey ? it : it.skip)(
		"5. Daytona sandbox driven from Orb machine cw-a: external provider stop -> detached -> files.wake recovers",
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
								const dir = (yield* exe.exec("pwd")).stdout.trim();
								yield* exe.exec(
									`git clone -q ${REPO} 69th && git -C 69th checkout -q -B main ${PINNED} && printf 'orb-daytona\\n' > 69th/orb.txt`,
								);
								return dir;
							}),
						),
					),
				);
				const sbSession = await cwA.run((rpc) =>
					rpc["session.create"]({ sandbox: { id: registered.id }, directory: `${base}/69th` }),
				);
				const mA = machineIds.get("cw-a")!;
				const sId = sbSession.session.spaceId;

				// Wake via app server -> browse succeeds
				await desk.run((rpc) => rpc["files.wake"]({ machineId: mA, spaceId: sId }));
				const beforeStop = await desk.run((rpc) =>
					rpc["files.read"]({ machineId: mA, spaceId: sId, path: "orb.txt" }),
				);
				expect(beforeStop.content).toBe("orb-daytona\n");

				// Stop Daytona EXTERNALLY from Mac while cw-a still thinks sandbox is online & browseHold is open!
				await mac(Sandbox.stop(created.id));

				// Next read detects dead provider VM, closes browseHold, returns detached (never hangs or crashes)
				const afterExternalStop = await desk.run((rpc) =>
					rpc["files.read"]({ machineId: mA, spaceId: sId, path: "orb.txt" }).pipe(
						Effect.map(() => ({ ok: true as const })),
						Effect.catchTag("Server.FilesError", (e) =>
							Effect.succeed({ ok: false as const, reason: e.reason, message: e.message }),
						),
					),
				);
				expect(afterExternalStop).toEqual({ ok: false, reason: "detached", message: expect.any(String) });

				// files.wake invalidates stale RcMap transport, wakes Daytona, opens fresh browseHold -> read succeeds!
				await desk.run((rpc) => rpc["files.wake"]({ machineId: mA, spaceId: sId }));
				const recovered = await desk.run((rpc) =>
					rpc["files.read"]({ machineId: mA, spaceId: sId, path: "orb.txt" }),
				);
				expect(recovered.content).toBe("orb-daytona\n");

				await match("files.machines.daytona", {
					beforeStop: beforeStop.content.trim(),
					afterExternalStop: {
						ok: afterExternalStop.ok,
						reason: "reason" in afterExternalStop ? afterExternalStop.reason : undefined,
					},
					recovered: recovered.content.trim(),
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
