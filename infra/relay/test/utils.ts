/* @effect-diagnostics nodeBuiltinImport:off -- the suites spawn the real relay on a libSQL file. */
import { createClerkClient } from "@clerk/backend";
import { type ChildProcess, spawn } from "node:child_process";
import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { issuerFromPublishableKey } from "../src/clerk.ts";

export const root = fileURLToPath(new URL("..", import.meta.url));
const envPath = fileURLToPath(new URL("../../../.env.local", import.meta.url));
if (existsSync(envPath)) process.loadEnvFile(envPath);
export const secretKey = process.env.CLERK_SECRET_KEY;
export const publishableKey = process.env.CLERK_PUBLISHABLE_KEY;

const testClerkHost = "clerk.test.local";
const testClerkIssuer = `https://${testClerkHost}`;
const testClerkPublishableKey = `pk_test_${Buffer.from(`${testClerkHost}$`).toString("base64")}`;
const testClerkSecretKey = "sk_test_relay_local_test_key";
const testKeyId = "relay-test-key";

interface LocalClerkUser {
	readonly id: string;
	readonly email: string;
	readonly firstName: string;
	readonly lastName: string;
}

interface LocalClerk {
	readonly apiUrl: string;
	readonly issuer: string;
	readonly publishableKey: string;
	readonly secretKey: string;
	readonly users: Map<string, LocalClerkUser>;
	readonly signJwt: (payload: Record<string, unknown>) => string;
}

let localClerkPromise: Promise<LocalClerk> | undefined;

const base64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

/**
 * Local RS256 JWKS + Clerk Users HTTP server used by `startRelay` suites so Relay runs real `@clerk/backend`
 * JWT + `azp` + `iss` verification over HTTP without burning Clerk's Frontend API sign-in rate limit.
 */
const getLocalClerk = (): Promise<LocalClerk> => {
	localClerkPromise ??= (async () => {
		const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = { ...publicKey.export({ format: "jwk" }), kid: testKeyId, alg: "RS256", use: "sig" };
		const users = new Map<string, LocalClerkUser>();
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname === "/v1/jwks") {
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
				return;
			}
			const userMatch = /^\/v1\/users\/([^/]+)$/.exec(url.pathname);
			if (userMatch !== null) {
				const user = users.get(decodeURIComponent(userMatch[1]!));
				if (user === undefined) {
					res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ errors: [] }));
					return;
				}
				const emailId = `idn_${user.id}`;
				const now = Date.now();
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						id: user.id,
						object: "user",
						first_name: user.firstName,
						last_name: user.lastName,
						primary_email_address_id: emailId,
						email_addresses: [
							{
								id: emailId,
								object: "email_address",
								email_address: user.email,
								verification: { status: "verified", strategy: "admin", attempts: null, expire_at: null },
								linked_to: [],
							},
						],
						phone_numbers: [],
						web3_wallets: [],
						external_accounts: [],
						enterprise_accounts: [],
						created_at: now,
						updated_at: now,
					}),
				);
				return;
			}
			res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ errors: [] }));
		});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		server.unref();
		const port = (server.address() as AddressInfo).port;
		const signJwt = (payload: Record<string, unknown>) => {
			const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: testKeyId }));
			const body = base64url(JSON.stringify(payload));
			const signingInput = `${header}.${body}`;
			const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKey).toString("base64url");
			return `${signingInput}.${signature}`;
		};
		return {
			apiUrl: `http://127.0.0.1:${port}`,
			issuer: testClerkIssuer,
			publishableKey: testClerkPublishableKey,
			secretKey: testClerkSecretKey,
			users,
			signJwt,
		};
	})();
	return localClerkPromise;
};

/** Resolves with the first stdout line `match` accepts; rejects if the process exits first. */
export const waitForLine = (child: ChildProcess, match: (line: string) => string | undefined) =>
	new Promise<string>((resolve, reject) => {
		child.once("exit", (code) => reject(new Error(`process exited with ${code} before the expected output`)));
		createInterface({ input: child.stdout! }).on("line", (line) => {
			const found = match(line);
			if (found !== undefined) resolve(found);
		});
	});

/**
 * A relay on a fresh libSQL file database, at a free port; `env` adds to its environment. `down` stops it
 * and `up` serves the same database at the same address again. `query` runs SQL on that file directly
 * and returns the first column of the first row as text.
 */
export const startRelay = async (run: string, env: Record<string, string> = {}) => {
	const clerk = await getLocalClerk();
	const dir = mkdtempSync(join(tmpdir(), `relay-e2e-${run}-`));
	const file = join(dir, "relay.db");
	const serve = async (port: string) => {
		const server = spawn(process.execPath, ["--conditions=development", "src/main.ts"], {
			cwd: root,
			env: {
				...process.env,
				CLERK_API_URL: clerk.apiUrl,
				CLERK_SECRET_KEY: clerk.secretKey,
				CLERK_PUBLISHABLE_KEY: clerk.publishableKey,
				...env,
				PORT: port,
				DATABASE_URL: pathToFileURL(file).href,
			},
			stdio: ["ignore", "pipe", "inherit"],
		});
		return { server, base: await waitForLine(server, (line) => /http:\/\/[\d.]+:\d+/.exec(line)?.[0]) };
	};
	const first = await serve("0");
	const base = first.base;
	let server = first.server;
	return {
		base,
		down: () =>
			new Promise<void>((resolve) => {
				server.once("exit", () => resolve());
				server.kill("SIGKILL");
			}),
		up: async () => {
			server = (await serve(new URL(base).port)).server;
		},
		query: (statement: string) => {
			const db = new DatabaseSync(file, { timeout: 5_000 });
			try {
				const prepared = db.prepare(statement);
				if (prepared.columns().length === 0) {
					prepared.run();
					return "";
				}
				const row = prepared.get();
				return row === undefined ? "" : String(Object.values(row)[0] ?? "");
			} finally {
				db.close();
			}
		},
		stop: () => {
			server.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		},
	};
};

export interface TokenOptions {
	readonly origin?: string | null;
	readonly issuer?: string;
	readonly iatOffset?: number;
	readonly nbfOffset?: number;
	readonly expOffset?: number;
}

/**
 * A test user backed by the local RS256 Clerk vendor. Mints real RS256 JWTs carrying desktop `azp` and `iss`
 * claims verified through Relay's real `@clerk/backend` verifier.
 */
export const clerkUser = async (run: string, defaultOrigin = "codeworkdev://app") => {
	const clerk = await getLocalClerk();
	const id = `user_${randomBytes(12).toString("hex")}`;
	const sessionId = `sess_${randomBytes(12).toString("hex")}`;
	clerk.users.set(id, {
		id,
		email: `relay-e2e-${run}+clerk_test@example.com`,
		firstName: "Ada",
		lastName: "Lovelace",
	});
	return {
		token: async (options?: string | TokenOptions) => {
			const resolved: TokenOptions = typeof options === "string" ? { origin: options } : (options ?? {});
			const origin = resolved.origin === undefined ? defaultOrigin : resolved.origin;
			const now = Math.floor(Date.now() / 1_000);
			return clerk.signJwt({
				sub: id,
				sid: sessionId,
				iss: resolved.issuer ?? clerk.issuer,
				...(origin === null ? {} : { azp: origin }),
				iat: now + (resolved.iatOffset ?? 0),
				nbf: now + (resolved.nbfOffset ?? -5),
				exp: now + (resolved.expOffset ?? 60),
				v: 2,
			});
		},
		remove: async () => {
			clerk.users.delete(id);
		},
	};
};

/**
 * A real Clerk test user signed in through Clerk's native Frontend API, matching `@clerk/electron` so minted
 * session JWTs carry a real desktop `azp` claim from Clerk. Use sparingly: Clerk rate-limits FAPI sign-ins.
 */
export const liveClerkUser = async (run: string, defaultOrigin = "codeworkdev://app") => {
	const fapi = issuerFromPublishableKey(publishableKey ?? "");
	if (fapi === undefined) {
		throw new Error("CLERK_PUBLISHABLE_KEY must be set to mint Frontend API session tokens");
	}
	const clerk = createClerkClient({ secretKey: secretKey ?? "" });
	const user = await clerk.users.createUser({
		emailAddress: [`relay-e2e-${run}+clerk_test@example.com`],
		firstName: "Ada",
		lastName: "Lovelace",
		password: `Relay-e2e-${randomBytes(12).toString("hex")}`,
	});
	const mintClientSession = async (origin: string) => {
		const { token: ticket } = await clerk.signInTokens.createSignInToken({ userId: user.id, expiresInSeconds: 60 });
		const response = await fetch(`${fapi}/v1/client/sign_ins?_is_native=1`, {
			method: "POST",
			headers: { origin, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ strategy: "ticket", ticket }),
		});
		const clientJwt = response.headers.get("authorization");
		const body = (await response.json()) as { response?: { created_session_id?: string } };
		const sessionId = body.response?.created_session_id;
		if (!response.ok || !clientJwt || !sessionId) {
			throw new Error(`Clerk FAPI sign-in failed (${response.status}): ${JSON.stringify(body)}`);
		}
		return { clientJwt, sessionId };
	};
	const session = await mintClientSession(defaultOrigin).catch(async (cause: unknown) => {
		await clerk.users.deleteUser(user.id);
		throw cause;
	});
	const tokenCache = new Map<string, { readonly jwt: string; readonly expiresAt: number }>();
	const token = async (origin = defaultOrigin) => {
		const cached = tokenCache.get(origin);
		if (cached !== undefined && performance.now() < cached.expiresAt) return cached.jwt;
		const response = await fetch(`${fapi}/v1/client/sessions/${session.sessionId}/tokens?_is_native=1`, {
			method: "POST",
			headers: { authorization: session.clientJwt, origin },
		});
		const body = (await response.json()) as { jwt?: string };
		if (!response.ok || typeof body.jwt !== "string") {
			throw new Error(`Clerk FAPI token mint failed (${response.status}): ${JSON.stringify(body)}`);
		}
		tokenCache.set(origin, { jwt: body.jwt, expiresAt: performance.now() + 30_000 });
		return body.jwt;
	};
	return {
		token,
		backendToken: async () => (await clerk.sessions.getToken(session.sessionId)).jwt,
		remove: () => clerk.users.deleteUser(user.id),
	};
};

export const newRun = () => randomBytes(4).toString("hex");
