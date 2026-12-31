/**
 * OpenAI Codex OAuth.
 *
 * Public interface, by use case:
 *
 * 1. Server OAuth integration (storage-free, bring your own routes):
 *    `createOpenAICodexAuthorizationFlow`, `exchangeOpenAICodexAuthorizationCode`,
 *    `parseOpenAICodexAuthorizationInput`, `refreshOpenAICodexToken`, `getOpenAICodexAccountId`,
 *    `getOpenAICodexAccountEmail`.
 * 2. CLI / interactive login (localhost callback server, persisted credentials):
 *    `OpenAICodexOAuthClient`, `JsonOpenAICodexAuthStorage`, `OpenAICodexAuthStorage`.
 * 3. Application credential access (get key, auto-refresh, request headers):
 *    `getOpenAICodexApiKey`, `OpenAICodexOAuthClient.getCredentials/getApiKey/getHeaders`,
 *    `openAICodexHeaders`, `OPENAI_CODEX_API_KEY_ENV`.
 *
 * Everything else in this module is an implementation detail and intentionally
 * not exported.
 */

import { pollDeviceCode } from "../devcode.ts";
import { oauthErrorHtml, oauthSuccessHtml } from "../interactive.ts";
import {
	abortError,
	type AuthStorageOperationOptions,
	JsonAuthStorage,
	isObject,
	parseTrustedHttpUrl,
	raceWithAbortSignal,
	readEnv,
	settlePendingOAuthRefreshes,
	trackPendingOAuthRefresh,
} from "../storage.ts";

export { settlePendingOAuthRefreshes };

const CODEWORK_OAUTH_CALLBACK_HOST = "CODEWORK_OAUTH_CALLBACK_HOST";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const DEFAULT_REDIRECT_URI = "http://localhost:1455/auth/callback";
// Device code: no local port, so it works over SSH, in a container, and when
// something else already holds 1455. The server mints the PKCE verifier and
// redeems the code against its own callback.
const DEVICE_USER_CODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
const DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
const DEVICE_VERIFICATION_URI = "https://auth.openai.com/codex/device";
const DEVICE_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";
const DEVICE_TIMEOUT_SECONDS = 15 * 60;
const DEFAULT_SCOPE = "openid profile email offline_access";
const DEFAULT_ORIGINATOR = "codework";
const DEFAULT_PROVIDER_ID = "openai-codex";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const JWT_PROFILE_PATH = "https://api.openai.com/profile";
const REFRESH_SKEW_MS = 60 * 1000;
const REFRESH_TIMEOUT_MS = 15_000;

export type OpenAICodexOAuthCredentials = {
	access: string;
	refresh: string;
	expires: number;
	accountId: string;
};

export type OpenAICodexTokenSuccess = {
	type: "success";
	access: string;
	refresh: string;
	expires: number;
	/** Sent on every sign-in; a refresh may leave it out. */
	idToken?: string;
};

export type OpenAICodexTokenFailure = {
	type: "failed";
	message: string;
	status?: number;
};

export type OpenAICodexTokenResult = OpenAICodexTokenSuccess | OpenAICodexTokenFailure;

export type OpenAICodexAuthorizationFlow = {
	url: string;
	verifier: string;
	state: string;
	redirectUri: string;
};

export type OpenAICodexAuthorizationOptions = {
	originator?: string;
	redirectUri?: string;
	scope?: string;
};

export type OpenAICodexLoginPrompt = {
	message: string;
	placeholder?: string;
	allowEmpty?: boolean;
	/** Aborted automatically when the browser callback completes or login is cancelled. */
	signal?: AbortSignal | undefined;
};

export type OpenAICodexDeviceAuth = {
	deviceAuthId: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete?: string | undefined;
	intervalSeconds: number;
};

export type OpenAICodexRedirectAccepts = {
	type: "exact";
	uri: string;
};

export type OpenAICodexRedirectRequest = {
	accepts: OpenAICodexRedirectAccepts;
	state: string;
	signal: AbortSignal;
};

export type OpenAICodexRedirect = {
	uri: string;
	wait(): Promise<string>;
};

export type OpenAICodexLoginOptions = OpenAICodexAuthorizationOptions & {
	/** Use the device-code flow instead of the localhost browser callback. */
	device?: boolean | undefined;
	signal?: AbortSignal | undefined;
	/**
	 * Optional: let the embedding app catch the browser redirect instead of
	 * starting a local loopback callback server. Return `undefined` to fall back
	 * to the built-in loopback listener.
	 */
	catchRedirect?: ((request: OpenAICodexRedirectRequest) => Promise<OpenAICodexRedirect | undefined>) | undefined;
	onAuth: (info: {
		url: string;
		userCode?: string | undefined;
		verificationUriComplete?: string | undefined;
		instructions?: string | undefined;
	}) => void;
	onPrompt: (prompt: OpenAICodexLoginPrompt) => Promise<string>;
	onProgress?: (message: string) => void;
};

export interface OpenAICodexAuthStorage {
	get(): Promise<OpenAICodexOAuthCredentials | undefined>;
	set(credentials: OpenAICodexOAuthCredentials): Promise<void>;
	clear(): Promise<void>;
	/** Optional serialized read-modify-write; used by single-flight refresh when implemented. */
	modify?(
		fn: (current: OpenAICodexOAuthCredentials | undefined) => Promise<OpenAICodexOAuthCredentials | undefined>,
		options?: AuthStorageOperationOptions,
	): Promise<OpenAICodexOAuthCredentials | undefined>;
}

export type JsonOpenAICodexAuthStorageOptions = {
	path?: string;
	providerId?: string;
};

type JwtPayload = {
	[JWT_CLAIM_PATH]?: {
		chatgpt_account_id?: string;
		chatgpt_plan_type?: unknown;
	};
	[JWT_PROFILE_PATH]?: {
		email?: unknown;
	};
	email?: unknown;
	[key: string]: unknown;
};

type OAuthServerInfo = {
	close: () => Promise<void>;
	waitForCode: () => Promise<{ code: string } | null>;
	/** Set when the callback port could not be bound; login falls back to pasting. */
	listenError?: Error;
};

type TokenEndpointPayload = {
	access_token?: string;
	refresh_token?: string;
	id_token?: string;
	expires_in?: number;
};

function isOpenAICodexCredentials(value: unknown): value is OpenAICodexOAuthCredentials {
	if (!isObject(value)) return false;
	return (
		typeof value.access === "string" &&
		typeof value.refresh === "string" &&
		typeof value.expires === "number" &&
		typeof value.accountId === "string"
	);
}

function redactOAuthSecrets(value: string, secrets: readonly string[] = []): string {
	let redacted = value;
	for (const secret of secrets.filter(Boolean).sort((left, right) => right.length - left.length)) {
		redacted = redacted.replaceAll(secret, "[REDACTED]");
	}
	return redacted
		.replace(
			/((?:"?(?:access_token|refresh_token|id_token|code|code_verifier)"?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^&\s,}]+)/gi,
			'$1"[REDACTED]"',
		)
		.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
}

function tokenEndpointResult(payload: TokenEndpointPayload, operation: "exchange" | "refresh"): OpenAICodexTokenResult {
	const missing = [
		!payload.access_token && "access_token",
		!payload.refresh_token && "refresh_token",
		typeof payload.expires_in !== "number" && "expires_in",
	].filter((field): field is string => Boolean(field));
	if (missing.length > 0) {
		return {
			type: "failed",
			message: `OpenAI Codex token ${operation} response missing fields: ${missing.join(", ")}`,
		};
	}

	return {
		type: "success",
		access: payload.access_token!,
		refresh: payload.refresh_token!,
		expires: Date.now() + payload.expires_in! * 1000,
		...(payload.id_token ? { idToken: payload.id_token } : {}),
	};
}

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlDecode(value: string): string {
	const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
	const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
	return atob(padded);
}

type WebCrypto = typeof globalThis.crypto;

function getCrypto(): WebCrypto {
	if (!globalThis.crypto?.getRandomValues || !globalThis.crypto.subtle) {
		throw new Error("openAI codex OAuth requires web crypto support");
	}
	return globalThis.crypto;
}

function createState(): string {
	const bytes = new Uint8Array(16);
	getCrypto().getRandomValues(bytes);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function generatePKCE(): Promise<{
	verifier: string;
	challenge: string;
}> {
	const bytes = new Uint8Array(32);
	getCrypto().getRandomValues(bytes);
	const verifier = base64UrlEncode(bytes);

	const data = new TextEncoder().encode(verifier);
	const hash = await getCrypto().subtle.digest("SHA-256", data);
	const challenge = base64UrlEncode(new Uint8Array(hash));

	return { verifier, challenge };
}

function authorizationInput(code: string | null | undefined, state: string | null | undefined) {
	return {
		...(code != null && { code }),
		...(state != null && { state }),
	};
}

export function parseOpenAICodexAuthorizationInput(input: string): {
	code?: string;
	state?: string;
} {
	const value = input.trim();
	if (!value) return {};

	try {
		const url = new URL(value);
		return authorizationInput(url.searchParams.get("code"), url.searchParams.get("state"));
	} catch {
		// Not a URL.
	}

	if (value.includes("#")) {
		const [code, state] = value.split("#", 2);
		return authorizationInput(code, state);
	}

	if (value.includes("code=")) {
		const params = new URLSearchParams(value);
		return authorizationInput(params.get("code"), params.get("state"));
	}

	return { code: value };
}

function decodeJwt(token: string): JwtPayload | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		return JSON.parse(base64UrlDecode(parts[1] ?? "")) as JwtPayload;
	} catch {
		return null;
	}
}

export function getOpenAICodexAccountId(accessToken: string): string | null {
	const payload = decodeJwt(accessToken);
	const auth = payload?.[JWT_CLAIM_PATH];
	const accountId = auth?.chatgpt_account_id;
	return typeof accountId === "string" && accountId.length > 0 ? accountId : null;
}

/** Display metadata only. A plan claim does not establish access to a specific model. */
export function getOpenAICodexAccountPlan(token: string): string | undefined {
	const plan = decodeJwt(token)?.[JWT_CLAIM_PATH]?.chatgpt_plan_type;
	if (typeof plan !== "string" || !/^[a-z]{2,24}$/i.test(plan)) return undefined;
	return `ChatGPT ${plan.charAt(0).toUpperCase()}${plan.slice(1).toLowerCase()}`;
}

/** The account's email from the id_token: its own claim first, then the profile claim. */
export function getOpenAICodexAccountEmail(idToken: string): string | null {
	const payload = decodeJwt(idToken);
	const email = payload?.email ?? payload?.[JWT_PROFILE_PATH]?.email;
	return typeof email === "string" && email.length > 0 ? email : null;
}

export async function createOpenAICodexAuthorizationFlow(
	options: OpenAICodexAuthorizationOptions = {},
): Promise<OpenAICodexAuthorizationFlow> {
	const redirectUri = options.redirectUri ?? DEFAULT_REDIRECT_URI;
	const { verifier, challenge } = await generatePKCE();
	const state = createState();

	const url = new URL(AUTHORIZE_URL);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", CLIENT_ID);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("scope", options.scope ?? DEFAULT_SCOPE);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("state", state);
	url.searchParams.set("id_token_add_organizations", "true");
	url.searchParams.set("codex_cli_simplified_flow", "true");
	url.searchParams.set("originator", options.originator ?? DEFAULT_ORIGINATOR);

	return { verifier, state, redirectUri, url: url.toString() };
}

export async function exchangeOpenAICodexAuthorizationCode(
	code: string,
	verifier: string,
	redirectUri: string = DEFAULT_REDIRECT_URI,
	options: { signal?: AbortSignal | undefined } = {},
): Promise<OpenAICodexTokenResult> {
	try {
		const response = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: CLIENT_ID,
				code,
				code_verifier: verifier,
				redirect_uri: redirectUri,
			}),
			signal: options.signal ?? null,
		});

		if (!response.ok) {
			const text = await response.text().catch(() => "");
			return {
				type: "failed",
				status: response.status,
				message: `OpenAI Codex token exchange failed (${response.status}): ${redactOAuthSecrets(
					text || response.statusText,
					[code, verifier],
				)}`,
			};
		}

		return tokenEndpointResult((await response.json()) as TokenEndpointPayload, "exchange");
	} catch (error) {
		if (options.signal?.aborted) throw new Error("Login cancelled");
		return {
			type: "failed",
			message: `OpenAI Codex token exchange error: ${redactOAuthSecrets(
				error instanceof Error ? error.message : String(error),
				[code, verifier],
			)}`,
		};
	}
}

function extractOAuthErrorCode(body: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(body);
		if (!isObject(parsed)) return undefined;
		const nested = isObject(parsed.error) ? parsed.error.code : undefined;
		const code =
			(typeof nested === "string" && nested) ||
			(typeof parsed.code === "string" && parsed.code) ||
			(typeof parsed.error === "string" && parsed.error);
		return code ? code.trim().toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

const PERMANENT_REFRESH_MESSAGES: Record<string, string> = {
	refresh_token_expired: "Your refresh token has expired. Please sign in again.",
	refresh_token_reused: "Your refresh token was already used. Please sign in again.",
	refresh_token_invalidated: "Your refresh token was revoked. Please sign in again.",
};

function formatRefreshFailure(status: number, body: string, statusText: string, refreshToken: string): string {
	const code = extractOAuthErrorCode(body);
	const permanent = code ? PERMANENT_REFRESH_MESSAGES[code] : undefined;
	if (permanent) {
		return `OpenAI Codex token refresh failed (${status}): ${permanent}`;
	}
	const detail = redactOAuthSecrets(body || statusText, [refreshToken]);
	const suffix = code === "invalid_grant" ? " Please sign in again." : "";
	return `OpenAI Codex token refresh failed (${status}): ${detail}${suffix}`;
}

async function refreshAccessToken(refreshToken: string, signal?: AbortSignal): Promise<OpenAICodexTokenResult> {
	const effectiveSignal = signal ?? AbortSignal.timeout(REFRESH_TIMEOUT_MS);
	try {
		const response = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: CLIENT_ID,
			}),
			signal: effectiveSignal,
		});

		if (!response.ok) {
			const text = await response.text().catch(() => "");
			return {
				type: "failed",
				status: response.status,
				message: formatRefreshFailure(response.status, text, response.statusText, refreshToken),
			};
		}

		return tokenEndpointResult((await response.json()) as TokenEndpointPayload, "refresh");
	} catch (error) {
		const isTimeout = signal?.reason instanceof Error && signal.reason.name === "TimeoutError";
		if (signal?.aborted && !isTimeout) throw new Error("Token refresh cancelled");
		return {
			type: "failed",
			message: `OpenAI Codex token refresh error: ${redactOAuthSecrets(
				error instanceof Error ? error.message : String(error),
				[refreshToken],
			)}`,
		};
	}
}

async function startLocalOAuthServer(
	state: string,
	redirectUri: string,
	signal?: AbortSignal,
): Promise<OAuthServerInfo> {
	if (signal?.aborted) throw new Error("Login cancelled");
	// The port and path are the ones the authorization server will redirect to:
	// binding anything else means the callback arrives somewhere we are not.
	const callback = new URL(redirectUri);
	const port = Number(callback.port || (callback.protocol === "https:" ? 443 : 80));

	const http = await import("node:http").catch(() => undefined);
	if (!http) {
		throw new Error("openAI codex OAuth callback server is only available in Node.js environments");
	}

	let settleWait: ((value: { code: string } | null) => void) | undefined;
	let rejectWait: ((error: Error) => void) | undefined;
	let settled = false;
	const waitForCodePromise = new Promise<{ code: string } | null>((resolve, reject) => {
		settleWait = (value) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			resolve(value);
		};
		rejectWait = (error) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			reject(error);
		};
	});
	// Avoid unhandled rejection if waitForCode is rejected after the caller moved on.
	waitForCodePromise.catch(() => undefined);

	const onAbort = () => {
		rejectWait?.(new Error("Login cancelled"));
		void close();
	};

	const server = http.createServer((req, res) => {
		try {
			const rawUrl = req.url ?? "/";
			const base = "http://localhost";
			if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || !URL.canParse(rawUrl, base)) {
				res.statusCode = 400;
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(oauthErrorHtml("Bad request."));
				return;
			}
			const url = new URL(rawUrl, base);
			if (url.origin !== base) {
				res.statusCode = 400;
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(oauthErrorHtml("Bad request."));
				return;
			}
			if (url.pathname !== callback.pathname) {
				res.statusCode = 404;
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(oauthErrorHtml("Callback route not found."));
				return;
			}

			if (url.searchParams.get("state") !== state) {
				res.statusCode = 400;
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(oauthErrorHtml("State mismatch."));
				return;
			}

			const oauthError = url.searchParams.get("error");
			if (oauthError) {
				const description = url.searchParams.get("error_description") ?? oauthError;
				res.statusCode = 400;
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(oauthErrorHtml("OpenAI authorization failed.", description));
				rejectWait?.(new Error(`OpenAI authorization failed: ${description}`));
				return;
			}

			const code = url.searchParams.get("code");
			if (!code) {
				res.statusCode = 400;
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.end(oauthErrorHtml("Missing authorization code."));
				return;
			}

			res.statusCode = 200;
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			res.end(oauthSuccessHtml("OpenAI authentication completed. You can close this window."));
			settleWait?.({ code });
		} catch (error) {
			res.statusCode = 500;
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			res.end(
				oauthErrorHtml(
					"Internal error while processing OAuth callback.",
					error instanceof Error ? error.message : String(error),
				),
			);
		}
	});
	const close = async (): Promise<void> => {
		signal?.removeEventListener("abort", onAbort);
		settleWait?.(null);
		if (!server.listening) return;
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	};

	return new Promise((resolve) => {
		server
			.listen(port, readEnv(CODEWORK_OAUTH_CALLBACK_HOST) || "127.0.0.1", () => {
				if (signal?.aborted) {
					onAbort();
				} else {
					signal?.addEventListener("abort", onAbort, { once: true });
				}
				resolve({
					close,
					waitForCode: () => waitForCodePromise,
				});
			})
			.on("error", (error: Error) => {
				settleWait?.(null);
				resolve({
					close,
					waitForCode: async () => null,
					listenError: error,
				});
			});
	});
}

function authorizationCodeFromRedirectUrl(address: string, expectedState: string): string {
	let url: URL;
	try {
		url = new URL(address.trim());
	} catch {
		throw new Error("Expected the full redirect URL from the browser");
	}
	if (url.searchParams.get("state") !== expectedState) throw new Error("state mismatch");
	const oauthError = url.searchParams.get("error");
	if (oauthError) {
		const description = url.searchParams.get("error_description") ?? oauthError;
		throw new Error(`OpenAI authorization failed: ${description}`);
	}
	const code = url.searchParams.get("code");
	if (!code) throw new Error("missing authorization code");
	return code;
}

async function catchAppOAuthRedirect(
	catchRedirect: NonNullable<OpenAICodexLoginOptions["catchRedirect"]>,
	redirectUri: string,
	state: string,
	signal: AbortSignal | undefined,
): Promise<{ redirectUri: string; server: OAuthServerInfo } | undefined> {
	const stop = new AbortController();
	const combinedSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
	const redirect = await catchRedirect({
		accepts: { type: "exact", uri: redirectUri },
		state,
		signal: combinedSignal,
	});
	if (!redirect) {
		stop.abort();
		return undefined;
	}

	const caught = redirect.wait().then((address) => ({ code: authorizationCodeFromRedirectUrl(address, state) }));
	const ended = new Promise<never>((_, reject) => {
		const onEnd = () => reject(abortError(combinedSignal, "Login cancelled"));
		if (combinedSignal.aborted) onEnd();
		else combinedSignal.addEventListener("abort", onEnd, { once: true });
	});
	const result = Promise.race([caught, ended]).finally(() => stop.abort());
	result.catch(() => undefined);

	return {
		redirectUri: redirect.uri,
		server: {
			waitForCode: () => result,
			close: async () => {
				stop.abort();
			},
		},
	};
}

// Internal: the public login entry point is `OpenAICodexOAuthClient#login`,
// which persists the credentials. Server integrations should use the
// storage-free authorization helpers instead of this localhost-callback flow.
async function loginOpenAICodex(options: OpenAICodexLoginOptions): Promise<OpenAICodexOAuthCredentials> {
	if (options.signal?.aborted) throw new Error("Login cancelled");
	if (options.device) return loginOpenAICodexDeviceCode(options);

	const flow = await createOpenAICodexAuthorizationFlow(options);
	const caught = options.catchRedirect
		? await catchAppOAuthRedirect(options.catchRedirect, flow.redirectUri, flow.state, options.signal)
		: undefined;
	const redirectUri = caught?.redirectUri ?? flow.redirectUri;
	const authorizeUrl =
		redirectUri === flow.redirectUri
			? flow.url
			: (() => {
					const next = new URL(flow.url);
					next.searchParams.set("redirect_uri", redirectUri);
					return next.toString();
				})();
	const server = caught?.server ?? (await startLocalOAuthServer(flow.state, redirectUri, options.signal));

	options.onAuth({
		url: authorizeUrl,
		instructions: "Complete the browser login to finish OpenAI Codex authentication.",
	});

	if (server.listenError) {
		// The redirect URI is registered against the OAuth client, so the port
		// cannot move. Whatever holds it -- usually another Codex login already in
		// progress -- will receive this callback instead of us.
		options.onProgress?.(
			`Could not listen on ${redirectUri}: ${server.listenError.message}. ` +
				"Another sign-in is probably already running on that port and would receive the callback. " +
				"Finish the login in the browser, then paste the redirect URL here.",
		);
	}

	const parseManualCode = (input: string): string | undefined => {
		const parsed = parseOpenAICodexAuthorizationInput(input);
		if (parsed.state && parsed.state !== flow.state) throw new Error("state mismatch");
		return parsed.code;
	};

	let code: string | undefined;
	const promptAbort = new AbortController();
	const onSignalAbort = () => promptAbort.abort();
	options.signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		if (server.listenError) {
			const input = await options.onPrompt({
				message: "Paste the authorization code or full redirect URL:",
				placeholder: redirectUri,
				signal: promptAbort.signal,
			});
			code = parseManualCode(input);
		} else {
			// Race the loopback callback against manual URL paste so headless/SSH
			// sessions where 1455 binds locally can still complete by pasting.
			type RaceResult = { kind: "callback"; code?: string } | { kind: "manual"; input: string };
			const callbackRace: Promise<RaceResult> = server.waitForCode().then((result) => ({
				kind: "callback",
				...(result?.code ? { code: result.code } : {}),
			}));
			const manualRace: Promise<RaceResult> = Promise.resolve()
				.then(() =>
					options.onPrompt({
						message: "Complete login in your browser, or paste the authorization code / redirect URL:",
						placeholder: redirectUri,
						signal: promptAbort.signal,
					}),
				)
				.then(
					(input) => ({ kind: "manual" as const, input }),
					() => callbackRace,
				);

			const winner = await Promise.race([callbackRace, manualRace]);
			promptAbort.abort();
			if (winner.kind === "callback") {
				code = winner.code;
			} else {
				code = parseManualCode(winner.input);
			}
		}

		if (options.signal?.aborted) throw new Error("Login cancelled");
		if (!code) throw new Error("missing authorization code");

		return await credentialsFromCode(code, flow.verifier, redirectUri, options.signal);
	} finally {
		promptAbort.abort();
		options.signal?.removeEventListener("abort", onSignalAbort);
		await server.close();
	}
}

/** The step both flows share: redeem the code, then read the account off the JWT. */
async function credentialsFromCode(
	code: string,
	verifier: string,
	redirectUri: string,
	signal?: AbortSignal,
): Promise<OpenAICodexOAuthCredentials> {
	const tokenResult = await exchangeOpenAICodexAuthorizationCode(code, verifier, redirectUri, { signal });
	if (tokenResult.type !== "success") throw new Error(tokenResult.message);

	const accountId = getOpenAICodexAccountId(tokenResult.access);
	if (!accountId) throw new Error("failed to extract accountId from token");

	return {
		access: tokenResult.access,
		refresh: tokenResult.refresh,
		expires: tokenResult.expires,
		accountId,
	};
}

/** Ask for a user code to type at {@link DEVICE_VERIFICATION_URI}. */
export async function createOpenAICodexDeviceAuth(
	options: { signal?: AbortSignal | undefined } = {},
): Promise<OpenAICodexDeviceAuth> {
	const response = await fetch(DEVICE_USER_CODE_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ client_id: CLIENT_ID }),
		signal: options.signal ?? null,
	});
	if (!response.ok) {
		if (response.status === 404) {
			throw new Error(
				"OpenAI Codex device code login is not available for this account. Use the browser login instead.",
			);
		}
		const body = await response.text().catch(() => "");
		throw new Error(
			`OpenAI Codex device code request failed (${response.status})${body ? `: ${redactOAuthSecrets(body)}` : ""}`,
		);
	}

	const data: unknown = await response.json();
	if (!isObject(data)) throw new Error("Invalid OpenAI Codex device code response");
	const userCode =
		typeof data.user_code === "string"
			? data.user_code
			: typeof data.usercode === "string"
				? data.usercode
				: undefined;
	const interval = typeof data.interval === "string" ? Number(data.interval.trim()) : data.interval;
	if (
		typeof data.device_auth_id !== "string" ||
		userCode === undefined ||
		typeof interval !== "number" ||
		!Number.isFinite(interval) ||
		interval < 0
	) {
		throw new Error("Invalid OpenAI Codex device code response fields");
	}

	const verificationUriComplete = parseTrustedHttpUrl(data.verification_uri_complete);

	return {
		deviceAuthId: data.device_auth_id,
		userCode,
		verificationUri: DEVICE_VERIFICATION_URI,
		...(verificationUriComplete !== undefined && { verificationUriComplete }),
		intervalSeconds: interval,
	};
}

/** Wait for the code to be approved; the server returns the code and its verifier. */
export async function pollOpenAICodexDeviceAuth(
	device: OpenAICodexDeviceAuth,
	options: { signal?: AbortSignal | undefined } = {},
): Promise<{ authorizationCode: string; codeVerifier: string }> {
	return pollDeviceCode({
		intervalSeconds: device.intervalSeconds,
		expiresInSeconds: DEVICE_TIMEOUT_SECONDS,
		...(options.signal !== undefined && { signal: options.signal }),
		poll: async () => {
			const response = await fetch(DEVICE_TOKEN_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
				signal: options.signal ?? null,
			});

			if (response.ok) {
				const data: unknown = await response.json();
				if (
					!isObject(data) ||
					typeof data.authorization_code !== "string" ||
					typeof data.code_verifier !== "string"
				) {
					return { status: "failed", message: "Invalid OpenAI Codex device auth token response" };
				}
				return {
					status: "complete",
					value: { authorizationCode: data.authorization_code, codeVerifier: data.code_verifier },
				};
			}

			// The endpoint answers 403/404 while the code is still unclaimed.
			if (response.status === 403 || response.status === 404) return { status: "pending" };

			const body = await response.text().catch(() => "");
			let errorCode: unknown;
			try {
				const parsed: unknown = JSON.parse(body);
				const error = isObject(parsed) ? parsed.error : undefined;
				errorCode = isObject(error) ? error.code : error;
			} catch {
				// Not JSON; fall through to the generic failure below.
			}
			if (errorCode === "deviceauth_authorization_pending") return { status: "pending" };
			if (errorCode === "slow_down") return { status: "slow_down" };

			return {
				status: "failed",
				message: `OpenAI Codex device authorization failed (${response.status})${
					body ? `: ${redactOAuthSecrets(body)}` : ""
				}`,
			};
		},
	});
}

async function loginOpenAICodexDeviceCode(options: OpenAICodexLoginOptions): Promise<OpenAICodexOAuthCredentials> {
	const device = await createOpenAICodexDeviceAuth(options);
	options.onAuth({
		url: device.verificationUri,
		userCode: device.userCode,
		...(device.verificationUriComplete !== undefined && {
			verificationUriComplete: device.verificationUriComplete,
		}),
		instructions: "Open the URL and enter the code to finish OpenAI Codex authentication.",
	});

	const { authorizationCode, codeVerifier } = await pollOpenAICodexDeviceAuth(device, options);
	return credentialsFromCode(authorizationCode, codeVerifier, DEVICE_REDIRECT_URI, options.signal);
}

export async function refreshOpenAICodexToken(
	refreshToken: string,
	options: { signal?: AbortSignal | undefined } = {},
): Promise<OpenAICodexOAuthCredentials & { idToken?: string }> {
	const result = await refreshAccessToken(refreshToken, options.signal);
	if (result.type !== "success") {
		throw new Error(result.message);
	}

	const accountId = getOpenAICodexAccountId(result.access);
	if (!accountId) {
		throw new Error("failed to extract accountId from token");
	}

	return {
		access: result.access,
		refresh: result.refresh,
		expires: result.expires,
		accountId,
		...(result.idToken !== undefined ? { idToken: result.idToken } : {}),
	};
}

export function openAICodexHeaders(credentials: OpenAICodexOAuthCredentials): Record<string, string> {
	return {
		Authorization: `Bearer ${credentials.access}`,
		"chatgpt-account-id": credentials.accountId,
		"OpenAI-Beta": "responses=experimental",
	};
}

export class JsonOpenAICodexAuthStorage implements OpenAICodexAuthStorage {
	private readonly storage: JsonAuthStorage<OpenAICodexOAuthCredentials>;

	constructor(options: JsonOpenAICodexAuthStorageOptions = {}) {
		this.storage = new JsonAuthStorage({
			providerId: options.providerId ?? DEFAULT_PROVIDER_ID,
			isCredentials: isOpenAICodexCredentials,
			...(options.path !== undefined && { path: options.path }),
		});
	}

	get path(): string {
		return this.storage.path;
	}

	get providerId(): string {
		return this.storage.providerId;
	}

	get(): Promise<OpenAICodexOAuthCredentials | undefined> {
		return this.storage.get();
	}

	set(credentials: OpenAICodexOAuthCredentials): Promise<void> {
		return this.storage.set(credentials);
	}

	clear(): Promise<void> {
		return this.storage.clear();
	}

	modify(
		fn: (current: OpenAICodexOAuthCredentials | undefined) => Promise<OpenAICodexOAuthCredentials | undefined>,
		options?: AuthStorageOperationOptions,
	): Promise<OpenAICodexOAuthCredentials | undefined> {
		return this.storage.modify(fn, options);
	}
}

export type OpenAICodexOAuthClientOptions = {
	storage?: OpenAICodexAuthStorage;
	refreshSkewMs?: number;
};

export type OpenAICodexGetCredentialsOptions = {
	signal?: AbortSignal | undefined;
};

const customStorageChains = new WeakMap<OpenAICodexAuthStorage, Promise<unknown>>();

function modifyCodexStorage(
	storage: OpenAICodexAuthStorage,
	fn: (current: OpenAICodexOAuthCredentials | undefined) => Promise<OpenAICodexOAuthCredentials | undefined>,
	options?: AuthStorageOperationOptions,
): Promise<OpenAICodexOAuthCredentials | undefined> {
	if (storage.modify) return storage.modify(fn, options);

	const signal = options?.signal;
	const previous = customStorageChains.get(storage) ?? Promise.resolve();
	const queued = (async () => {
		await previous.catch(() => undefined);
		if (signal?.aborted) throw abortError(signal, "Token refresh cancelled");
		const current = await storage.get();
		const updated = await fn(current);
		if (updated === undefined) return current;
		await storage.set(updated);
		return updated;
	})();
	const tail = queued.catch(() => undefined);
	customStorageChains.set(storage, tail);
	void tail.then(() => {
		if (customStorageChains.get(storage) === tail) customStorageChains.delete(storage);
	});
	return raceWithAbortSignal(queued, signal, "Token refresh cancelled");
}

export class OpenAICodexOAuthClient {
	readonly storage: OpenAICodexAuthStorage;
	readonly refreshSkewMs: number;
	private readonly lifetime = new AbortController();
	private readonly pendingRefreshes = new Set<Promise<void>>();

	constructor(options: OpenAICodexOAuthClientOptions = {}) {
		this.storage = options.storage ?? new JsonOpenAICodexAuthStorage();
		this.refreshSkewMs = options.refreshSkewMs ?? REFRESH_SKEW_MS;
	}

	private trackPending(done: Promise<void>): void {
		this.pendingRefreshes.add(done);
		void done.finally(() => {
			this.pendingRefreshes.delete(done);
		});
	}

	async login(options: OpenAICodexLoginOptions): Promise<OpenAICodexOAuthCredentials> {
		const credentials = await loginOpenAICodex(options);
		await this.storage.set(credentials);
		return credentials;
	}

	/**
	 * Resolve stored credentials, refreshing once under a single-flight +
	 * cross-process lock when close to expiry.
	 *
	 * `options.signal` (and `dispose()`) cancel only waiting for the lock. Once
	 * the token refresh request starts, the provider may already have rotated the
	 * refresh token, so the refresh and its disk write run to completion under an
	 * independent timeout while the aborted caller rejects promptly.
	 */
	async getCredentials(
		options: OpenAICodexGetCredentialsOptions = {},
	): Promise<OpenAICodexOAuthCredentials | undefined> {
		const callerSignal = options.signal
			? AbortSignal.any([this.lifetime.signal, options.signal])
			: this.lifetime.signal;
		if (callerSignal.aborted) throw abortError(callerSignal, "Token refresh cancelled");

		const needsRefresh = (credentials: OpenAICodexOAuthCredentials) =>
			credentials.expires <= Date.now() + this.refreshSkewMs;

		const credentials = await this.storage.get();
		if (!credentials) return undefined;
		if (!needsRefresh(credentials)) return credentials;

		const lockWait = new AbortController();
		const cancelLockWait = () => lockWait.abort(callerSignal.reason);
		callerSignal.addEventListener("abort", cancelLockWait, { once: true });
		if (callerSignal.aborted) cancelLockWait();

		let finishPending!: () => void;
		const pendingDone = new Promise<void>((resolve) => {
			finishPending = resolve;
		});

		const refreshPromise = modifyCodexStorage(
			this.storage,
			async (current) => {
				callerSignal.removeEventListener("abort", cancelLockWait);
				if (callerSignal.aborted) throw abortError(callerSignal, "Token refresh cancelled");
				if (!current) return undefined;
				if (!needsRefresh(current)) return undefined;

				// Point of no return: the provider may rotate the refresh token, so
				// finish the refresh and persist even if the triggering caller aborts.
				this.trackPending(pendingDone);
				trackPendingOAuthRefresh(pendingDone);
				const { idToken: _, ...refreshed } = await refreshOpenAICodexToken(current.refresh, {
					signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
				});
				return refreshed;
			},
			{ signal: lockWait.signal },
		).finally(() => finishPending());

		// An aborted caller stops awaiting `refreshPromise`; swallow any later background
		// rejection so it cannot crash the process as an unhandled rejection.
		refreshPromise.catch(() => undefined);

		try {
			return await raceWithAbortSignal(refreshPromise, callerSignal, "Token refresh cancelled");
		} finally {
			callerSignal.removeEventListener("abort", cancelLockWait);
		}
	}

	async getApiKey(options: OpenAICodexGetCredentialsOptions = {}): Promise<string | undefined> {
		return (await this.getCredentials(options))?.access;
	}

	async getHeaders(options: OpenAICodexGetCredentialsOptions = {}): Promise<Record<string, string> | undefined> {
		const credentials = await this.getCredentials(options);
		return credentials ? openAICodexHeaders(credentials) : undefined;
	}

	async logout(): Promise<void> {
		await this.storage.clear();
	}

	/**
	 * Prevent this client from starting any new OAuth refreshes while waiting for
	 * already-started refreshes and credential writes to persist.
	 */
	async dispose(): Promise<void> {
		if (!this.lifetime.signal.aborted) {
			this.lifetime.abort(new Error("OpenAI Codex OAuth client disposed"));
		}
		while (this.pendingRefreshes.size > 0) {
			await Promise.all(this.pendingRefreshes);
		}
	}
}

export const OPENAI_CODEX_API_KEY_ENV = "OPENAI_CODEX_API_KEY";

/**
 * Resolve the OpenAI Codex API key: stored OAuth credentials take precedence
 * over the ambient `OPENAI_CODEX_API_KEY` environment variable (refreshing
 * stored credentials when close to expiry; refresh failures propagate rather
 * than silently falling back to the environment).
 *
 * The result can be passed directly as `apiKey` to the runtime options or to
 * `createOpenAICodex`. Returns undefined when no key is available.
 */
export async function getOpenAICodexApiKey(
	options: OpenAICodexOAuthClientOptions & OpenAICodexGetCredentialsOptions = {},
): Promise<string | undefined> {
	const stored = await new OpenAICodexOAuthClient(options).getApiKey({ signal: options.signal });
	if (stored) return stored;

	return readEnv(OPENAI_CODEX_API_KEY_ENV) || undefined;
}
