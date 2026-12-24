/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs local mock HTTP servers and temp SQLite databases. */
import { Contract } from "@codeworksh/contract";
import { NodeServices } from "@effect/platform-node";
import type { Endpoint } from "@number0/iroh";
import { Context, Effect, Layer, Option, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vite-plus/test";
import { immediateOpen } from "../../../packages/harness/test/fixtures/llm.ts";
import * as HostIroh from "../../../packages/codework/src/server/iroh.ts";
import loadHostBinding from "../../../packages/codework/src/server/iroh-binding.ts";
import * as HostServer from "../../../packages/codework/src/server/server.ts";
import { connect as connectHost } from "../../../packages/codework/test/utils/client.ts";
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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `codework-app-transport-${name}-`)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const waitFor = async <A>(read: () => A | undefined | Promise<A | undefined>, what: string, timeout = 15_000) => {
	const until = Date.now() + timeout;
	while (Date.now() < until) {
		const value = await read();
		if (value !== undefined) return value;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${what}`);
};

/** A plain HTTP server that refuses pairing/tickets with a chosen status and JSON error, recording every request hit. */
const refusingServer = async (status: number, error: "tls_required" | "public_peer") => {
	const hits: Array<string> = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		hits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify({ error, message: `Refused: ${error}` }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	onTestFinished(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	return { url: `ws://127.0.0.1:${port}/rpc/v1`, hits };
};

const hostLayer = (home: string, onEndpoint?: (endpoint: Endpoint) => void) =>
	HostServer.layer({
		host: "127.0.0.1",
		port: 0,
		harness: { home, hostCwd: home, database: join(home, "store.db"), plugins: [], llm: immediateOpen() },
	}).pipe(
		Layer.provide(NodeServices.layer),
		Layer.provide(
			Layer.succeed(HostIroh.Testing, {
				offline: true,
				load: loadHostBinding,
				...(onEndpoint === undefined ? {} : { watch: onEndpoint }),
			}),
		),
	);

const appLayer = (
	dbPath: string,
	options: {
		readonly directAddrsOf?: (endpointId: string) => ReadonlyArray<string> | undefined;
		readonly disableIroh?: boolean;
	} = {},
) => {
	const db = Db.layer(dbPath);
	const servers = Servers.layer.pipe(
		Layer.provide(
			Layer.succeed(Iroh.Testing, {
				offline: true,
				load: options.disableIroh === true ? async () => undefined : loadAppBinding,
				...(options.directAddrsOf === undefined ? {} : { directAddrsOf: options.directAddrsOf }),
			}),
		),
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

it("prevents Iroh/wss:// downgrades to ws://, verifies Endpoint IDs, and surfaces clear errors for refused plain HTTP", async () => {
	const homeA = tempDir("host-a");
	const appDir = tempDir("app");
	const appNoIrohDir = tempDir("app-no-iroh");

	const tlsRefuser = await refusingServer(426, "tls_required");
	const publicRefuser = await refusingServer(403, "public_peer");
	const trapPlainServer = await refusingServer(426, "tls_required");

	const endpoints = new Map<string, Endpoint>();
	const directAddrsOf = (endpointId: string) => endpoints.get(endpointId)?.addr().directAddresses();

	const result = await Effect.gen(function* () {
		yield* Layer.build(hostLayer(homeA, (ep) => void endpoints.set(ep.id().toString(), ep)));
		const appDb = join(appDir, "app.db");

		const firstPhase = yield* Effect.scoped(
			Effect.gen(function* () {
				const appCtx = yield* Layer.build(appLayer(appDb, { directAddrsOf }));
				const noIrohCtx = yield* Layer.build(appLayer(join(appNoIrohDir, "app.db"), { disableIroh: true }));
				const hostA = yield* connectHost(homeA);
				const sessionA = yield* hostA["session.create"]({});
				const rpc = yield* RpcTest.makeClient(Contract.Api).pipe(Effect.provideContext(appCtx));
				const sql = Context.get(appCtx, SqlClient.SqlClient);
				const noIrohRpc = yield* RpcTest.makeClient(Contract.Api).pipe(Effect.provideContext(noIrohCtx));
				const noIrohSql = Context.get(noIrohCtx, SqlClient.SqlClient);

				const failMessage = <A, E extends { readonly _tag: string; readonly message: string }>(
					effect: Effect.Effect<A, E>,
				) =>
					effect.pipe(
						Effect.match({
							onSuccess: () => "accepted",
							onFailure: (e) => ({ tag: e._tag, message: e.message }),
						}),
					);

				// 1. Pairing against a server refusing plain HTTP (426) or public peer (403) surfaces clear actionable errors.
				const pairRefusedTls = yield* failMessage(
					rpc["servers.add"]({ kind: "remote", url: tlsRefuser.url, code: "AAAAA-BBBBB" }),
				);
				const pairRefusedPublic = yield* failMessage(
					rpc["servers.add"]({ kind: "remote", url: publicRefuser.url, code: "AAAAA-BBBBB" }),
				);

				// 2. Pairing by URL with a mismatched Endpoint ID is refused before storing anything.
				const pairInfoA = yield* hostA["device.pair"]({});
				const regA = JSON.parse(readFileSync(join(homeA, "service.json"), "utf8")) as { url: string };
				const wrongEndpointId = "0".repeat(64);
				const mismatchedEndpointPair = yield* failMessage(
					rpc["servers.add"]({
						kind: "remote",
						url: regA.url,
						irohEndpointId: wrongEndpointId,
						code: pairInfoA.code,
					}),
				);

				// 3. Machine paired over Iroh cannot be downgraded to ws:// via servers.update or servers.add.
				const freshIrohCode = (yield* hostA["device.pair"]({})).code;
				const irohRowId = yield* rpc["servers.add"]({
					kind: "remote",
					irohEndpointId: pairInfoA.endpointId,
					code: freshIrohCode,
				});
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionA.session.id} AND machine_id = ${irohRowId}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "iroh row synced"),
				);
				const irohDowngradeRefused = yield* failMessage(
					rpc["servers.update"]({ id: irohRowId, url: trapPlainServer.url }),
				);
				const uppercaseWsDowngradeRefused = yield* failMessage(
					rpc["servers.update"]({ id: irohRowId, url: trapPlainServer.url.replace("ws:", "WS:") }),
				);
				const addPlainDuplicateRefused = yield* failMessage(
					rpc["servers.add"]({
						kind: "remote",
						url: regA.url,
						code: (yield* hostA["device.pair"]({})).code,
					}),
				);

				// Tamper the DB row directly with an uppercase WS:// URL; the fresh app instance below will dial it from scratch.
				yield* sql`UPDATE machine SET url = ${trapPlainServer.url.replace("ws:", "WS:")} WHERE id = ${irohRowId}`;

				// 5. Existing ws:// machine whose server now returns 426 (with Iroh unavailable) marks mismatch.kind === "insecure"
				//    and keeps its pairing intact (does NOT unpair or falsely mark Different Machine).
				const plainRowCode = (yield* hostA["device.pair"]({})).code;
				const plainRowId = yield* noIrohRpc["servers.add"]({
					kind: "remote",
					url: regA.url,
					code: plainRowCode,
				});
				yield* noIrohRpc["servers.update"]({ id: plainRowId, url: tlsRefuser.url });
				const insecureStatus = yield* Effect.promise(() =>
					waitFor(async () => {
						const head = await Effect.runPromise(noIrohRpc["servers.watch"](undefined).pipe(Stream.runHead));
						const found = Option.isSome(head) ? head.value.find((each) => each.id === plainRowId) : undefined;
						return found?.kind === "remote" && found.mismatch?.kind === "insecure" ? found : undefined;
					}, "plain row marked insecure mismatch"),
				);
				const [plainDeviceRow] = yield* noIrohSql<{ device: string | null }>`
					SELECT device FROM machine WHERE id = ${plainRowId}
				`;

				// 6. Machine paired over ws:// (loopback), then upgraded to wss://, cannot downgrade back to ws://.
				const wsCode = (yield* hostA["device.pair"]({})).code;
				const upgradedRowId = yield* noIrohRpc["servers.add"]({
					kind: "remote",
					url: regA.url,
					code: wsCode,
				});
				yield* noIrohRpc["servers.update"]({ id: upgradedRowId, url: "wss://secure.example.test/rpc/v1" });
				const wssDowngradeRefused = yield* failMessage(
					noIrohRpc["servers.update"]({ id: upgradedRowId, url: regA.url }),
				);

				return {
					irohRowId,
					pairRefusedTls,
					pairRefusedPublic,
					mismatchedEndpointPair,
					irohDowngradeRefused,
					uppercaseWsDowngradeRefused,
					addPlainDuplicateRefused,
					wssDowngradeRefused,
					insecureMismatch: {
						paired: insecureStatus.paired,
						online: insecureStatus.online,
						mismatch: insecureStatus.mismatch,
						deviceKept: plainDeviceRow?.device !== null,
					},
				};
			}),
		);

		// 4. Fresh app server instance dials the tampered secure_transport=1 row with url=ws://...
		//    pairedSocket MUST skip the plain ws:// URL (0 hits to trapPlainServer) and sync over Iroh.
		const dialTimePlainTrapHits = yield* Effect.scoped(
			Effect.gen(function* () {
				const reopened = yield* Layer.build(appLayer(appDb, { directAddrsOf }));
				const sql = Context.get(reopened, SqlClient.SqlClient);
				const hostA = yield* connectHost(homeA);
				const sessionA2 = yield* hostA["session.create"]({});
				yield* Effect.promise(() =>
					waitFor(async () => {
						const rows = await Effect.runPromise(
							sql<{
								id: string;
							}>`SELECT id FROM session WHERE id = ${sessionA2.session.id} AND machine_id = ${firstPhase.irohRowId}`,
						);
						return rows.length === 1 ? true : undefined;
					}, "reopened iroh row synced without dialing ws://"),
				);
				return trapPlainServer.hits.length;
			}),
		);

		const { irohRowId: _, ...rest } = firstPhase;
		return {
			...rest,
			dialTimePlainTrapHits,
		};
	}).pipe(Effect.scoped, Effect.timeout("60 seconds"), Effect.runPromise);

	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/transport.json");
}, 90_000);
