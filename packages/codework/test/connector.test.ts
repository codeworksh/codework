/* @effect-diagnostics nodeBuiltinImport:off -- tests start mock HTTP servers, spawn the CLI, and inspect files. */
/* @effect-diagnostics asyncFunction:off -- vitest test bodies are async. */
/* @effect-diagnostics preferSchemaOverJson:off -- test fixtures and snapshots serialize plain JSON. */
/* @effect-diagnostics globalTimers:off -- mock HTTP token endpoint simulates network latency. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Global, OAuthCimd } from "@codeworksh/harness/effect";
import { Actor } from "@codeworksh/schema/actor";
import { DEFAULT_CONNECTOR_CATALOG, type ConnectorCatalog, type ConnectionSummary } from "@codeworksh/schema/connector";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted } from "effect";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { authenticateConnection, type ConnectApi } from "../src/cli/cmd/handlers/connector/shared.ts";
import * as ConnectorService from "../src/connector/service.ts";
import { ConnectionsDb, connectionsDbPath } from "../src/connector/db.ts";
import * as ServerOAuth from "../src/server/oauth.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const homes: Array<string> = [];
const servers: Array<Server> = [];

const makeHome = () => {
	const dir = mkdtempSync(join(tmpdir(), "codework-connector-"));
	homes.push(dir);
	return dir;
};

const runCli = async (home: string, args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) => {
	try {
		const result = await exec(process.execPath, ["--conditions=development", cli, ...args], {
			cwd: home,
			env: { ...process.env, CODEWORK_HOME_DIR: home, ...extraEnv },
			timeout: 15_000,
		});
		return { status: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const failure = error as { readonly code?: number; readonly stdout?: string; readonly stderr?: string };
		return {
			status: failure.code ?? 1,
			stdout: failure.stdout ?? "",
			stderr: failure.stderr ?? "",
		};
	}
};

const listenServer = (handler: RequestListener) =>
	new Promise<{ readonly server: Server; readonly url: string }>((resolve, reject) => {
		const server = createServer(handler);
		servers.push(server);
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || typeof addr !== "object") {
				reject(new Error("Server did not bind"));
				return;
			}
			resolve({ server, url: `http://127.0.0.1:${addr.port}` });
		});
	});

afterAll(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const home of homes.splice(0)) {
		rmSync(home, { recursive: true, force: true });
	}
});

describe("connectors & connections", () => {
	it("fetches and ETag-caches the cloud catalog, filters by kind, and resolves aliases", async () => {
		const home = makeHome();
		let requests = 0;
		let notModified = 0;
		const body = JSON.stringify(DEFAULT_CONNECTOR_CATALOG);
		const etag = `"${createHash("md5").update(body).digest("hex")}"`;

		const { url } = await listenServer((req, res) => {
			requests++;
			if (req.headers["if-none-match"] === etag) {
				notModified++;
				res.writeHead(304, { etag }).end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json", etag }).end(body);
		});

		const artifact = await Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;
			const first = yield* svc.catalog({ refresh: true });
			const second = yield* svc.catalog({ refresh: true });
			const providers = yield* svc.catalog({ kind: "provider" });
			const mcps = yield* svc.catalog({ kind: "mcp" });
			const createdByAlias = yield* svc.create({ connector: "linear", authType: "apikey" });

			return {
				requests,
				notModified,
				categories: first.categories.map((c) => c.id),
				providerIds: providers.connectors.map((c) => c.id),
				mcpIds: mcps.connectors.map((c) => c.id),
				sameGeneratedAt: first.generatedAt === second.generatedAt,
				createdByAlias: {
					uid: createdByAlias.uid,
					connectorId: createdByAlias.connectorId,
					kinds: createdByAlias.kinds,
					authType: createdByAlias.authType,
					ownership: createdByAlias.ownership,
					hasBareUuidId: !createdByAlias.id.startsWith("con_") && createdByAlias.id.length === 36,
				},
			};
		}).pipe(
			Effect.scoped,
			Effect.provide(ConnectorService.layer({ home, catalogUrl: `${url}/v1/connectors.json`, env: {} })),
			Effect.runPromise,
		);

		expect(artifact.requests).toBe(2);
		expect(artifact.notModified).toBe(1);
		expect(artifact.createdByAlias.uid).toBe("app.linear/default");
		expect(artifact.createdByAlias.ownership).toBe("shared");
		expect(artifact.createdByAlias.hasBareUuidId).toBe(true);
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.catalog.json",
		);
	});

	it("enforces workspace isolation, host-binding, stored-over-env precedence, and cascade delete on 0600 connections.db", async () => {
		const home = makeHome();
		const env = { ANTHROPIC_API_KEY: "sk-ant-from-env", LINEAR_API_KEY: "lin-from-env" };

		const artifact = await Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;

			// 1. Ambient env projection before any explicit Connection exists
			const envResolved = yield* svc.resolveProvider("anthropic");
			const initialList = yield* svc.list({ kind: "provider" });

			// 2. Explicit apikey Connection wins over ambient env
			const created = yield* svc.create({ connector: "com.anthropic", authType: "apikey" });
			yield* svc.setApiKey(created.uid, "sk-ant-stored-secret");
			const storedResolved = yield* svc.resolveProvider("anthropic");

			// 3. Host-binding allows api.anthropic.com and rejects evil.example.com
			const allowedOk = yield* svc.resolve({
				ref: created.uid,
				targetHost: "https://api.anthropic.com/v1/messages",
			});
			const hostRejected = yield* svc
				.resolve({ ref: created.uid, targetHost: "https://evil.example.com/steal" })
				.pipe(Effect.flip);

			// 4. Workspace isolation: another workspace can have its own com.anthropic/default
			const otherActor = { id: "usr_prem", scope: "ws_acme" } as const;
			const otherCreated = yield* svc
				.create({ connector: "com.anthropic", authType: "apikey" })
				.pipe(Effect.provideService(Actor.Current, otherActor));
			yield* svc
				.setApiKey(otherCreated.uid, "sk-ant-acme-secret")
				.pipe(Effect.provideService(Actor.Current, otherActor));
			const otherResolved = yield* svc
				.resolveProvider("anthropic")
				.pipe(Effect.provideService(Actor.Current, otherActor));

			// 5. Disconnect clears credential; remove deletes connection + cascades
			const disconnected = yield* svc.disconnect(created.uid);
			const afterDisconnect = yield* svc.resolveProvider("anthropic").pipe(Effect.flip);
			const removed = yield* svc.remove(created.uid);
			// Once removed, ambient env fallback works again
			const afterRemove = yield* svc.resolveProvider("anthropic");

			return {
				dbModeOctal: (statSync(connectionsDbPath(home)).mode & 0o777).toString(8),
				initialEnvUids: initialList.map((c) => ({ uid: c.uid, authType: c.authType, readOnly: c.readOnly })),
				envToken: envResolved ? Redacted.value(envResolved.token) : null,
				storedToken: storedResolved ? Redacted.value(storedResolved.token) : null,
				allowedHostToken: Redacted.value(allowedOk.token),
				hostRejectedTag: hostRejected._tag,
				differentIdsAcrossWorkspaces: created.id !== otherCreated.id,
				otherWorkspaceToken: otherResolved ? Redacted.value(otherResolved.token) : null,
				disconnectedStatus: disconnected.status,
				// Pi rule: explicit disconnected Connection owns provider; never silently falls back to env
				afterDisconnectTag: afterDisconnect._tag,
				removed,
				afterRemoveFallbackToken: afterRemove ? Redacted.value(afterRemove.token) : null,
			};
		}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env })), Effect.runPromise);

		expect(artifact.dbModeOctal).toBe("600");
		expect(artifact.envToken).toBe("sk-ant-from-env");
		expect(artifact.storedToken).toBe("sk-ant-stored-secret");
		expect(artifact.hostRejectedTag).toBe("Connector.HostNotAllowedError");
		expect(artifact.afterDisconnectTag).toBe("Connector.AuthRequiredError");
		expect(artifact.afterRemoveFallbackToken).toBe("sk-ant-from-env");
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.precedence.json",
		);
	});

	it("runs OAuth 2.1 + PKCE + RFC 9728/8414 discovery + DCR and deduplicates concurrent refresh rotations", async () => {
		const home = makeHome();
		let registerCalls = 0;
		let registerApplicationType: string | undefined;
		let tokenExchanges = 0;
		let refreshCalls = 0;

		const { url } = await listenServer((req, res) => {
			const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
			if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp") {
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						resource: `${url}/mcp`,
						authorization_servers: [url],
						scopes_supported: ["read", "write"],
					}),
				);
				return;
			}
			if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						issuer: url,
						authorization_endpoint: `${url}/authorize`,
						token_endpoint: `${url}/token`,
						registration_endpoint: `${url}/register`,
					}),
				);
				return;
			}
			if (reqUrl.pathname === "/register" && req.method === "POST") {
				registerCalls++;
				const chunks: Array<Buffer> = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { application_type?: string };
					registerApplicationType = parsed.application_type;
					res.writeHead(201, { "content-type": "application/json" }).end(
						JSON.stringify({ client_id: "dcr-client-123" }),
					);
				});
				return;
			}
			if (reqUrl.pathname === "/token" && req.method === "POST") {
				const chunks: Array<Buffer> = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					const params = new URLSearchParams(Buffer.concat(chunks).toString("utf-8"));
					const grant = params.get("grant_type");
					if (grant === "authorization_code") {
						tokenExchanges++;
						res.writeHead(200, { "content-type": "application/json" }).end(
							JSON.stringify({
								access_token: "oauth-access-v1",
								refresh_token: "oauth-refresh-v1",
								// Expires in 60 seconds -> immediately inside the 5-minute refresh window
								expires_in: 60,
								scope: "read write",
							}),
						);
						return;
					}
					if (grant === "refresh_token") {
						refreshCalls++;
						const currentRefresh = params.get("refresh_token");
						setTimeout(() => {
							if (currentRefresh !== "oauth-refresh-v1") {
								res.writeHead(400, { "content-type": "application/json" }).end(
									JSON.stringify({ error: "invalid_grant" }),
								);
								return;
							}
							res.writeHead(200, { "content-type": "application/json" }).end(
								JSON.stringify({
									access_token: "oauth-access-v2",
									refresh_token: "oauth-refresh-v2",
									expires_in: 3600,
								}),
							);
						}, 40);
						return;
					}
					res.writeHead(400).end();
				});
				return;
			}
			res.writeHead(404).end();
		});

		const mockCatalog: ConnectorCatalog = {
			...DEFAULT_CONNECTOR_CATALOG,
			connectors: {
				...DEFAULT_CONNECTOR_CATALOG.connectors,
				"app.linear": {
					...DEFAULT_CONNECTOR_CATALOG.connectors["app.linear"]!,
					allowedHosts: ["127.0.0.1"],
					capabilities: {
						mcp: { url: `${url}/mcp`, transport: "http", defaultExposure: "eager" },
					},
				},
			},
		};
		const catalogDir = join(home, "cache");
		mkdirSync(catalogDir, { recursive: true });
		writeFileSync(join(catalogDir, "connectors.json"), JSON.stringify(mockCatalog));

		const artifact = await Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;
			const conn = yield* svc.create({ connector: "app.linear", authType: "oauth" });
			const started = yield* svc.oauthStart({
				ref: conn.uid,
				redirectUrl: "http://127.0.0.1:43210/oauth/callback",
			});

			// Wrong workspace/actor cannot redeem someone else's OAuth state
			const hijacked = yield* svc
				.oauthFinish({ state: started.state, code: "auth-code-xyz" })
				.pipe(Effect.provideService(Actor.Current, { id: "attacker", scope: "ws_other" }), Effect.flip);

			const finished = yield* svc.oauthFinish({ state: started.state, code: "auth-code-xyz" });

			// Fire 5 concurrent resolves while token is within the 5-minute expiry skew -> exactly 1 refresh!
			const concurrent = yield* Effect.all(
				Array.from({ length: 5 }, () => svc.resolve({ ref: conn.uid, targetHost: "127.0.0.1" })),
				{ concurrency: "unbounded" },
			);

			const mcpList = yield* svc.mcpConnections();

			return {
				registerCalls,
				tokenExchanges,
				refreshCalls,
				authorizeHasPkce: new URL(started.authorizeUrl).searchParams.get("code_challenge_method") === "S256",
				hijackedTag: hijacked._tag,
				finishedStatus: finished.status,
				ownership: finished.ownership,
				resolvedTokens: concurrent.map((r) => Redacted.value(r.token)),
				mcpConnections: mcpList.map((m) => ({ uid: m.uid, authType: m.authType, isDefault: m.isDefault })),
			};
		}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env: {} })), Effect.runPromise);

		expect(artifact.registerCalls).toBe(1);
		expect(registerApplicationType).toBe("native");
		expect(artifact.tokenExchanges).toBe(1);
		expect(artifact.refreshCalls).toBe(1);
		expect(artifact.hijackedTag).toBe("Connector.AuthError");
		expect(artifact.resolvedTokens).toEqual(Array(5).fill("oauth-access-v2"));
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.oauth.json",
		);
	});

	it("tracks live CLI accounts, persists the selected login and falls back on logout", async () => {
		const home = makeHome();
		mkdirSync(join(home, "aikit"));
		const path = join(home, "aikit/auth.json");
		const login = (accountId: string) => {
			const claims = {
				"https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "pro" },
				"https://api.openai.com/profile": { email: `${accountId}@example.org` },
			};
			const access = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
			writeFileSync(
				path,
				JSON.stringify({
					"openai-codex": { access, accountId, refresh: "private-refresh", expires: 4102444800000 },
				}),
			);
			return access;
		};
		const run = <A, E>(program: Effect.Effect<A, E, ConnectorService.Service>) =>
			program.pipe(Effect.provide(ConnectorService.layer({ home, env: {} })), Effect.runPromise);
		const desktop = await run(
			Effect.gen(function* () {
				const svc = yield* ConnectorService.Service;
				const stored = yield* svc.create({ connector: "com.openai.codex", authType: "oauth" });
				const db = new ConnectionsDb(connectionsDbPath(home));
				db.upsertCredential({
					connectionId: stored.id,
					subjectType: "user",
					subjectId: "local",
					secret: { type: "oauth", accessToken: "desktop", accountId: "personal" },
					status: "active",
					now: 1,
				});
				db.close();
				const token = () =>
					svc.resolveProvider("openai-codex").pipe(Effect.map((value) => value && Redacted.value(value.token)));
				const cliToken = login("work");
				// Unauthenticated create (e.g. cancelled sign-in) must not shadow an active CLI login.
				const pending = yield* svc.create({ connector: "com.openai.codex", slug: "pending", authType: "oauth" });
				expect((yield* svc.get(pending.id)).isDefault).toBe(false);
				yield* svc.remove(pending.id);

				// A disabled stored connection with slug "cli" must not collide with the CLI login UID.
				const disabledCli = yield* svc.create({
					connector: "com.openai.codex",
					slug: "cli",
					authType: "oauth",
					enabled: false,
				});
				const rowsWithDisabled = yield* svc.list({ kind: "provider" });
				const cliWithDisabled = rowsWithDisabled.find((row) => row.cliLogin);
				expect(cliWithDisabled?.uid).toBe("com.openai.codex/cli-2");
				yield* svc.remove(disabledCli.id);

				const rows = yield* svc.list({ kind: "provider" });
				const cli = rows.find((row) => row.cliLogin);
				expect(cli).toMatchObject({
					accountLabel: "work@example.org",
					plan: "ChatGPT Pro",
					expiresAt: 4102444800000,
					readOnly: true,
					isDefault: false,
				});
				expect(JSON.stringify(rows)).not.toContain(cliToken);
				expect(JSON.stringify(rows)).not.toContain("private-refresh");
				expect(yield* token()).toBe("desktop");
				if (!cli) throw new Error("Missing CLI account");
				// Update works by UID as well as synthetic id.
				yield* svc.update({ ref: cli.uid, isDefault: true });
				expect(yield* token()).toBe(cliToken);
				expect((yield* svc.resolve({ ref: cli.uid })).expiresAt).toBe(4102444800000);
				expect((yield* svc.listProviderStates()).find((s) => s.providerId === "openai-codex")?.uid).toBe(cli.uid);
				expect((yield* svc.get(stored.id)).isDefault).toBe(false);
				yield* svc.update({ ref: stored.id, isDefault: true });
				expect(yield* token()).toBe("desktop");
				// Disconnecting the Desktop credential falls back to the active CLI login instead of breaking the provider.
				yield* svc.disconnect(stored.id);
				expect(yield* token()).toBe(cliToken);
				expect((yield* svc.get(cli.uid)).isDefault).toBe(true);
				const dbRestore = new ConnectionsDb(connectionsDbPath(home));
				dbRestore.upsertCredential({
					connectionId: stored.id,
					subjectType: "user",
					subjectId: "local",
					secret: { type: "oauth", accessToken: "desktop", accountId: "personal" },
					status: "active",
					now: 2,
				});
				dbRestore.close();
				expect(yield* token()).toBe("desktop");
				yield* svc.update({ ref: cli.id, isDefault: true });
				return stored;
			}),
		);
		// Env + CLI with no stored connection: switching to CLI and back to env is reversible.
		const envHome = makeHome();
		mkdirSync(join(envHome, "aikit"));
		const envClaims = {
			"https://api.openai.com/auth": { chatgpt_account_id: "env-cli", chatgpt_plan_type: "pro" },
			"https://api.openai.com/profile": { email: "env-cli@example.org" },
		};
		const envCliToken = `test.${Buffer.from(JSON.stringify(envClaims)).toString("base64url")}.signature`;
		writeFileSync(
			join(envHome, "aikit/auth.json"),
			JSON.stringify({
				"openai-codex": { access: envCliToken, accountId: "env-cli", refresh: "r", expires: 4102444800000 },
			}),
		);
		await Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;
			const resolveTok = () =>
				svc.resolveProvider("openai-codex").pipe(Effect.map((value) => value && Redacted.value(value.token)));
			expect(yield* resolveTok()).toBe("sk-env-codex");
			expect((yield* svc.get("env:com.openai.codex")).isDefault).toBe(true);
			yield* svc.update({ ref: "com.openai.codex/cli", isDefault: true });
			expect(yield* resolveTok()).toBe(envCliToken);
			expect((yield* svc.get("env:com.openai.codex")).isDefault).toBe(false);
			yield* svc.update({ ref: "env:com.openai.codex", isDefault: true });
			expect(yield* resolveTok()).toBe("sk-env-codex");
			expect((yield* svc.get("env:com.openai.codex")).isDefault).toBe(true);
		}).pipe(
			Effect.scoped,
			Effect.provide(ConnectorService.layer({ home: envHome, env: { OPENAI_CODEX_API_KEY: "sk-env-codex" } })),
			Effect.runPromise,
		);
		const artifact = await run(
			Effect.gen(function* () {
				const svc = yield* ConnectorService.Service;
				const defaults = () =>
					svc
						.list({ kind: "provider" })
						.pipe(Effect.map((rows) => rows.filter((r) => r.isDefault).map((r) => r.uid)));
				const persisted = yield* defaults();
				login("other");
				const switched = yield* defaults();
				writeFileSync(path, "{}");
				const loggedOut = yield* defaults();
				login("other");
				yield* svc.remove(desktop.id);
				const fallback = yield* defaults();
				writeFileSync(path, "{}");
				const empty = yield* defaults();
				return { persisted, switched, loggedOut, fallback, empty };
			}),
		);
		expect(artifact).toEqual({
			persisted: ["com.openai.codex/cli"],
			switched: [desktop.uid],
			loggedOut: [desktop.uid],
			fallback: ["com.openai.codex/cli"],
			empty: [],
		});
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.accounts.json",
		);
	});

	it(
		"projects live aikit/auth.json logins without copying credentials and runs codework connector CLI end-to-end",
		{ timeout: 15_000 },
		async () => {
			const home = makeHome();
			mkdirSync(join(home, "aikit"), { recursive: true });
			writeFileSync(
				join(home, "aikit", "auth.json"),
				JSON.stringify({
					"github-copilot": {
						access: "ghu_legacy_token",
						refresh: "ghu_legacy_token",
						expires: 0,
						apiEndpoint: "https://api.individual.githubcopilot.com",
						availableModelIds: ["claude-sonnet-5.5"],
					},
				}),
			);

			const discover = await runCli(home, ["connector", "discover", "--kind", "mcp", "--json"]);
			expect(discover.status).toBe(0);
			const discovered = JSON.parse(discover.stdout) as { connectors: Array<{ id: string }> };

			const created = await runCli(home, [
				"connector",
				"create",
				"anthropic",
				"--name",
				"work",
				"--auth",
				"apikey",
				"--api-key",
				"sk-ant-cli-test",
				"--json",
			]);
			expect(created.status).toBe(0);
			const createdSummary = JSON.parse(created.stdout) as ConnectionSummary;

			const customAdded = await runCli(home, [
				"connector",
				"add",
				"provider",
				"--name",
				"Ollama CLI",
				"--base-url",
				"http://127.0.0.1:11434/v1",
				"--model",
				"llama3.3:70b",
				"--advanced",
				'{"reasoning":true,"contextWindow":65536}',
				"--json",
			]);
			expect(customAdded.status).toBe(0);
			const customSummary = JSON.parse(customAdded.stdout) as ConnectionSummary;
			expect(customSummary.uid).toBe("custom.ollama-cli/default");
			expect(customSummary.status).toBe("active");
			expect(customSummary.sourceLabel).toBe("No API Key");
			expect(customSummary.spec?.capabilities.provider?.models).toEqual([
				{ id: "llama3.3:70b", reasoning: true, contextWindow: 65_536 },
			]);

			const secondModel = await runCli(home, [
				"connector",
				"add",
				"model",
				"custom.ollama-cli/default",
				"--model",
				"deepseek-r1",
				"--advanced",
				'{"name":"DeepSeek R1","reasoning":true}',
				"--json",
			]);
			expect(secondModel.status).toBe(0);
			const updatedCustom = JSON.parse(secondModel.stdout) as ConnectionSummary;
			expect(updatedCustom.spec?.capabilities.provider?.models).toEqual([
				{ id: "llama3.3:70b", reasoning: true, contextWindow: 65_536 },
				{ id: "deepseek-r1", name: "DeepSeek R1", reasoning: true },
			]);

			const customModelsOut = await runCli(home, ["models", "--provider", "custom.ollama-cli"]);
			expect(customModelsOut.status).toBe(0);
			expect(customModelsOut.stdout.trim().split("\n")).toEqual([
				"custom.ollama-cli/deepseek-r1",
				"custom.ollama-cli/llama3.3:70b",
			]);

			const providersOut = await runCli(home, ["models", "providers"]);
			expect(providersOut.status).toBe(0);
			expect(providersOut.stdout.split("\n")).toContain("custom.ollama-cli");

			const listed = await runCli(home, ["connector", "list", "--no-include-env", "--json"]);
			expect(listed.status).toBe(0);
			const items = JSON.parse(listed.stdout) as Array<ConnectionSummary>;

			const removed = await runCli(home, ["connector", "remove", "com.anthropic/work", "--json"]);
			expect(removed.status).toBe(0);
			await runCli(home, ["connector", "remove", "custom.ollama-cli/default", "--json"]);

			// Confirm credential row was cascade-deleted in connections.db
			const db = new ConnectionsDb(connectionsDbPath(home));
			const leftoverCred = db.getCredential(createdSummary.id, "app", "local");
			db.close();

			const artifact = {
				discoveredMcpIds: discovered.connectors.map((c) => c.id),
				createdUid: createdSummary.uid,
				createdStatus: createdSummary.status,
				listedUids: items.map((i) => ({ uid: i.uid, authType: i.authType, status: i.status })),
				removedResult: JSON.parse(removed.stdout) as { ref: string; removed: boolean },
				leftoverCredAfterRemove: leftoverCred ?? null,
			};

			expect(artifact.discoveredMcpIds).toEqual(["app.linear"]);
			expect(items.find((i) => i.uid === "com.github.copilot/cli")).toMatchObject({
				cliLogin: true,
				readOnly: true,
			});
			expect(artifact.listedUids.some((i) => i.uid === "com.anthropic/work")).toBe(true);
			expect(artifact.leftoverCredAfterRemove).toBeNull();
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/connector.cli.json",
			);
		},
	);

	it("identifies Connectors via shared and per-server CIMD without DCR, validates iss/path, and handles localhost rewrites", async () => {
		const runCimdConnector = async (issSupported: boolean) => {
			const home = makeHome();
			const tokenClientIds: string[] = [];
			const tokenRedirectHosts: string[] = [];
			const refreshClientIds: string[] = [];

			const { url } = await listenServer((req, res) => {
				if (req.url === "/.well-known/oauth-protected-resource/mcp") {
					res.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify({ resource: `${url}/mcp`, authorization_servers: [url] }),
					);
					return;
				}
				if (req.url === "/.well-known/oauth-authorization-server") {
					res.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify({
							issuer: url,
							authorization_endpoint: `${url}/oauth/authorize`,
							token_endpoint: `${url}/oauth/token`,
							// Intentionally no registration_endpoint (like Clerk)
							client_id_metadata_document_supported: true,
							token_endpoint_auth_methods_supported: ["none"],
							...(issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
						}),
					);
					return;
				}
				if (req.url === "/oauth/token" && req.method === "POST") {
					const chunks: Buffer[] = [];
					req.on("data", (c: Buffer) => chunks.push(c));
					req.on("end", () => {
						const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
						const grant = params.get("grant_type");
						const clientId = params.get("client_id") ?? "";
						if (grant === "authorization_code") {
							tokenClientIds.push(clientId);
							const r = params.get("redirect_uri");
							if (r) tokenRedirectHosts.push(new URL(r).hostname);
							res.writeHead(200, { "content-type": "application/json" }).end(
								JSON.stringify({
									access_token: "cimd-access-v1",
									refresh_token: "cimd-refresh-v1",
									expires_in: 60,
								}),
							);
							return;
						}
						if (grant === "refresh_token") {
							refreshClientIds.push(clientId);
							res.writeHead(200, { "content-type": "application/json" }).end(
								JSON.stringify({
									access_token: "cimd-access-v2",
									refresh_token: "cimd-refresh-v2",
									expires_in: 3600,
								}),
							);
							return;
						}
						res.writeHead(400).end();
					});
					return;
				}
				res.writeHead(404).end();
			});

			const mcpUrl = `${url}/mcp`;
			const expectedId = OAuthCimd.callbackId(mcpUrl);
			const mockCatalog: ConnectorCatalog = {
				...DEFAULT_CONNECTOR_CATALOG,
				connectors: {
					...DEFAULT_CONNECTOR_CATALOG.connectors,
					"app.linear": {
						...DEFAULT_CONNECTOR_CATALOG.connectors["app.linear"]!,
						allowedHosts: ["127.0.0.1"],
						capabilities: {
							mcp: { url: mcpUrl, transport: "http", defaultExposure: "eager" },
						},
					},
				},
			};
			const catalogDir = join(home, "cache");
			mkdirSync(catalogDir, { recursive: true });
			writeFileSync(join(catalogDir, "connectors.json"), JSON.stringify(mockCatalog));

			return Effect.gen(function* () {
				const svc = yield* ConnectorService.Service;
				const conn = yield* svc.create({ connector: "app.linear", authType: "oauth" });
				const started = yield* svc.oauthStart({
					ref: conn.uid,
					redirectUrl: "http://127.0.0.1:43210/oauth/callback",
				});
				const authUrl = new URL(started.authorizeUrl);

				let rejectedBareCode = false;
				let rejectedWrongIss = false;
				let rejectedWrongPath = false;

				if (issSupported) {
					const bareErr = yield* svc.oauthFinish({ state: started.state, code: "bare-code" }).pipe(Effect.flip);
					rejectedBareCode = bareErr._tag === "Connector.AuthError";
					const wrongIssUrl = new URL(started.redirectUrl);
					wrongIssUrl.searchParams.set("code", "code-1");
					wrongIssUrl.searchParams.set("state", started.state);
					wrongIssUrl.searchParams.set("iss", "https://evil.example");
					const issErr = yield* svc
						.oauthFinish({ state: started.state, code: wrongIssUrl.href })
						.pipe(Effect.flip);
					rejectedWrongIss = issErr._tag === "Connector.AuthError";
				} else {
					const wrongPathUrl = new URL("http://127.0.0.1:43210/oauth/callback");
					wrongPathUrl.searchParams.set("code", "code-1");
					wrongPathUrl.searchParams.set("state", started.state);
					const pathErr = yield* svc
						.oauthFinish({ state: started.state, code: wrongPathUrl.href })
						.pipe(Effect.flip);
					rejectedWrongPath = pathErr._tag === "Connector.AuthError";
				}

				// Complete using Clerk-style `127.0.0.1` -> `localhost` rewrite on the valid path
				const callbackUrl = new URL(started.redirectUrl);
				if (issSupported) callbackUrl.hostname = "localhost";
				callbackUrl.searchParams.set("code", "code-ok");
				callbackUrl.searchParams.set("state", started.state);
				if (issSupported) callbackUrl.searchParams.set("iss", url);

				const finished = yield* svc.oauthFinish({ state: started.state, code: callbackUrl.href });
				const resolved = yield* svc.resolve({ ref: conn.uid, targetHost: "127.0.0.1" });

				return {
					expectedId,
					authorizeClientId: authUrl.searchParams.get("client_id"),
					redirectPath: new URL(started.redirectUrl).pathname,
					rejectedBareCode,
					rejectedWrongIss,
					rejectedWrongPath,
					finishedStatus: finished.status,
					tokenClientId: tokenClientIds[0],
					tokenRedirectHost: tokenRedirectHosts[0],
					refreshClientId: refreshClientIds[0],
					resolvedToken: Redacted.value(resolved.token),
				};
			}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env: {} })), Effect.runPromise);
		};

		const shared = await runCimdConnector(true);
		expect(shared.authorizeClientId).toBe("https://codework.sh/oauth/client.json");
		expect(shared.redirectPath).toBe("/oauth/callback");
		expect(shared.rejectedBareCode).toBe(true);
		expect(shared.rejectedWrongIss).toBe(true);
		expect(shared.tokenRedirectHost).toBe("localhost");
		expect(shared.refreshClientId).toBe("https://codework.sh/oauth/client.json");
		expect(shared.resolvedToken).toBe("cimd-access-v2");

		const perServer = await runCimdConnector(false);
		expect(perServer.authorizeClientId).toBe(`https://codework.sh/oauth/${perServer.expectedId}/client.json`);
		expect(perServer.redirectPath).toBe(`/oauth/callback/${perServer.expectedId}`);
		expect(perServer.rejectedWrongPath).toBe(true);
		expect(perServer.refreshClientId).toBe(`https://codework.sh/oauth/${perServer.expectedId}/client.json`);
		expect(perServer.resolvedToken).toBe("cimd-access-v2");

		const artifact = {
			shared: {
				authorizeClientId: shared.authorizeClientId,
				redirectPath: shared.redirectPath,
				rejectedBareCode: shared.rejectedBareCode,
				rejectedWrongIss: shared.rejectedWrongIss,
				tokenRedirectHost: shared.tokenRedirectHost,
				refreshClientId: shared.refreshClientId,
				resolvedToken: shared.resolvedToken,
			},
			perServer: {
				matchesExpectedClient:
					perServer.authorizeClientId === `https://codework.sh/oauth/${perServer.expectedId}/client.json`,
				matchesExpectedPath: perServer.redirectPath === `/oauth/callback/${perServer.expectedId}`,
				rejectedWrongPath: perServer.rejectedWrongPath,
				refreshMatchesClient: perServer.refreshClientId === perServer.authorizeClientId,
				resolvedToken: perServer.resolvedToken,
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.cimd.json",
		);
	});

	it("creates, updates, lists, and resolves a custom provider connector with models", async () => {
		const home = makeHome();

		const result = await Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;
			// Colliding with a built-in catalog provider name is rejected.
			const collision = yield* svc
				.createCustom({
					custom: {
						kind: "provider",
						name: "OpenAI",
						baseUrl: "https://api.sarvam.ai/v2",
						protocol: "openai",
						models: [{ id: "sarvam-105b" }],
					},
					apiKey: "sk-sarvam-test",
				})
				.pipe(Effect.flip);

			const created = yield* svc.createCustom({
				custom: {
					kind: "provider",
					name: "Sarvam",
					baseUrl: "https://api.sarvam.ai/v2",
					protocol: "openai",
					models: [{ id: "sarvam-105b" }],
				},
				apiKey: "sk-sarvam-test",
			});

			const updated = yield* svc.updateCustom({
				ref: created.id,
				custom: {
					kind: "provider",
					name: "Sarvam AI",
					baseUrl: "https://api.sarvam.ai/v2",
					protocol: "openai",
					icon: "https://www.sarvam.ai/favicon.ico",
					headers: { "X-Title": "CodeWork" },
					models: [{ id: "sarvam-105b", reasoning: true, contextWindow: 262_144 }],
				},
			});

			const listed = yield* svc.list({ kind: "provider", includeEnv: false });
			const states = yield* svc.listProviderStates();
			const resolved = yield* svc.resolveProvider("custom.sarvam");

			// Keyless local provider (empty API key) is immediately active and injects no auth header.
			const local = yield* svc.createCustom({
				custom: {
					kind: "provider",
					name: "Ollama Local",
					baseUrl: "http://127.0.0.1:11434/v1",
					protocol: "openai-compatible",
					models: [{ id: "llama3.3:70b" }],
				},
				apiKey: "",
			});
			const resolvedLocal = yield* svc.resolveProvider("custom.ollama-local");

			return {
				collisionTag: collision._tag,
				createdSource: created.source,
				authedStatus: created.status,
				updatedLabel: updated.label,
				listedSpecModels: listed.find((c) => c.uid === "custom.sarvam/default")?.spec?.capabilities.provider
					?.models,
				state: states.find((s) => s.providerId === "custom.sarvam"),
				resolvedToken: resolved === undefined ? undefined : Redacted.value(resolved.token),
				resolvedBaseUrl: resolved?.baseUrl,
				localStatus: local.status,
				localSourceLabel: local.sourceLabel,
				localResolvedToken: resolvedLocal === undefined ? undefined : Redacted.value(resolvedLocal.token),
				localResolvedHeaders: resolvedLocal?.headers,
			};
		}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env: {} })), Effect.runPromise);

		expect(result.collisionTag).toBe("Connector.ValidationError");
		expect(result.createdSource).toBe("custom");
		expect(result.authedStatus).toBe("active");
		expect(result.updatedLabel).toBe("Sarvam AI");
		expect(result.listedSpecModels).toEqual([{ id: "sarvam-105b", reasoning: true, contextWindow: 262_144 }]);
		expect(result.state?.name).toBe("Sarvam AI");
		expect(result.state?.icon).toBe("https://www.sarvam.ai/favicon.ico");
		expect(result.state?.headers).toEqual({ "X-Title": "CodeWork" });
		expect(result.state?.protocol).toBe("openai");
		expect(result.state?.baseUrl).toBe("https://api.sarvam.ai/v2");
		expect(result.state?.models).toEqual([{ id: "sarvam-105b", reasoning: true, contextWindow: 262_144 }]);
		expect(result.resolvedToken).toBe("sk-sarvam-test");
		expect(result.resolvedBaseUrl).toBe("https://api.sarvam.ai/v2");
		expect(result.localStatus).toBe("active");
		expect(result.localSourceLabel).toBe("No API Key");
		expect(result.localResolvedToken).toBe("");
		expect(result.localResolvedHeaders).toBeUndefined();

		const artifact = {
			collisionTag: result.collisionTag,
			createdSource: result.createdSource,
			authedStatus: result.authedStatus,
			updatedLabel: result.updatedLabel,
			listedSpecModels: result.listedSpecModels,
			state: {
				providerId: result.state?.providerId,
				name: result.state?.name,
				protocol: result.state?.protocol,
				baseUrl: result.state?.baseUrl,
				status: result.state?.status,
				models: result.state?.models,
			},
			resolvedBaseUrl: result.resolvedBaseUrl,
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.custom-provider.json",
		);
	});

	it("filters GitHub Copilot device-code models consistently with aikit and preserves empty vs unavailable lists", async () => {
		const runCopilotLogin = async (options: {
			readonly apiEndpoint: string;
			readonly modelsStatus?: number;
			readonly modelsData?: ReadonlyArray<Record<string, unknown>>;
		}) => {
			const home = makeHome();
			const mockFetch: typeof globalThis.fetch = async (input) => {
				const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
				if (url.endsWith("/login/device/code")) {
					return Response.json({
						device_code: "dc_1",
						user_code: "CODE-1234",
						verification_uri: "https://github.com/login/device",
						interval: 1,
						expires_in: 900,
					});
				}
				if (url.endsWith("/login/oauth/access_token")) {
					return Response.json({ access_token: "ghu_device_token" });
				}
				if (url.endsWith("/copilot_internal/user")) {
					return Response.json({
						chat_enabled: true,
						endpoints: { api: options.apiEndpoint },
					});
				}
				if (url.endsWith("/models")) {
					if (options.modelsStatus && options.modelsStatus !== 200) {
						return new Response("upstream error", { status: options.modelsStatus });
					}
					return Response.json({ data: options.modelsData ?? [] });
				}
				return new Response("unexpected", { status: 404 });
			};

			return Effect.gen(function* () {
				const svc = yield* ConnectorService.Service;
				const conn = yield* svc.create({ connector: "com.github.copilot", authType: "oauth" });
				const started = yield* svc.deviceStart({ ref: conn.uid });
				const polled = yield* svc.devicePoll(started.state);
				expect(polled.status).toBe("complete");
				const states = yield* svc.listProviderStates();
				return states.find((s) => s.providerId === "github-copilot")?.availableModelIds;
			}).pipe(
				Effect.scoped,
				Effect.provide(ConnectorService.layer({ home, env: {}, fetch: mockFetch })),
				Effect.runPromise,
			);
		};

		// 1. Filters out tool_calls=false, policy.state=disabled, and model_picker_enabled=false.
		const filtered = await runCopilotLogin({
			apiEndpoint: "https://api.business.githubcopilot.com",
			modelsData: [
				{
					id: "gpt-6-luna",
					capabilities: { supports: { tool_calls: true } },
					model_picker_enabled: true,
					policy: { state: "enabled" },
				},
				{
					id: "no-tools",
					capabilities: { supports: { tool_calls: false } },
					model_picker_enabled: true,
					policy: { state: "enabled" },
				},
				{
					id: "disabled-model",
					capabilities: { supports: { tool_calls: true } },
					model_picker_enabled: true,
					policy: { state: "disabled" },
				},
				{
					id: "hidden-model",
					capabilities: { supports: { tool_calls: true } },
					model_picker_enabled: false,
					policy: { state: "enabled" },
				},
			],
		});
		expect(filtered).toEqual(["gpt-6-luna"]);

		// 2. Individual endpoint applies policy=enabled fallback when all picker flags are false.
		const individualFallback = await runCopilotLogin({
			apiEndpoint: "https://api.individual.githubcopilot.com",
			modelsData: [
				{
					id: "enabled-only",
					capabilities: { supports: { tool_calls: true } },
					model_picker_enabled: false,
					policy: { state: "enabled" },
				},
				{
					id: "disabled-only",
					capabilities: { supports: { tool_calls: true } },
					model_picker_enabled: false,
					policy: { state: "disabled" },
				},
			],
		});
		expect(individualFallback).toEqual(["enabled-only"]);

		// 3. When /models succeeds with no usable models, stores [] (not undefined).
		const allFilteredOut = await runCopilotLogin({
			apiEndpoint: "https://api.business.githubcopilot.com",
			modelsData: [
				{
					id: "disabled-only",
					capabilities: { supports: { tool_calls: true } },
					model_picker_enabled: true,
					policy: { state: "disabled" },
				},
			],
		});
		expect(allFilteredOut).toEqual([]);

		// 4. When /models fails, availableModelIds stays undefined so catalog fallback applies.
		const fetchFailed = await runCopilotLogin({
			apiEndpoint: "https://api.business.githubcopilot.com",
			modelsStatus: 503,
		});
		expect(fetchFailed).toBeUndefined();
	});

	it("never triggers OAuth token refresh during read-only list, get, or listProviderStates", async () => {
		const home = makeHome();
		mkdirSync(join(home, "aikit"), { recursive: true });
		const expiredClaims = {
			"https://api.openai.com/auth": { chatgpt_account_id: "acct_expired" },
			"https://api.openai.com/profile": { email: "expired@example.org" },
		};
		const expiredJwt = `hdr.${Buffer.from(JSON.stringify(expiredClaims)).toString("base64url")}.sig`;
		writeFileSync(
			join(home, "aikit", "auth.json"),
			JSON.stringify({
				"openai-codex": {
					access: expiredJwt,
					refresh: "cli-refresh-token",
					expires: Date.now() - 60_000,
					accountId: "acct_expired",
				},
			}),
		);

		const fetchSpy = vi.fn(async () => new Response("must not refresh on status check", { status: 500 }));
		vi.stubGlobal("fetch", fetchSpy);

		try {
			await Effect.gen(function* () {
				const svc = yield* ConnectorService.Service;
				const stored = yield* svc.create({ connector: "com.openai.codex", authType: "oauth" });
				const db = new ConnectionsDb(connectionsDbPath(home));
				db.upsertCredential({
					connectionId: stored.id,
					subjectType: "user",
					subjectId: "local",
					secret: {
						type: "oauth",
						accessToken: expiredJwt,
						refreshToken: "stored-refresh-token",
						expiresAt: Date.now() - 60_000,
						accountId: "acct_expired",
					},
					status: "active",
					expiresAt: Date.now() - 60_000,
					now: 1,
				});
				db.close();

				const listed = yield* svc.list({ kind: "provider" });
				const fetched = yield* svc.get(stored.id);
				const states = yield* svc.listProviderStates();
				expect(listed.some((item) => item.id === stored.id)).toBe(true);
				expect(fetched.id).toBe(stored.id);
				expect(states.some((state) => state.providerId === "openai-codex")).toBe(true);
			}).pipe(
				Effect.scoped,
				Effect.provide(ConnectorService.layer({ home, env: {}, fetch: fetchSpy })),
				Effect.runPromise,
			);

			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("single-flights CLI Codex refresh and persists rotated tokens across fiber interruption and shutdown", async () => {
		const home = makeHome();
		mkdirSync(join(home, "aikit"), { recursive: true });
		const authPath = join(home, "aikit", "auth.json");
		const makeJwt = (accountId: string) =>
			`hdr.${Buffer.from(
				JSON.stringify({
					"https://api.openai.com/auth": { chatgpt_account_id: accountId },
					"https://api.openai.com/profile": { email: `${accountId}@example.org` },
				}),
			).toString("base64url")}.sig`;
		const expiredAccess = makeJwt("acct_cli_sf");
		const refreshedAccess = makeJwt("acct_cli_sf");

		writeFileSync(
			authPath,
			JSON.stringify({
				"openai-codex": {
					access: expiredAccess,
					refresh: "cli-refresh-v1",
					expires: Date.now() - 60_000,
					accountId: "acct_cli_sf",
				},
			}),
		);

		let refreshCalls = 0;
		const refreshStarted = Deferred.makeUnsafe<void>();
		const releaseRefresh = Deferred.makeUnsafe<void>();
		const fetchSpy = vi.fn(async (_input: unknown, init?: RequestInit) => {
			refreshCalls += 1;
			Deferred.doneUnsafe(refreshStarted, Exit.void);
			await Effect.runPromise(Deferred.await(releaseRefresh));
			expect(init?.signal?.aborted).toBe(false);
			return Response.json({
				access_token: refreshedAccess,
				refresh_token: "cli-refresh-v2",
				expires_in: 3600,
			});
		});
		vi.stubGlobal("fetch", fetchSpy);

		try {
			await Effect.gen(function* () {
				const serviceFiber = yield* Effect.forkChild(
					Effect.gen(function* () {
						const svc = yield* ConnectorService.Service;
						const resolveFiber = yield* Effect.forkChild(svc.resolveProvider("openai-codex"));
						yield* Deferred.await(refreshStarted);
						// Interrupt the triggering fiber mid-refresh; scope teardown must still wait for the rotated token.
						yield* Fiber.interrupt(resolveFiber);
					}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env: {} }))),
				);

				yield* Effect.gen(function* () {
					yield* Deferred.await(refreshStarted);
					// Layer teardown must stay pending until the in-flight refresh writes to auth.json.
					yield* Effect.sleep("25 millis");
					expect(serviceFiber.pollUnsafe()).toBeUndefined();
				}).pipe(Effect.ensuring(Deferred.succeed(releaseRefresh, undefined)));
				yield* Fiber.join(serviceFiber);
			}).pipe(Effect.runPromise);

			expect(refreshCalls).toBe(1);
			const persisted = JSON.parse(readFileSync(authPath, "utf8")) as {
				"openai-codex": { access: string; refresh: string };
			};
			expect(persisted["openai-codex"].access).toBe(refreshedAccess);
			expect(persisted["openai-codex"].refresh).toBe("cli-refresh-v2");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("drains in-flight vault OAuth refreshes before closing connections.db on shutdown", async () => {
		const home = makeHome();
		const makeJwt = (accountId: string) =>
			`hdr.${Buffer.from(
				JSON.stringify({
					"https://api.openai.com/auth": { chatgpt_account_id: accountId },
					"https://api.openai.com/profile": { email: `${accountId}@example.org` },
				}),
			).toString("base64url")}.sig`;
		const oldAccess = makeJwt("acct_vault_drain");
		const newAccess = makeJwt("acct_vault_drain");

		let refreshCalls = 0;
		const refreshStarted = Deferred.makeUnsafe<void>();
		const releaseRefresh = Deferred.makeUnsafe<void>();
		const mockFetch: typeof globalThis.fetch = async () => {
			refreshCalls += 1;
			Deferred.doneUnsafe(refreshStarted, Exit.void);
			await Effect.runPromise(Deferred.await(releaseRefresh));
			return Response.json({
				access_token: newAccess,
				refresh_token: "vault-refresh-v2",
				expires_in: 3600,
			});
		};
		vi.stubGlobal("fetch", mockFetch);

		try {
			await Effect.gen(function* () {
				const serviceFiber = yield* Effect.forkChild(
					Effect.gen(function* () {
						const svc = yield* ConnectorService.Service;
						const conn = yield* svc.create({ connector: "com.openai.codex", authType: "oauth" });
						const seedDb = new ConnectionsDb(connectionsDbPath(home));
						seedDb.upsertCredential({
							connectionId: conn.id,
							subjectType: "user",
							subjectId: "local",
							secret: {
								type: "oauth",
								accessToken: oldAccess,
								refreshToken: "vault-refresh-v1",
								expiresAt: Date.now() - 60_000,
								accountId: "acct_vault_drain",
							},
							status: "active",
							expiresAt: Date.now() - 60_000,
							now: 1,
						});
						seedDb.close();

						const resolveFiber = yield* Effect.forkChild(svc.resolveProvider("openai-codex"));
						yield* Deferred.await(refreshStarted);
						// Trigger scope teardown while vault refresh is still in flight; db.close() must wait.
						yield* Fiber.interrupt(resolveFiber);
					}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env: {}, fetch: mockFetch }))),
				);

				yield* Effect.gen(function* () {
					yield* Deferred.await(refreshStarted);
					yield* Effect.sleep("25 millis");
					expect(serviceFiber.pollUnsafe()).toBeUndefined();
				}).pipe(Effect.ensuring(Deferred.succeed(releaseRefresh, undefined)));
				yield* Fiber.join(serviceFiber);
			}).pipe(Effect.runPromise);

			expect(refreshCalls).toBe(1);
			const verifyDb = new ConnectionsDb(connectionsDbPath(home));
			try {
				const rows = verifyDb.listConnections("local", { connectorId: "com.openai.codex" });
				expect(rows.length).toBe(1);
				const cred = verifyDb.getCredential(rows[0]!.id, "user", "local");
				expect(cred?.status).toBe("active");
				expect(cred?.secret.type === "oauth" ? cred.secret.refreshToken : undefined).toBe("vault-refresh-v2");
				expect(cred?.secret.type === "oauth" ? cred.secret.accessToken : undefined).toBe(newAccess);
			} finally {
				verifyDb.close();
			}
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("does not clobber a newer active vault credential to expired when a stale refresh fails", async () => {
		const home = makeHome();
		const makeJwt = (accountId: string, sub: string) =>
			`hdr.${Buffer.from(
				JSON.stringify({
					sub,
					"https://api.openai.com/auth": { chatgpt_account_id: accountId },
				}),
			).toString("base64url")}.sig`;
		const oldAccess = makeJwt("acct_vault_stale", "v1");
		const newerAccess = makeJwt("acct_vault_stale", "v2");

		const refreshStarted = Deferred.makeUnsafe<void>();
		const releaseRefresh = Deferred.makeUnsafe<void>();
		const mockFetch: typeof globalThis.fetch = async () => {
			Deferred.doneUnsafe(refreshStarted, Exit.void);
			await Effect.runPromise(Deferred.await(releaseRefresh));
			return new Response(JSON.stringify({ error: { code: "refresh_token_reused" } }), { status: 401 });
		};
		vi.stubGlobal("fetch", mockFetch);

		try {
			const resolved = await Effect.gen(function* () {
				const svc = yield* ConnectorService.Service;
				const conn = yield* svc.create({ connector: "com.openai.codex", authType: "oauth" });
				const writerDb = new ConnectionsDb(connectionsDbPath(home));
				try {
					writerDb.upsertCredential({
						connectionId: conn.id,
						subjectType: "user",
						subjectId: "local",
						secret: {
							type: "oauth",
							accessToken: oldAccess,
							refreshToken: "vault-refresh-v1",
							expiresAt: Date.now() - 60_000,
							accountId: "acct_vault_stale",
						},
						status: "active",
						expiresAt: Date.now() - 60_000,
						now: 1,
					});

					const resolveFiber = yield* Effect.forkChild(svc.resolveProvider("openai-codex"));
					yield* Deferred.await(refreshStarted);
					// Simulate another process persisting a freshly rotated token while our refresh was in flight.
					writerDb.upsertCredential({
						connectionId: conn.id,
						subjectType: "user",
						subjectId: "local",
						secret: {
							type: "oauth",
							accessToken: newerAccess,
							refreshToken: "vault-refresh-v2",
							expiresAt: Date.now() + 3_600_000,
							accountId: "acct_vault_stale",
						},
						status: "active",
						expiresAt: Date.now() + 3_600_000,
						now: 2,
					});
					yield* Deferred.succeed(releaseRefresh, undefined);
					const credential = yield* Fiber.join(resolveFiber);
					const stored = writerDb.getCredential(conn.id, "user", "local");
					return {
						token: credential ? Redacted.value(credential.token) : undefined,
						status: stored?.status,
						refreshToken: stored?.secret.type === "oauth" ? stored.secret.refreshToken : undefined,
					};
				} finally {
					writerDb.close();
				}
			}).pipe(
				Effect.scoped,
				Effect.provide(ConnectorService.layer({ home, env: {}, fetch: mockFetch })),
				Effect.runPromise,
			);

			expect(resolved).toEqual({
				token: newerAccess,
				status: "active",
				refreshToken: "vault-refresh-v2",
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("server OAuth refresh cancels contended cross-process lock wait promptly on fiber interruption", async () => {
		const home = makeHome();
		mkdirSync(join(home, "aikit"), { recursive: true });
		const authFile = join(home, "aikit", "auth.json");
		writeFileSync(
			authFile,
			JSON.stringify({
				"openai-codex": {
					access: "expired-access",
					refresh: "refresh-token",
					expires: Date.now() - 60_000,
					accountId: "acct_srv_lock",
				},
			}),
		);
		const lockDir = `${realpathSync(authFile)}.lock`;
		mkdirSync(lockDir);

		try {
			const elapsed = await Effect.gen(function* () {
				const oauth = yield* ServerOAuth.Service;
				const started = Date.now();
				const fiber = yield* Effect.forkChild(oauth.refresh("openai-codex"));
				yield* Effect.sleep("30 millis");
				yield* Fiber.interrupt(fiber);
				return Date.now() - started;
			}).pipe(
				Effect.scoped,
				Effect.provide(
					ServerOAuth.layer({ home }).pipe(Layer.provide(Layer.succeed(Global.Service, Global.make({ home })))),
				),
				Effect.runPromise,
			);
			expect(elapsed).toBeLessThan(2_000);
		} finally {
			rmSync(lockDir, { recursive: true, force: true });
		}
	});

	it("CLI connector loopback callback rejects arbitrary-origin absolute and scheme-relative request targets without consuming state", async () => {
		const evilStatuses: string[] = [];
		let finishedCodeUrl: string | undefined;
		let expectedRedirectUrl = "";

		const sendRaw = async (host: string, port: number, requestLine: string) => {
			const socket = createConnection({ host, port });
			try {
				await once(socket, "connect");
				socket.write(`${requestLine}\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
				let raw = "";
				socket.on("data", (chunk: Buffer) => {
					raw += chunk.toString("utf8");
				});
				await once(socket, "end");
				return raw.split("\r\n")[0] ?? "";
			} finally {
				socket.destroy();
			}
		};

		const summary: ConnectionSummary = {
			id: "conn_loopback" as ConnectionSummary["id"],
			uid: "linear/default",
			connectorId: "com.linear",
			workspaceId: "local",
			label: "Linear",
			source: "catalog",
			kinds: ["mcp"],
			authType: "oauth",
			ownership: "personal",
			enabled: true,
			isDefault: true,
			status: "not_connected",
			sourceLabel: "OAuth (personal)",
			allowedHosts: ["mcp.linear.app"],
			config: {},
			readOnly: false,
			createdAt: 0,
			updatedAt: 0,
		};

		const api: ConnectApi = {
			catalog: () => Effect.die("unused"),
			list: () => Effect.die("unused"),
			get: () => Effect.die("unused"),
			create: () => Effect.die("unused"),
			createCustom: () => Effect.die("unused"),
			updateCustom: () => Effect.die("unused"),
			remove: () => Effect.die("unused"),
			setApiKey: () => Effect.die("unused"),
			disconnect: () => Effect.die("unused"),
			deviceStart: () => Effect.die("unused"),
			devicePoll: () => Effect.die("unused"),
			oauthStart: ({ redirectUrl }) => {
				expectedRedirectUrl = redirectUrl;
				const parsed = new URL(redirectUrl);
				setTimeout(() => {
					void (async () => {
						evilStatuses.push(
							await sendRaw(
								parsed.hostname,
								Number(parsed.port),
								"GET http://evil.example/oauth/callback?code=evil-1&state=state-conn HTTP/1.1",
							),
						);
						evilStatuses.push(
							await sendRaw(
								parsed.hostname,
								Number(parsed.port),
								"GET //evil.example/oauth/callback?code=evil-2&state=state-conn HTTP/1.1",
							),
						);
						await fetch(`${redirectUrl}?code=good-conn-code&state=state-conn`);
					})();
				}, 20);
				return Effect.succeed({
					state: "state-conn",
					authorizeUrl: "https://auth.example/authorize",
					redirectUrl,
					expiresAt: Date.now() + 60_000,
				});
			},
			oauthFinish: ({ code }) => {
				finishedCodeUrl = code;
				return Effect.succeed(Object.assign({}, summary, { status: "active" as const }));
			},
		};

		const completed = await Effect.runPromise(authenticateConnection(api, summary, undefined, { browser: false }));

		expect(completed.status).toBe("active");
		expect(evilStatuses).toEqual(["HTTP/1.1 400 Bad Request", "HTTP/1.1 400 Bad Request"]);
		expect(finishedCodeUrl).toBe(`${expectedRedirectUrl}?code=good-conn-code&state=state-conn`);
	});

	it("enforces refresh CAS, fails closed on expired default profile, clears credentials on ownership change, rejects bad enterpriseUrl, and redacts refresh errors", async () => {
		const home = makeHome();
		const gate: { release?: (() => void) | undefined; onEntered?: (() => void) | undefined } = {};
		const armGate = (onEntered: () => void) => {
			gate.release = undefined;
			gate.onEntered = onEntered;
		};
		const releaseGate = () => {
			const fn = gate.release;
			gate.release = undefined;
			fn?.();
		};
		let failNextRefresh = false;
		let failedRefreshCalls = 0;

		const { url } = await listenServer((req, res) => {
			const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
			if (reqUrl.pathname === "/token" && req.method === "POST") {
				const chunks: Array<Buffer> = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					const params = new URLSearchParams(Buffer.concat(chunks).toString("utf-8"));
					const grant = params.get("grant_type");
					if (grant === "authorization_code") {
						const code = params.get("code") ?? "unknown";
						res.writeHead(200, { "content-type": "application/json" }).end(
							JSON.stringify({
								access_token: `access-${code}`,
								refresh_token: `refresh-${code}`,
								expires_in: code === "acct-b" ? 3600 : 60,
							}),
						);
						return;
					}
					if (grant === "refresh_token") {
						if (failNextRefresh) {
							failedRefreshCalls++;
							const rt = params.get("refresh_token") ?? "";
							const cs = params.get("client_secret") ?? "";
							const respondFailure = () => {
								failNextRefresh = false;
								res.writeHead(400, { "content-type": "application/json" }).end(
									JSON.stringify({
										error: { code: "invalid_grant" },
										detail: `refresh_token=${rt} client_secret=${cs} Bearer secret-bearer ${"x".repeat(700)}`,
									}),
								);
							};
							if (gate.release === undefined && gate.onEntered !== undefined) {
								gate.release = respondFailure;
								gate.onEntered();
							} else {
								respondFailure();
							}
							return;
						}
						const finish = () => {
							res.writeHead(200, { "content-type": "application/json" }).end(
								JSON.stringify({
									access_token: "access-acct-a-refreshed",
									refresh_token: "refresh-acct-a-refreshed",
									expires_in: 3600,
								}),
							);
						};
						if (gate.release === undefined) {
							gate.release = finish;
							gate.onEntered?.();
						} else {
							gate.onEntered?.();
							finish();
						}
						return;
					}
					res.writeHead(400).end();
				});
				return;
			}
			res.writeHead(404).end();
		});

		const mockCatalog: ConnectorCatalog = {
			...DEFAULT_CONNECTOR_CATALOG,
			connectors: {
				...DEFAULT_CONNECTOR_CATALOG.connectors,
				"app.linear": {
					...DEFAULT_CONNECTOR_CATALOG.connectors["app.linear"]!,
					allowedHosts: ["127.0.0.1"],
					auth: {
						oauth: {
							grants: ["authorization_code"],
							authorizeUrl: `${url}/authorize`,
							tokenUrl: `${url}/token`,
							clientId: "test-client",
							pkce: true,
						},
					},
					capabilities: {
						mcp: { url: `${url}/mcp`, transport: "http", defaultExposure: "eager" },
					},
				},
			},
		};
		const catalogDir = join(home, "cache");
		mkdirSync(catalogDir, { recursive: true });
		writeFileSync(join(catalogDir, "connectors.json"), JSON.stringify(mockCatalog));

		const artifact = await Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;

			// Helper: create OAuth linear connection authenticated with expiring acct-a token.
			const makeExpiringConn = (slug: string) =>
				Effect.gen(function* () {
					const conn = yield* svc.create({
						connector: "app.linear",
						slug,
						authType: "oauth",
						ownership: "personal",
					});
					const started = yield* svc.oauthStart({
						ref: conn.uid,
						redirectUrl: "http://127.0.0.1:43210/oauth/callback",
					});
					yield* svc.oauthFinish({ state: started.state, code: "acct-a" });
					return conn;
				});

			// 1a. CAS: concurrent re-auth to Account B during in-flight Account A refresh must not be overwritten.
			const connReauth = yield* makeExpiringConn("cas-reauth");
			const entered1 = Deferred.makeUnsafe<void>();
			armGate(() => Deferred.doneUnsafe(entered1, Exit.void));
			const refreshFiber1 = yield* Effect.forkChild(svc.resolve({ ref: connReauth.uid, targetHost: "127.0.0.1" }));
			yield* Deferred.await(entered1);
			const reauthStart = yield* svc.oauthStart({
				ref: connReauth.uid,
				redirectUrl: "http://127.0.0.1:43210/oauth/callback",
			});
			yield* svc.oauthFinish({ state: reauthStart.state, code: "acct-b" });
			releaseGate();
			const reauthResolved = yield* Fiber.join(refreshFiber1);
			const reauthStored = yield* svc.resolve({ ref: connReauth.uid, targetHost: "127.0.0.1" });

			// 1b. CAS: concurrent disconnect() during in-flight refresh must NOT resurrect credential.
			const connDisc = yield* makeExpiringConn("cas-disc");
			const entered2 = Deferred.makeUnsafe<void>();
			armGate(() => Deferred.doneUnsafe(entered2, Exit.void));
			const refreshFiber2 = yield* Effect.forkChild(
				svc.resolve({ ref: connDisc.uid, targetHost: "127.0.0.1" }).pipe(Effect.flip),
			);
			yield* Deferred.await(entered2);
			yield* svc.disconnect(connDisc.uid);
			releaseGate();
			const discErr = yield* Fiber.join(refreshFiber2);
			const discStatus = (yield* svc.get(connDisc.uid)).status;

			// 1c. CAS: concurrent remove() during in-flight refresh must fail cleanly (no SQLite FK defect).
			const connRem = yield* makeExpiringConn("cas-rem");
			const entered3 = Deferred.makeUnsafe<void>();
			armGate(() => Deferred.doneUnsafe(entered3, Exit.void));
			const refreshFiber3 = yield* Effect.forkChild(
				svc.resolve({ ref: connRem.uid, targetHost: "127.0.0.1" }).pipe(Effect.flip),
			);
			yield* Deferred.await(entered3);
			yield* svc.remove(connRem.uid);
			releaseGate();
			const remErr = yield* Fiber.join(refreshFiber3);

			// 2. OAuth error redaction & truncation in credential.last_error / ConnectionSummary.lastError,
			//    preserving JSON error codes ("invalid_grant") and coalescing concurrent failing refreshes (singleflight).
			const connErr = yield* makeExpiringConn("redact-err");
			const dbSecret = new ConnectionsDb(connectionsDbPath(home));
			const existingCred = dbSecret.getCredential(connErr.id, "user", "local");
			if (existingCred?.secret.type === "oauth") {
				dbSecret.upsertCredential({
					connectionId: connErr.id,
					subjectType: "user",
					subjectId: "local",
					secret: {
						...existingCred.secret,
						client: { ...existingCred.secret.client!, clientSecret: "super-secret-client" },
					},
					status: "active",
					expiresAt: Date.now() + 30_000,
					now: Date.now(),
				});
			}
			dbSecret.close();
			failNextRefresh = true;
			const enteredFail = Deferred.makeUnsafe<void>();
			armGate(() => Deferred.doneUnsafe(enteredFail, Exit.void));
			const failFiber1 = yield* Effect.forkChild(
				svc.resolve({ ref: connErr.uid, targetHost: "127.0.0.1" }).pipe(Effect.flip),
			);
			yield* Deferred.await(enteredFail);
			const failFiber2 = yield* Effect.forkChild(
				svc.resolve({ ref: connErr.uid, targetHost: "127.0.0.1" }).pipe(Effect.flip),
			);
			yield* Effect.yieldNow;
			releaseGate();
			const failErr1 = yield* Fiber.join(failFiber1);
			const failErr2 = yield* Fiber.join(failFiber2);
			gate.onEntered = undefined;
			const errSummary = yield* svc.get(connErr.uid);

			// 3. Expired explicit default profile fails closed (no silent failover to second active account)
			//    + disabled connections cannot be made default + non-CLI default projection consistency.
			const work = yield* svc.create({ connector: "com.openai.codex", slug: "work", authType: "oauth" });
			const personal = yield* svc.create({ connector: "com.openai.codex", slug: "personal", authType: "oauth" });
			const dbProfiles = new ConnectionsDb(connectionsDbPath(home));
			dbProfiles.upsertCredential({
				connectionId: work.id,
				subjectType: "user",
				subjectId: "local",
				secret: { type: "oauth", accessToken: "work-expired-tok", accountId: "acct_work" },
				status: "expired",
				now: 10,
			});
			dbProfiles.upsertCredential({
				connectionId: personal.id,
				subjectType: "user",
				subjectId: "local",
				secret: { type: "oauth", accessToken: "personal-active-tok", accountId: "acct_personal" },
				status: "active",
				now: 11,
			});
			dbProfiles.close();
			yield* svc.update({ ref: work.uid, isDefault: true });
			const expiredDefaultErr = yield* svc.resolveProvider("openai-codex").pipe(Effect.flip);
			const workSummary = yield* svc.get(work.uid);
			const personalSummary = yield* svc.get(personal.uid);

			// Disabled non-CLI connection cannot be created or updated as default, disabling clears isDefault,
			// and deleting the default never promotes a disabled sibling.
			const createDisabledDefaultErr = yield* svc
				.create({
					connector: "com.anthropic",
					slug: "ant-disabled-def",
					authType: "apikey",
					enabled: false,
					isDefault: true,
				})
				.pipe(Effect.flip);
			const antDisabledFirst = yield* svc.create({
				connector: "com.anthropic",
				slug: "ant-disabled-first",
				authType: "apikey",
				enabled: false,
			});
			const antA = yield* svc.create({ connector: "com.anthropic", slug: "ant-a", authType: "apikey" });
			const antB = yield* svc.create({ connector: "com.anthropic", slug: "ant-b", authType: "apikey" });
			yield* svc.setApiKey(antA.uid, "sk-ant-a");
			yield* svc.setApiKey(antB.uid, "sk-ant-b");
			const disabledA = yield* svc.update({ ref: antA.uid, enabled: false });
			const setDisabledDefaultErr = yield* svc.update({ ref: antA.uid, isDefault: true }).pipe(Effect.flip);
			const antBGet = yield* svc.get(antB.uid);
			// Revoked API key fails closed in resolveRowSecret.
			const dbRevoke = new ConnectionsDb(connectionsDbPath(home));
			dbRevoke.markCredentialStatus(antB.id, "app", "local", "revoked", "API key revoked", 20);
			dbRevoke.close();
			const revokedApiKeyErr = yield* svc.resolve({ ref: antB.uid }).pipe(Effect.flip);
			yield* svc.remove(antB.uid);
			const antDisabledAfterDelete = yield* svc.get(antDisabledFirst.uid);

			// 4. Ownership toggle deletes prior credentials so toggle-back never resurrects secrets.
			const ownConn = yield* svc.create({
				connector: "com.openai",
				slug: "own-test",
				authType: "apikey",
				ownership: "personal",
			});
			yield* svc.setApiKey(ownConn.uid, "sk-own-secret");
			yield* svc.update({ ref: ownConn.uid, ownership: "shared" });
			yield* svc.disconnect(ownConn.uid);
			const ownBack = yield* svc.update({ ref: ownConn.uid, ownership: "personal" });

			// 5. Invalid enterpriseUrl (including file:/// empty-host URLs) rejected before persisting on deviceStart.
			const copilotConn = yield* svc.create({ connector: "com.github.copilot", slug: "ghe-bad", authType: "oauth" });
			const badEnterpriseErr = yield* svc
				.deviceStart({ ref: copilotConn.uid, enterpriseUrl: "https://bad host name/[invalid" })
				.pipe(Effect.flip);
			const fileSchemeEnterpriseErr = yield* svc
				.deviceStart({ ref: copilotConn.uid, enterpriseUrl: "file:///etc/passwd" })
				.pipe(Effect.flip);
			const copilotAfter = yield* svc.get(copilotConn.uid);

			return {
				reauthToken: Redacted.value(reauthResolved.token),
				reauthStoredToken: Redacted.value(reauthStored.token),
				discErrTag: discErr._tag,
				discStatus,
				remErrTag: remErr._tag,
				singleflightFailedRefreshCalls: failedRefreshCalls,
				singleflightBothFailed:
					failErr1._tag === "Connector.AuthRequiredError" && failErr2._tag === "Connector.AuthRequiredError",
				lastErrorPreservesErrorCode: errSummary.lastError?.includes("invalid_grant") ?? false,
				lastErrorRedactsRefresh:
					errSummary.lastError !== undefined &&
					!errSummary.lastError.includes("refresh-acct-a") &&
					!errSummary.lastError.includes("super-secret-client") &&
					!errSummary.lastError.includes("secret-bearer") &&
					errSummary.lastError.length <= 600,
				expiredDefaultErrTag: expiredDefaultErr._tag,
				workIsDefault: workSummary.isDefault,
				personalIsDefault: personalSummary.isDefault,
				createDisabledDefaultErrTag: createDisabledDefaultErr._tag,
				antDisabledFirstIsDefault: antDisabledFirst.isDefault,
				disabledAIsDefault: disabledA.isDefault,
				setDisabledDefaultErrTag: setDisabledDefaultErr._tag,
				antBIsDefault: antBGet.isDefault,
				revokedApiKeyErrTag: revokedApiKeyErr._tag,
				antDisabledAfterDeleteIsDefault: antDisabledAfterDelete.isDefault,
				ownBackStatus: ownBack.status,
				badEnterpriseErrTag: badEnterpriseErr._tag,
				fileSchemeEnterpriseErrTag: fileSchemeEnterpriseErr._tag,
				copilotPersistedBadUrl: copilotAfter.config.fields?.["enterpriseUrl"] ?? null,
			};
		}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home, env: {} })), Effect.runPromise);

		expect(artifact).toEqual({
			reauthToken: "access-acct-b",
			reauthStoredToken: "access-acct-b",
			discErrTag: "Connector.AuthRequiredError",
			discStatus: "not_connected",
			remErrTag: "Connector.AuthRequiredError",
			singleflightFailedRefreshCalls: 1,
			singleflightBothFailed: true,
			lastErrorPreservesErrorCode: true,
			lastErrorRedactsRefresh: true,
			expiredDefaultErrTag: "Connector.AuthRequiredError",
			workIsDefault: true,
			personalIsDefault: false,
			createDisabledDefaultErrTag: "Connector.ValidationError",
			antDisabledFirstIsDefault: false,
			disabledAIsDefault: false,
			setDisabledDefaultErrTag: "Connector.ValidationError",
			antBIsDefault: true,
			revokedApiKeyErrTag: "Connector.AuthRequiredError",
			antDisabledAfterDeleteIsDefault: false,
			ownBackStatus: "not_connected",
			badEnterpriseErrTag: "Connector.ValidationError",
			fileSchemeEnterpriseErrTag: "Connector.ValidationError",
			copilotPersistedBadUrl: null,
		});
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/connector.hardening.json",
		);
	});
});
