/* @effect-diagnostics nodeBuiltinImport:off -- the suite binds real TCP listeners and spawns the CLI in temp homes. */
/* @effect-diagnostics globalFetch:off -- pairing routes are plain HTTP as remote peers call them. */
/* @effect-diagnostics globalFetchInEffect:off -- pairing routes are plain HTTP as remote peers call them. */
import { Door } from "@codeworksh/schema/door";
import { Forwarded } from "@codeworksh/schema/forwarded";
import { Jws } from "@codeworksh/schema/jws";
import { Pairing as Wire } from "@codeworksh/schema/pairing";
import { Clock, Effect, Layer, Option, Result, Schema } from "effect";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vite-plus/test";
import { immediateOpen } from "../../harness/test/fixtures/llm.ts";
import * as Iroh from "../src/server/iroh.ts";
import loadBinding from "../src/server/iroh-binding.ts";
import * as Server from "../src/server/server.ts";
import { models, runCli, serveCli } from "./fixtures/cli.ts";
import { connect, registered } from "./utils/client.ts";
import { knock } from "./utils/knock.ts";

const home = (name: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `codework-transport-${name}-`)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const port = Effect.gen(function* () {
	const address = (yield* HttpServer.HttpServer).address;
	if (address._tag === "UnixPathAddress") return yield* Effect.die("Expected TCP listener");
	return address.port;
});

const lan = Object.values(networkInterfaces())
	.flat()
	.find((address) => address?.family === "IPv4" && !address.internal)?.address;

const serve = (dir: string, options: { host?: string; allowInsecureHttp?: boolean } = {}) =>
	Server.layer({
		host: options.host ?? "0.0.0.0",
		port: 0,
		...(options.allowInsecureHttp === undefined ? {} : { allowInsecureHttp: options.allowInsecureHttp }),
		harness: { home: dir, hostCwd: dir, database: join(dir, "store.db"), plugins: [], llm: immediateOpen() },
	}).pipe(Layer.provide(Layer.succeed(Iroh.Testing, { offline: true, load: loadBinding })));

const makeProof = (device: string, key: Jws.PrivateKey, machine: Jws.PublicKey) =>
	Effect.gen(function* () {
		const proof: Wire.Proof = {
			op: "ticket.create",
			aud: yield* Jws.thumbprint(machine),
			device,
			iat: yield* Clock.currentTimeMillis,
			nonce: yield* Door.make,
		};
		return yield* Jws.sign(proof, key, { kid: yield* Jws.thumbprint(Jws.publicOf(key)) });
	}).pipe(Effect.orDie);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeErrorField = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.String })));

const postJson = (url: string, body: unknown, headers: Record<string, string> = {}) =>
	Effect.promise(async () => {
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: encodeJson(body),
		});
		const text = await response.text();
		const error = Option.getOrUndefined(Option.map(decodeErrorField(text), (parsed) => parsed.error));
		return { status: response.status, error, body: text };
	});

const upgrade = (listening: number, credential: string, host = "127.0.0.1", headers: Record<string, string> = {}) =>
	Effect.promise(() =>
		knock(listening, "/rpc/v1", { ...headers, "Sec-WebSocket-Protocol": `codework, ${credential}` }, host),
	).pipe(Effect.map((answer) => answer.status));

it("enforces TLS on non-loopback HTTP/WS, blocks home token behind proxies, gates public IPs, and keeps Iroh working", async () => {
	const dirDefault = home("default");
	const dirInsecure = home("insecure");

	const defaultResults = await Effect.gen(function* () {
		const listening = yield* port;
		const { token } = yield* registered(dirDefault);
		const rpc = yield* connect(dirDefault);
		const iroh = yield* Iroh.Service;
		const baseLocal = `http://127.0.0.1:${listening}`;
		const key = yield* Jws.generate().pipe(Effect.orDie);
		const pub = Jws.publicOf(key);
		const freshCode = () => Effect.map(rpc["device.pair"]({}), (info) => info.code);

		// 1. Direct loopback (no forwarding headers): home token, pairing, tickets, and device WS all work.
		const localHomeToken = yield* upgrade(listening, token);
		const localPairRes = yield* postJson(`${baseLocal}${Wire.devicesPath}`, {
			code: yield* freshCode(),
			label: "Local",
			key: pub,
		});
		const pairedLocal = yield* Schema.decodeEffect(Schema.fromJsonString(Wire.Device))(localPairRes.body).pipe(
			Effect.orDie,
		);
		const localTicketRes = yield* postJson(`${baseLocal}${Wire.ticketsPath}`, {
			jws: yield* makeProof(pairedLocal.id, key, pairedLocal.machine),
		});
		const localTicketGrant = yield* Schema.decodeEffect(Schema.fromJsonString(Wire.Signed))(localTicketRes.body).pipe(
			Effect.flatMap(({ jws }) => Jws.verify(jws, pairedLocal.machine)),
			Effect.flatMap(Schema.decodeUnknownEffect(Wire.Grant)),
			Effect.orDie,
		);
		const localDeviceWs = yield* upgrade(listening, localTicketGrant.ticket);

		// 2. Loopback + forwarding headers (same-machine proxy): home token is ALWAYS refused.
		const proxyHomeTokenXff = yield* upgrade(listening, token, "127.0.0.1", {
			"X-Forwarded-For": "192.168.1.50",
			"X-Forwarded-Proto": "https",
		});
		const proxyHomeTokenForwarded = yield* upgrade(listening, token, "127.0.0.1", {
			Forwarded: "for=192.168.1.50;proto=https",
		});
		const proxyHomeTokenLoopbackXff = yield* upgrade(listening, token, "127.0.0.1", {
			"X-Forwarded-For": "127.0.0.1",
		});
		const proxyHomeTokenProtoOnly = yield* upgrade(listening, token, "127.0.0.1", {
			"X-Forwarded-Proto": "https",
		});

		// 3. Forwarded plain HTTP (no HTTPS proto) from loopback proxy: private gets 426, public gets 403 by default.
		const proxyPlainPair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PlainProxy", key: pub },
			{ "x-forwarded-for": "192.168.1.50" },
		);
		const proxyPlainPublicV4Pair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PlainPublicV4", key: pub },
			{ "x-forwarded-for": "203.0.113.10" },
		);
		const proxyPlainPublicV6Pair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PlainPublicV6", key: pub },
			{ "x-forwarded-for": "2606:4700::1" },
		);
		const proxyPlainTicket = yield* postJson(
			`${baseLocal}${Wire.ticketsPath}`,
			{ jws: yield* makeProof(pairedLocal.id, key, pairedLocal.machine) },
			{ "x-forwarded-for": "192.168.1.50" },
		);
		const proxyPlainPublicTicket = yield* postJson(
			`${baseLocal}${Wire.ticketsPath}`,
			{ jws: yield* makeProof(pairedLocal.id, key, pairedLocal.machine) },
			{ "x-forwarded-for": "203.0.113.10" },
		);
		const plainWsTicketRes = yield* postJson(
			`${baseLocal}${Wire.ticketsPath}`,
			{ jws: yield* makeProof(pairedLocal.id, key, pairedLocal.machine) },
			{ "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https" },
		);
		const plainWsTicket = (yield* Schema.decodeEffect(Schema.fromJsonString(Wire.Signed))(plainWsTicketRes.body).pipe(
			Effect.flatMap(({ jws }) => Jws.verify(jws, pairedLocal.machine)),
			Effect.flatMap(Schema.decodeUnknownEffect(Wire.Grant)),
			Effect.orDie,
		)).ticket;
		const proxyPlainWs = yield* upgrade(listening, plainWsTicket, "127.0.0.1", {
			"X-Forwarded-For": "192.168.1.50",
		});
		const proxyPlainPublicWs = yield* upgrade(listening, plainWsTicket, "127.0.0.1", {
			"X-Forwarded-For": "203.0.113.10",
		});

		// 4. Trusted HTTPS proxy (X-Forwarded-Proto: https and RFC 7239 Forwarded: proto=https): allowed even for public client IPs.
		const proxyHttpsPair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "HttpsProxy", key: pub },
			{ "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https" },
		);
		const proxyForwardedHttpsPair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "Rfc7239Proxy", key: pub },
			{ forwarded: "for=203.0.113.10;proto=https" },
		);
		const proxyHttpsWs = yield* upgrade(listening, plainWsTicket, "127.0.0.1", {
			"X-Forwarded-For": "203.0.113.10",
			"X-Forwarded-Proto": "https",
		});

		// 4b. Header spoofing & parser hardening: appending proxies, header disagreement, quoted-string injection, unparseable XFF, X-Real-IP.
		const spoofedXfpAppend = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "SpoofXfp", key: pub },
			{ "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https, http" },
		);
		const spoofedFwdAppend = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "SpoofFwd", key: pub },
			{ forwarded: "proto=https, for=203.0.113.10;proto=http" },
		);
		const conflictingProtoHeaders = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "ConflictProto", key: pub },
			{ "x-forwarded-proto": "https", forwarded: "for=203.0.113.10;proto=http" },
		);
		const quotedProtoInjection = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "QuotedInject", key: pub },
			{ forwarded: 'host="x;proto=https", for=203.0.113.10' },
		);
		const unparseableRightmostXff = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "BadRightXff", key: pub },
			{ "x-forwarded-for": "192.168.1.50, unknown" },
		);
		const xRealIpPublic = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "RealIpPub", key: pub },
			{ "x-real-ip": "203.0.113.10" },
		);

		// 5. Direct non-loopback LAN requests without TLS: refused with 426 by default (even with forged header).
		const directLan =
			lan === undefined
				? null
				: {
						pair: yield* postJson(`http://${lan}:${listening}${Wire.devicesPath}`, {
							code: yield* freshCode(),
							label: "LanDirect",
							key: pub,
						}),
						pairForgedHttps: yield* postJson(
							`http://${lan}:${listening}${Wire.devicesPath}`,
							{ code: yield* freshCode(), label: "LanForged", key: pub },
							{ "x-forwarded-proto": "https" },
						),
						ticket: yield* postJson(`http://${lan}:${listening}${Wire.ticketsPath}`, {
							jws: yield* makeProof(pairedLocal.id, key, pairedLocal.machine),
						}),
						ws: yield* upgrade(listening, token, lan),
					};

		// 6. Iroh QUIC stays completely unaffected on a default server (no --allow-insecure-http, no TLS proxy).
		const endpointId = yield* iroh.endpointId;
		const directAddrs = yield* iroh.directAddrs;
		let irohPairedAndCalled = false;
		if (endpointId !== null) {
			const clientKey = yield* Jws.generate().pipe(Effect.orDie);
			const client = yield* Iroh.bindClient({
				seed: yield* Jws.seedOf(clientKey).pipe(Effect.orDie),
				offline: true,
			});
			const irohCode = yield* freshCode();
			const target = { endpointId, directAddrs };
			const irohPaired = yield* Iroh.pair({ client, target, code: irohCode, label: "IrohPeer" });
			const { principal } = yield* Iroh.connect({
				client,
				target,
				hello: { type: "hello", protocol: 1, kind: "device", device: irohPaired.id },
			});
			irohPairedAndCalled = principal === "device";
		}

		return {
			loopback: {
				homeTokenWs: localHomeToken,
				pair: localPairRes.status,
				ticket: localTicketRes.status,
				deviceWs: localDeviceWs,
			},
			sameMachineProxyHomeToken: {
				xForwardedForAndProto: proxyHomeTokenXff,
				rfc7239Forwarded: proxyHomeTokenForwarded,
				loopbackXff: proxyHomeTokenLoopbackXff,
				xForwardedProtoOnly: proxyHomeTokenProtoOnly,
			},
			forwardedPlainDefault: {
				pair: { status: proxyPlainPair.status, error: proxyPlainPair.error },
				ticket: { status: proxyPlainTicket.status, error: proxyPlainTicket.error },
				ws: proxyPlainWs,
				publicV4Pair: { status: proxyPlainPublicV4Pair.status, error: proxyPlainPublicV4Pair.error },
				publicV6Pair: { status: proxyPlainPublicV6Pair.status, error: proxyPlainPublicV6Pair.error },
				publicV4Ticket: { status: proxyPlainPublicTicket.status, error: proxyPlainPublicTicket.error },
				publicV4Ws: proxyPlainPublicWs,
			},
			trustedHttpsProxy: {
				xForwardedProtoPair: proxyHttpsPair.status,
				rfc7239ForwardedPair: proxyForwardedHttpsPair.status,
				wsWithTicket: proxyHttpsWs,
			},
			proxyHeaderHardening: {
				spoofedXfpAppend: { status: spoofedXfpAppend.status, error: spoofedXfpAppend.error },
				spoofedFwdAppend: { status: spoofedFwdAppend.status, error: spoofedFwdAppend.error },
				conflictingProtoHeaders: { status: conflictingProtoHeaders.status, error: conflictingProtoHeaders.error },
				quotedProtoInjection: { status: quotedProtoInjection.status, error: quotedProtoInjection.error },
				unparseableRightmostXff: { status: unparseableRightmostXff.status, error: unparseableRightmostXff.error },
				xRealIpPublic: { status: xRealIpPublic.status, error: xRealIpPublic.error },
			},
			directLanDefault:
				directLan === null
					? null
					: {
							pair: { status: directLan.pair.status, error: directLan.pair.error },
							pairForgedHttps: {
								status: directLan.pairForgedHttps.status,
								error: directLan.pairForgedHttps.error,
							},
							ticket: { status: directLan.ticket.status, error: directLan.ticket.error },
							ws: directLan.ws,
						},
			irohUnaffected: irohPairedAndCalled,
		};
	}).pipe(Effect.scoped, Effect.provide(serve(dirDefault)), Effect.timeout("60 seconds"), Effect.runPromise);

	const insecureResults = await Effect.gen(function* () {
		const listening = yield* port;
		const { token } = yield* registered(dirInsecure);
		const rpc = yield* connect(dirInsecure);
		const baseLocal = `http://127.0.0.1:${listening}`;
		const key = yield* Jws.generate().pipe(Effect.orDie);
		const pub = Jws.publicOf(key);
		const freshCode = () => Effect.map(rpc["device.pair"]({}), (info) => info.code);

		// Pair on loopback first so we have a device to test tickets/WS.
		const seedPair = yield* postJson(`${baseLocal}${Wire.devicesPath}`, {
			code: yield* freshCode(),
			label: "Seed",
			key: pub,
		});
		const seedDevice = yield* Schema.decodeEffect(Schema.fromJsonString(Wire.Device))(seedPair.body).pipe(
			Effect.orDie,
		);

		// Private LAN / Tailscale IPv6 ULA / CGNAT IPv4 allowed over plain HTTP when --allow-insecure-http is on.
		const plainLanForwarded = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PrivateLan", key: pub },
			{ "x-forwarded-for": "192.168.1.50" },
		);
		const plainTailscaleV6 = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "TailscaleV6", key: pub },
			{ "x-forwarded-for": "fd7a:115c:a1e0::1" },
		);
		const plainTailscaleV4 = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "TailscaleV4", key: pub },
			{ "x-forwarded-for": "100.64.1.2" },
		);

		// With --allow-insecure-http, public IPs are ALSO allowed over plain HTTP/WS.
		const plainPublicV4Pair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PublicV4", key: pub },
			{ "x-forwarded-for": "203.0.113.10" },
		);
		const plainPublicV6Pair = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PublicV6", key: pub },
			{ "x-forwarded-for": "2606:4700::1" },
		);
		const plainPublicV4Ticket = yield* postJson(
			`${baseLocal}${Wire.ticketsPath}`,
			{ jws: yield* makeProof(seedDevice.id, key, seedDevice.machine) },
			{ "x-forwarded-for": "203.0.113.10" },
		);
		const publicTicket = (yield* Schema.decodeEffect(Schema.fromJsonString(Wire.Signed))(
			plainPublicV4Ticket.body,
		).pipe(
			Effect.flatMap(({ jws }) => Jws.verify(jws, seedDevice.machine)),
			Effect.flatMap(Schema.decodeUnknownEffect(Wire.Grant)),
			Effect.orDie,
		)).ticket;
		const goodTicketRes = yield* postJson(
			`${baseLocal}${Wire.ticketsPath}`,
			{ jws: yield* makeProof(seedDevice.id, key, seedDevice.machine) },
			{ "x-forwarded-for": "192.168.1.50" },
		);
		const goodTicket = (yield* Schema.decodeEffect(Schema.fromJsonString(Wire.Signed))(goodTicketRes.body).pipe(
			Effect.flatMap(({ jws }) => Jws.verify(jws, seedDevice.machine)),
			Effect.flatMap(Schema.decodeUnknownEffect(Wire.Grant)),
			Effect.orDie,
		)).ticket;
		const plainPublicV4Ws = yield* upgrade(listening, publicTicket, "127.0.0.1", {
			"X-Forwarded-For": "203.0.113.10",
		});
		const plainPrivateWs = yield* upgrade(listening, goodTicket, "127.0.0.1", {
			"X-Forwarded-For": "192.168.1.50",
		});
		// Home token is STILL refused behind proxy, and public IP over HTTPS is STILL allowed.
		const homeTokenStillRefused = yield* upgrade(listening, token, "127.0.0.1", {
			"X-Forwarded-For": "192.168.1.50",
		});
		const publicOverHttps = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "PublicHttps", key: pub },
			{ "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https" },
		);
		const foreignOriginStillRefused = yield* postJson(
			`${baseLocal}${Wire.devicesPath}`,
			{ code: yield* freshCode(), label: "EvilOrigin", key: pub },
			{ "x-forwarded-for": "192.168.1.50", origin: "https://evil.example" },
		);

		const directLanAllowed =
			lan === undefined
				? null
				: {
						pair: (yield* postJson(`http://${lan}:${listening}${Wire.devicesPath}`, {
							code: yield* freshCode(),
							label: "LanOptIn",
							key: pub,
						})).status,
						homeTokenWs: yield* upgrade(listening, token, lan),
					};

		return {
			privateLanPair: plainLanForwarded.status,
			tailscaleV6Pair: plainTailscaleV6.status,
			tailscaleV4Pair: plainTailscaleV4.status,
			privateLanTicket: goodTicketRes.status,
			privateLanWs: plainPrivateWs,
			publicV4Pair: { status: plainPublicV4Pair.status, error: plainPublicV4Pair.error },
			publicV6Pair: { status: plainPublicV6Pair.status, error: plainPublicV6Pair.error },
			publicV4Ticket: { status: plainPublicV4Ticket.status, error: plainPublicV4Ticket.error },
			publicV4Ws: plainPublicV4Ws,
			publicOverHttpsPair: publicOverHttps.status,
			homeTokenStillRefused,
			foreignOriginStillRefused: foreignOriginStillRefused.status,
			directLanAllowed,
		};
	}).pipe(
		Effect.scoped,
		Effect.provide(serve(dirInsecure, { allowInsecureHttp: true })),
		Effect.timeout("60 seconds"),
		Effect.runPromise,
	);

	// IP classification matrix across private/local/Tailscale/public/mapped IPv6 addresses.
	const classify = (ip: string) => {
		const parsed = Result.getOrThrow(NetAddress.ipFromString(ip));
		return Forwarded.isPublic(parsed) ? "public" : "non-public";
	};
	const ipMatrix = Object.fromEntries(
		[
			"127.0.0.1",
			"::1",
			"::ffff:127.0.0.1",
			"10.0.0.1",
			"172.16.0.1",
			"192.168.1.50",
			"::ffff:192.168.1.50",
			"169.254.1.1",
			"fe80::1",
			"fc00::1",
			"fd7a:115c:a1e0::1",
			"100.64.0.1",
			"100.127.255.254",
			"100.63.255.255",
			"100.128.0.0",
			"0.0.0.0",
			"1.1.1.1",
			"8.8.8.8",
			"203.0.113.10",
			"::ffff:203.0.113.10",
			"2606:4700::1",
		].map((ip) => [ip, classify(ip)]),
	);

	const artifact = {
		default: defaultResults,
		allowInsecureHttp: insecureResults,
		ipMatrix,
	};
	await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/transport.json");
}, 120_000);

it("resolves --allow-insecure-http with precedence flag > env > user settings, ignores project settings, and logs a startup warning", async () => {
	const setup = (name: string, options: { settings?: unknown; env?: string; project?: unknown }) => {
		const dir = home(`cfg-${name}`);
		if (options.settings !== undefined) writeFileSync(join(dir, "settings.jsonc"), JSON.stringify(options.settings));
		const cwd = join(dir, "project");
		mkdirSync(join(cwd, ".codework"), { recursive: true });
		if (options.project !== undefined)
			writeFileSync(join(cwd, ".codework", "settings.jsonc"), JSON.stringify(options.project));
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, CODEWORK_MODELS_FILE: models };
		delete env["CODEWORK_ALLOW_INSECURE_HTTP"];
		if (options.env !== undefined) env["CODEWORK_ALLOW_INSECURE_HTTP"] = options.env;
		return { dir, cwd, env };
	};

	const probe = async (
		name: string,
		options: { settings?: unknown; env?: string; project?: unknown; flags?: ReadonlyArray<string> },
	) => {
		const { dir, cwd, env } = setup(name, options);
		const served = await serveCli(["--home", dir], {
			cwd,
			env,
			serve: options.flags ?? [],
		});
		const code = (await runCli(["--home", dir, "machine", "pair"], { cwd, env })).stdout.trim();
		const res = await fetch(`http://127.0.0.1:${new URL(served.url).port}${Wire.devicesPath}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-forwarded-for": "192.168.1.50" },
			body: JSON.stringify({ code, label: "Probe", key: Jws.publicOf(await Effect.runPromise(Jws.generate())) }),
		});
		const warned = served.output().includes("--allow-insecure-http");
		await served.stop();
		return { status: res.status, warned };
	};

	const badEnv = setup("bad-env", { env: "maybe" });
	const badEnvResult = await runCli(["--home", badEnv.dir, "serve", "--port", "0"], {
		cwd: badEnv.cwd,
		env: badEnv.env,
	});

	const user = (allowInsecureHttp: boolean) => ({ server: { allowInsecureHttp } });
	const artifact = {
		default: await probe("default", {}),
		"user settings true": await probe("user-true", { settings: user(true) }),
		"project settings true ignored": await probe("project-true", { project: user(true) }),
		"env false overrides user settings true": await probe("env-false", { settings: user(true), env: "false" }),
		"env 1 enables over default": await probe("env-1", { env: "1" }),
		"flag true overrides env false": await probe("flag-true", { env: "false", flags: ["--allow-insecure-http"] }),
		"flag false overrides env 1 and settings true": await probe("flag-false", {
			settings: user(true),
			env: "1",
			flags: ["--no-allow-insecure-http"],
		}),
		"bad env stops start": {
			status: badEnvResult.status,
			stderr: badEnvResult.stderr.replaceAll(badEnv.dir, "<home>"),
		},
	};
	await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/transport.config.json",
	);
}, 180_000);
