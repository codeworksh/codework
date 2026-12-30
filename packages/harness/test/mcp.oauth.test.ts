import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Schedule } from "effect";
import { expect } from "vite-plus/test";
import * as McpCallback from "../src/mcp/callback.ts";
import * as OAuthCimd from "../src/mcp/cimd.ts";
import * as McpClient from "../src/mcp/client.ts";
import * as McpOAuth from "../src/mcp/oauth.ts";
import * as Process from "../src/sandbox/utils/process.ts";
import { listen } from "./fixtures/mcp/http.ts";
import { oauth } from "./fixtures/oauth.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { testEffect } from "./utils/effect.ts";

const { live: it } = testEffect(Process.host);

type Stored = Record<string, McpOAuth.State | undefined>;

/** A home whose credential file holds tokens the fixture issued, and a connection using them. */
const setup = Effect.fn(function* () {
	const dir = yield* Effect.acquireRelease(
		Effect.promise(() => tmpdir()),
		(dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
	);
	const fixture = oauth();
	const url = yield* listen(fixture.handler);
	const server: McpOAuth.Server = { name: "secure", url: url.href };
	const store = McpOAuth.store(dir.path);
	const id = McpOAuth.key(server);
	const tokens = fixture.issue();
	yield* store.update(server.name, id, () => ({
		clientInformation: { client_id: "client-1", redirect_uris: ["http://127.0.0.1/callback"] },
		tokens,
		tokensExpireAt: Date.now() + 3_600_000,
	}));
	const connection = yield* McpClient.connect({
		server: server.name,
		endpoint: { _tag: "Http", url, headers: {} },
		authProvider: yield* McpOAuth.connection({ store, server }),
	});
	const stored = () => {
		const file = join(dir.path, "mcpauth.json");
		const entry = (JSON.parse(readFileSync(file, "utf8")) as Stored)[id];
		return {
			access: entry?.tokens?.access_token,
			refresh: entry?.tokens?.refresh_token,
			mode: (statSync(file).mode & 0o777).toString(8),
		};
	};
	const expire = store.update(server.name, id, (state) => ({ ...state, tokensExpireAt: Date.now() }));
	return { fixture, store, connection, stored, expire };
});

const text = (result: { readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }> }) =>
	(result.content ?? []).map((part) => part.text ?? "").join("");

/**
 * Interrupts a `whoami` call once its refresh reaches the token endpoint, then lets the token
 * endpoint answer. Returns what the server saw meanwhile and the next call's answer.
 */
const interruptDuringRefresh = Effect.fn(function* (input: Effect.Success<ReturnType<typeof setup>>) {
	const { fixture, store, connection, stored } = input;
	const reached = yield* Deferred.make<void>();
	const release = yield* Deferred.make<void>();
	fixture.state.beforeToken = () => {
		Deferred.doneUnsafe(reached, Effect.void);
		return Effect.runPromise(Deferred.await(release));
	};
	const call = yield* connection.callTool({ name: "whoami" }).pipe(Effect.forkChild);
	yield* Deferred.await(reached).pipe(Effect.timeout("5 seconds"));
	const exit = yield* Fiber.await(yield* Fiber.interrupt(call).pipe(Effect.as(call)));
	fixture.state.beforeToken = undefined;
	yield* Deferred.succeed(release, undefined);
	yield* Effect.sync(() => store.refreshing.size).pipe(
		Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (size) => size === 0 }),
		Effect.timeout("5 seconds"),
	);
	// Long enough for a request retried after the refresh to reach the server.
	yield* Effect.sleep("500 millis");
	const afterInterrupt = [...fixture.state.log];
	const storedAfter = stored();
	const next = text(yield* connection.callTool({ name: "whoami" }));
	return { interrupted: Exit.hasInterrupts(exit), afterInterrupt, stored: storedAfter, next, log: fixture.state.log };
});

const calls = (log: ReadonlyArray<Record<string, unknown>>) =>
	log.filter((entry) => entry.mcp === "tools/call" && entry.refused === undefined);

it(
	"mcp oauth: a call interrupted while its refresh is pending is never sent, and the refresh is kept",
	Effect.gen(function* () {
		// Rejected after connecting: the call gets a 401 and waits for the refresh it starts.
		const rejected = yield* setup();
		rejected.fixture.state.access.clear();
		const afterUnauthorized = yield* interruptDuringRefresh(rejected);

		// About to expire after connecting: the refresh runs before the call is sent.
		const expiring = yield* setup();
		yield* expiring.expire;
		const beforeSend = yield* interruptDuringRefresh(expiring);

		for (const outcome of [afterUnauthorized, beforeSend]) {
			expect(outcome.interrupted).toBe(true);
			// The interrupted call never reached the server, before or after the refresh.
			expect(calls(outcome.afterInterrupt)).toEqual([]);
			// The refresh the server answered is saved whole: its rotated refresh token is the one stored.
			expect(outcome.stored).toEqual({ access: "access-2", refresh: "refresh-2", mode: "600" });
			expect(outcome.next).toBe("called with access-2");
			expect(calls(outcome.log)).toEqual([{ mcp: "tools/call", token: "access-2" }]);
		}

		yield* Effect.promise(() =>
			expect(`${JSON.stringify({ afterUnauthorized, beforeSend }, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/mcp.oauth.interrupt.json",
			),
		);
	}),
	30_000,
);

const readBody = async (req: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
};

const sendJson = (res: ServerResponse, status: number, body: unknown) =>
	void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

interface MockAuthServerOptions {
	readonly cimd?: boolean;
	readonly issSupported?: boolean;
	readonly includeNoneAuth?: boolean;
	readonly includeDcr?: boolean;
	readonly sendIss?: string | false;
	readonly rewriteToLocalhost?: boolean;
	readonly wrongCallbackPath?: string;
}

const mockAuthServer = (opts: MockAuthServerOptions) => {
	const state = {
		registerCalls: 0,
		registerApplicationTypes: [] as Array<string | undefined>,
		authorizeClientIds: [] as string[],
		authorizeRedirectPaths: [] as string[],
		tokenClientIds: [] as string[],
		tokenRedirectHosts: [] as string[],
		refreshClientIds: [] as string[],
		tokenCounter: 0,
	};

	const handler = async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
		const base = url.origin;
		if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
			return sendJson(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
		}
		if (url.pathname === "/.well-known/oauth-authorization-server") {
			return sendJson(res, 200, {
				issuer: base,
				authorization_endpoint: `${base}/authorize`,
				token_endpoint: `${base}/token`,
				...(opts.includeDcr !== false ? { registration_endpoint: `${base}/register` } : {}),
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: opts.includeNoneAuth === false ? ["client_secret_post"] : ["none"],
				...(opts.cimd ? { client_id_metadata_document_supported: true } : {}),
				...(opts.issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
			});
		}
		if (url.pathname === "/register" && req.method === "POST") {
			state.registerCalls += 1;
			const body = JSON.parse(await readBody(req)) as {
				redirect_uris?: string[];
				client_name?: string;
				application_type?: string;
			};
			state.registerApplicationTypes.push(body.application_type);
			return sendJson(res, 201, {
				client_id: `dcr-client-${state.registerCalls}`,
				client_name: body.client_name,
				redirect_uris: body.redirect_uris ?? [],
			});
		}
		if (url.pathname === "/token" && req.method === "POST") {
			const form = new URLSearchParams(await readBody(req));
			const grant = form.get("grant_type");
			const clientId = form.get("client_id") ?? "";
			if (grant === "authorization_code") {
				state.tokenClientIds.push(clientId);
				const redirect = form.get("redirect_uri");
				if (redirect) state.tokenRedirectHosts.push(new URL(redirect).hostname);
				state.tokenCounter += 1;
				return sendJson(res, 200, {
					access_token: `access-${state.tokenCounter}`,
					refresh_token: `refresh-${state.tokenCounter}`,
					token_type: "Bearer",
					expires_in: 3600,
				});
			}
			if (grant === "refresh_token") {
				state.refreshClientIds.push(clientId);
				state.tokenCounter += 1;
				return sendJson(res, 200, {
					access_token: `access-${state.tokenCounter}`,
					refresh_token: `refresh-${state.tokenCounter}`,
					token_type: "Bearer",
					expires_in: 3600,
				});
			}
			return sendJson(res, 400, { error: "unsupported_grant_type" });
		}
		return void res.writeHead(404).end();
	};

	const completeBrowser = (authUrl: URL) =>
		Effect.tryPromise(async () => {
			const clientId = authUrl.searchParams.get("client_id") ?? "";
			const redirectParam = authUrl.searchParams.get("redirect_uri") ?? "";
			const stateParam = authUrl.searchParams.get("state") ?? "";
			state.authorizeClientIds.push(clientId);
			const target = new URL(redirectParam);
			state.authorizeRedirectPaths.push(target.pathname);
			if (opts.wrongCallbackPath !== undefined) target.pathname = opts.wrongCallbackPath;
			target.searchParams.set("code", "auth-code-1");
			target.searchParams.set("state", stateParam);
			if (opts.sendIss !== false) {
				const iss = opts.sendIss ?? authUrl.origin;
				if (opts.issSupported || opts.sendIss !== undefined) target.searchParams.set("iss", iss);
			}
			if (opts.rewriteToLocalhost) {
				target.hostname = "localhost";
			}
			await fetch(target.href);
		}).pipe(Effect.ignore);

	return { state, handler, completeBrowser };
};

it(
	"mcp oauth: CIMD identity selection, per-server mix-up isolation, Clerk rewrite, and refresh",
	Effect.gen(function* () {
		// Known Pi / Codex callbackId vectors and URL normalization
		expect(OAuthCimd.callbackId("https://mcp.linear.app/mcp")).toBe("-zkQPH0u2sKR");
		expect(OAuthCimd.callbackId("https://MCP.LINEAR.APP/mcp#section")).toBe("-zkQPH0u2sKR");
		expect(OAuthCimd.callbackId("https://mcp.notion.com/mcp")).toBe("HL0YvxgYx4DJ");

		const runScenario = Effect.fn(function* (
			name: string,
			opts: MockAuthServerOptions,
			oauthConfig?: McpOAuth.Server["oauth"],
			seed?: (serverUrl: string) => McpOAuth.State,
		) {
			const dir = yield* Effect.acquireRelease(
				Effect.promise(() => tmpdir()),
				(d) => Effect.promise(() => d[Symbol.asyncDispose]()),
			);
			const mock = mockAuthServer(opts);
			const baseUrl = yield* listen(mock.handler);
			const serverUrl = `${baseUrl.origin}/mcp`;
			const server: McpOAuth.Server = { name, url: serverUrl, oauth: oauthConfig };
			const store = McpOAuth.store(dir.path);
			const id = McpOAuth.key(server);
			if (seed) yield* store.update(name, id, () => seed(serverUrl));

			const exit = yield* Effect.exit(
				McpOAuth.signIn({
					store,
					server,
					prompt: {
						show: (authUrl) => mock.completeBrowser(authUrl),
						paste: Effect.never,
					},
				}),
			);

			const saved = yield* store.load(id);
			let refreshClientId: string | undefined;
			if (Exit.isSuccess(exit)) {
				// Force expiry and re-sign-in to verify refresh reuses the grant's issuing client_id.
				yield* store.update(name, id, (s) => ({ ...s, tokensExpireAt: 0 }));
				yield* McpOAuth.signIn({
					store,
					server,
					prompt: { show: () => Effect.void, paste: Effect.never },
				});
				refreshClientId = mock.state.refreshClientIds[0];
			}

			return {
				ok: Exit.isSuccess(exit),
				error: Exit.isFailure(exit) ? String(exit.cause) : undefined,
				expectedId: OAuthCimd.callbackId(serverUrl),
				registerCalls: mock.state.registerCalls,
				registerApplicationType: mock.state.registerApplicationTypes[0],
				authorizeClientId: mock.state.authorizeClientIds[0],
				authorizeRedirectPath: mock.state.authorizeRedirectPaths[0],
				tokenClientId: mock.state.tokenClientIds[0],
				tokenRedirectHost: mock.state.tokenRedirectHosts[0],
				refreshClientId,
				storedClientInformation: saved?.clientInformation?.client_id ?? null,
				storedTokenClientId: saved?.tokenClientId ?? null,
			};
		});

		// 1. CIMD + iss (no DCR endpoint, like Clerk)
		const cimdShared = yield* runScenario("cimd-shared", { cimd: true, issSupported: true, includeDcr: false });
		expect(cimdShared.ok).toBe(true);
		expect(cimdShared.registerCalls).toBe(0);
		expect(cimdShared.authorizeClientId).toBe("https://codework.sh/oauth/client.json");
		expect(cimdShared.authorizeRedirectPath).toBe("/oauth/callback");
		expect(cimdShared.storedClientInformation).toBeNull();
		expect(cimdShared.storedTokenClientId).toBe("https://codework.sh/oauth/client.json");
		expect(cimdShared.refreshClientId).toBe("https://codework.sh/oauth/client.json");

		// 2. CIMD without iss -> per-server document & path
		const cimdPerServer = yield* runScenario("cimd-per-server", {
			cimd: true,
			issSupported: false,
			includeDcr: false,
		});
		expect(cimdPerServer.ok).toBe(true);
		expect(cimdPerServer.registerCalls).toBe(0);
		expect(cimdPerServer.authorizeClientId).toBe(`https://codework.sh/oauth/${cimdPerServer.expectedId}/client.json`);
		expect(cimdPerServer.authorizeRedirectPath).toBe(`/oauth/callback/${cimdPerServer.expectedId}`);
		expect(cimdPerServer.storedClientInformation).toBeNull();
		expect(cimdPerServer.refreshClientId).toBe(`https://codework.sh/oauth/${cimdPerServer.expectedId}/client.json`);

		// 3. Server without CIMD -> DCR fallback
		const dcrFallback = yield* runScenario("dcr-fallback", { cimd: false, includeDcr: true });
		expect(dcrFallback.ok).toBe(true);
		expect(dcrFallback.registerCalls).toBe(1);
		expect(dcrFallback.registerApplicationType).toBe("native");
		expect(dcrFallback.authorizeClientId).toBe("dcr-client-1");
		expect(dcrFallback.storedClientInformation).toBe("dcr-client-1");
		expect(dcrFallback.storedTokenClientId).toBeNull();
		expect(dcrFallback.refreshClientId).toBe("dcr-client-1");

		// 4. Configured clientName disables CIMD and uses DCR
		const customName = yield* runScenario(
			"custom-name",
			{ cimd: true, issSupported: true, includeDcr: true },
			{
				clientName: "CustomApp",
			},
		);
		expect(customName.ok).toBe(true);
		expect(customName.registerCalls).toBe(1);
		expect(customName.authorizeClientId).toBe("dcr-client-1");

		// 5. Configured clientId disables CIMD
		const customId = yield* runScenario(
			"custom-id",
			{ cimd: true, issSupported: true, includeDcr: false },
			{
				clientId: "pre-registered-client",
			},
		);
		expect(customId.ok).toBe(true);
		expect(customId.registerCalls).toBe(0);
		expect(customId.authorizeClientId).toBe("pre-registered-client");

		// 6. Clerk 127.0.0.1 -> localhost rewrite sends localhost URI at token exchange
		const clerkRewrite = yield* runScenario("clerk-rewrite", {
			cimd: true,
			issSupported: true,
			includeDcr: false,
			rewriteToLocalhost: true,
		});
		expect(clerkRewrite.ok).toBe(true);
		expect(clerkRewrite.tokenRedirectHost).toBe("localhost");

		// 7. Wrong callback path with valid state is rejected
		const wrongPath = yield* runScenario("wrong-path", {
			cimd: true,
			issSupported: false,
			includeDcr: false,
			wrongCallbackPath: "/oauth/callback",
		});
		expect(wrongPath.ok).toBe(false);

		// 8. Mismatched iss is rejected
		const badIss = yield* runScenario("bad-iss", {
			cimd: true,
			issSupported: true,
			includeDcr: false,
			sendIss: "https://evil.example",
		});
		expect(badIss.ok).toBe(false);

		// 9. Existing old DCR grant on /callback refreshes cleanly even after server starts advertising CIMD
		const oldDcrRefresh = yield* runScenario(
			"old-dcr-refresh",
			{ cimd: true, issSupported: true, includeDcr: false },
			undefined,
			() => ({
				clientInformation: { client_id: "legacy-dcr-client", redirect_uris: ["http://127.0.0.1/callback"] },
				tokens: { access_token: "old-access", refresh_token: "old-refresh", token_type: "Bearer" },
				tokensExpireAt: 0,
			}),
		);
		expect(oldDcrRefresh.ok).toBe(true);
		expect(oldDcrRefresh.registerCalls).toBe(0);
		expect(oldDcrRefresh.authorizeClientId).toBeUndefined();
		expect(oldDcrRefresh.refreshClientId).toBe("legacy-dcr-client");

		const artifact = {
			knownVectors: {
				linear: OAuthCimd.callbackId("https://mcp.linear.app/mcp"),
				notion: OAuthCimd.callbackId("https://mcp.notion.com/mcp"),
			},
			cimdShared: {
				registerCalls: cimdShared.registerCalls,
				authorizeClientId: cimdShared.authorizeClientId,
				authorizeRedirectPath: cimdShared.authorizeRedirectPath,
				storedClientInformation: cimdShared.storedClientInformation,
				storedTokenClientId: cimdShared.storedTokenClientId,
				refreshClientId: cimdShared.refreshClientId,
			},
			cimdPerServer: {
				registerCalls: cimdPerServer.registerCalls,
				matchesExpectedPath: cimdPerServer.authorizeRedirectPath === `/oauth/callback/${cimdPerServer.expectedId}`,
				matchesExpectedClient:
					cimdPerServer.authorizeClientId === `https://codework.sh/oauth/${cimdPerServer.expectedId}/client.json`,
				storedClientInformation: cimdPerServer.storedClientInformation,
				refreshMatchesClient: cimdPerServer.refreshClientId === cimdPerServer.authorizeClientId,
			},
			dcrFallback: {
				registerCalls: dcrFallback.registerCalls,
				authorizeClientId: dcrFallback.authorizeClientId,
				storedClientInformation: dcrFallback.storedClientInformation,
				refreshClientId: dcrFallback.refreshClientId,
			},
			customName: { registerCalls: customName.registerCalls, authorizeClientId: customName.authorizeClientId },
			customId: { registerCalls: customId.registerCalls, authorizeClientId: customId.authorizeClientId },
			clerkRewrite: { ok: clerkRewrite.ok, tokenRedirectHost: clerkRewrite.tokenRedirectHost },
			wrongPathRejected: !wrongPath.ok,
			badIssRejected: !badIss.ok,
			oldDcrRefresh: {
				ok: oldDcrRefresh.ok,
				registerCalls: oldDcrRefresh.registerCalls,
				refreshClientId: oldDcrRefresh.refreshClientId,
			},
		};

		yield* Effect.promise(() =>
			expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/mcp.oauth.cimd.json"),
		);
	}),
	30_000,
);

it(
	"mcp oauth callback: answers 400 to invalid request targets, closes immediately with a spare keep-alive socket, and sends application_type native on DCR",
	Effect.gen(function* () {
		let badStatusLine = "";
		let pageStatus = 0;
		let code = "";
		let spareClosed = false;
		let spareSocket: ReturnType<typeof createConnection> | undefined;
		let closeStarted = 0;

		yield* Effect.gen(function* () {
			const listener = yield* McpCallback.listen(
				{ host: "127.0.0.1", redirectHost: "127.0.0.1", path: "/oauth/callback" },
				false,
			);
			const url = new URL(listener.redirectUrl);

			// 1. Send an invalid request target over a raw TCP socket; server must answer 400 and stay up.
			badStatusLine = yield* Effect.promise(async () => {
				const socket = createConnection({ host: url.hostname, port: Number(url.port) });
				try {
					await once(socket, "connect");
					socket.write("GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
					let raw = "";
					socket.on("data", (chunk: Buffer) => {
						raw += chunk.toString("utf8");
					});
					await once(socket, "end");
					return raw.split("\r\n")[0] ?? "";
				} finally {
					socket.destroy();
				}
			});

			// 2. Hold open a spare unused TCP connection (browser preconnect / spare keep-alive socket).
			const spare = createConnection({ host: url.hostname, port: Number(url.port) });
			spareSocket = spare;
			spare.on("close", () => {
				spareClosed = true;
			});
			yield* Effect.promise(() => once(spare, "connect"));

			// 3. Complete a valid OAuth callback while the spare socket stays open.
			const waiting = yield* listener.wait("state-1").pipe(Effect.forkChild);
			const response = yield* Effect.promise(() => fetch(`${listener.redirectUrl}?code=ok-code&state=state-1`));
			pageStatus = response.status;
			yield* Effect.promise(() => response.text());
			const result = yield* Fiber.join(waiting);
			code = result.code;

			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					closeStarted = Date.now();
				}),
			);
		}).pipe(Effect.scoped);

		const closeElapsedMs = Date.now() - closeStarted;
		// Wait briefly for the OS FIN on the spare socket to surface.
		for (let i = 0; i < 20 && !spareClosed; i++) yield* Effect.sleep("10 millis");
		spareSocket?.destroy();
		const callbackOutcome = { badStatusLine, pageStatus, code, closedWithin2s: closeElapsedMs < 2_000, spareClosed };

		expect(callbackOutcome.badStatusLine).toBe("HTTP/1.1 400 Bad Request");
		expect(callbackOutcome.pageStatus).toBe(200);
		expect(callbackOutcome.code).toBe("ok-code");
		expect(callbackOutcome.closedWithin2s).toBe(true);
		expect(callbackOutcome.spareClosed).toBe(true);

		// Verify DCR registration payload carries application_type: "native" for loopback redirect_uris.
		const dir = yield* Effect.acquireRelease(
			Effect.promise(() => tmpdir()),
			(d) => Effect.promise(() => d[Symbol.asyncDispose]()),
		);
		const mock = mockAuthServer({ cimd: false, includeDcr: true });
		const baseUrl = yield* listen(mock.handler);
		const server: McpOAuth.Server = { name: "dcr-native", url: `${baseUrl.origin}/mcp` };
		const store = McpOAuth.store(dir.path);
		yield* McpOAuth.signIn({
			store,
			server,
			prompt: { show: (authUrl) => mock.completeBrowser(authUrl), paste: Effect.never },
		});
		expect(mock.state.registerApplicationTypes).toEqual(["native"]);

		const artifact = {
			callback: callbackOutcome,
			dcrApplicationType: mock.state.registerApplicationTypes[0],
		};
		yield* Effect.promise(() =>
			expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/mcp.oauth.callback.json",
			),
		);
	}),
	30_000,
);

it(
	"mcp oauth callback: rejects arbitrary-origin absolute and scheme-relative request targets without consuming state",
	Effect.gen(function* () {
		const listener = yield* McpCallback.listen(
			{ host: "127.0.0.1", redirectHost: "127.0.0.1", path: "/oauth/callback" },
			false,
		);
		const url = new URL(listener.redirectUrl);
		const sendRaw = (requestLine: string) =>
			Effect.promise(async () => {
				const socket = createConnection({ host: url.hostname, port: Number(url.port) });
				try {
					await once(socket, "connect");
					socket.write(`${requestLine}\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
					let raw = "";
					socket.on("data", (chunk: Buffer) => {
						raw += chunk.toString("utf8");
					});
					await once(socket, "end");
					return raw.split("\r\n")[0] ?? "";
				} finally {
					socket.destroy();
				}
			});

		const waiting = yield* listener.wait("state-origin", "/oauth/callback").pipe(Effect.forkChild);
		const absStatus = yield* sendRaw(
			"GET http://evil.example/oauth/callback?code=evil-1&state=state-origin HTTP/1.1",
		);
		const relStatus = yield* sendRaw("GET //evil.example/oauth/callback?code=evil-2&state=state-origin HTTP/1.1");
		expect(absStatus).toBe("HTTP/1.1 400 Bad Request");
		expect(relStatus).toBe("HTTP/1.1 400 Bad Request");

		const validRes = yield* Effect.promise(() => fetch(`${listener.redirectUrl}?code=good-code&state=state-origin`));
		expect(validRes.status).toBe(200);
		yield* Effect.promise(() => validRes.text());
		const response = yield* Fiber.join(waiting);
		expect(response.code).toBe("good-code");
		expect(response.redirectUrl).toBe(listener.redirectUrl);
	}),
);

it(
	"mcp oauth store: removes temporary file when rename fails",
	Effect.gen(function* () {
		const dir = yield* Effect.acquireRelease(
			Effect.promise(() => tmpdir()),
			(d) => Effect.promise(() => d[Symbol.asyncDispose]()),
		);
		// A directory at mcpauth.json makes rename(temporary, path) fail cleanly.
		mkdirSync(join(dir.path, "mcpauth.json"), { recursive: true });
		const store = McpOAuth.store(dir.path);
		const error = yield* store
			.update("broken", "broken|https://example.com/mcp", () => ({
				tokens: { access_token: "secret", token_type: "Bearer" },
			}))
			.pipe(Effect.flip);
		expect(error._tag).toBe("Mcp.OAuthError");
		const leftover = readdirSync(dir.path).filter((name) => name.endsWith(".tmp"));
		expect(leftover).toEqual([]);
	}),
);
