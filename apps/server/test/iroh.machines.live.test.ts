/* @effect-diagnostics nodeBuiltinImport:off -- the suite drives three OrbStack Linux machines, real Relay, and real iroh-relay 1.6.0. */
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Schema } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clerkUser, newRun, secretKey, startRelay } from "../../../infra/relay/test/utils.ts";
import * as Client from "../../../packages/codework/src/server/client.ts";
import * as Contract from "../../../packages/codework/src/server/contract.ts";
import * as Iroh from "../src/iroh.ts";
import { app, cleanup, freePort, query, snapshot, tempDir, waitFor, watchOf } from "./fixtures/apps.ts";
import { available, ensure, machine } from "./machines/orb.ts";

/*
 * Three-machine OrbStack simulation for Iroh P2P transport and Relay-authorized view-only workspace access:
 * - Unregistered machine paired over Iroh only (vouched via /v1/endpoints, admitted by /v1/iroh/auth),
 *   continuing seamlessly when all non-DNS UDP is dropped (forcing the relayed path through iroh-relay 1.6.0).
 * - Registered machines linked to shared workspaces: non-owner member reads live over Iroh, while writes
 *   (`thread.prompt`), cross-account impersonation, reserved `local` claims, and unbound attacker keys fail.
 * - All four revocation paths (unlink machine, remove member, delete workspace, CLI `codework machine unregister`)
 *   drop the member within the authority window, and `machine.json` keeps zero workspace state.
 * - Home backup restore preserves machine id & links; rebuilt home takes the id back via `--machine-id`
 *   only on owner approval (non-owner refused), while the old machine gets `MachineRevoked` and drops actors.
 * - The owner's signed-in desktop controls its registered, unpaired machines without pairing (owner rows,
 *   full sync, writes), keeps a paired machine paired, and loses the owner connection on unregister.
 * - Relay outage fails closed for members and owners within answer life while paired root traffic continues.
 */

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const findIrohRelay = (): string | undefined => {
	const candidates = [process.env.IROH_RELAY_BIN, join(repoRoot, ".scratch/iroh-target/release/iroh-relay")];
	for (const candidate of candidates) {
		if (candidate !== undefined && candidate !== "" && existsSync(candidate)) return candidate;
	}
	const lookup = spawnSync("which", ["iroh-relay"], { encoding: "utf8" });
	if (lookup.status === 0) {
		const found = lookup.stdout.trim();
		if (found !== "" && existsSync(found)) return found;
	}
	return undefined;
};

const irohRelayBin = findIrohRelay();
const canRun = available && secretKey !== undefined && irohRelayBin !== undefined;

const cwA = machine("cw-a");
const cwB = machine("cw-b");
const cwC = machine("cw-c");
const machines = [cwA, cwB, cwC] as const;

const tcpOpen = (port: number) =>
	new Promise<boolean>((resolve) => {
		const socket = tcpConnect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => {
			socket.destroy();
			resolve(false);
		});
	});

const decodeMachines = Schema.decodeUnknownSync(Schema.Array(Relay.Machine));

const failureTag = (exit: Exit.Exit<unknown, unknown>): string => {
	if (Exit.isSuccess(exit)) return "ok";
	const failure = Cause.findErrorOption(exit.cause);
	if (Option.isSome(failure)) {
		const err = failure.value as { readonly _tag?: string; readonly reason?: string };
		if (err._tag !== undefined) return err.reason !== undefined ? `${err._tag}:${err.reason}` : err._tag;
	}
	return "defect";
};

const cliBin = (m: ReturnType<typeof machine>) =>
	`PATH="$HOME/.local/node/bin:$PATH" CODEWORK_HOME_DIR=${m.cwHome} node --conditions=development "$HOME/codework/packages/codework/src/index.ts"`;

describe.skipIf(!canRun)("three-machine OrbStack Iroh P2P and Relay authorization simulation", () => {
	const run = newRun();
	const irohAuthToken = `orb-iroh-${randomBytes(8).toString("hex")}`;
	let relay: Awaited<ReturnType<typeof startRelay>>;
	let owner: Awaited<ReturnType<typeof clerkUser>>;
	let member: Awaited<ReturnType<typeof clerkUser>>;
	let irohRelayProc: ChildProcess | undefined;
	let irohRelayPort = 0;
	let macRelayUrl = "";
	let vmRelayUrl = "";
	let vmIrohRelayUrl = "";
	let macIrohRelayUrl = "";
	let ownerAccountId = "";
	let memberAccountId = "";

	const asUser = async (
		who: Awaited<ReturnType<typeof clerkUser>>,
		path: string,
		init: RequestInit = {},
	): Promise<Response> =>
		fetch(`${macRelayUrl}${path}`, {
			...init,
			headers: { authorization: `Bearer ${await who.token()}`, "content-type": "application/json" },
		});

	const resetHome = (m: ReturnType<typeof machine>) => m.sh(`rm -rf ${m.cwHome} && mkdir -p ${m.cwHome}`);

	const startVm = (m: ReturnType<typeof machine>) =>
		m.start({
			CODEWORK_RELAY_URL: vmRelayUrl,
			CODEWORK_IROH_RELAYS: vmIrohRelayUrl,
			CODEWORK_FIXTURE_HOST: m.name,
			CODEWORK_FIXTURE_AUTHORITY_MS: "500,1500,250",
		});

	const bindDesk = async (
		desk: Awaited<ReturnType<typeof app>>,
		who: Awaited<ReturnType<typeof clerkUser>>,
		accountId: string,
		extraVouch?: ReadonlyArray<string>,
	) => {
		const proof = await desk.run((rpc) =>
			rpc["servers.endpointProof"](extraVouch === undefined ? { accountId } : { accountId, extraVouch }),
		);
		const res = await asUser(who, "/v1/endpoints", {
			method: "POST",
			body: JSON.stringify({ jws: proof.jws, vouch: proof.vouches }),
		});
		expect(res.status).toBe(200);
		return proof.endpointId;
	};

	const bindKey = async (key: Jws.PrivateKey, who: Awaited<ReturnType<typeof clerkUser>>, accountId: string) => {
		const jws = await Effect.runPromise(
			Jws.sign({ op: "endpoint.bind", sub: accountId, iat: Date.now() }, key, { embed: true }),
		);
		const res = await asUser(who, "/v1/endpoints", {
			method: "POST",
			body: JSON.stringify({ jws }),
		});
		expect(res.status).toBe(200);
		return Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(key)));
	};

	const dialActor = async (
		key: Jws.PrivateKey,
		endpointId: string,
		actor: { readonly id: string; readonly scope: string },
		use?: (client: Client.Client) => Effect.Effect<unknown, unknown>,
	) => {
		const provider = ConfigProvider.fromEnv({ env: { CODEWORK_IROH_RELAYS: macIrohRelayUrl } });
		const program = Effect.scoped(
			Effect.gen(function* () {
				const iroh = yield* Iroh.Service;
				const { socket } = yield* iroh.connect({
					target: { endpointId, relayUrl: macIrohRelayUrl },
					hello: { type: "hello", protocol: 1, kind: "actor", actor },
				});
				if (use === undefined) return "connected";
				const protocol = RpcClient.layerProtocolSocket().pipe(
					Layer.provide(Layer.succeed(Socket.Socket, socket)),
					Layer.provide(RpcSerialization.layerNdjson),
				);
				return yield* Effect.gen(function* () {
					const client = yield* RpcClient.make(Contract.Api);
					return yield* use(client);
				}).pipe(Effect.provide(protocol));
			}),
		).pipe(Effect.provide(Iroh.layer(key)), Effect.provide(ConfigProvider.layer(provider)));
		return Effect.runPromiseExit(program);
	};

	const registerVm = async (
		m: ReturnType<typeof machine>,
		approver: Awaited<ReturnType<typeof clerkUser>>,
		machineIdFlag?: string,
	) => {
		const flag = machineIdFlag === undefined ? "" : ` --machine-id ${machineIdFlag}`;
		const out = await m.sh(
			`CODEWORK_RELAY_URL=${vmRelayUrl} ${cliBin(m)} machine register${flag} > ${m.cwHome}/connect.log 2>&1 &
			PID=$!
			for _ in $(seq 1 100); do
				CODE=$(grep -oE 'code [A-Z0-9-]+' ${m.cwHome}/connect.log | awk '{print $2}' | head -n1 || true)
				if [ -n "$CODE" ]; then echo "$CODE"; exit 0; fi
				if ! kill -0 $PID 2>/dev/null; then cat ${m.cwHome}/connect.log >&2; exit 1; fi
				sleep 0.1
			done
			cat ${m.cwHome}/connect.log >&2; exit 1`,
		);
		const userCode = out.trim();
		const inspectRes = await asUser(approver, "/v1/machines/inspect", {
			method: "POST",
			body: JSON.stringify({ userCode }),
		});
		if (inspectRes.status !== 200) return { approveStatus: inspectRes.status, machineId: null as string | null };
		const { keyId } = (await inspectRes.json()) as { keyId: string };
		const approveRes = await asUser(approver, "/v1/machines/approve", {
			method: "POST",
			body: JSON.stringify({ userCode, keyId }),
		});
		if (approveRes.status !== 200) return { approveStatus: approveRes.status, machineId: null as string | null };
		await waitFor(async () => {
			const log = await m.sh(`cat ${m.cwHome}/connect.log 2>/dev/null || true`);
			return log.includes("Registered machine") ? true : undefined;
		}, `${m.name} connect completion`);
		const info = (await m.drive([["machine.info", {}]]))[0] as { id: string; relay: { url: string } | null };
		return { approveStatus: approveRes.status, machineId: info.id };
	};

	const createWorkspace = async (name: string) => {
		const res = await asUser(owner, "/v1/workspaces", { method: "POST", body: JSON.stringify({ name }) });
		expect(res.status).toBe(200);
		return (await res.json()) as { id: string; name: string; slug: string };
	};

	const addMemberToWorkspace = (workspaceId: string, accountId: string) => {
		relay.query(
			`INSERT INTO member (workspace_id, account_id, role) VALUES ('${workspaceId}', '${accountId}', 'member') ON CONFLICT DO NOTHING`,
		);
	};

	const removeMemberFromWorkspace = (workspaceId: string, accountId: string) => {
		relay.query(`DELETE FROM member WHERE workspace_id = '${workspaceId}' AND account_id = '${accountId}'`);
	};

	const linkMachine = async (workspaceId: string, machineId: string) => {
		const res = await asUser(owner, `/v1/workspaces/${workspaceId}/machines`, {
			method: "POST",
			body: JSON.stringify({ machineId }),
		});
		expect(res.status).toBe(200);
	};

	const unlinkMachine = async (workspaceId: string, machineId: string) => {
		const res = await asUser(owner, `/v1/workspaces/${workspaceId}/machines/${machineId}`, {
			method: "DELETE",
		});
		expect(res.status).toBe(204);
	};

	const deleteWorkspace = (workspaceId: string) => {
		relay.query(`DELETE FROM workspace WHERE id = '${workspaceId}'`);
	};

	beforeAll(async () => {
		relay = await startRelay(run, { HOST: "0.0.0.0", IROH_AUTH_TOKEN: irohAuthToken });
		const relayPort = new URL(relay.base).port;
		macRelayUrl = `http://127.0.0.1:${relayPort}`;
		vmRelayUrl = `http://host.orb.internal:${relayPort}`;

		irohRelayPort = await freePort();
		vmIrohRelayUrl = `http://host.orb.internal:${irohRelayPort}`;
		macIrohRelayUrl = `http://127.0.0.1:${irohRelayPort}`;
		const relayDir = tempDir("orb-iroh-relay");
		const cfgPath = join(relayDir, "relay.toml");
		writeFileSync(
			cfgPath,
			[
				"enable_relay = true",
				"enable_quic_addr_discovery = false",
				`http_bind_addr = "0.0.0.0:${irohRelayPort}"`,
				"enable_metrics = false",
				"",
				"[access.http]",
				`url = "${macRelayUrl}/v1/iroh/auth"`,
				"",
			].join("\n"),
		);
		irohRelayProc = spawn(irohRelayBin!, ["--dev", "--config-path", cfgPath], {
			env: { ...process.env, IROH_RELAY_HTTP_BEARER_TOKEN: irohAuthToken, RUST_LOG: "warn" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		await waitFor(async () => ((await tcpOpen(irohRelayPort)) ? true : undefined), "iroh-relay listening");

		[owner, member] = await Promise.all([clerkUser(`${run}-owner`), clerkUser(`${run}-member`)]);
		ownerAccountId = ((await (await asUser(owner, "/v1/me")).json()) as Relay.Me).account.id;
		memberAccountId = ((await (await asUser(member, "/v1/me")).json()) as Relay.Me).account.id;

		await Promise.all(machines.map((m) => ensure(m.name)));
		await Promise.all(machines.map((m) => m.setup()));
		await Promise.all(
			machines.map(async (m) => {
				await m.net("restore").catch(() => undefined);
				await m.net("udp-restore").catch(() => undefined);
				await m.stop("KILL").catch(() => undefined);
				await resetHome(m);
				await startVm(m);
			}),
		);
	}, 600_000);

	afterAll(async () => {
		await Promise.all(
			machines.map(async (m) => {
				await m.net("restore").catch(() => undefined);
				await m.net("udp-restore").catch(() => undefined);
				await m.stop("KILL").catch(() => undefined);
			}),
		);
		await cleanup();
		if (irohRelayProc !== undefined && irohRelayProc.exitCode === null) irohRelayProc.kill("SIGKILL");
		await Promise.all([owner?.remove().catch(() => undefined), member?.remove().catch(() => undefined)]);
		relay?.stop();
	}, 120_000);

	it("exercises P2P direct/relayed paths, unregistered pairing, owner and view-only access, all revocations, backup/rebuild, and Relay outage across three machines", async () => {
		const ownerHome = tempDir("orb-owner-desk");
		const memberHome = tempDir("orb-member-desk");
		const ownerDesk = await app(ownerHome, { CODEWORK_IROH_RELAYS: macIrohRelayUrl });
		const memberDesk = await app(memberHome, { CODEWORK_IROH_RELAYS: macIrohRelayUrl });

		// 1. Pair with unregistered cw-a purely by Endpoint ID (vouched via /v1/endpoints), direct then UDP-cut relayed.
		const aPair = (await cwA.drive([["device.pair", {}]]))[0] as {
			code: string;
			endpointId: string;
			irohRelayUrl: string | null;
		};
		await bindDesk(ownerDesk, owner, ownerAccountId, [aPair.endpointId]);
		const ownerAId = await ownerDesk.run((rpc) =>
			rpc["servers.add"]({ kind: "remote", irohEndpointId: aPair.endpointId, code: aPair.code }),
		);
		const watchOwnerA = watchOf(ownerDesk, ownerAId);
		await watchOwnerA("unregistered cw-a online over Iroh", (s) => s.online);

		const aSes1 = (
			await cwA.drive([["session.create", { directory: cwA.cwHome, title: "direct-iroh-session" }]])
		)[0] as { session: { id: string } };
		await waitFor(
			() =>
				query(ownerHome, "SELECT id FROM session WHERE id = ? AND machine_id = ?", aSes1.session.id, ownerAId)[0]
					? true
					: undefined,
			"direct Iroh session synced to owner",
		);

		// Drop ALL non-DNS UDP on cw-a: forces relayed transport through iroh-relay 1.6.0.
		await cwA.net("udp-cut");
		const aSes2 = (
			await cwA.drive([["session.create", { directory: cwA.cwHome, title: "relayed-iroh-session" }]])
		)[0] as { session: { id: string } };
		await waitFor(
			() =>
				query(ownerHome, "SELECT id FROM session WHERE id = ? AND machine_id = ?", aSes2.session.id, ownerAId)[0]
					? true
					: undefined,
			"UDP-cut relayed Iroh session synced to owner",
			25_000,
		);
		await cwA.net("udp-restore");

		// 2. Register cw-a, cw-b, cw-c under owner; link cw-a & cw-b to shared workspace Team; member reads live & writes refused.
		const regA = await registerVm(cwA, owner);
		const regB = await registerVm(cwB, owner);
		const regC = await registerVm(cwC, owner);
		expect(regA.approveStatus).toBe(200);
		expect(regB.approveStatus).toBe(200);
		expect(regC.approveStatus).toBe(200);
		const aMachineId = regA.machineId!;
		const bMachineId = regB.machineId!;
		const cMachineId = regC.machineId!;

		const team1 = await createWorkspace("Orb Team 1");
		addMemberToWorkspace(team1.id, memberAccountId);
		await linkMachine(team1.id, aMachineId);
		await linkMachine(team1.id, bMachineId);

		// Verify machine.json on cw-a has zero workspace traces.
		const aMachineJson = await cwA.sh(`cat ${cwA.cwHome}/machine.json`);
		const aMachineParsed = JSON.parse(aMachineJson) as Record<string, unknown>;
		const machineJsonHasWorkspace = "workspaces" in aMachineParsed || aMachineJson.includes(team1.id);

		// Verify Relay returns cw-a and cw-b for Team 1 with their iroh-relay URLs.
		const team1Machines = decodeMachines(await (await asUser(member, `/v1/workspaces/${team1.id}/machines`)).json());
		const aEndpointId = team1Machines.find((m) => m.id === aMachineId)!.endpointId;
		const bEndpointId = team1Machines.find((m) => m.id === bMachineId)!.endpointId;

		// Bind member desktop + reconcile Team 1 machines as read-only member rows.
		await bindDesk(memberDesk, member, memberAccountId);
		await memberDesk.run((rpc) =>
			rpc["servers.reconcileRelay"]({
				accountId: memberAccountId,
				entries: team1Machines.map((m) => ({
					access: "member" as const,
					workspaceId: team1.id,
					machineId: m.id,
					name: m.givenName ?? m.localHostName,
					endpointId: m.endpointId,
					irohRelayUrl: macIrohRelayUrl,
				})),
			}),
		);

		const bSes = (
			await cwB.drive([["session.create", { directory: cwB.cwHome, title: "cw-b-team-session" }]])
		)[0] as { session: { id: string } };
		await waitFor(
			() =>
				query(memberHome, "SELECT id FROM session WHERE id IN (?, ?)", aSes2.session.id, bSes.session.id).length ===
				2
					? true
					: undefined,
			"member synced sessions from both cw-a and cw-b over Iroh",
			25_000,
		);

		// Member write (`thread.prompt`) refused with Forbidden over a real Iroh actor connection.
		const memberDirectKey = await Effect.runPromise(Jws.generate());
		await bindKey(memberDirectKey, member, memberAccountId);
		const writeExit = await dialActor(memberDirectKey, aEndpointId, { id: memberAccountId, scope: team1.id }, (rpc) =>
			rpc["thread.prompt"]({
				sessionId: aSes1.session.id as never,
				text: "must-be-refused",
			}),
		);
		const memberWriteResult = failureTag(writeExit);

		// 3. Impersonation, reserved `local` claims, and unbound attacker key all refused.
		const impersonateOwnerExit = await dialActor(memberDirectKey, aEndpointId, {
			id: ownerAccountId,
			scope: team1.id,
		});
		const claimLocalExit = await dialActor(memberDirectKey, aEndpointId, {
			id: "local",
			scope: "local",
		});
		const attackerKey = await Effect.runPromise(Jws.generate());
		// Vouch attacker on relay so it reaches cw-a's Door, proving Door + Relay check still refuse unbound keys.
		const attackerEndpoint = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(attackerKey)));
		await asUser(owner, "/v1/endpoints", {
			method: "POST",
			body: JSON.stringify({ vouch: [attackerEndpoint] }),
		});
		const attackerExit = await dialActor(attackerKey, aEndpointId, {
			id: memberAccountId,
			scope: team1.id,
		});

		// Helper: open a live actor stream and wait for it to close once revoked.
		const openWatchedActor = async (
			endpointId: string,
			scope: string,
			who: { readonly key: Jws.PrivateKey; readonly id: string } = { key: memberDirectKey, id: memberAccountId },
		) => {
			let closed = false;
			const provider = ConfigProvider.fromEnv({ env: { CODEWORK_IROH_RELAYS: macIrohRelayUrl } });
			const controller = new AbortController();
			const running = Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const iroh = yield* Iroh.Service;
						const { socket } = yield* iroh.connect({
							target: { endpointId, relayUrl: macIrohRelayUrl },
							hello: { type: "hello", protocol: 1, kind: "actor", actor: { id: who.id, scope } },
						});
						const reader = yield* socket.reader;
						while (true) {
							const exit = yield* Effect.exit(reader.pull);
							if (Exit.isFailure(exit)) {
								closed = true;
								return;
							}
						}
					}),
				).pipe(Effect.provide(Iroh.layer(who.key)), Effect.provide(ConfigProvider.layer(provider))),
				{ signal: controller.signal },
			).catch(() => {
				closed = true;
			});
			// Confirm the stream is admitted and stays open briefly before revocation.
			await new Promise((r) => setTimeout(r, 400));
			expect(closed).toBe(false);
			return {
				waitClosed: (what: string) => waitFor(() => (closed ? true : undefined), what, 8_000),
				abort: async () => {
					controller.abort();
					await running;
				},
			};
		};

		// 3b. The owner's desktop reconciles its own inventory: cw-b and cw-c become owner rows without pairing
		//     and sync like paired ones; cw-a, already paired, stays paired with no owner row beside it.
		const ownerPersonal = ((await (await asUser(owner, "/v1/me")).json()) as Relay.Me).workspaces.find(
			Relay.isPersonalWorkspace,
		)!;
		const reconcileOwned = async () => {
			const owned = decodeMachines(await (await asUser(owner, "/v1/machines")).json());
			await ownerDesk.run((rpc) =>
				rpc["servers.reconcileRelay"]({
					accountId: ownerAccountId,
					entries: owned.map((m) => ({
						access: "owner" as const,
						workspaceId: ownerPersonal.id,
						machineId: m.id,
						name: m.givenName ?? m.localHostName,
						endpointId: m.endpointId,
						irohRelayUrl: macIrohRelayUrl,
					})),
				}),
			);
			return owned;
		};
		const ownedList = await reconcileOwned();
		const ownerRowOf = (machineId: string) =>
			query(ownerHome, "SELECT id FROM machine WHERE access_mode = 'owner' AND identity = ?", machineId)[0]?.id as
				| string
				| undefined;
		const ownerCRowId = ownerRowOf(cMachineId)!;
		const cOwnerSes = (
			await cwC.drive([["session.create", { directory: cwC.cwHome, title: "cw-c-owner-session" }]])
		)[0] as { session: { id: string } };
		await waitFor(
			() =>
				query(
					ownerHome,
					"SELECT id FROM session WHERE id = ? AND machine_id = ?",
					cOwnerSes.session.id,
					ownerCRowId,
				)[0]
					? true
					: undefined,
			"owner synced cw-c over an owner row without pairing",
			25_000,
		);
		const ownerDirectKey = await Effect.runPromise(Jws.generate());
		await bindKey(ownerDirectKey, owner, ownerAccountId);
		const ownedCEndpoint = ownedList.find((m) => m.id === cMachineId)!.endpointId;
		const ownerWriteExit = await dialActor(
			ownerDirectKey,
			ownedCEndpoint,
			{ id: ownerAccountId, scope: ownerPersonal.id },
			(rpc) => rpc["session.create"]({}),
		);
		const ownerDeviceListExit = await dialActor(
			ownerDirectKey,
			ownedCEndpoint,
			{ id: ownerAccountId, scope: ownerPersonal.id },
			(rpc) => rpc["device.list"]({}),
		);
		const ownerAccess = {
			ownerRowForB: ownerRowOf(bMachineId) !== undefined,
			ownerRowForC: true,
			noOwnerRowForPairedA: ownerRowOf(aMachineId) === undefined,
			pairedAStays: query(ownerHome, "SELECT access_mode FROM machine WHERE id = ?", ownerAId)[0]?.access_mode,
			cSynced: true,
			write: failureTag(ownerWriteExit),
			deviceList: failureTag(ownerDeviceListExit),
		};

		// 4a. Unlink cw-a -> active member drops within answer life.
		const connUnlink = await openWatchedActor(aEndpointId, team1.id);
		await unlinkMachine(team1.id, aMachineId);
		await connUnlink.waitClosed("member dropped after unlink");
		await connUnlink.abort();

		// 4b. Remove member from team1 -> active member on cw-b drops within answer life.
		const connRemoveMember = await openWatchedActor(bEndpointId, team1.id);
		removeMemberFromWorkspace(team1.id, memberAccountId);
		await connRemoveMember.waitClosed("member dropped after removal");
		await connRemoveMember.abort();

		// 4c. Delete workspace -> active member on cw-b drops within answer life.
		const team2 = await createWorkspace("Orb Team 2");
		addMemberToWorkspace(team2.id, memberAccountId);
		await linkMachine(team2.id, bMachineId);
		const connDeleteWs = await openWatchedActor(bEndpointId, team2.id);
		deleteWorkspace(team2.id);
		await connDeleteWs.waitClosed("member dropped after workspace delete");
		await connDeleteWs.abort();

		// 4d. Unregister cw-c via CLI `codework machine unregister` -> active member drops immediately and machine.json clears relay.
		const team3 = await createWorkspace("Orb Team 3");
		addMemberToWorkspace(team3.id, memberAccountId);
		await linkMachine(team3.id, cMachineId);
		const team3Machines = decodeMachines(await (await asUser(member, `/v1/workspaces/${team3.id}/machines`)).json());
		const cEndpointId = team3Machines.find((m) => m.id === cMachineId)!.endpointId;
		const connDeregister = await openWatchedActor(cEndpointId, team3.id);
		const ownerDeregister = await openWatchedActor(cEndpointId, ownerPersonal.id, {
			key: ownerDirectKey,
			id: ownerAccountId,
		});
		await cwC.sh(`CODEWORK_RELAY_URL=${vmRelayUrl} ${cliBin(cwC)} machine unregister`);
		await connDeregister.waitClosed("member dropped after CLI unregister");
		await connDeregister.abort();
		await ownerDeregister.waitClosed("owner dropped after CLI unregister");
		await ownerDeregister.abort();
		// Unregistered, cw-c leaves the owner's inventory, and its owner row goes with it.
		await reconcileOwned();
		const ownerRowAfterUnregister = ownerRowOf(cMachineId) !== undefined;
		const cInfoAfterDisconnect = (await cwC.drive([["machine.info", {}]]))[0] as { relay: unknown };

		// 5. Backup & restore cw-b preserves machineId & links; rebuilt cw-c takes cw-b's machineId on owner approval (member refused),
		//    and old cw-b gets MachineRevoked and clears its local relay state.
		await linkMachine(team3.id, bMachineId);
		await cwB.sh(`tar -C ${cwB.cwHome} -cf /tmp/cw-b-backup.tar .`);
		await cwB.stop("TERM");
		await resetHome(cwB);
		await cwB.sh(`tar -C ${cwB.cwHome} -xf /tmp/cw-b-backup.tar && rm -f /tmp/cw-b-backup.tar`);
		await startVm(cwB);
		const bInfoAfterRestore = (await cwB.drive([["machine.info", {}]]))[0] as {
			id: string;
			relay: { url: string } | null;
		};

		// Rebuild cw-c with a fresh key and reclaim cw-b's UUID via `--machine-id`.
		await cwC.stop("TERM");
		await resetHome(cwC);
		await startVm(cwC);
		const nonOwnerReplace = await registerVm(cwC, member, bMachineId);
		const ownerReplace = await registerVm(cwC, owner, bMachineId);
		expect(ownerReplace.approveStatus).toBe(200);

		// Links stayed on bMachineId, now pointing to cw-c's new endpointId.
		const team3AfterReplace = decodeMachines(
			await (await asUser(member, `/v1/workspaces/${team3.id}/machines`)).json(),
		);
		const replacedRow = team3AfterReplace.find((m) => m.id === bMachineId)!;
		const replacedSwappedEndpoint = replacedRow.endpointId !== bEndpointId;

		// Old cw-b (holding the superseded key) hits MachineRevoked on next check and clears its local relay state.
		const oldBCheck = await dialActor(memberDirectKey, bEndpointId, { id: memberAccountId, scope: team3.id });
		const oldBClearedRelay = await waitFor(async () => {
			const info = (await cwB.drive([["machine.info", {}]]))[0] as { relay: unknown };
			return info.relay === null ? true : undefined;
		}, "old cw-b cleared local relay after MachineRevoked");

		// 6. Relay down: member drops fail-closed within answer life while owner's paired root connection carries on.
		await linkMachine(team3.id, aMachineId);
		const connRelayOutage = await openWatchedActor(aEndpointId, team3.id);
		const ownerRelayOutage = await openWatchedActor(aEndpointId, ownerPersonal.id, {
			key: ownerDirectKey,
			id: ownerAccountId,
		});
		await relay.down();
		await connRelayOutage.waitClosed("member failed closed while Relay down");
		await connRelayOutage.abort();
		await ownerRelayOutage.waitClosed("owner failed closed while Relay down");
		await ownerRelayOutage.abort();

		// Owner's paired root connection on cw-a continues syncing while Relay is down.
		const aSesOutage = (
			await cwA.drive([["session.create", { directory: cwA.cwHome, title: "root-during-relay-outage" }]])
		)[0] as {
			session: { id: string };
		};
		await waitFor(
			() =>
				query(
					ownerHome,
					"SELECT id FROM session WHERE id = ? AND machine_id = ?",
					aSesOutage.session.id,
					ownerAId,
				)[0]
					? true
					: undefined,
			"owner root sync continued while Relay down",
		);
		await relay.up();

		await snapshot("iroh.machines.live", {
			unregisteredPairDirectAndRelayed: {
				directSynced: true,
				udpCutRelayedSynced: true,
			},
			machineJsonHasWorkspace,
			memberWriteResult,
			rejectedActors: {
				impersonateOwner: failureTag(impersonateOwnerExit),
				claimLocal: failureTag(claimLocalExit),
				unboundAttacker: failureTag(attackerExit),
			},
			ownerAccess,
			revocations: {
				unlinkDropped: true,
				removeMemberDropped: true,
				deleteWorkspaceDropped: true,
				cliDisconnectDropped: true,
				cRelayAfterDisconnect: cInfoAfterDisconnect.relay,
				ownerDroppedOnUnregister: true,
				ownerRowAfterUnregister,
			},
			backupAndRebuild: {
				restorePreservedId: bInfoAfterRestore.id === bMachineId,
				restoreKeptRelay: bInfoAfterRestore.relay !== null,
				nonOwnerReplaceStatus: nonOwnerReplace.approveStatus,
				ownerReplaceStatus: ownerReplace.approveStatus,
				replacedSwappedEndpoint,
				oldBCheck: failureTag(oldBCheck),
				oldBClearedRelay,
			},
			relayOutage: {
				memberFailedClosed: true,
				ownerFailedClosed: true,
				rootContinued: true,
			},
		});
	}, 240_000);
});
