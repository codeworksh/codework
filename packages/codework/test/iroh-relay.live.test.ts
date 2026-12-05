/* @effect-diagnostics nodeBuiltinImport:off -- the live interop test spawns a local iroh-relay binary and mock Relay HTTP server. */
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { NodeServices } from "@effect/platform-node";
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Schema } from "effect";
import { RpcClient } from "effect/rpc";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vite-plus/test";
import { immediateOpen } from "../../harness/test/fixtures/llm.ts";
import * as MachineFile from "../src/machine/file.ts";
import * as Authority from "../src/server/authority.ts";
import * as Contract from "../src/server/contract.ts";
import * as Iroh from "../src/server/iroh.ts";
import loadBinding from "../src/server/iroh-binding.ts";
import * as Pairing from "../src/server/pairing.ts";
import * as Server from "../src/server/server.ts";

process.env.CODEWORK_MODELS_FILE ??= fileURLToPath(new URL("../../../models.gen.json", import.meta.url));

const findIrohRelay = (): string | undefined => {
	const fromEnv = process.env.IROH_RELAY_BIN;
	if (fromEnv !== undefined && fromEnv !== "" && existsSync(fromEnv)) return fromEnv;
	const lookup = spawnSync("which", ["iroh-relay"], { encoding: "utf8" });
	if (lookup.status === 0) {
		const found = lookup.stdout.trim();
		if (found !== "" && existsSync(found)) return found;
	}
	return undefined;
};

const irohRelayBin = findIrohRelay();

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() => {
				if (address === null || typeof address === "string") reject(new Error("Expected TCP address"));
				else resolve(address.port);
			});
		});
	});

const waitFor = <A>(read: Effect.Effect<A | undefined>, what: string) =>
	Effect.gen(function* () {
		while (true) {
			const value = yield* read;
			if (value !== undefined) return value;
			yield* Effect.sleep("100 millis");
		}
	}).pipe(
		Effect.timeoutOrElse({
			duration: "15 seconds",
			orElse: () => Effect.die(new Error(`Timed out waiting for ${what}`)),
		}),
	);

const tcpOpen = (port: number) =>
	Effect.callback<boolean>((resume) => {
		const socket = tcpConnect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resume(Effect.succeed(true));
		});
		socket.once("error", () => {
			socket.destroy();
			resume(Effect.succeed(false));
		});
		return Effect.sync(() => socket.destroy());
	});

const readBody = (req: IncomingMessage) =>
	new Promise<string>((resolve, reject) => {
		const chunks: Array<Buffer> = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});

const failureTag = (exit: Exit.Exit<unknown, unknown>): string => {
	if (Exit.isSuccess(exit)) return "ok";
	const failure = Cause.findErrorOption(exit.cause);
	if (Option.isSome(failure)) {
		const err = failure.value as { readonly _tag?: string; readonly reason?: string };
		if (err._tag !== undefined) return err.reason !== undefined ? `${err._tag}:${err.reason}` : err._tag;
	}
	return "defect";
};

it.skipIf(irohRelayBin === undefined)(
	"admits endpoints via /v1/iroh/auth and relays pair, device and read-only actor RPCs over real iroh-relay",
	async () => {
		const binding = await loadBinding();
		if (binding === undefined) throw new Error("@number0/iroh native binding is unavailable");

		const dir = realpathSync(mkdtempSync(join(tmpdir(), "codework-iroh-relay-live-")));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

		const machine = await Effect.runPromise(
			MachineFile.update(dir, {}, Effect.succeed).pipe(Effect.provide(NodeServices.layer)),
		);
		const machinePub = Jws.publicOf(machine.identity.key);
		const machineEndpointId = await Effect.runPromise(Jws.irohEndpointId(machinePub));

		const strangerKey = await Effect.runPromise(Jws.generate());
		const strangerEndpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(strangerKey)));
		const deviceKey = await Effect.runPromise(Jws.generate());
		const deviceEndpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(deviceKey)));
		const memberKey = await Effect.runPromise(Jws.generate());
		const memberEndpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(memberKey)));

		const authToken = "live-iroh-auth-secret";
		const admitted = new Set<string>([machineEndpointId, deviceEndpointId, memberEndpointId]);
		const authDecisions = new Map<string, boolean>();
		const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Relay.SignedRequest));
		const decodeCheck = Schema.decodeUnknownEffect(Relay.CheckClaims);

		const relayServer = createServer((req: IncomingMessage, res: ServerResponse) => {
			void (async () => {
				const body = await readBody(req);
				if (req.url === "/v1/iroh/auth" && req.method === "POST") {
					if (req.headers.authorization !== `Bearer ${authToken}`) {
						res.writeHead(401, { "content-type": "application/json" });
						res.end(JSON.stringify({ _tag: "Relay.Unauthorized", message: "Unauthorized" }));
						return;
					}
					const header = req.headers["x-iroh-endpoint-id"];
					const endpointId = typeof header === "string" ? header : "";
					const ok = admitted.has(endpointId);
					authDecisions.set(endpointId, ok);
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify(ok));
					return;
				}
				if (req.url === "/v1/machines/check" && req.method === "POST") {
					const parsed = await Effect.runPromise(
						decodeBody(body).pipe(
							Effect.flatMap(({ jws }) => Jws.verify(jws, machinePub)),
							Effect.flatMap(decodeCheck),
							Effect.option,
						),
					);
					if (Option.isNone(parsed)) {
						res.writeHead(401, { "content-type": "application/json" });
						res.end(JSON.stringify({ _tag: "Relay.Unauthorized", message: "Invalid signature" }));
						return;
					}
					const { endpoint, actor } = parsed.value;
					const allowed =
						endpoint === memberEndpointId && actor.id === "acct_member" && actor.scope === "ws_shared";
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify(allowed ? { allowed: true, access: "view", name: "Member" } : { allowed: false }),
					);
					return;
				}
				res.writeHead(404);
				res.end();
			})();
		});
		await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
		const relayAddr = relayServer.address();
		if (relayAddr === null || typeof relayAddr === "string") throw new Error("Expected TCP address");
		const relayUrl = `http://127.0.0.1:${relayAddr.port}`;
		onTestFinished(() => new Promise<void>((resolve) => relayServer.close(() => resolve())));

		await Effect.runPromise(
			MachineFile.update(dir, {}, (current) => Effect.succeed({ ...current, relay: { url: relayUrl } })).pipe(
				Effect.provide(NodeServices.layer),
			),
		);

		const irohRelayPort = await freePort();
		const configPath = join(dir, "iroh-relay.toml");
		writeFileSync(
			configPath,
			[
				"enable_relay = true",
				"enable_quic_addr_discovery = false",
				`http_bind_addr = "127.0.0.1:${irohRelayPort}"`,
				"enable_metrics = false",
				"",
				"[access.http]",
				`url = "${relayUrl}/v1/iroh/auth"`,
				"",
			].join("\n"),
		);

		const irohRelayProc = spawn(irohRelayBin!, ["--dev", "--config-path", configPath], {
			env: { ...process.env, IROH_RELAY_HTTP_BEARER_TOKEN: authToken },
			stdio: ["ignore", "pipe", "pipe"],
		});
		onTestFinished(() => {
			if (irohRelayProc.exitCode === null) irohRelayProc.kill("SIGKILL");
		});

		const irohRelayUrl = `http://127.0.0.1:${irohRelayPort}`;
		await Effect.runPromise(
			waitFor(
				tcpOpen(irohRelayPort).pipe(Effect.map((open) => (open ? true : undefined))),
				"iroh-relay HTTP listener",
			),
		);

		const serverLayer = Server.layer({
			host: "127.0.0.1",
			port: 0,
			harness: {
				home: dir,
				hostCwd: dir,
				database: join(dir, "store.db"),
				plugins: [],
				llm: immediateOpen(),
			},
		}).pipe(
			Layer.provide(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CODEWORK_IROH_RELAYS: irohRelayUrl,
					}),
				),
			),
			Layer.provide(
				Layer.succeed(Authority.Config, {
					refreshInterval: "200 millis",
					answerLife: "600 millis",
					negativeCacheTtl: "200 millis",
					requestTimeout: "1 second",
				}),
			),
			Layer.provide(NodeServices.layer),
		);

		const result = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const ctx = yield* Layer.build(serverLayer);
					const irohSvc = yield* Effect.provide(Iroh.Service, ctx);
					const pairingSvc = yield* Effect.provide(Pairing.Service, ctx);

					// 1. Wait for machine's home relay to connect through /v1/iroh/auth.
					const homeRelay = yield* waitFor(
						irohSvc.homeRelayUrl.pipe(
							Effect.map((url) =>
								url !== null && authDecisions.get(machineEndpointId) === true ? url : undefined,
							),
						),
						"machine home relay admission",
					);

					// 2. Unadmitted stranger endpoint is rejected by /v1/iroh/auth.
					const strangerSeed = yield* Jws.seedOf(strangerKey);
					const strangerEp = yield* Effect.acquireRelease(
						Effect.promise(() => {
							const builder = binding.Endpoint.builder();
							builder.applyMinimal();
							builder.relayMode(binding.RelayMode.customFromUrls([irohRelayUrl]));
							builder.secretKey(Array.from(strangerSeed));
							return builder.bind();
						}),
						(ep) => Effect.promise(() => (ep.isClosed() ? Promise.resolve() : ep.close())).pipe(Effect.ignore),
					);
					void strangerEp;
					const strangerDecision = yield* waitFor(
						Effect.sync(() =>
							authDecisions.has(strangerEndpointId) ? authDecisions.get(strangerEndpointId) : undefined,
						),
						"stranger auth callout",
					);

					// 3. Pair + call as root device purely through iroh-relay (directAddrs omitted).
					const deviceClient = yield* Iroh.bindClient({
						seed: yield* Jws.seedOf(deviceKey),
						relays: [irohRelayUrl],
					});
					const { code } = yield* pairingSvc.code;
					const paired = yield* Iroh.pair({
						client: deviceClient,
						target: { endpointId: machineEndpointId, relayUrl: homeRelay },
						code,
						label: "Relayed Mac",
					});
					const deviceCall = yield* Effect.scoped(
						Effect.gen(function* () {
							const client = yield* RpcClient.make(Contract.Api);
							const created = yield* client["session.create"]({});
							const info = yield* client["server.info"]({});
							return { created: created.session.id.length > 0, hasInfo: info.version.length > 0 };
						}).pipe(
							Effect.provide(
								Iroh.rpcLayer({
									client: deviceClient,
									target: { endpointId: machineEndpointId, relayUrl: homeRelay },
									hello: { type: "hello", protocol: 1, kind: "device", device: paired.id },
								}),
							),
						),
					);

					// 4. Member connects purely through iroh-relay: read allowed, write forbidden.
					const memberClient = yield* Iroh.bindClient({
						seed: yield* Jws.seedOf(memberKey),
						relays: [irohRelayUrl],
					});
					const memberResult = yield* Effect.scoped(
						Effect.gen(function* () {
							const client = yield* RpcClient.make(Contract.Api);
							const info = yield* client["server.info"]({});
							const writeExit = yield* Effect.exit(client["session.create"]({}));
							return {
								readAllowed: info.version.length > 0,
								writeDenied: failureTag(writeExit),
							};
						}).pipe(
							Effect.provide(
								Iroh.rpcLayer({
									client: memberClient,
									target: { endpointId: machineEndpointId, relayUrl: homeRelay },
									hello: {
										type: "hello",
										protocol: 1,
										kind: "actor",
										actor: { id: "acct_member", scope: "ws_shared" },
									},
								}),
							),
						),
					);

					return {
						homeRelayConnected: homeRelay.startsWith("http://127.0.0.1:"),
						authCallouts: {
							machine: authDecisions.get(machineEndpointId) ?? null,
							stranger: strangerDecision,
							device: authDecisions.get(deviceEndpointId) ?? null,
							member: authDecisions.get(memberEndpointId) ?? null,
						},
						deviceCall,
						memberResult,
					};
				}),
			),
		);

		await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/iroh-relay.live.json",
		);
	},
	60_000,
);
