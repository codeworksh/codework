/**
 * GitHub Copilot OAuth.
 *
 * The device flow yields a plain GitHub OAuth token (`ghu_`/`gho_`), which the
 * Copilot API accepts directly as a Bearer credential — no session-token
 * exchange and no refresh path. `getGitHubCopilotApiKey` resolves a token from
 * `COPILOT_GITHUB_TOKEN` or the codework auth.json store, and nothing else;
 * `GitHubCopilotOAuthClient#login` performs the device flow.
 */

import {
	GITHUB_COPILOT_API_VERSION,
	GITHUB_COPILOT_STATIC_HEADERS,
} from "../../providers/github-copilot/copilot-headers.ts";
import { pollDeviceCode } from "../devcode.ts";
import {
	type AuthStorageOperationOptions,
	JsonAuthStorage,
	isObject,
	parseTrustedHttpUrl,
	readEnv,
} from "../storage.ts";

export const GITHUB_COPILOT_API_KEY_ENV = "COPILOT_GITHUB_TOKEN";

// The official GitHub Copilot OAuth client id — the same one copilot.vim,
// copilot.lua, and pi use, so the consent screen shows "GitHub Copilot".
const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const SCOPE = "read:user";
const DEFAULT_DOMAIN = "github.com";
const DEFAULT_BASE_URL = "https://api.githubcopilot.com";
const USER_API_VERSION = "2025-04-01";
const DEFAULT_PROVIDER_ID = "github-copilot";
export const GITHUB_COPILOT_PROVIDER_ID = DEFAULT_PROVIDER_ID;
const DEFAULT_MODELS_RETRY = { maxRetries: 2, maxElapsedMs: 5000 };

export type GitHubCopilotOAuthCredentials = {
	/** GitHub OAuth token (`ghu_`/`gho_`), used directly as the Copilot Bearer credential. */
	access: string;
	/** Same token; kept for shape parity with other OAuth credentials. */
	refresh: string;
	/** Always 0 — GitHub OAuth tokens do not expire; re-login only on persistent 401. */
	expires: number;
	enterpriseUrl?: string;
	/** `endpoints.api` from `/copilot_internal/user` — the plan-specific Copilot API host. */
	apiEndpoint?: string;
	/** Model ids visible to the account at login time, from `GET {base}/models`. */
	availableModelIds?: string[];
};

export type GitHubCopilotDeviceFlow = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete?: string | undefined;
	intervalSeconds: number;
	expiresInSeconds?: number;
};

export type GitHubCopilotUser = {
	chatEnabled?: boolean;
	canSignupForLimited?: boolean;
	apiEndpoint?: string;
};

export type GitHubCopilotRemoteModel = {
	id: string;
	supportedEndpoints: string[];
	policyState?: string;
	pickerEnabled: boolean;
	toolCalls: boolean;
};

export type GitHubCopilotLoginOptions = {
	enterpriseUrl?: string | undefined;
	/** Enable `policy.state === "unconfigured"` catalog models after login. Off by default — it writes account policy. */
	enableModels?: boolean | undefined;
	signal?: AbortSignal | undefined;
	fetch?: typeof globalThis.fetch | undefined;
	onAuth: (info: {
		url: string;
		userCode: string;
		verificationUriComplete?: string | undefined;
		instructions?: string | undefined;
	}) => void;
	onProgress?: ((message: string) => void) | undefined;
};

export interface GitHubCopilotAuthStorage {
	get(): Promise<GitHubCopilotOAuthCredentials | undefined>;
	set(credentials: GitHubCopilotOAuthCredentials): Promise<void>;
	clear(): Promise<void>;
	modify?(
		fn: (current: GitHubCopilotOAuthCredentials | undefined) => Promise<GitHubCopilotOAuthCredentials | undefined>,
		options?: AuthStorageOperationOptions,
	): Promise<GitHubCopilotOAuthCredentials | undefined>;
}

export type JsonGitHubCopilotAuthStorageOptions = {
	path?: string;
	providerId?: string;
};

type FetchLike = typeof globalThis.fetch;

function fetchWith(options: { fetch?: FetchLike | undefined }): FetchLike {
	return options.fetch ?? globalThis.fetch;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("GitHub Copilot login cancelled"));
			return;
		}
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new Error("GitHub Copilot login cancelled"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function normalizeGitHubDomain(input: string | undefined): string | undefined {
	const trimmed = input?.trim();
	if (!trimmed) return undefined;
	try {
		const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
		if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
		const host = url.hostname.toLowerCase();
		return host.length > 0 ? host : undefined;
	} catch {
		return undefined;
	}
}

/** The `api.` host serving `copilot_internal/*` for a given GitHub domain. */
export function gitHubApiDomain(domain: string): string {
	return domain === DEFAULT_DOMAIN ? "api.github.com" : `api.${domain}`;
}

/**
 * Select the catalog model IDs usable by a GitHub Copilot account from its
 * remote `/models` listing: keeps models supporting tool calls that are not
 * policy-disabled, prefers `model_picker_enabled`, and applies the
 * `policyState === "enabled"` fallback on `api.individual.githubcopilot.com`.
 */
export function selectGitHubCopilotModelIds(
	models: readonly GitHubCopilotRemoteModel[],
	options?: { apiEndpoint?: string | undefined },
): { availableModelIds: string[]; unconfiguredModelIds: string[] } {
	const usable = models.filter((model) => model.toolCalls && model.policyState !== "disabled");
	const pickerIds = usable.filter((model) => model.pickerEnabled).map((model) => model.id);
	// Some Individual accounts report picker=false for every model despite
	// enabled policies; only that endpoint gets the policy fallback.
	let host: string | undefined;
	if (options?.apiEndpoint) {
		try {
			host = new URL(options.apiEndpoint).hostname.toLowerCase();
		} catch {
			host = undefined;
		}
	}
	const policyFallback = pickerIds.length === 0 && host === "api.individual.githubcopilot.com";
	const availableModelIds = pickerIds.length
		? pickerIds
		: policyFallback
			? usable.filter((model) => model.policyState === "enabled").map((model) => model.id)
			: [];
	const unconfiguredModelIds = usable.filter((model) => model.policyState === "unconfigured").map((model) => model.id);
	return { availableModelIds, unconfiguredModelIds };
}

/**
 * The catalog models a login can reach, by the `availableModelIds` it recorded at login.
 * A login that recorded none keeps every model.
 */
export function filterGitHubCopilotModels<TModel extends { id: string; api?: { id?: string } }>(
	models: Readonly<Record<string, TModel>>,
	credentials: Pick<GitHubCopilotOAuthCredentials, "availableModelIds"> | undefined,
): Record<string, TModel> {
	const ids = credentials?.availableModelIds;
	if (ids === undefined) return { ...models };
	const available = new Set(ids);
	// A settings entry can alias a model; Copilot is asked for its API id.
	return Object.fromEntries(Object.entries(models).filter(([, model]) => available.has(model.api?.id ?? model.id)));
}

/** The Copilot inference host for a credential or enterprise domain. */
export function gitHubCopilotBaseUrl(options?: {
	enterpriseUrl?: string | undefined;
	apiEndpoint?: string | undefined;
}): string {
	const apiEndpoint = options?.apiEndpoint;
	if (typeof apiEndpoint === "string" && apiEndpoint) return apiEndpoint.replace(/\/+$/, "");
	const domain = normalizeGitHubDomain(options?.enterpriseUrl);
	return domain ? `https://copilot-api.${domain}` : DEFAULT_BASE_URL;
}

/**
 * GitHub reports Copilot access on `/copilot_internal/user`; OAuth itself
 * succeeds for any GitHub account, so this is the only signal that the account
 * can chat.
 */
export function gitHubCopilotEntitlementError(user: {
	chat_enabled?: boolean | undefined;
	can_signup_for_limited?: boolean | undefined;
}): string | undefined {
	if (user.chat_enabled !== false) return undefined;
	if (user.can_signup_for_limited) {
		return "This GitHub account is not signed up for GitHub Copilot. Sign up for Copilot Free at https://github.com/features/copilot/plans and connect again.";
	}
	return "This GitHub account does not have GitHub Copilot access. It needs an active Copilot subscription or a seat assigned by an organization.";
}

export async function createGitHubCopilotDeviceFlow(
	options: { domain?: string | undefined; fetch?: FetchLike | undefined; signal?: AbortSignal | undefined } = {},
): Promise<GitHubCopilotDeviceFlow> {
	const domain = options.domain ?? DEFAULT_DOMAIN;
	const response = await fetchWith(options)(`https://${domain}/login/device/code`, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		body: JSON.stringify({ client_id: CLIENT_ID, scope: SCOPE }),
		signal: options.signal ?? null,
	});
	if (!response.ok) {
		throw new Error(`GitHub device code request failed (${response.status})`);
	}

	const data: unknown = await response.json();
	if (!isObject(data)) throw new Error("Invalid GitHub device code response");
	const { device_code, user_code, verification_uri, interval, expires_in } = data;
	if (
		typeof device_code !== "string" ||
		typeof user_code !== "string" ||
		typeof verification_uri !== "string" ||
		(interval !== undefined && typeof interval !== "number") ||
		(expires_in !== undefined && typeof expires_in !== "number")
	) {
		throw new Error("Invalid GitHub device code response fields");
	}

	// The verification URI is opened in the user's browser; force it to be a URL
	// so `open` cannot be tricked into launching something else.
	const verificationUri = parseTrustedHttpUrl(verification_uri);
	if (!verificationUri) {
		throw new Error("Untrusted verification_uri in GitHub device code response");
	}
	const verificationUriComplete = parseTrustedHttpUrl(data.verification_uri_complete);

	return {
		deviceCode: device_code,
		userCode: user_code,
		verificationUri,
		...(verificationUriComplete !== undefined && { verificationUriComplete }),
		intervalSeconds: typeof interval === "number" && interval > 0 ? interval : 5,
		...(typeof expires_in === "number" && { expiresInSeconds: expires_in }),
	};
}

export async function pollGitHubCopilotDeviceToken(
	flow: GitHubCopilotDeviceFlow,
	options: { domain?: string | undefined; fetch?: FetchLike | undefined; signal?: AbortSignal | undefined } = {},
): Promise<string> {
	const domain = options.domain ?? DEFAULT_DOMAIN;
	const send = fetchWith(options);

	return pollDeviceCode<string>({
		intervalSeconds: flow.intervalSeconds,
		...(flow.expiresInSeconds !== undefined && { expiresInSeconds: flow.expiresInSeconds }),
		waitBeforeFirstPoll: true,
		...(options.signal !== undefined && { signal: options.signal }),
		poll: async () => {
			const response = await send(`https://${domain}/login/oauth/access_token`, {
				method: "POST",
				headers: { Accept: "application/json", "Content-Type": "application/json" },
				body: JSON.stringify({
					client_id: CLIENT_ID,
					device_code: flow.deviceCode,
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				}),
				signal: options.signal ?? null,
			});
			if (!response.ok) {
				return { status: "failed", message: `GitHub device token poll failed (${response.status})` };
			}

			const data: unknown = await response.json();
			if (!isObject(data)) return { status: "failed", message: "Invalid GitHub device token response" };

			if (typeof data.access_token === "string" && data.access_token) {
				return { status: "complete", value: data.access_token };
			}

			const error = typeof data.error === "string" ? data.error : undefined;
			if (error === "authorization_pending") return { status: "pending" };
			if (error === "slow_down") {
				return {
					status: "slow_down",
					...(typeof data.interval === "number" && data.interval > 0 && { intervalSeconds: data.interval }),
				};
			}

			const description = typeof data.error_description === "string" ? `: ${data.error_description}` : "";
			return {
				status: "failed",
				message: `GitHub device authorization failed: ${error ?? "unknown error"}${description}`,
			};
		},
	});
}

function parseTrustedCopilotApiEndpoint(value: unknown, domain: string): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return undefined;
	const host = parsed.hostname.toLowerCase();
	if (!host) return undefined;
	const isPublicCopilot =
		parsed.port === "" && (host === "api.githubcopilot.com" || host.endsWith(".githubcopilot.com"));
	if (domain === DEFAULT_DOMAIN) {
		return isPublicCopilot ? trimmed.replace(/\/+$/, "") : undefined;
	}
	const normalizedDomain = domain.toLowerCase();
	const matchesEnterpriseDomain = host === normalizedDomain || host.endsWith(`.${normalizedDomain}`);
	return matchesEnterpriseDomain || isPublicCopilot ? trimmed.replace(/\/+$/, "") : undefined;
}

/**
 * Look up the account's Copilot entitlement and per-plan API endpoint.
 *
 * A failed or malformed lookup returns `undefined` rather than denying login —
 * only an explicit `chat_enabled: false` answer blocks.
 */
export async function fetchGitHubCopilotUser(
	token: string,
	options: { domain?: string | undefined; fetch?: FetchLike | undefined; signal?: AbortSignal | undefined } = {},
): Promise<GitHubCopilotUser | undefined> {
	const domain = options.domain ?? DEFAULT_DOMAIN;
	try {
		const response = await fetchWith(options)(`https://${gitHubApiDomain(domain)}/copilot_internal/user`, {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent": GITHUB_COPILOT_STATIC_HEADERS["User-Agent"],
				"X-GitHub-Api-Version": USER_API_VERSION,
			},
			signal: options.signal ?? null,
		});
		if (!response.ok) return undefined;
		const data: unknown = await response.json();
		if (!isObject(data)) return undefined;
		const endpoints = isObject(data.endpoints) ? data.endpoints : undefined;
		const apiEndpoint = parseTrustedCopilotApiEndpoint(endpoints?.api, domain);
		return {
			...(typeof data.chat_enabled === "boolean" && { chatEnabled: data.chat_enabled }),
			...(typeof data.can_signup_for_limited === "boolean" && { canSignupForLimited: data.can_signup_for_limited }),
			...(apiEndpoint !== undefined && { apiEndpoint }),
		};
	} catch (error) {
		if (options.signal?.aborted) throw error;
		return undefined;
	}
}

async function fetchWithRateLimitRetry(
	send: FetchLike,
	url: string,
	init: RequestInit,
	options: { signal?: AbortSignal; maxRetries: number; maxElapsedMs: number },
): Promise<Response> {
	const deadline = Date.now() + options.maxElapsedMs;
	for (let retry = 0; ; retry++) {
		const response = await send(url, { ...init, signal: options.signal ?? null });
		if (response.status !== 429 || retry >= options.maxRetries) return response;

		const retryAfter = response.headers.get("retry-after");
		let delayMs = 500 * 2 ** retry;
		if (retryAfter) {
			const seconds = Number.parseFloat(retryAfter);
			delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
			if (!Number.isFinite(delayMs)) return response;
		}
		delayMs = Math.max(0, delayMs);
		if (delayMs >= deadline - Date.now()) return response;
		await response.body?.cancel();
		await sleep(delayMs, options.signal);
	}
}

/**
 * The account-visible Copilot model catalog. `GET {base}/models` is the ground
 * truth for endpoint routing (`supported_endpoints`) and enablement (`policy`,
 * `model_picker_enabled`) — models.dev has no equivalent data.
 */
export async function fetchGitHubCopilotModels(
	token: string,
	options: {
		baseURL?: string | undefined;
		domain?: string | undefined;
		fetch?: FetchLike | undefined;
		signal?: AbortSignal | undefined;
		maxRetries?: number | undefined;
		maxElapsedMs?: number | undefined;
	} = {},
): Promise<GitHubCopilotRemoteModel[]> {
	const baseURL = options.baseURL ?? gitHubCopilotBaseUrl({ enterpriseUrl: options.domain });
	const response = await fetchWithRateLimitRetry(
		fetchWith(options),
		`${baseURL}/models`,
		{
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				...GITHUB_COPILOT_STATIC_HEADERS,
				"X-GitHub-Api-Version": GITHUB_COPILOT_API_VERSION,
			},
		},
		{
			...(options.signal !== undefined && { signal: options.signal }),
			maxRetries: options.maxRetries ?? DEFAULT_MODELS_RETRY.maxRetries,
			maxElapsedMs: options.maxElapsedMs ?? DEFAULT_MODELS_RETRY.maxElapsedMs,
		},
	);
	if (!response.ok) {
		throw new Error(`GitHub Copilot models request failed (${response.status})`);
	}

	const data: unknown = await response.json();
	const list = isObject(data) ? data.data : undefined;
	if (!Array.isArray(list)) throw new Error("Invalid GitHub Copilot models response");

	return list.flatMap((raw) => {
		if (!isObject(raw) || typeof raw.id !== "string") return [];
		const capabilities = isObject(raw.capabilities) ? raw.capabilities : undefined;
		const supports = isObject(capabilities?.supports) ? capabilities.supports : undefined;
		const policy = isObject(raw.policy) ? raw.policy : undefined;
		return [
			{
				id: raw.id,
				supportedEndpoints: Array.isArray(raw.supported_endpoints)
					? raw.supported_endpoints.filter((entry): entry is string => typeof entry === "string")
					: [],
				...(typeof policy?.state === "string" && { policyState: policy.state }),
				pickerEnabled: raw.model_picker_enabled === true,
				toolCalls: supports?.tool_calls !== false,
			},
		];
	});
}

/**
 * Enable models the account has not configured yet (`policy.state ===
 * "unconfigured"`). Best effort per model; a rate limit that outlives the
 * retry budget stops the batch.
 */
export async function enableGitHubCopilotModels(
	token: string,
	modelIds: readonly string[],
	options: {
		baseURL?: string | undefined;
		domain?: string | undefined;
		fetch?: FetchLike | undefined;
		signal?: AbortSignal | undefined;
	} = {},
): Promise<string[]> {
	const baseURL = options.baseURL ?? gitHubCopilotBaseUrl({ enterpriseUrl: options.domain });
	const send = fetchWith(options);
	const enabled: string[] = [];
	for (const modelId of modelIds) {
		try {
			const response = await fetchWithRateLimitRetry(
				send,
				`${baseURL}/models/${modelId}/policy`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${token}`,
						...GITHUB_COPILOT_STATIC_HEADERS,
						"openai-intent": "chat-policy",
						"x-interaction-type": "chat-policy",
					},
					body: JSON.stringify({ state: "enabled" }),
				},
				{ ...(options.signal !== undefined && { signal: options.signal }), maxRetries: 2, maxElapsedMs: 5000 },
			);
			if (response.status === 429) break;
			if (response.ok) enabled.push(modelId);
		} catch (error) {
			if (options.signal?.aborted) throw error;
			break;
		}
	}
	return enabled;
}

function isGitHubCopilotCredentials(value: unknown): value is GitHubCopilotOAuthCredentials {
	if (!isObject(value)) return false;
	if ("accountId" in value) return false;
	return typeof value.access === "string" && typeof value.refresh === "string" && typeof value.expires === "number";
}

export class JsonGitHubCopilotAuthStorage implements GitHubCopilotAuthStorage {
	private readonly storage: JsonAuthStorage<GitHubCopilotOAuthCredentials>;

	constructor(options: JsonGitHubCopilotAuthStorageOptions = {}) {
		this.storage = new JsonAuthStorage({
			providerId: options.providerId ?? DEFAULT_PROVIDER_ID,
			isCredentials: isGitHubCopilotCredentials,
			...(options.path !== undefined && { path: options.path }),
		});
	}

	get path(): string {
		return this.storage.path;
	}

	get providerId(): string {
		return this.storage.providerId;
	}

	get(): Promise<GitHubCopilotOAuthCredentials | undefined> {
		return this.storage.get();
	}

	set(credentials: GitHubCopilotOAuthCredentials): Promise<void> {
		return this.storage.set(credentials);
	}

	clear(): Promise<void> {
		return this.storage.clear();
	}

	modify(
		fn: (current: GitHubCopilotOAuthCredentials | undefined) => Promise<GitHubCopilotOAuthCredentials | undefined>,
		options?: AuthStorageOperationOptions,
	): Promise<GitHubCopilotOAuthCredentials | undefined> {
		return this.storage.modify(fn, options);
	}
}

export type GitHubCopilotOAuthClientOptions = {
	storage?: GitHubCopilotAuthStorage;
};

export class GitHubCopilotOAuthClient {
	readonly storage: GitHubCopilotAuthStorage;

	constructor(options: GitHubCopilotOAuthClientOptions = {}) {
		this.storage = options.storage ?? new JsonGitHubCopilotAuthStorage();
	}

	async login(options: GitHubCopilotLoginOptions): Promise<GitHubCopilotOAuthCredentials> {
		const enterpriseUrl = options.enterpriseUrl?.trim() || undefined;
		const domain = normalizeGitHubDomain(enterpriseUrl) ?? DEFAULT_DOMAIN;
		if (enterpriseUrl && !normalizeGitHubDomain(enterpriseUrl)) {
			throw new Error("Invalid GitHub Enterprise URL/domain");
		}

		const flow = await createGitHubCopilotDeviceFlow({ domain, fetch: options.fetch, signal: options.signal });
		options.onAuth({
			url: flow.verificationUri,
			userCode: flow.userCode,
			...(flow.verificationUriComplete !== undefined && {
				verificationUriComplete: flow.verificationUriComplete,
			}),
			instructions: "Complete the GitHub device authorization to finish GitHub Copilot authentication.",
		});

		const access = await pollGitHubCopilotDeviceToken(flow, {
			domain,
			fetch: options.fetch,
			...(options.signal !== undefined && { signal: options.signal }),
		});

		const user = await fetchGitHubCopilotUser(access, { domain, fetch: options.fetch, signal: options.signal });
		const denied = user
			? gitHubCopilotEntitlementError({
					chat_enabled: user.chatEnabled,
					can_signup_for_limited: user.canSignupForLimited,
				})
			: undefined;
		if (denied) throw new Error(denied);

		const apiEndpoint =
			user?.apiEndpoint ?? gitHubCopilotBaseUrl({ enterpriseUrl: domain === DEFAULT_DOMAIN ? undefined : domain });

		options.onProgress?.("Fetching available Copilot models...");
		let availableModelIds: string[] | undefined;
		let unconfigured: string[] = [];
		try {
			const models = await fetchGitHubCopilotModels(access, {
				baseURL: apiEndpoint,
				fetch: options.fetch,
				...(options.signal !== undefined && { signal: options.signal }),
			});
			const selected = selectGitHubCopilotModelIds(models, { apiEndpoint });
			availableModelIds = selected.availableModelIds;
			unconfigured = selected.unconfiguredModelIds;
		} catch (error) {
			if (options.signal?.aborted) throw error;
			options.onProgress?.("Could not fetch the Copilot model catalog; continuing without it.");
		}

		if (options.enableModels && unconfigured.length > 0) {
			options.onProgress?.("Enabling Copilot models...");
			const enabled = await enableGitHubCopilotModels(access, unconfigured, {
				baseURL: apiEndpoint,
				fetch: options.fetch,
				...(options.signal !== undefined && { signal: options.signal }),
			});
			availableModelIds = [...new Set([...(availableModelIds ?? []), ...enabled])];
		}

		const credentials: GitHubCopilotOAuthCredentials = {
			access,
			refresh: access,
			expires: 0,
			...(domain !== DEFAULT_DOMAIN && { enterpriseUrl: domain }),
			apiEndpoint,
			...(availableModelIds !== undefined && { availableModelIds }),
		};
		await this.storage.set(credentials);
		return credentials;
	}

	/** The stored `ghu_` token, returned as-is — it never expires. */
	async getCredentials(): Promise<GitHubCopilotOAuthCredentials | undefined> {
		return this.storage.get();
	}

	async getApiKey(): Promise<string | undefined> {
		return (await this.getCredentials())?.access;
	}

	async getHeaders(): Promise<Record<string, string> | undefined> {
		const credentials = await this.getCredentials();
		return credentials ? gitHubCopilotHeaders(credentials) : undefined;
	}

	async logout(): Promise<void> {
		await this.storage.clear();
	}
}

export function gitHubCopilotHeaders(credentials: GitHubCopilotOAuthCredentials): Record<string, string> {
	return {
		Authorization: `Bearer ${credentials.access}`,
		...GITHUB_COPILOT_STATIC_HEADERS,
		"X-GitHub-Api-Version": GITHUB_COPILOT_API_VERSION,
	};
}

/**
 * Resolve the GitHub Copilot API credential: an explicit `auth --github-copilot`
 * login from codework auth.json first, then `COPILOT_GITHUB_TOKEN`.
 *
 * Nothing else is consulted, by design. `GITHUB_TOKEN` and `GH_TOKEN` are
 * usually set for git or `gh` and carry no Copilot access — in GitHub Actions
 * `GITHUB_TOKEN` is a workflow token — so reading them turns a working login
 * into an unexplained 401. Credentials another application stored for itself
 * (an editor's Copilot sign-in) are not consulted either: a token codework was
 * never given should not silently become the identity its runs bill and act as.
 *
 * Returns undefined when nothing is available; the device flow only runs via
 * `GitHubCopilotOAuthClient#login`.
 */
export async function getGitHubCopilotApiKey(
	options: GitHubCopilotOAuthClientOptions = {},
): Promise<string | undefined> {
	const stored = await new GitHubCopilotOAuthClient(options).getApiKey();
	if (stored) return stored;

	return readEnv(GITHUB_COPILOT_API_KEY_ENV) || undefined;
}
