import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	JsonOpenAICodexAuthStorage,
	OpenAICodexOAuthClient,
	createOpenAICodexAuthorizationFlow,
	createOpenAICodexDeviceAuth,
	getOpenAICodexAccountEmail,
	getOpenAICodexAccountId,
	getOpenAICodexApiKey,
	parseOpenAICodexAuthorizationInput,
	refreshOpenAICodexToken,
	settlePendingOAuthRefreshes,
	type OpenAICodexAuthStorage,
	type OpenAICodexOAuthCredentials,
} from "../src/oauth/openai/codex.ts";
import { makeJwt } from "./utils/openai-codex.ts";

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function makeCredentials(overrides: Partial<OpenAICodexOAuthCredentials> = {}): OpenAICodexOAuthCredentials {
	return {
		access: "access-token",
		refresh: "refresh-token",
		expires: Date.now() + 60 * 60 * 1000,
		accountId: "acct_123",
		...overrides,
	};
}

describe("parseOpenAICodexAuthorizationInput", () => {
	it("extracts code and state from a redirect URL", () => {
		const input = "http://localhost:1455/auth/callback?code=abc123&state=xyz";
		expect(parseOpenAICodexAuthorizationInput(input)).toEqual({ code: "abc123", state: "xyz" });
	});

	it("parses the code#state form", () => {
		expect(parseOpenAICodexAuthorizationInput("abc123#xyz")).toEqual({ code: "abc123", state: "xyz" });
	});

	it("parses a raw query string", () => {
		expect(parseOpenAICodexAuthorizationInput("code=abc123&state=xyz")).toEqual({ code: "abc123", state: "xyz" });
	});
});

describe("getOpenAICodexAccountId", () => {
	it("extracts the ChatGPT account id from the JWT claim", () => {
		const token = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" } });
		expect(getOpenAICodexAccountId(token)).toBe("acct_123");
	});

	it("returns null for malformed tokens", () => {
		expect(getOpenAICodexAccountId("not-a-jwt")).toBeNull();
		expect(getOpenAICodexAccountId("one.two")).toBeNull();
		expect(getOpenAICodexAccountId(`a.${Buffer.from("not json").toString("base64url")}.c`)).toBeNull();
	});
});

describe("getOpenAICodexAccountEmail", () => {
	it("reads the id_token's email claim first, then its profile claim", () => {
		const both = makeJwt({
			email: "top@example.com",
			"https://api.openai.com/profile": { email: "nested@example.com" },
		});
		expect(getOpenAICodexAccountEmail(both)).toBe("top@example.com");
		const nested = makeJwt({ "https://api.openai.com/profile": { email: "nested@example.com" } });
		expect(getOpenAICodexAccountEmail(nested)).toBe("nested@example.com");
	});

	it("returns null when the id_token has no email or is malformed", () => {
		expect(getOpenAICodexAccountEmail(makeJwt({ sub: "user" }))).toBeNull();
		expect(getOpenAICodexAccountEmail("not-a-jwt")).toBeNull();
	});
});

describe("createOpenAICodexAuthorizationFlow", () => {
	it("builds an authorization URL with PKCE", async () => {
		const flow = await createOpenAICodexAuthorizationFlow();
		const url = new URL(flow.url);

		expect(url.origin + url.pathname).toBe("https://auth.openai.com/oauth/authorize");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBeTruthy();
		expect(url.searchParams.get("redirect_uri")).toBe(flow.redirectUri);
		expect(url.searchParams.get("state")).toBe(flow.state);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("originator")).toBe("codework");

		// The challenge must be the base64url-encoded SHA-256 of the verifier.
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(flow.verifier));
		const expectedChallenge = Buffer.from(digest).toString("base64url");
		expect(url.searchParams.get("code_challenge")).toBe(expectedChallenge);
	});
});

describe("JsonOpenAICodexAuthStorage", () => {
	let dir: string;
	let path: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "aikit-codex-test-"));
		path = join(dir, "auth.json");
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("writes credentials with owner-only file permissions", async () => {
		const storage = new JsonOpenAICodexAuthStorage({ path });
		await storage.set(makeCredentials());

		if (process.platform !== "win32") {
			expect((await stat(path)).mode & 0o777).toBe(0o600);
		}
	});

	it("reads a flat credentials file", async () => {
		const credentials = makeCredentials();
		await writeFile(path, JSON.stringify(credentials));

		const storage = new JsonOpenAICodexAuthStorage({ path });
		await expect(storage.get()).resolves.toEqual(credentials);
	});

	it("reads credentials nested under providers", async () => {
		const credentials = makeCredentials();
		await writeFile(path, JSON.stringify({ providers: { "openai-codex": credentials } }));

		const storage = new JsonOpenAICodexAuthStorage({ path });
		await expect(storage.get()).resolves.toEqual(credentials);
	});

	it("preserves unrelated keys when setting credentials", async () => {
		await writeFile(path, JSON.stringify({ "other-provider": { token: "keep-me" } }));

		const storage = new JsonOpenAICodexAuthStorage({ path });
		await storage.set(makeCredentials());

		const file = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
		expect(file["other-provider"]).toEqual({ token: "keep-me" });
		expect(file["openai-codex"]).toBeDefined();
	});

	it("clear() removes only this provider's credentials", async () => {
		await writeFile(
			path,
			JSON.stringify({
				"openai-codex": makeCredentials(),
				"other-provider": { token: "keep-me" },
			}),
		);

		const storage = new JsonOpenAICodexAuthStorage({ path });
		await storage.clear();

		await expect(storage.get()).resolves.toBeUndefined();
		const file = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
		expect(file["other-provider"]).toEqual({ token: "keep-me" });
	});

	it("removes temp file when writeFile fails on rename", async () => {
		// Turning the target path into a directory causes fs.rename(tempPath, path) to fail.
		await mkdir(path, { recursive: true });
		const storage = new JsonOpenAICodexAuthStorage({ path });

		await expect(storage.set(makeCredentials())).rejects.toThrow();

		const entries = await readdir(dir);
		expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("set() and clear() abort without writing if the lock is compromised after reading", async () => {
		await writeFile(
			path,
			JSON.stringify({
				"openai-codex": makeCredentials({ access: "old-access" }),
				"other-provider": { token: "keep-me" },
			}),
		);
		const { default: lockfile } = await import("proper-lockfile");
		const realLock = lockfile.lock.bind(lockfile);
		const spy = vi.spyOn(lockfile, "lock").mockImplementation(async (target, options) => {
			const release = await realLock(target, options);
			queueMicrotask(() => {
				queueMicrotask(() => {
					options?.onCompromised?.(new Error("lock compromised"));
				});
			});
			return release;
		});

		try {
			const storage = new JsonOpenAICodexAuthStorage({ path });
			await expect(storage.set(makeCredentials({ access: "new-access" }))).rejects.toThrow("lock compromised");
			await expect(storage.clear()).rejects.toThrow("lock compromised");

			const file = JSON.parse(await readFile(path, "utf8")) as Record<string, { access?: string; token?: string }>;
			expect(file["openai-codex"]?.access).toBe("old-access");
			expect(file["other-provider"]?.token).toBe("keep-me");
		} finally {
			spy.mockRestore();
		}
	});
});

class MemoryStorage implements OpenAICodexAuthStorage {
	credentials: OpenAICodexOAuthCredentials | undefined;

	async get() {
		return this.credentials;
	}

	async set(credentials: OpenAICodexOAuthCredentials) {
		this.credentials = credentials;
	}

	async clear() {
		this.credentials = undefined;
	}
}

describe("OpenAICodexOAuthClient", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("closes the callback server before login resolves", async () => {
		const nativeFetch = globalThis.fetch;
		const storage = new MemoryStorage();
		const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_login" } });
		let callbackRequest: Promise<Response> | undefined;

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return Response.json({ access_token: access, refresh_token: "refresh-login", expires_in: 3600 });
			}),
		);

		const client = new OpenAICodexOAuthClient({ storage });
		const credentials = await client.login({
			onAuth: ({ url }) => {
				const state = new URL(url).searchParams.get("state");
				callbackRequest = nativeFetch(`http://127.0.0.1:1455/auth/callback?code=login-code&state=${state}`);
			},
			onPrompt: async () => {
				throw new Error("the callback should supply the authorization code");
			},
		});

		expect(credentials.accountId).toBe("acct_login");
		if (!callbackRequest) throw new Error("expected the callback request to start");
		expect((await callbackRequest).status).toBe(200);
		await expect(
			nativeFetch("http://127.0.0.1:1455/auth/callback", { signal: AbortSignal.timeout(1000) }),
		).rejects.toThrow();
	});

	it("rejects arbitrary-origin absolute and scheme-relative callback request targets without consuming login state", async () => {
		const nativeFetch = globalThis.fetch;
		const storage = new MemoryStorage();
		const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_origin" } });
		let exchangedCode: string | undefined;
		let evilStatuses: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				const params =
					init?.body instanceof URLSearchParams
						? init.body
						: new URLSearchParams(typeof init?.body === "string" ? init.body : "");
				exchangedCode = params.get("code") ?? undefined;
				return Response.json({ access_token: access, refresh_token: "refresh-origin", expires_in: 3600 });
			}),
		);

		const sendRaw = async (requestLine: string) => {
			const socket = createConnection({ host: "127.0.0.1", port: 1455 });
			try {
				await once(socket, "connect");
				socket.write(`${requestLine}\r\nHost: localhost:1455\r\nConnection: close\r\n\r\n`);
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

		const client = new OpenAICodexOAuthClient({ storage });
		const credentials = await client.login({
			onAuth: ({ url }) => {
				const state = new URL(url).searchParams.get("state");
				void (async () => {
					const abs = await sendRaw(`GET http://evil.example/auth/callback?code=evil-abs&state=${state} HTTP/1.1`);
					const rel = await sendRaw(`GET //evil.example/auth/callback?code=evil-rel&state=${state} HTTP/1.1`);
					evilStatuses = [abs, rel];
					await nativeFetch(`http://127.0.0.1:1455/auth/callback?code=good-code&state=${state}`);
				})();
			},
			onPrompt: async () => {
				throw new Error("the callback should supply the authorization code");
			},
		});

		expect(evilStatuses).toEqual(["HTTP/1.1 400 Bad Request", "HTTP/1.1 400 Bad Request"]);
		expect(exchangedCode).toBe("good-code");
		expect(credentials.accountId).toBe("acct_origin");
	});

	it("signs in with a device code and never opens a local port", async () => {
		const { createServer } = await import("node:http");
		// Hold 1455: the device flow must not want it.
		const blocker = createServer((_req, res) => res.end("busy"));
		await new Promise<void>((resolve, reject) => {
			blocker.listen(1455, "127.0.0.1", resolve).on("error", reject);
		});

		try {
			const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_device" } });
			const calls: string[] = [];
			let polls = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					calls.push(url);
					if (url.endsWith("/deviceauth/usercode")) {
						return Response.json({ device_auth_id: "dev_1", user_code: "WDJB-MJHT", interval: 0 });
					}
					if (url.endsWith("/deviceauth/token")) {
						polls += 1;
						// Unclaimed codes answer 403 until the user approves.
						if (polls === 1) return new Response("", { status: 403 });
						return Response.json({ authorization_code: "dev-code", code_verifier: "dev-verifier" });
					}
					expect(url).toBe("https://auth.openai.com/oauth/token");
					const body = init?.body instanceof URLSearchParams ? init.body.toString() : "";
					expect(body).toContain("code=dev-code");
					expect(body).toContain("code_verifier=dev-verifier");
					// The code is redeemed against the server's own callback, not 1455.
					expect(body).toContain(encodeURIComponent("https://auth.openai.com/deviceauth/callback"));
					return Response.json({ access_token: access, refresh_token: "refresh-device", expires_in: 3600 });
				}),
			);

			const storage = new MemoryStorage();
			let announced: { url: string; userCode?: string | undefined } | undefined;
			const credentials = await new OpenAICodexOAuthClient({ storage }).login({
				device: true,
				onAuth: (info) => {
					announced = info;
				},
				onPrompt: async () => {
					throw new Error("the device flow must not prompt for a pasted code");
				},
			});

			expect(credentials.accountId).toBe("acct_device");
			expect(storage.credentials?.access).toBe(access);
			expect(announced).toEqual({
				url: "https://auth.openai.com/codex/device",
				userCode: "WDJB-MJHT",
				instructions: "Open the URL and enter the code to finish OpenAI Codex authentication.",
			});
			expect(polls).toBe(2);
			expect(calls.some((url) => url.includes("1455"))).toBe(false);
		} finally {
			await new Promise<void>((resolve) => blocker.close(() => resolve()));
		}
	});

	it("explains a busy callback port instead of silently asking for a paste", async () => {
		const { createServer } = await import("node:http");
		const blocker = createServer((_req, res) => res.end("busy"));
		await new Promise<void>((resolve, reject) => {
			blocker.listen(1455, "127.0.0.1", resolve).on("error", reject);
		});

		try {
			const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_busy" } });
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => Response.json({ access_token: access, refresh_token: "refresh-busy", expires_in: 3600 })),
			);

			const progress: string[] = [];
			let state: string | null = null;
			const credentials = await new OpenAICodexOAuthClient({ storage: new MemoryStorage() }).login({
				onAuth: ({ url }) => {
					state = new URL(url).searchParams.get("state");
				},
				onProgress: (message) => progress.push(message),
				onPrompt: async () => `http://localhost:1455/auth/callback?code=pasted-code&state=${state}`,
			});

			expect(credentials.accountId).toBe("acct_busy");
			expect(progress.join("\n")).toContain("Could not listen on http://localhost:1455/auth/callback");
		} finally {
			await new Promise<void>((resolve) => blocker.close(() => resolve()));
		}
	});

	it("refreshes credentials that are within the expiry skew", async () => {
		const storage = new MemoryStorage();
		storage.credentials = makeCredentials({ expires: Date.now() + 1000 });

		const refreshedAccess = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_refreshed" } });
		const fetchMock = vi.fn(async () =>
			Response.json({
				access_token: refreshedAccess,
				refresh_token: "new-refresh",
				id_token: makeJwt({ email: "user@example.com" }),
				expires_in: 3600,
			}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const client = new OpenAICodexOAuthClient({ storage });
		const refreshed = await client.getCredentials();

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(refreshed).toMatchObject({
			access: refreshedAccess,
			refresh: "new-refresh",
			accountId: "acct_refreshed",
		});
		// The refreshed credentials must be persisted, without the id_token.
		expect(storage.credentials).toEqual(refreshed);
		expect(storage.credentials).not.toHaveProperty("idToken");
	});

	it("translates permanent OpenAI refresh token failure codes into sign-in guidance", async () => {
		const cases = [
			["refresh_token_expired", /expired.*sign in again/i],
			["refresh_token_reused", /already used.*sign in again/i],
			["refresh_token_invalidated", /revoked.*sign in again/i],
		] as const;

		for (const [code, pattern] of cases) {
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(JSON.stringify({ error: { code }, refresh_token: "super-secret" }), { status: 401 }),
				),
			);
			const error = await refreshOpenAICodexToken("super-secret").then(
				() => undefined,
				(thrown: unknown) => thrown,
			);
			expect(error).toBeInstanceOf(Error);
			if (error instanceof Error) {
				expect(error.message).toMatch(pattern);
				expect(error.message).not.toContain("super-secret");
			}
		}
	});

	it("redacts refresh tokens from endpoint failures", async () => {
		const storage = new MemoryStorage();
		const refresh = "refresh-super-secret";
		storage.credentials = makeCredentials({ refresh, expires: Date.now() - 1000 });

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ error: "invalid_grant", refresh_token: refresh }), { status: 400 }),
			),
		);

		const client = new OpenAICodexOAuthClient({ storage });
		const error = await client.getCredentials().then(
			() => undefined,
			(thrown: unknown) => thrown,
		);

		expect(error).toBeInstanceOf(Error);
		if (error instanceof Error) {
			expect(error.message).toContain("token refresh failed (400)");
			expect(error.message).toContain("[REDACTED]");
			expect(error.message).not.toContain(refresh);
		}
	});

	it("does not include returned tokens in malformed-response errors", async () => {
		const access = "access-super-secret";
		const refresh = "refresh-super-secret";
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ access_token: access, refresh_token: refresh })),
		);

		const error = await refreshOpenAICodexToken("stored-refresh-secret").then(
			() => undefined,
			(thrown: unknown) => thrown,
		);

		expect(error).toBeInstanceOf(Error);
		if (error instanceof Error) {
			expect(error.message).toContain("missing fields: expires_in");
			expect(error.message).not.toContain(access);
			expect(error.message).not.toContain(refresh);
		}
	});

	it("lets manual URL paste win the race while port 1455 is listening and closes the server", async () => {
		const nativeFetch = globalThis.fetch;
		const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_race" } });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ access_token: access, refresh_token: "refresh-race", expires_in: 3600 })),
		);

		let state: string | null = null;
		let promptSignal: AbortSignal | undefined;
		const credentials = await new OpenAICodexOAuthClient({ storage: new MemoryStorage() }).login({
			onAuth: ({ url }) => {
				state = new URL(url).searchParams.get("state");
			},
			onPrompt: async (prompt) => {
				promptSignal = prompt.signal;
				return `http://localhost:1455/auth/callback?code=manual-race-code&state=${state}`;
			},
		});

		expect(credentials.accountId).toBe("acct_race");
		expect(promptSignal?.aborted).toBe(true);
		await expect(
			nativeFetch("http://127.0.0.1:1455/auth/callback", { signal: AbortSignal.timeout(1000) }),
		).rejects.toThrow();
	});

	it("cancels browser login via AbortSignal and closes the callback server", async () => {
		const nativeFetch = globalThis.fetch;
		const controller = new AbortController();
		let promptSignal: AbortSignal | undefined;

		const loginPromise = new OpenAICodexOAuthClient({ storage: new MemoryStorage() }).login({
			signal: controller.signal,
			onAuth: () => {
				setTimeout(() => controller.abort(), 15);
			},
			onPrompt: (prompt) => {
				promptSignal = prompt.signal;
				return new Promise<string>((_resolve, reject) => {
					prompt.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
			},
		});

		await expect(loginPromise).rejects.toThrow(/cancelled/i);
		expect(promptSignal?.aborted).toBe(true);
		await expect(
			nativeFetch("http://127.0.0.1:1455/auth/callback", { signal: AbortSignal.timeout(1000) }),
		).rejects.toThrow();
	});

	it("lets an embedding app catch the OAuth redirect without binding port 1455", async () => {
		const blocker = createServer((_req, res) => res.end("busy"));
		await new Promise<void>((resolve, reject) => {
			blocker.listen(1455, "127.0.0.1", resolve).on("error", reject);
		});

		try {
			const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_caught" } });
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					Response.json({ access_token: access, refresh_token: "refresh-caught", expires_in: 3600 }),
				),
			);

			let caughtSignal: AbortSignal | undefined;
			let caughtState = "";
			const storage = new MemoryStorage();
			const credentials = await new OpenAICodexOAuthClient({ storage }).login({
				catchRedirect: async (request) => {
					expect(request.accepts).toEqual({ type: "exact", uri: "http://localhost:1455/auth/callback" });
					caughtSignal = request.signal;
					caughtState = request.state;
					return {
						uri: request.accepts.uri,
						wait: async () => `${request.accepts.uri}?code=caught-code&state=${request.state}`,
					};
				},
				onAuth: ({ url }) => {
					expect(new URL(url).searchParams.get("state")).toBe(caughtState);
				},
				onPrompt: async (prompt) =>
					new Promise<string>((_resolve, reject) => {
						prompt.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					}),
			});

			expect(credentials.accountId).toBe("acct_caught");
			expect(storage.credentials?.refresh).toBe("refresh-caught");
			expect(caughtSignal?.aborted).toBe(true);
		} finally {
			await new Promise<void>((resolve) => blocker.close(() => resolve()));
		}
	});

	it("exposes trusted verification_uri_complete and ignores untrusted schemes on device auth", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					device_auth_id: "dev_2",
					user_code: "ABCD-1234",
					verification_uri_complete: "https://auth.openai.com/codex/device?user_code=ABCD-1234",
					interval: 5,
				}),
			),
		);
		const trusted = await createOpenAICodexDeviceAuth();
		expect(trusted.verificationUriComplete).toBe("https://auth.openai.com/codex/device?user_code=ABCD-1234");

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					device_auth_id: "dev_3",
					user_code: "EFGH-5678",
					verification_uri_complete: "javascript:alert(1)",
					interval: 5,
				}),
			),
		);
		const untrusted = await createOpenAICodexDeviceAuth();
		expect(untrusted.verificationUriComplete).toBeUndefined();
	});
});

describe("OAuth refresh lifecycle (single-flight, abort isolation, cross-process)", () => {
	let dir: string;
	let path: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "aikit-codex-lifecycle-"));
		path = join(dir, "auth.json");
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await settlePendingOAuthRefreshes();
		await rm(dir, { recursive: true, force: true });
	});

	it(
		"refreshes once across N concurrent requests and survives caller abort + dispose + cross-process contention",
		{
			timeout: 30_000,
		},
		async () => {
			// 1. In-process single-flight across separate clients sharing the same auth.json file.
			const inProcessAccess = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_sf" } });
			const inProcessStorage = new JsonOpenAICodexAuthStorage({ path });
			await inProcessStorage.set(
				makeCredentials({
					access: "expired-in-process",
					refresh: "refresh-in-process-1",
					expires: Date.now() - 10_000,
					accountId: "acct_sf",
				}),
			);

			let inProcessRefreshCalls = 0;
			const releaseInProcess = deferred();
			const inProcessStarted = deferred();
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					inProcessRefreshCalls += 1;
					inProcessStarted.resolve();
					await releaseInProcess.promise;
					return Response.json({
						access_token: inProcessAccess,
						refresh_token: "refresh-in-process-2",
						expires_in: 3600,
					});
				}),
			);

			// Caller 1 starts the refresh; Caller 2 cancels while waiting on the lock; Callers 3..6 wait and reuse.
			const waitingAbort = new AbortController();
			const req1 = getOpenAICodexApiKey({ storage: new JsonOpenAICodexAuthStorage({ path }) });
			await inProcessStarted.promise;
			const req2 = getOpenAICodexApiKey({
				storage: new JsonOpenAICodexAuthStorage({ path }),
				signal: waitingAbort.signal,
			});
			const rest = Array.from({ length: 4 }, () =>
				getOpenAICodexApiKey({ storage: new JsonOpenAICodexAuthStorage({ path }) }),
			);
			waitingAbort.abort();
			await expect(req2).rejects.toThrow(/cancelled/i);

			releaseInProcess.resolve();
			const inProcessTokens = await Promise.all([req1, ...rest]);
			expect(inProcessRefreshCalls).toBe(1);
			expect(inProcessTokens).toEqual(Array(5).fill(inProcessAccess));
			expect((await inProcessStorage.get())?.refresh).toBe("refresh-in-process-2");

			// 2. Triggering request is aborted mid-refresh: caller rejects promptly, rotated token still lands on disk,
			//    and client.dispose() waits for persistence while preventing new refreshes.
			const abortAccess = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_abort" } });
			await inProcessStorage.set(
				makeCredentials({
					access: "expired-abort",
					refresh: "refresh-abort-1",
					expires: Date.now() - 10_000,
					accountId: "acct_abort",
				}),
			);

			let abortRefreshCalls = 0;
			const abortRefreshStarted = deferred();
			const releaseAbortRefresh = deferred();
			vi.stubGlobal(
				"fetch",
				vi.fn(async (_input: unknown, init?: RequestInit) => {
					abortRefreshCalls += 1;
					abortRefreshStarted.resolve();
					await releaseAbortRefresh.promise;
					// The refresh request must NOT have been aborted by the caller's signal.
					expect(init?.signal?.aborted).toBe(false);
					return Response.json({
						access_token: abortAccess,
						refresh_token: "refresh-abort-2",
						expires_in: 3600,
					});
				}),
			);

			const abortClient = new OpenAICodexOAuthClient({ storage: new JsonOpenAICodexAuthStorage({ path }) });
			const triggerAbort = new AbortController();
			const triggerPromise = abortClient.getCredentials({ signal: triggerAbort.signal });
			await abortRefreshStarted.promise;

			triggerAbort.abort();
			await expect(triggerPromise).rejects.toThrow(/cancelled/i);

			let disposed = false;
			const disposePromise = abortClient.dispose().then(() => {
				disposed = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(disposed).toBe(false);

			// A disposed client starts no new refreshes.
			await expect(abortClient.getCredentials()).rejects.toThrow(/disposed/i);

			releaseAbortRefresh.resolve();
			await disposePromise;
			expect(disposed).toBe(true);
			expect(abortRefreshCalls).toBe(1);
			const afterAbort = await inProcessStorage.get();
			expect(afterAbort?.access).toBe(abortAccess);
			expect(afterAbort?.refresh).toBe("refresh-abort-2");
			vi.unstubAllGlobals();

			// 3. Cross-process single-flight: 4 real Node child processes concurrently refresh one expired auth.json
			//    against a real local HTTP token server.
			const crossProcessAccess = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_xproc" } });
			await inProcessStorage.set(
				makeCredentials({
					access: "expired-xproc",
					refresh: "refresh-xproc-1",
					expires: Date.now() - 10_000,
					accountId: "acct_xproc",
				}),
			);

			let serverRefreshCalls = 0;
			const seenRefreshTokens: string[] = [];
			const tokenServer = createServer((req, res) => {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
					seenRefreshTokens.push(params.get("refresh_token") ?? "");
					serverRefreshCalls += 1;
					setTimeout(() => {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								access_token: crossProcessAccess,
								refresh_token: "refresh-xproc-2",
								expires_in: 3600,
							}),
						);
					}, 120);
				});
			});
			await new Promise<void>((resolve, reject) => {
				tokenServer.listen(0, "127.0.0.1", resolve).on("error", reject);
			});

			const address = tokenServer.address();
			if (!address || typeof address === "string") throw new Error("expected tcp server address");
			const tokenServerUrl = `http://127.0.0.1:${address.port}/oauth/token`;
			const codexModuleUrl = new URL("../src/oauth/openai/codex.ts", import.meta.url).href;
			const workerScript = join(dir, "worker.ts");
			await writeFile(
				workerScript,
				[
					`const target = ${JSON.stringify(tokenServerUrl)};`,
					`const nativeFetch = globalThis.fetch;`,
					`globalThis.fetch = (input, init) => {`,
					`  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;`,
					`  if (url === "https://auth.openai.com/oauth/token") return nativeFetch(target, init);`,
					`  return nativeFetch(input, init);`,
					`};`,
					`const { getOpenAICodexApiKey, JsonOpenAICodexAuthStorage, settlePendingOAuthRefreshes } = await import(${JSON.stringify(codexModuleUrl)});`,
					`const token = await getOpenAICodexApiKey({ storage: new JsonOpenAICodexAuthStorage({ path: ${JSON.stringify(path)} }) });`,
					`await settlePendingOAuthRefreshes();`,
					`process.stdout.write(JSON.stringify({ token }));`,
				].join("\n"),
				"utf8",
			);

			const runChild = () =>
				new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
					const child = spawn(process.execPath, ["--conditions=development", workerScript], {
						stdio: ["ignore", "pipe", "pipe"],
					});
					let stdout = "";
					let stderr = "";
					child.stdout.on("data", (chunk: Buffer) => {
						stdout += chunk.toString("utf8");
					});
					child.stderr.on("data", (chunk: Buffer) => {
						stderr += chunk.toString("utf8");
					});
					child.on("error", reject);
					child.on("close", (code) => resolve({ code, stdout, stderr }));
				});

			let childResults: Array<{ code: number | null; stdout: string; stderr: string }>;
			try {
				childResults = await Promise.all(Array.from({ length: 4 }, () => runChild()));
			} finally {
				await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
			}

			for (const result of childResults) {
				expect(result.stderr).toBe("");
				expect(result.code).toBe(0);
			}
			const childTokens = childResults.map((result) => (JSON.parse(result.stdout) as { token: string }).token);
			const finalDisk = await inProcessStorage.get();

			const artifact = {
				inProcess: {
					requestCount: inProcessTokens.length,
					refreshCalls: inProcessRefreshCalls,
					allMatchedRotatedToken: inProcessTokens.every((token) => token === inProcessAccess),
				},
				abortedCaller: {
					refreshCalls: abortRefreshCalls,
					disposeWaitedForPersistence: disposed,
					diskRefreshToken: afterAbort?.refresh,
				},
				crossProcess: {
					processCount: childTokens.length,
					refreshCalls: serverRefreshCalls,
					seenRefreshTokens,
					allMatchedRotatedToken: childTokens.every((token) => token === crossProcessAccess),
					diskRefreshToken: finalDisk?.refresh,
				},
			};

			expect(artifact).toEqual({
				inProcess: {
					requestCount: 5,
					refreshCalls: 1,
					allMatchedRotatedToken: true,
				},
				abortedCaller: {
					refreshCalls: 1,
					disposeWaitedForPersistence: true,
					diskRefreshToken: "refresh-abort-2",
				},
				crossProcess: {
					processCount: 4,
					refreshCalls: 1,
					seenRefreshTokens: ["refresh-xproc-1"],
					allMatchedRotatedToken: true,
					diskRefreshToken: "refresh-xproc-2",
				},
			});
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/oauth.codex.lifecycle.json",
			);
		},
	);
});

describe("getOpenAICodexApiKey", () => {
	const savedEnv = process.env.OPENAI_CODEX_API_KEY;

	beforeEach(() => {
		delete process.env.OPENAI_CODEX_API_KEY;
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		if (savedEnv === undefined) delete process.env.OPENAI_CODEX_API_KEY;
		else process.env.OPENAI_CODEX_API_KEY = savedEnv;
	});

	it("prefers stored OAuth credentials over ambient OPENAI_CODEX_API_KEY", async () => {
		const storage = new MemoryStorage();
		process.env.OPENAI_CODEX_API_KEY = "env-codex-token";

		expect(await getOpenAICodexApiKey({ storage })).toBe("env-codex-token");

		storage.credentials = makeCredentials({ access: "stored-codex-token" });
		expect(await getOpenAICodexApiKey({ storage })).toBe("stored-codex-token");
	});

	it("surfaces stored OAuth refresh errors instead of falling back to ambient env", async () => {
		const storage = new MemoryStorage();
		storage.credentials = makeCredentials({
			access: "expired-token",
			refresh: "bad-refresh",
			expires: Date.now() - 1000,
		});
		process.env.OPENAI_CODEX_API_KEY = "env-codex-token";
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: { code: "refresh_token_expired" } }), { status: 401 })),
		);

		await expect(getOpenAICodexApiKey({ storage })).rejects.toThrow(/expired.*sign in again/i);
	});
});
