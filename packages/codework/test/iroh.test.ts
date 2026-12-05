/* @effect-diagnostics nodeBuiltinImport:off -- the suite uses temp homes and a local mock Relay HTTP server. */
import { Iroh as IrohWire } from "@codeworksh/schema/iroh";
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { NodeServices } from "@effect/platform-node";
import type { Endpoint } from "@number0/iroh";
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect";
import { RpcClient, RpcClientError } from "effect/rpc";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vite-plus/test";
import { immediateOpen } from "../../harness/test/fixtures/llm.ts";
import * as MachineFile from "../src/machine/file.ts";
import * as Authority from "../src/server/authority.ts";
import * as Contract from "../src/server/contract.ts";
import * as Door from "../src/server/door.ts";
import * as Iroh from "../src/server/iroh.ts";
import loadBinding from "../src/server/iroh-binding.ts";
import * as Pairing from "../src/server/pairing.ts";
import * as Server from "../src/server/server.ts";
import { connect } from "./utils/client.ts";
import { testModel } from "./utils/model.ts";

process.env.CODEWORK_MODELS_FILE ??= fileURLToPath(new URL("../../../models.gen.json", import.meta.url));

const home = (name: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `codework-iroh-${name}-`)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

type RelayMode =
	| { readonly kind: "allow"; readonly access?: Relay.Access; readonly name?: string | null }
	| { readonly kind: "deny" }
	| { readonly kind: "revoked" }
	| { readonly kind: "error" };

interface MockRelay {
	readonly url: string;
	readonly checks: Array<Relay.CheckClaims>;
	readonly setMode: (mode: RelayMode) => void;
	readonly setRevokeStatus: (status: number) => void;
	readonly close: () => Promise<void>;
}

/** Local HTTP server speaking Relay's `/v1/machines/check` and `/v1/machines/revoke` routes. */
const startMockRelay = async (machinePublicKey: Jws.PublicKey): Promise<MockRelay> => {
	let mode: RelayMode = { kind: "deny" };
	let revokeStatus = 200;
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
			if (req.url === "/v1/machines/revoke" && req.method === "POST") {
				res.writeHead(revokeStatus, { "content-type": "application/json" });
				res.end(
					revokeStatus === 200 ? JSON.stringify({ revoked: true }) : JSON.stringify({ message: "unavailable" }),
				);
				return;
			}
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
				if (mode.kind === "error") {
					res.writeHead(503, { "content-type": "application/json" });
					res.end(JSON.stringify({ message: "relay unavailable" }));
					return;
				}
				if (mode.kind === "revoked") {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ _tag: "Relay.MachineRevoked", message: "Machine revoked" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify(
						mode.kind === "allow"
							? { allowed: true, access: mode.access ?? "view", name: mode.name ?? "Alice" }
							: { allowed: false },
					),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		})();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Expected TCP address");
	const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	onTestFinished(close);
	return {
		url: `http://127.0.0.1:${address.port}`,
		checks,
		setMode: (next) => {
			mode = next;
		},
		setRevokeStatus: (status) => {
			revokeStatus = status;
		},
		close,
	};
};

const fastAuthority: Authority.Timings = {
	refreshInterval: "150 millis",
	answerLife: "450 millis",
	negativeCacheTtl: "300 millis",
	requestTimeout: "200 millis",
};

const serveOffline = (
	dir: string,
	options: {
		readonly watch?: (endpoint: Endpoint) => void;
		readonly load?: typeof loadBinding;
		readonly authority?: Authority.Timings;
		readonly deadline?: Duration.Input;
	} = {},
) => {
	const base = Server.layer({
		host: "127.0.0.1",
		port: 0,
		harness: { home: dir, hostCwd: dir, database: join(dir, "store.db"), plugins: [], llm: immediateOpen() },
	}).pipe(
		Layer.provide(NodeServices.layer),
		Layer.provide(
			Layer.succeed(Iroh.Testing, {
				offline: true,
				load: options.load ?? loadBinding,
				...(options.watch === undefined ? {} : { watch: options.watch }),
				...(options.deadline === undefined ? {} : { deadline: options.deadline }),
			}),
		),
	);
	return options.authority === undefined
		? base
		: base.pipe(Layer.provide(Layer.succeed(Authority.Config, options.authority)));
};

const targetOf = (endpoint: Endpoint): Iroh.DialTarget => ({
	endpointId: endpoint.id().toString(),
	relayUrl: endpoint.addr().relayUrl() ?? null,
	directAddrs: endpoint.addr().directAddresses(),
});

const failureTag = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.match(effect, {
		onSuccess: () => "ok",
		onFailure: (error) => {
			if (typeof error === "object" && error !== null && "_tag" in error) {
				const tag = typeof error._tag === "string" ? error._tag : "error";
				if ("reason" in error && typeof error.reason === "string") return `${tag}:${error.reason}`;
				return tag;
			}
			return "failed";
		},
	});

const irohRpc = (
	client: Iroh.ClientEndpoint,
	target: Iroh.DialTarget,
	hello: Extract<import("@codeworksh/schema/iroh").Iroh.Hello, { readonly kind: "device" | "actor" }>,
) =>
	Effect.gen(function* () {
		const context = yield* Layer.build(Iroh.rpcLayer({ client, target, hello }));
		return yield* RpcClient.make(Contract.Api).pipe(Effect.provideContext(context));
	});

const followIndex = (
	rpc: RpcClient.RpcClient<import("effect/rpc").RpcGroup.Rpcs<typeof Contract.Api>, RpcClientError.RpcClientError>,
) =>
	Effect.gen(function* () {
		const synced = yield* Deferred.make<void>();
		const fiber = yield* rpc["index.sync"]({ after: 0 }).pipe(
			Stream.tap((item) => (item._tag === "Synced" ? Deferred.succeed(synced, undefined) : Effect.void)),
			Stream.runDrain,
			Effect.forkScoped,
		);
		yield* Deferred.await(synced).pipe(Effect.timeout("5 seconds"));
		return fiber;
	});

const exitOutcome = <A, E>(exit: Exit.Exit<A, E>) => {
	if (Exit.isSuccess(exit)) return "completed";
	const err = Cause.findErrorOption(exit.cause);
	if (Option.isSome(err)) {
		const value = err.value as { _tag?: unknown; reason?: { _tag?: unknown } };
		if (value._tag === "RpcClientError" && typeof value.reason?._tag === "string")
			return `ended:${value.reason._tag}`;
		return `ended:${typeof value._tag === "string" ? value._tag : "error"}`;
	}
	return "ended:other";
};

it("serves pairing, device admission, actor authorization, invariants, and graceful fallback over Iroh", async () => {
	const dirA = home("device");
	let epA: Endpoint | undefined;

	// 1. Pairing & Device admission on an UNLINKED machine (no Relay).
	const deviceResults = await Effect.gen(function* () {
		const local = yield* connect(dirA);
		const target = targetOf(epA!);
		const pairedCode = yield* local["device.pair"]({});
		const identity = yield* MachineFile.identity(dirA).pipe(Effect.provide(NodeServices.layer));
		const expectedEndpoint = yield* Jws.irohEndpointId(identity.key);

		const laptopKey = yield* Jws.generate();
		const laptopSeed = yield* Jws.seedOf(laptopKey);
		const laptopClient = yield* Iroh.bindClient({ seed: laptopSeed, offline: true });

		const strangerKey = yield* Jws.generate();
		const strangerSeed = yield* Jws.seedOf(strangerKey);
		const strangerClient = yield* Iroh.bindClient({ seed: strangerSeed, offline: true });

		// Wrong code does not consume the live pairing code.
		const wrongCode = yield* failureTag(
			Iroh.pair({ client: laptopClient, target, code: "00000-00000", label: "Laptop" }),
		);
		const paired = yield* Iroh.pair({ client: laptopClient, target, code: pairedCode.code, label: "Laptop" });
		const reusedCode = yield* failureTag(
			Iroh.pair({ client: strangerClient, target, code: pairedCode.code, label: "Stranger" }),
		);

		// Verify devices.json persisted the device as encrypted: true.
		const StoredDevices = Schema.fromJsonString(
			Schema.Array(Schema.Struct({ id: Schema.String, encrypted: Schema.optional(Schema.Boolean) })),
		);
		const devicesFile = yield* Schema.decodeEffect(StoredDevices)(readFileSync(Pairing.file(dirA), "utf8"));
		const persistedEncrypted = devicesFile.find((d) => d.id === paired.id)?.encrypted === true;

		// Stranger key claiming paired device id is refused; unknown device id is refused.
		const wrongKey = yield* failureTag(
			Iroh.connect({
				client: strangerClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "device", device: paired.id },
			}),
		);
		const unknownDevice = yield* failureTag(
			Iroh.connect({
				client: laptopClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "device", device: "dev_0000000000" },
			}),
		);

		// Paired device connects over Iroh, acts as root, but cannot call local-only device management.
		const deviceRpc = yield* irohRpc(laptopClient, target, {
			type: "hello",
			protocol: 1,
			kind: "device",
			device: paired.id,
		});
		const localInfo = yield* local["server.info"]({});
		const deviceInfo = yield* deviceRpc["server.info"]({});
		const created = yield* deviceRpc["session.create"]({});
		const deviceListForbidden = yield* failureTag(deviceRpc["device.list"]({}));
		const devicePairForbidden = yield* failureTag(deviceRpc["device.pair"]({}));

		// Revoking the device immediately ends its live Iroh stream and blocks reconnect.
		const streamFiber = yield* followIndex(deviceRpc);
		yield* local["device.revoke"]({ id: paired.id });
		const streamAfterRevoke = exitOutcome(yield* Fiber.await(streamFiber).pipe(Effect.timeout("5 seconds")));
		const reconnectAfterRevoke = yield* failureTag(
			Iroh.connect({
				client: laptopClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "device", device: paired.id },
			}),
		);

		return {
			endpointMatchesIdentity: pairedCode.endpointId === expectedEndpoint && target.endpointId === expectedEndpoint,
			wrongCode,
			pairedIdPrefix: paired.id.startsWith("dev_"),
			reusedCode,
			persistedEncrypted,
			wrongKey,
			unknownDevice,
			sameStore: deviceInfo.storeId === localInfo.storeId,
			deviceCreatedSession: created.session.id.startsWith("ses_"),
			deviceListForbidden,
			devicePairForbidden,
			streamAfterRevoke,
			reconnectAfterRevoke,
		};
	}).pipe(
		Effect.scoped,
		Effect.provide(serveOffline(dirA, { watch: (ep) => void (epA = ep) })),
		Effect.timeout("30 seconds"),
		Effect.runPromise,
	);

	// 2. Actor admission, read allowlist, Byzantine Relay invariants, refresh/fail-closed/revocation.
	const dirB = home("actor");
	writeFileSync(join(dirB, "settings.jsonc"), JSON.stringify({ model: testModel }));
	let epB: Endpoint | undefined;
	const preIdentity = await Effect.runPromise(MachineFile.identity(dirB).pipe(Effect.provide(NodeServices.layer)));
	const relay = await startMockRelay(Jws.publicOf(preIdentity.key));

	const actorResults = await Effect.gen(function* () {
		const local = yield* connect(dirB);
		const target = targetOf(epB!);
		const localSession = yield* local["session.create"]({});

		// Prepare actor clients (Alice & Bob) and a paired device client (for fail-closed isolation check).
		const aliceKey = yield* Jws.generate();
		const aliceClient = yield* Iroh.bindClient({ seed: yield* Jws.seedOf(aliceKey), offline: true });
		const bobKey = yield* Jws.generate();
		const bobClient = yield* Iroh.bindClient({ seed: yield* Jws.seedOf(bobKey), offline: true });
		const carolClient = yield* Iroh.bindClient({ seed: yield* Jws.seedOf(yield* Jws.generate()), offline: true });
		const pairedDevKey = yield* Jws.generate();
		const pairedDevClient = yield* Iroh.bindClient({ seed: yield* Jws.seedOf(pairedDevKey), offline: true });
		const pairCode = (yield* local["device.pair"]({})).code;
		const pairedDev = yield* Iroh.pair({ client: pairedDevClient, target, code: pairCode, label: "Phone" });

		// Invariant EnrolledOnly: unregistered machine refuses actors WITHOUT contacting Relay, even one granting owner.
		relay.setMode({ kind: "allow", access: "owner", name: "Alice" });
		const checksBeforeUnenrolled = relay.checks.length;
		const unenrolled = yield* failureTag(
			Iroh.connect({
				client: aliceClient,
				target,
				hello: {
					type: "hello",
					protocol: 1,
					kind: "actor",
					actor: { id: "acct_alice", scope: "ws_team" },
				},
			}),
		);
		const checksAfterUnenrolled = relay.checks.length - checksBeforeUnenrolled;

		// Enroll machine with our mock Relay.
		yield* MachineFile.update(dirB, {}, (m) => Effect.succeed({ ...m, relay: { url: relay.url } })).pipe(
			Effect.provide(NodeServices.layer),
		);

		// Invariant NoRootOverRelay: root id or root scope is refused WITHOUT contacting Relay.
		const checksBeforeRoot = relay.checks.length;
		const rootId = yield* failureTag(
			Iroh.connect({
				client: aliceClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "actor", actor: { id: "local", scope: "ws_team" } },
			}),
		);
		const rootScope = yield* failureTag(
			Iroh.connect({
				client: aliceClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "actor", actor: { id: "acct_alice", scope: "local" } },
			}),
		);
		const checksAfterRoot = relay.checks.length - checksBeforeRoot;

		// Negative cache: repeated denied Hello within TTL hits Relay only once.
		relay.setMode({ kind: "deny" });
		const checksBeforeNeg = relay.checks.length;
		const neg1 = yield* failureTag(
			Iroh.connect({
				client: bobClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "actor", actor: { id: "acct_bob", scope: "ws_team" } },
			}),
		);
		const neg2 = yield* failureTag(
			Iroh.connect({
				client: bobClient,
				target,
				hello: { type: "hello", protocol: 1, kind: "actor", actor: { id: "acct_bob", scope: "ws_team" } },
			}),
		);
		const checksForTwoDenials = relay.checks.length - checksBeforeNeg;

		// Valid actor admission + read allowlist + non-read Forbidden (even under allow-all Relay).
		relay.setMode({ kind: "allow", name: "Alice" });
		const aliceRpc = yield* irohRpc(aliceClient, target, {
			type: "hello",
			protocol: 1,
			kind: "actor",
			actor: { id: "acct_alice", scope: "ws_team" },
		});
		const lastCheck = relay.checks[relay.checks.length - 1]!;
		const checkMatches =
			lastCheck.op === "machine.check" &&
			lastCheck.endpoint === aliceClient.endpointId &&
			lastCheck.actor.id === "acct_alice" &&
			lastCheck.actor.scope === "ws_team";

		// Allowlisted reads succeed.
		const readServerInfo = (yield* aliceRpc["server.info"]({})).storeId.length > 0;
		const readIndexSessions = yield* aliceRpc["index.sync"]({ after: 0 }).pipe(
			Stream.takeUntil((item) => item._tag === "Synced"),
			Stream.filter((item) => item._tag === "Session"),
			Stream.runCount,
		);
		const readThreadSync = yield* aliceRpc["thread.sync"]({
			sessionId: localSession.session.id,
			threadId: localSession.id,
			after: 0,
		}).pipe(
			Stream.takeUntil((item) => item._tag === "Synced"),
			Stream.runCount,
		);
		const readThreadPage = (yield* aliceRpc["thread.page"]({
			sessionId: localSession.session.id,
			threadId: localSession.id,
			before: 100,
			limit: 10,
		})).entries.length;

		// Non-allowlisted RPCs fail with Server.Forbidden before reaching the handler.
		const forbiddenCalls = {
			"session.create": yield* failureTag(aliceRpc["session.create"]({})),
			"machine.info": yield* failureTag(aliceRpc["machine.info"]({})),
			"device.list": yield* failureTag(aliceRpc["device.list"]({})),
			"device.pair": yield* failureTag(aliceRpc["device.pair"]({})),
			"host.info": yield* failureTag(aliceRpc["host.info"]({})),
		};

		// The owner's signed-in computer: Relay grants owner, whatever the scope, and it may do what a paired
		// device may, managing devices aside. The welcome names the grant.
		const ownerHello = {
			type: "hello",
			protocol: 1,
			kind: "actor",
			actor: { id: "acct_carol", scope: "ws_carol_personal" },
		} as const;
		const welcomeOf = (client: Iroh.ClientEndpoint, hello: Extract<IrohWire.Hello, { readonly kind: "actor" }>) =>
			Effect.scoped(Iroh.connect({ client, target, hello }).pipe(Effect.map(({ principal }) => principal)));
		const memberWelcome = yield* welcomeOf(aliceClient, {
			...ownerHello,
			actor: { id: "acct_alice", scope: "ws_team" },
		});

		// Header spoofing over raw NDJSON RPC frame cannot elevate an actor connection.
		const spoofedResult = yield* Effect.scoped(
			Effect.gen(function* () {
				const raw = yield* Iroh.connect({
					client: aliceClient,
					target,
					hello: {
						type: "hello",
						protocol: 1,
						kind: "actor",
						actor: { id: "acct_alice", scope: "ws_team" },
					},
				});
				const writer = yield* raw.socket.writer;
				const { pull } = yield* raw.socket.reader;
				const ForgedRequest = Schema.fromJsonString(
					Schema.Struct({
						_tag: Schema.Literal("Request"),
						id: Schema.String,
						tag: Schema.String,
						payload: Schema.Record(Schema.String, Schema.Unknown),
						headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
					}),
				);
				const forgedRequest = yield* Schema.encodeEffect(ForgedRequest)({
					_tag: "Request",
					id: "1",
					tag: "session.create",
					payload: {},
					headers: [[Door.header, "forged-key"]],
				});
				yield* writer.write(`${forgedRequest}\n`);
				const frames = yield* pull.pipe(Effect.timeout("5 seconds"));
				const text = new TextDecoder().decode(
					typeof frames[0] === "string" ? new TextEncoder().encode(frames[0]) : frames[0],
				);
				return text.includes("Server.Forbidden");
			}),
		);

		// Live revocation via periodic refresh (AnswerFresh): Relay flips to deny -> open actor stream ends.
		const aliceStream1 = yield* followIndex(aliceRpc);
		relay.setMode({ kind: "deny" });
		const endedOnDeny = exitOutcome(yield* Fiber.await(aliceStream1).pipe(Effect.timeout("5 seconds")));

		relay.setMode({ kind: "allow", access: "owner", name: "Carol" });
		const ownerWelcome = yield* welcomeOf(carolClient, ownerHello);
		const carolRpc = yield* irohRpc(carolClient, target, ownerHello);
		const ownerCreated = yield* carolRpc["session.create"]({});
		const ownerCalls = {
			"session.create": ownerCreated.session.id.startsWith("ses_") ? "ok" : "failed",
			"thread.prompt": yield* failureTag(
				carolRpc["thread.prompt"]({ sessionId: ownerCreated.session.id, text: "hi" }),
			),
			"machine.info": yield* failureTag(carolRpc["machine.info"]({})),
			"host.info": yield* failureTag(carolRpc["host.info"]({})),
			"device.list": yield* failureTag(carolRpc["device.list"]({})),
			"device.pair": yield* failureTag(carolRpc["device.pair"]({})),
			"device.revoke": yield* failureTag(carolRpc["device.revoke"]({ id: pairedDev.id })),
			"device.leave": yield* failureTag(carolRpc["device.leave"]({})),
		};

		// A grant that changes on refresh ends the connection instead of downgrading it.
		const carolStream1 = yield* followIndex(carolRpc);
		relay.setMode({ kind: "allow", access: "view", name: "Carol" });
		const ownerEndedOnDowngrade = exitOutcome(yield* Fiber.await(carolStream1).pipe(Effect.timeout("5 seconds")));

		// Relay stops allowing the owner: the connection ends on the next refresh.
		relay.setMode({ kind: "allow", access: "owner", name: "Carol" });
		const carolRpc2 = yield* irohRpc(carolClient, target, ownerHello);
		const carolStream2 = yield* followIndex(carolRpc2);
		relay.setMode({ kind: "deny" });
		const ownerEndedOnDeny = exitOutcome(yield* Fiber.await(carolStream2).pipe(Effect.timeout("5 seconds")));

		// Fail-closed when Relay goes down (StaleBound): actor ends after answerLife, paired device stays live.
		yield* Effect.sleep("350 millis"); // let negative cache expire
		relay.setMode({ kind: "allow", name: "Alice" });
		const aliceRpc2 = yield* irohRpc(aliceClient, target, {
			type: "hello",
			protocol: 1,
			kind: "actor",
			actor: { id: "acct_alice", scope: "ws_team" },
		});
		const deviceRpc = yield* irohRpc(pairedDevClient, target, {
			type: "hello",
			protocol: 1,
			kind: "device",
			device: pairedDev.id,
		});
		const aliceStream2 = yield* followIndex(aliceRpc2);
		const deviceStream = yield* followIndex(deviceRpc);
		relay.setMode({ kind: "allow", access: "owner", name: "Carol" });
		const carolStream3 = yield* followIndex(yield* irohRpc(carolClient, target, ownerHello));
		relay.setMode({ kind: "error" });
		const endedOnRelayDown = exitOutcome(yield* Fiber.await(aliceStream2).pipe(Effect.timeout("5 seconds")));
		const ownerEndedOnRelayDown = exitOutcome(yield* Fiber.await(carolStream3).pipe(Effect.timeout("5 seconds")));
		const deviceStillLive = deviceStream.pollUnsafe() === undefined;
		const deviceStillCalls = (yield* deviceRpc["server.info"]({})).storeId.length > 0;

		// MachineRevoked clears local relay from machine.json and ends all actor connections immediately.
		relay.setMode({ kind: "allow", name: "Alice" });
		const aliceRpc3 = yield* irohRpc(aliceClient, target, {
			type: "hello",
			protocol: 1,
			kind: "actor",
			actor: { id: "acct_alice", scope: "ws_team" },
		});
		const aliceStream3 = yield* followIndex(aliceRpc3);
		relay.setMode({ kind: "allow", access: "owner", name: "Carol" });
		const carolStream4 = yield* followIndex(yield* irohRpc(carolClient, target, ownerHello));
		relay.setMode({ kind: "revoked" });
		const endedOnRevoked = exitOutcome(yield* Fiber.await(aliceStream3).pipe(Effect.timeout("5 seconds")));
		const ownerEndedOnRevoked = exitOutcome(yield* Fiber.await(carolStream4).pipe(Effect.timeout("5 seconds")));
		const relayAfterRevoked = yield* MachineFile.read(dirB).pipe(
			Effect.provide(NodeServices.layer),
			Effect.map((opt) => (opt._tag === "Some" ? (opt.value.relay ?? null) : null)),
		);

		// Offline machine.disconnect sets leaving: true, ends open actor connections, and blocks new actors without Relay.
		yield* MachineFile.update(dirB, {}, (m) => Effect.succeed({ ...m, relay: { url: relay.url } })).pipe(
			Effect.provide(NodeServices.layer),
		);
		relay.setMode({ kind: "allow", name: "Alice" });
		relay.setRevokeStatus(503);
		yield* Effect.sleep("350 millis"); // let negative cache expire
		const aliceRpc4 = yield* irohRpc(aliceClient, target, {
			type: "hello",
			protocol: 1,
			kind: "actor",
			actor: { id: "acct_alice", scope: "ws_team" },
		});
		const aliceStream4 = yield* followIndex(aliceRpc4);
		relay.setMode({ kind: "allow", access: "owner", name: "Carol" });
		const carolStream5 = yield* followIndex(yield* irohRpc(carolClient, target, ownerHello));
		yield* local["machine.disconnect"]({});
		const endedOnDisconnect = exitOutcome(yield* Fiber.await(aliceStream4).pipe(Effect.timeout("5 seconds")));
		const ownerEndedOnDisconnect = exitOutcome(yield* Fiber.await(carolStream5).pipe(Effect.timeout("5 seconds")));
		const leavingState = yield* MachineFile.read(dirB).pipe(
			Effect.provide(NodeServices.layer),
			Effect.map((opt) => (opt._tag === "Some" ? opt.value.relay?.leaving === true : false)),
		);
		const checksBeforeLeaving = relay.checks.length;
		const refusedWhileLeaving = yield* failureTag(
			Iroh.connect({
				client: aliceClient,
				target,
				hello: {
					type: "hello",
					protocol: 1,
					kind: "actor",
					actor: { id: "acct_alice", scope: "ws_team" },
				},
			}),
		);
		const ownerRefusedWhileLeaving = yield* failureTag(
			Iroh.connect({ client: carolClient, target, hello: ownerHello }),
		);
		const checksWhileLeaving = relay.checks.length - checksBeforeLeaving;

		// Oversized first frame (> 16 KiB) is refused cleanly without breaking the listener.
		const oversizedRefused = yield* Effect.scoped(
			Effect.gen(function* () {
				const rawConn = yield* Effect.tryPromise(() =>
					aliceClient.endpoint.connect(
						new aliceClient.binding.EndpointAddr(
							aliceClient.binding.EndpointId.fromString(target.endpointId),
							null,
							[...(target.directAddrs ?? [])],
						),
						Array.from(new TextEncoder().encode("codeworkrpc/1")),
					),
				);
				const stream = yield* Effect.tryPromise(() => rawConn.openBi());
				const header = new Uint8Array(4);
				new DataView(header.buffer).setUint32(0, 20 * 1024, false);
				yield* Effect.tryPromise(() => stream.send.writeAll(Array.from(header)));
				const chunk = yield* Effect.tryPromise(() => stream.recv.read(1024)).pipe(
					Effect.orElseSucceed(() => [] as Array<number>),
				);
				rawConn.close(1008n, []);
				return chunk.length === 0;
			}),
		);

		return {
			unenrolled,
			checksAfterUnenrolled,
			rootId,
			rootScope,
			checksAfterRoot,
			neg1,
			neg2,
			checksForTwoDenials,
			checkMatches,
			readServerInfo,
			readIndexSessions: readIndexSessions >= 1,
			readThreadSync: readThreadSync >= 1,
			readThreadPage,
			forbiddenCalls,
			owner: {
				memberWelcome,
				ownerWelcome,
				ownerCalls,
				ownerEndedOnDowngrade,
				ownerEndedOnDeny,
				ownerEndedOnRelayDown,
				ownerEndedOnRevoked,
				ownerEndedOnDisconnect,
			},
			spoofedBlocked: spoofedResult,
			endedOnDeny,
			endedOnRelayDown,
			deviceStillLive,
			deviceStillCalls,
			endedOnRevoked,
			relayAfterRevoked,
			endedOnDisconnect,
			leavingState,
			refusedWhileLeaving,
			ownerRefusedWhileLeaving,
			checksWhileLeaving,
			oversizedRefused,
		};
	}).pipe(
		Effect.scoped,
		Effect.provide(serveOffline(dirB, { watch: (ep) => void (epB = ep), authority: fastAuthority })),
		Effect.timeout("30 seconds"),
		Effect.runPromise,
	);

	// 3. Missing native binding degrades cleanly to WebSocket-only serving.
	const dirC = home("fallback");
	const fallbackResults = await Effect.gen(function* () {
		const local = yield* connect(dirC);
		const info = yield* local["server.info"]({});
		const pair = yield* local["device.pair"]({});
		return {
			wsWorks: info.storeId.length > 0,
			irohRelayUrl: pair.irohRelayUrl,
			hasEndpointId: pair.endpointId.length === 64,
		};
	}).pipe(
		Effect.scoped,
		Effect.provide(serveOffline(dirC, { load: async () => undefined })),
		Effect.timeout("30 seconds"),
		Effect.runPromise,
	);

	const artifact = {
		device: deviceResults,
		actor: actorResults,
		fallback: fallbackResults,
	};
	await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/iroh.json");
}, 120_000);

it("carries messages larger than one frame and drops a handshake that outlives its single budget", async () => {
	const dir = home("limits");
	writeFileSync(join(dir, "settings.jsonc"), JSON.stringify({ model: testModel }));
	let ep: Endpoint | undefined;
	const deadline = 2000;

	const result = await Effect.gen(function* () {
		const local = yield* connect(dir);
		const target = targetOf(ep!);
		const client = yield* Iroh.bindClient({ seed: yield* Jws.seedOf(yield* Jws.generate()), offline: true });
		const code = (yield* local["device.pair"]({})).code;
		const device = yield* Iroh.pair({ client, target, code, label: "Laptop" });
		const hello = { type: "hello", protocol: 1, kind: "device", device: device.id } as const;

		// One prompt over 4 MiB goes up, and the page holding it comes back down, on one connection.
		const rpc = yield* irohRpc(client, target, hello);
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

		// A peer that opens its stream late and never finishes its hello is dropped when the one budget
		// runs out, not a full budget after its last step.
		const stalledFor = yield* Effect.scoped(
			Effect.gen(function* () {
				const started = yield* Clock.currentTimeMillis;
				const raw = yield* Effect.acquireRelease(
					Effect.tryPromise(() =>
						client.endpoint.connect(
							new client.binding.EndpointAddr(client.binding.EndpointId.fromString(target.endpointId), null, [
								...(target.directAddrs ?? []),
							]),
							Array.from(new TextEncoder().encode(IrohWire.ALPN)),
						),
					),
					(conn) => Effect.sync(() => conn.close(1008n, [])),
				);
				yield* Effect.sleep(deadline * 0.7);
				const stream = yield* Effect.tryPromise(() => raw.openBi());
				yield* Effect.tryPromise(() => stream.send.writeAll([0, 0]));
				yield* Effect.tryPromise(() => stream.recv.read(1024)).pipe(Effect.ignore);
				return (yield* Clock.currentTimeMillis) - started;
			}),
		);

		const stillServes = yield* irohRpc(client, target, hello).pipe(
			Effect.flatMap((next) => next["server.info"]({})),
			Effect.map((info) => info.storeId.length > 0),
		);

		return {
			largeRoundTrip,
			usableAfter,
			stalledDroppedAtBudget: stalledFor >= deadline * 0.9 && stalledFor < deadline * 1.35,
			stillServes,
		};
	}).pipe(
		Effect.scoped,
		Effect.provide(serveOffline(dir, { watch: (endpoint) => void (ep = endpoint), deadline: `${deadline} millis` })),
		Effect.timeout("60 seconds"),
		Effect.runPromise,
	);

	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/iroh.limits.json");
}, 120_000);
