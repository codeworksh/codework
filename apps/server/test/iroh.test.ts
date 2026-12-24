/* @effect-diagnostics nodeBuiltinImport:off -- the suite uses temp dirs and a local mock Relay HTTP server. */
import { Contract } from "@codeworksh/contract";
import { Iroh as IrohWire } from "@codeworksh/schema/iroh";
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { NodeServices } from "@effect/platform-node";
import type { Endpoint } from "@number0/iroh";
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { RpcClient, RpcSerialization, RpcTest } from "effect/rpc";
import { Socket } from "effect/socket";
import { SqlClient } from "effect/sql";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vite-plus/test";
import { immediateOpen } from "../../../packages/harness/test/fixtures/llm.ts";
import * as MachineFile from "../../../packages/codework/src/machine/file.ts";
import * as Authority from "../../../packages/codework/src/server/authority.ts";
import * as HostContract from "../../../packages/codework/src/server/contract.ts";
import * as HostIroh from "../../../packages/codework/src/server/iroh.ts";
import loadHostBinding from "../../../packages/codework/src/server/iroh-binding.ts";
import * as HostServer from "../../../packages/codework/src/server/server.ts";
import { connect as connectHost } from "../../../packages/codework/test/utils/client.ts";
import { testModel } from "../../../packages/codework/test/utils/model.ts";
import * as Codework from "../src/codework.ts";
import * as Db from "../src/db.ts";
import * as Event from "../src/event.ts";
import * as Handlers from "../src/handlers.ts";
import * as Health from "../src/health.ts";
import * as Iroh from "../src/iroh.ts";
import loadAppBinding from "../src/iroh-binding.ts";
import * as Kv from "../src/kv.ts";
import * as Migrator from "../src/migrator.ts";
import * as Servers from "../src/servers.ts";
import * as Sync from "../src/sync.ts";
import * as UiMcp from "../src/uimcp.ts";

process.env.CODEWORK_MODELS_FILE ??= fileURLToPath(new URL("../../../models.gen.json", import.meta.url));

const tempDir = (name: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `codework-app-iroh-${name}-`)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const closedPort = () =>
	new Promise<number>((resolve) => {
		const server = createNetServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

const waitFor = async <A>(read: () => A | undefined | Promise<A | undefined>, what: string, timeout = 15_000) => {
	const until = Date.now() + timeout;
	while (Date.now() < until) {
		const value = await read();
		if (value !== undefined) return value;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${what}`);
};

const startMockRelay = async (
	machinePublicKey: Jws.PublicKey,
	decide: (claims: Relay.CheckClaims) => Relay.CheckResult,
) => {
	const checks: Array<Relay.CheckClaims> = [];
	const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Relay.SignedRequest));
	const decodeCheck = Schema.decodeUnknownEffect(Relay.CheckClaims);

	const readBody = (req: IncomingMessage) =>
		new Promise<string>((resolve, reject) => {
			const chunks: Array<Buffer> = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		void (async () => {
			const body = await readBody(req);
			if (req.url === "/v1/machines/check" && req.method === "POST") {
				const parsed = await Effect.runPromise(
					decodeBody(body).pipe(
						Effect.flatMap(({ jws }) => Jws.verify(jws, machinePublicKey)),
						Effect.flatMap(decodeCheck),
						Effect.option,
					),
				);
				if (Option.isNone(parsed)) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ _tag: "Relay.Unauthorized", message: "Invalid signature" }));
					return;
				}
				checks.push(parsed.value);
				const answer = decide(parsed.value);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(answer));
				return;
			}
			res.writeHead(404);
			res.end();
		})();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as AddressInfo;
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return { url: `http://127.0.0.1:${addr.port}`, checks };
};

const fastAuthority: Authority.Timings = {
	refreshInterval: "150 millis",
	answerLife: "450 millis",
	negativeCacheTtl: "100 millis",
	requestTimeout: "200 millis",
};

const hostLayer = (home: string, onEndpoint: (endpoint: Endpoint) => void) =>
	HostServer.layer({
		host: "127.0.0.1",
		port: 0,
		harness: { home, hostCwd: home, database: join(home, "store.db"), plugins: [], llm: immediateOpen() },
	}).pipe(
		Layer.provide(NodeServices.layer),
		Layer.provide(Layer.succeed(HostIroh.Testing, { offline: true, load: loadHostBinding, watch: onEndpoint })),
		Layer.provide(Layer.succeed(Authority.Config, fastAuthority)),
	);

const appLayer = (dbPath: string, directAddrsOf: (endpointId: string) => ReadonlyArray<string> | undefined) => {
	const db = Db.layer(dbPath);
	const servers = Servers.layer.pipe(
		Layer.provide(Layer.succeed(Iroh.Testing, { offline: true, load: loadAppBinding, directAddrsOf })),
	);
	const core = Layer.merge(Health.layer, UiMcp.layer).pipe(
		Layer.provideMerge(Sync.layer),
		Layer.provideMerge(Migrator.layer()),
		Layer.provideMerge(Layer.mergeAll(Event.layer, Kv.layer, Codework.layer)),
	);
	return Handlers.layer.pipe(
		Layer.provideMerge(core),
		Layer.provideMerge(servers),
		Layer.provideMerge(db),
		Layer.provide(NodeServices.layer),
	);
};

it("pairs over Iroh, falls back from dead direct URLs, reconciles owner and member rows, rotates scopes, upgrades in place, and cleans up on sign-out", async () => {
	// Two remote host machines: A (paired over Iroh + fallback test) and B (workspace member -> upgraded in place to paired).
	const homeA = tempDir("host-a");
	const homeB = tempDir("host-b");
	const homeC = tempDir("host-c");
	const appDir = tempDir("app");

	const idB = await Effect.runPromise(MachineFile.identity(homeB).pipe(Effect.provide(NodeServices.layer)));
	let allowedScopes = new Set(["ws_team"]);
	const relay = await startMockRelay(Jws.publicOf(idB.key), (claims) =>
		allowedScopes.has(claims.actor.scope) ? { allowed: true, access: "view", name: "Teammate" } : { allowed: false },
	);
	await Effect.runPromise(
		MachineFile.update(homeB, {}, (m) => Effect.succeed({ ...m, relay: { url: relay.url } })).pipe(
			Effect.provide(NodeServices.layer),
		),
	);
	// Machine C is registered to the signed-in account: Relay answers owner whatever the scope.
	const idC = await Effect.runPromise(MachineFile.identity(homeC).pipe(Effect.provide(NodeServices.layer)));
	const ownerRelay = await startMockRelay(Jws.publicOf(idC.key), (claims) =>
		claims.actor.id === "acct_member" ? { allowed: true, access: "owner", name: "Me" } : { allowed: false },
	);
	await Effect.runPromise(
		MachineFile.update(homeC, {}, (m) => Effect.succeed({ ...m, relay: { url: ownerRelay.url } })).pipe(
			Effect.provide(NodeServices.layer),
		),
	);

	const endpoints = new Map<string, Endpoint>();
	const directAddrsOf = (endpointId: string) => endpoints.get(endpointId)?.addr().directAddresses();

	const result = await Effect.gen(function* () {
		yield* Layer.build(hostLayer(homeA, (ep) => void endpoints.set(ep.id().toString(), ep)));
		yield* Layer.build(hostLayer(homeB, (ep) => void endpoints.set(ep.id().toString(), ep)));
		yield* Layer.build(hostLayer(homeC, (ep) => void endpoints.set(ep.id().toString(), ep)));
		const appCtx = yield* Layer.build(appLayer(join(appDir, "app.db"), directAddrsOf));

		return yield* Effect.scoped(
			Effect.gen(function* () {
				const hostA = yield* connectHost(homeA);
				const hostB = yield* connectHost(homeB);
				const hostC = yield* connectHost(homeC);
				const sessionA = yield* hostA["session.create"]({});
				const sessionB = yield* hostB["session.create"]({});
				const pairInfoA = yield* hostA["device.pair"]({});
				const pairInfoB = yield* hostB["device.pair"]({});
				const machineInfoB = yield* hostB["machine.info"]({});

				const rpc = yield* RpcTest.makeClient(Contract.Api).pipe(Effect.provideContext(appCtx));
				const sql = Context.get(appCtx, SqlClient.SqlClient);

				// 1. servers.endpointProof signs a valid endpoint.bind JWS with the desktop's device key.
				const proof = yield* rpc["servers.endpointProof"]({
					accountId: "acct_member",
					extraVouch: [pairInfoA.endpointId],
				});
				const proofHeader = yield* Jws.peek(proof.jws);
				const proofKey = proofHeader.jwk;
				const derivedEndpointId = proofKey === undefined ? null : yield* Jws.irohEndpointId(proofKey);
				const verifiedProof =
					proofKey === undefined
						? null
						: yield* Jws.verify(proof.jws, proofKey).pipe(
								Effect.flatMap(Schema.decodeUnknownEffect(Relay.EndpointBindClaims)),
							);
				const proofValid =
					derivedEndpointId === proof.endpointId &&
					verifiedProof !== null &&
					verifiedProof.op === "endpoint.bind" &&
					verifiedProof.sub === "acct_member" &&
					proof.vouches.includes(pairInfoA.endpointId);

				// 2. Iroh-only pairing (url omitted): wrong code fails with Server.PairingRefused; valid code pairs & syncs.
				const wrongCodeTag = yield* rpc["servers.add"]({
					kind: "remote",
					irohEndpointId: pairInfoA.endpointId,
					code: "00000-00000",
				}).pipe(
					Effect.match({
						onSuccess: () => "ok",
						onFailure: (err) => err._tag,
					}),
				);
				const rowIdA = yield* rpc["servers.add"]({
					kind: "remote",
					irohEndpointId: pairInfoA.endpointId,
					code: pairInfoA.code,
				});
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionA.session.id} AND machine_id = ${rowIdA}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "host A session synced over Iroh"),
				);

				// 3. Dual-route fallback: setting a dead direct TLS URL still connects & syncs via Iroh fallback.
				const deadUrl = `wss://127.0.0.1:${yield* Effect.promise(closedPort)}/rpc/v1`;
				yield* rpc["servers.update"]({ id: rowIdA, url: deadUrl });
				const sessionA2 = yield* hostA["session.create"]({});
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionA2.session.id} AND machine_id = ${rowIdA}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "host A second session synced via Iroh fallback"),
				);

				// 4. Member reconciliation:
				//    - machine B listed in TWO shared workspaces collapses to ONE member row
				//    - machine A (already paired) is skipped (no duplicate member row)
				yield* rpc["servers.reconcileRelay"]({
					accountId: "acct_member",
					entries: [
						{
							access: "member",
							workspaceId: "ws_team",
							machineId: machineInfoB.id!,
							name: "Build Box B",
							endpointId: pairInfoB.endpointId,
							irohRelayUrl: null,
						},
						{
							access: "member",
							workspaceId: "ws_backup",
							machineId: machineInfoB.id!,
							name: "Build Box B",
							endpointId: pairInfoB.endpointId,
							irohRelayUrl: null,
						},
						{
							access: "member",
							workspaceId: "ws_team",
							machineId: (yield* hostA["machine.info"]({})).id!,
							name: "Already Paired A",
							endpointId: pairInfoA.endpointId,
							irohRelayUrl: null,
						},
					],
				});
				const memberRowsAfterAdd = yield* sql<{ id: string; accessMode: string; scope: string | null }>`
			SELECT id, access_mode, scope FROM machine WHERE access_mode = 'member'
		`;
				const memberRowId = memberRowsAfterAdd[0]!.id;

				// Member row syncs host B's session over Iroh (actor admission, read-only allowlist).
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionB.session.id} AND machine_id = ${memberRowId}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "host B session synced as member"),
				);

				// Paired-only mutations on a member row are refused.
				const memberLabelError = yield* rpc["servers.label"]({ id: memberRowId, label: "Nope" }).pipe(
					Effect.match({
						onSuccess: () => "ok",
						onFailure: (err) => err._tag,
					}),
				);

				// 5. Scope rotation: deny ws_team, allow ws_backup -> row rotates scope to ws_backup and syncs a new session.
				allowedScopes = new Set(["ws_backup"]);
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{ scope: string | null }>`SELECT scope FROM machine WHERE id = ${memberRowId}`,
						);
						return rows[0]?.scope === "ws_backup" ? true : undefined;
					}, "member row rotated scope to ws_backup"),
				);
				const sessionB2 = yield* hostB["session.create"]({});
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionB2.session.id} AND machine_id = ${memberRowId}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "host B second session synced on backup scope"),
				);

				// 6. Unlink cleanup: reconciling without machine B deletes the member row and cascades its mirror.
				yield* rpc["servers.reconcileRelay"]({ accountId: "acct_member", entries: [] });
				const memberRowsAfterUnlink = yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE access_mode = 'member'`;
				const sessionsBAfterUnlink = yield* sql<{
					id: string;
				}>`SELECT id FROM session WHERE machine_id = ${memberRowId}`;

				// 7. Re-add as member, then pair in place -> upgrades member row in place to paired (same row id, no store_id collision).
				yield* rpc["servers.reconcileRelay"]({
					accountId: "acct_member",
					entries: [
						{
							access: "member",
							workspaceId: "ws_backup",
							machineId: machineInfoB.id!,
							name: "Build Box B",
							endpointId: pairInfoB.endpointId,
							irohRelayUrl: null,
						},
					],
				});
				const [reAddedMember] = yield* sql<{ id: string }>`SELECT id FROM machine WHERE access_mode = 'member'`;
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionB.session.id} AND machine_id = ${reAddedMember!.id}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "re-added member synced before in-place upgrade"),
				);
				const freshPairB = yield* hostB["device.pair"]({});
				const upgradedId = yield* rpc["servers.add"]({
					kind: "remote",
					irohEndpointId: freshPairB.endpointId,
					code: freshPairB.code,
				});
				const [upgradedRow] = yield* sql<{ accessMode: string; scope: string | null; device: string | null }>`
			SELECT access_mode, scope, device FROM machine WHERE id = ${upgradedId}
		`;

				// 8. An owned machine needs no pairing: owning it outranks viewing it through a shared workspace,
				//    and a machine already paired stays paired with no owner row beside it.
				const sessionC = yield* hostC["session.create"]({});
				const pairInfoC = yield* hostC["device.pair"]({});
				const machineIdC = (yield* hostC["machine.info"]({})).id!;
				const machineIdA = (yield* hostA["machine.info"]({})).id!;
				const ownedEntries = [
					{
						access: "owner",
						workspaceId: "ws_personal",
						machineId: machineIdC,
						name: "My Box C",
						endpointId: pairInfoC.endpointId,
						irohRelayUrl: null,
					},
					{
						access: "member",
						workspaceId: "ws_team",
						machineId: machineIdC,
						name: "My Box C",
						endpointId: pairInfoC.endpointId,
						irohRelayUrl: null,
					},
					{
						access: "owner",
						workspaceId: "ws_personal",
						machineId: machineIdA,
						name: "Already Paired A",
						endpointId: pairInfoA.endpointId,
						irohRelayUrl: null,
					},
				] as const;
				yield* rpc["servers.reconcileRelay"]({ accountId: "acct_member", entries: ownedEntries });
				const ownerRows = yield* sql<{ id: string; scope: string | null; identity: string | null }>`
					SELECT id, scope, identity FROM machine WHERE access_mode = 'owner'
				`;
				const ownerRowId = ownerRows[0]!.id;
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionC.session.id} AND machine_id = ${ownerRowId}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "owned machine C session synced as owner"),
				);
				// Like a paired row: its own record is read, a write lands, and host calls answer.
				const [ownerFacts] = yield* sql<{ workspaces: string | null }>`
					SELECT workspaces FROM machine WHERE id = ${ownerRowId}
				`;
				yield* rpc["servers.label"]({ id: ownerRowId, label: "Renamed C" });
				const labelOnMachine = (yield* hostC["machine.info"]({})).givenName;
				const ownerHostInfo = yield* rpc["host.info"]({ machineId: ownerRowId }).pipe(
					Effect.match({ onSuccess: () => "ok", onFailure: (err) => err._tag }),
				);
				const statuses = yield* rpc["servers.watch"](undefined).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
				const ownerStatus = statuses.find((status) => status.id === ownerRowId);
				const pairedA = statuses.find((status) => status.id === rowIdA);
				// Leaving the inventory removes the owner row and its mirror.
				yield* rpc["servers.reconcileRelay"]({ accountId: "acct_member", entries: [] });
				const ownerRowsAfterLeaving = (yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE access_mode = 'owner'`).length;
				const sessionsCAfterLeaving = (yield* sql<{
					id: string;
				}>`SELECT id FROM session WHERE machine_id = ${ownerRowId}`).length;

				// 9. Sign-out clears all owner and member rows immediately while leaving paired rows intact.
				yield* rpc["servers.reconcileRelay"]({
					accountId: "acct_member",
					entries: [
						{
							access: "member",
							workspaceId: "ws_team",
							machineId: "0196f3a0-0000-7000-8000-000000000099",
							name: "Ghost Box",
							endpointId: "a".repeat(64),
							irohRelayUrl: null,
						},
						...ownedEntries,
					],
				});
				const ghostCountBeforeSignOut = (yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE access_mode = 'member'`).length;
				const ownerCountBeforeSignOut = (yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE access_mode = 'owner'`).length;
				yield* rpc["servers.reconcileRelay"]({ accountId: null, entries: [] });
				const memberCountAfterSignOut = (yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE access_mode = 'member'`).length;
				const ownerCountAfterSignOut = (yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE access_mode = 'owner'`).length;
				const pairedCountAfterSignOut = (yield* sql<{
					id: string;
				}>`SELECT id FROM machine WHERE kind = 'remote' AND access_mode = 'paired'`).length;

				return {
					proofValid,
					wrongCodeTag,
					irohOnlySynced: true,
					fallbackSynced: true,
					memberRowCount: memberRowsAfterAdd.length,
					initialMemberScope: memberRowsAfterAdd[0]!.scope,
					memberLabelError,
					rotatedToBackupAndSynced: true,
					memberRowsAfterUnlink: memberRowsAfterUnlink.length,
					sessionsBAfterUnlink: sessionsBAfterUnlink.length,
					upgradedSameRowId: upgradedId === reAddedMember!.id,
					upgradedMode: upgradedRow?.accessMode,
					upgradedScope: upgradedRow?.scope,
					upgradedHasDevice: upgradedRow?.device !== null,
					owner: {
						rowCount: ownerRows.length,
						scope: ownerRows[0]!.scope,
						identityIsC: ownerRows[0]!.identity === machineIdC,
						synced: true,
						readItsRecord: ownerFacts?.workspaces !== null,
						labelOnMachine,
						hostInfo: ownerHostInfo,
						status:
							ownerStatus?.kind === "remote"
								? { accessMode: ownerStatus.accessMode, paired: ownerStatus.paired, online: ownerStatus.online }
								: null,
						pairedAStays: pairedA?.kind === "remote" ? pairedA.accessMode : null,
						rowsAfterLeaving: ownerRowsAfterLeaving,
						sessionsAfterLeaving: sessionsCAfterLeaving,
					},
					ghostCountBeforeSignOut,
					memberCountAfterSignOut,
					ownerCountBeforeSignOut,
					ownerCountAfterSignOut,
					pairedCountAfterSignOut,
				};
			}),
		);
	}).pipe(Effect.scoped, Effect.timeout("60 seconds"), Effect.runPromise);

	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/iroh.json");
}, 90_000);

it("carries messages larger than one frame both ways and gives up on a machine that outlives the single handshake budget", async () => {
	const homeA = tempDir("host-limits");
	writeFileSync(join(homeA, "settings.jsonc"), JSON.stringify({ model: testModel }));
	const deadline = 2000;
	const endpoints = new Map<string, Endpoint>();
	const directAddrsOf = (endpointId: string) => endpoints.get(endpointId)?.addr().directAddresses();

	const result = await Effect.gen(function* () {
		yield* Layer.build(hostLayer(homeA, (ep) => void endpoints.set(ep.id().toString(), ep)));
		const irohContext = yield* Layer.build(
			Iroh.layer(yield* Jws.generate()).pipe(
				Layer.provide(
					Layer.succeed(Iroh.Testing, {
						offline: true,
						load: loadAppBinding,
						directAddrsOf,
						deadline: `${deadline} millis`,
					}),
				),
			),
		);
		const iroh = Context.get(irohContext, Iroh.Service);

		const hostA = yield* connectHost(homeA);
		const pairInfo = yield* hostA["device.pair"]({});
		const target = { endpointId: pairInfo.endpointId };
		const device = yield* iroh.pair({ target, code: pairInfo.code, label: "Desktop" });

		// One prompt over 4 MiB goes up, and the page holding it comes back down, on one connection.
		const { socket } = yield* iroh.connect({
			target,
			hello: { type: "hello", protocol: 1, kind: "device", device: device.id },
		});
		const rpcContext = yield* Layer.build(
			RpcClient.layerProtocolSocket().pipe(
				Layer.provide(Layer.succeed(Socket.Socket, socket)),
				Layer.provide(RpcSerialization.layerNdjson),
			),
		);
		const rpc = yield* RpcClient.make(HostContract.Api).pipe(Effect.provideContext(rpcContext));
		const created = yield* rpc["session.create"]({});
		const text = "x".repeat(IrohWire.MAX_FRAME + 1024 * 1024);
		yield* rpc["thread.prompt"]({ sessionId: created.session.id, text });
		yield* rpc["thread.wait"]({ sessionId: created.session.id });
		const page = yield* rpc["thread.page"]({
			sessionId: created.session.id,
			threadId: created.id,
			before: Number.MAX_SAFE_INTEGER,
			limit: 10,
			budget: 16 * 1024 * 1024,
		});
		const largeRoundTrip = (yield* Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
			page.entries,
		)).includes(text);
		const usableAfter = (yield* rpc["server.info"]({})).storeId.length > 0;

		// A machine that takes most of the budget to accept and then never replies: the dial gives up when
		// the one budget runs out, not a full budget after the connection came up.
		const binding = (yield* Effect.promise(() => loadAppBinding()))!;
		const silentSeed = yield* Jws.seedOf(yield* Jws.generate());
		const silent = yield* Effect.acquireRelease(
			Effect.promise(async () => {
				const builder = binding.Endpoint.builder();
				builder.applyMinimal();
				builder.relayMode(binding.RelayMode.disabled());
				builder.bindAddr("127.0.0.1:0");
				builder.secretKey(Array.from(silentSeed));
				builder.alpns([Array.from(new TextEncoder().encode(IrohWire.ALPN))]);
				return builder.bind();
			}),
			(endpoint) => Effect.promise(() => endpoint.close()),
		);
		endpoints.set(silent.id().toString(), silent);
		yield* Effect.forkScoped(
			Effect.promise(async () => {
				const incoming = await silent.acceptNext();
				if (incoming === null) return;
				await new Promise((resolve) => setTimeout(resolve, deadline * 0.7));
				const connection = await (await incoming.accept()).connect();
				await connection.acceptBi();
				await new Promise(() => {});
			}),
		);
		const started = yield* Clock.currentTimeMillis;
		const stalled = yield* Effect.scoped(
			iroh.connect({
				target: { endpointId: silent.id().toString() },
				hello: { type: "hello", protocol: 1, kind: "device", device: device.id },
			}),
		).pipe(Effect.match({ onSuccess: () => "ok", onFailure: (error) => error.reason }));
		const stalledFor = (yield* Clock.currentTimeMillis) - started;

		return {
			largeRoundTrip,
			usableAfter,
			stalled,
			stalledGaveUpAtBudget: stalledFor >= deadline * 0.9 && stalledFor < deadline * 1.35,
		};
	}).pipe(Effect.scoped, Effect.timeout("60 seconds"), Effect.runPromise);

	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/iroh.limits.json");
}, 90_000);
