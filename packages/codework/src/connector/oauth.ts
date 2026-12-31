/* @effect-diagnostics nodeBuiltinImport:off -- PKCE and state generation use node:crypto. */
/* @effect-diagnostics asyncFunction:off -- OAuth HTTP exchanges wrap Promise-based fetch and aikit OAuth helpers. */
/* @effect-diagnostics globalDate:off -- OAuth token expiry and state TTL compare wall-clock epoch millis. */
/* @effect-diagnostics globalDateInEffect:off -- OAuth token expiry and state TTL compare wall-clock epoch millis. */
/* @effect-diagnostics preferSchemaOverJson:off -- OAuth HTTP requests/responses speak RFC 6749/7591 JSON directly. */
import { createHash, randomBytes } from "node:crypto";
import {
	createGitHubCopilotDeviceFlow,
	fetchGitHubCopilotModels,
	fetchGitHubCopilotUser,
	gitHubCopilotBaseUrl,
	gitHubCopilotEntitlementError,
	gitHubCopilotHeaders,
	normalizeGitHubDomain,
	selectGitHubCopilotModelIds,
	type GitHubCopilotOAuthCredentials,
} from "@codeworksh/aikit/oauth/github/copilot";
import {
	createOpenAICodexAuthorizationFlow,
	createOpenAICodexDeviceAuth,
	exchangeOpenAICodexAuthorizationCode,
	getOpenAICodexAccountEmail,
	getOpenAICodexAccountId,
	openAICodexHeaders,
	parseOpenAICodexAuthorizationInput,
	refreshOpenAICodexToken,
	type OpenAICodexOAuthCredentials,
} from "@codeworksh/aikit/oauth/openai/codex";
import { OAuthCimd } from "@codeworksh/harness/effect";
import { ConnectorAuthError, type ConnectorSpec, type HeaderInjection } from "@codeworksh/schema/connector";
import { Effect } from "effect";
import type { ConnectionRow, StoredOAuthClient, StoredOAuthSecret } from "./db.ts";

const PENDING_TTL_MS = 10 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_CHARS = 512;
const CODEX_DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
const CODEX_DEVICE_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";
const GITHUB_COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";

const redactOAuthErrorDetail = (value: string, secrets: ReadonlyArray<string | undefined> = []): string => {
	let redacted = value;
	for (const secret of secrets
		.filter((s): s is string => typeof s === "string" && s.length > 0)
		.toSorted((a, b) => b.length - a.length)) {
		redacted = redacted.replaceAll(secret, "[REDACTED]");
	}
	redacted = redacted
		.replace(
			/((?:"?(?:access_token|refresh_token|id_token|client_secret|code_verifier)"?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^&\s,}]+)/gi,
			'$1"[REDACTED]"',
		)
		.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
		.trim();
	return redacted.length > MAX_ERROR_BODY_CHARS ? `${redacted.slice(0, MAX_ERROR_BODY_CHARS)}...` : redacted;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const randomState = () => randomBytes(24).toString("base64url");

const generatePkce = () => {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
};

interface DiscoveredOAuth {
	readonly issuer?: string | undefined;
	readonly authorizeEndpoint: string;
	readonly tokenEndpoint: string;
	readonly registrationEndpoint?: string | undefined;
	readonly resource?: string | undefined;
	readonly scopesSupported?: ReadonlyArray<string> | undefined;
	readonly clientIdMetadataDocumentSupported?: boolean | undefined;
	readonly tokenEndpointAuthMethodsSupported?: ReadonlyArray<string> | undefined;
	readonly authorizationResponseIssParameterSupported?: boolean | undefined;
}

const fetchJson = async (
	fetcher: typeof globalThis.fetch,
	url: string,
): Promise<Record<string, unknown> | undefined> => {
	try {
		const res = await fetcher(url, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!res.ok) return undefined;
		const parsed: unknown = await res.json();
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

/**
 * RFC 9728 (Protected Resource Metadata) -> RFC 8414 (Authorization Server Metadata) / OIDC discovery.
 */
const discoverOAuthMetadata = async (
	resourceUrl: string,
	fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<DiscoveredOAuth> => {
	const parsed = new URL(resourceUrl);
	const origin = parsed.origin;
	const pathname = parsed.pathname.replace(/\/+$/, "");

	// 1. Try RFC 9728 protected resource metadata (path-scoped then root)
	const prmCandidates = [
		...(pathname.length > 0 ? [`${origin}/.well-known/oauth-protected-resource${pathname}`] : []),
		`${origin}/.well-known/oauth-protected-resource`,
	];

	let authServerOrigin = origin;
	let resource: string | undefined = resourceUrl;
	let scopesSupported: ReadonlyArray<string> | undefined;

	for (const candidate of prmCandidates) {
		const prm = await fetchJson(fetcher, candidate);
		if (!prm) continue;
		if (typeof prm["resource"] === "string") resource = prm["resource"];
		if (Array.isArray(prm["scopes_supported"])) {
			scopesSupported = prm["scopes_supported"].filter((s): s is string => typeof s === "string");
		}
		if (Array.isArray(prm["authorization_servers"]) && typeof prm["authorization_servers"][0] === "string") {
			authServerOrigin = prm["authorization_servers"][0].replace(/\/+$/, "");
		}
		break;
	}

	// 2. Try RFC 8414 / OIDC authorization server metadata
	const asUrl = new URL(authServerOrigin);
	const asPath = asUrl.pathname.replace(/\/+$/, "");
	const asmCandidates =
		asPath.length > 0
			? [
					`${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
					`${asUrl.origin}/.well-known/openid-configuration${asPath}`,
					`${authServerOrigin}/.well-known/openid-configuration`,
				]
			: [
					`${asUrl.origin}/.well-known/oauth-authorization-server`,
					`${asUrl.origin}/.well-known/openid-configuration`,
				];

	for (const candidate of asmCandidates) {
		const meta = await fetchJson(fetcher, candidate);
		if (!meta) continue;
		const authorizeEndpoint = meta["authorization_endpoint"];
		const tokenEndpoint = meta["token_endpoint"];
		if (typeof authorizeEndpoint === "string" && typeof tokenEndpoint === "string") {
			return {
				issuer: typeof meta["issuer"] === "string" ? meta["issuer"] : undefined,
				authorizeEndpoint,
				tokenEndpoint,
				registrationEndpoint:
					typeof meta["registration_endpoint"] === "string" ? meta["registration_endpoint"] : undefined,
				resource,
				scopesSupported:
					scopesSupported ??
					(Array.isArray(meta["scopes_supported"])
						? meta["scopes_supported"].filter((s): s is string => typeof s === "string")
						: undefined),
				clientIdMetadataDocumentSupported: meta["client_id_metadata_document_supported"] === true,
				tokenEndpointAuthMethodsSupported: Array.isArray(meta["token_endpoint_auth_methods_supported"])
					? meta["token_endpoint_auth_methods_supported"].filter((s): s is string => typeof s === "string")
					: undefined,
				authorizationResponseIssParameterSupported: meta["authorization_response_iss_parameter_supported"] === true,
			};
		}
	}

	throw new Error(`Could not discover OAuth metadata for ${resourceUrl}`);
};

const registerDynamicClient = async (
	registrationEndpoint: string,
	redirectUrl: string,
	fetcher: typeof globalThis.fetch,
): Promise<{ readonly clientId: string; readonly clientSecret?: string | undefined }> => {
	const parsedRedirect = new URL(redirectUrl);
	const redirectUris =
		parsedRedirect.hostname === "127.0.0.1"
			? [
					redirectUrl,
					(() => {
						const alt = new URL(parsedRedirect);
						alt.hostname = "localhost";
						return alt.href;
					})(),
				]
			: [redirectUrl];
	const applicationType = redirectUris.some((uri) => {
		if (!URL.canParse(uri)) return false;
		const url = new URL(uri);
		return (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			url.hostname === "localhost" ||
			url.hostname === "127.0.0.1" ||
			url.hostname === "::1" ||
			url.hostname === "[::1]"
		);
	})
		? "native"
		: "web";
	const response = await fetcher(registrationEndpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify({
			client_name: OAuthCimd.CLIENT_NAME,
			client_uri: OAuthCimd.CLIENT_URI,
			logo_uri: OAuthCimd.LOGO_URI,
			redirect_uris: redirectUris,
			application_type: applicationType,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
		signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		const detail = redactOAuthErrorDetail(body || response.statusText);
		throw new Error(`Dynamic client registration failed (${response.status}): ${detail}`);
	}
	const data: unknown = await response.json();
	if (!isRecord(data) || typeof data["client_id"] !== "string" || data["client_id"].length === 0) {
		throw new Error("Dynamic client registration returned no client_id");
	}
	return {
		clientId: data["client_id"],
		clientSecret: typeof data["client_secret"] === "string" ? data["client_secret"] : undefined,
	};
};

interface PendingAuthCode {
	readonly kind: "auth_code";
	readonly workspaceId: string;
	readonly actorId: string;
	readonly connectionId: string;
	readonly connector: ConnectorSpec;
	readonly handler?: string | undefined;
	readonly redirectUrl: string;
	readonly codeVerifier: string;
	readonly client: StoredOAuthClient;
	readonly issuer?: string | undefined;
	readonly issParameterSupported?: boolean | undefined;
	readonly scopes?: ReadonlyArray<string> | undefined;
	readonly expiresAt: number;
}

interface PendingDeviceCode {
	readonly kind: "device_code";
	readonly workspaceId: string;
	readonly actorId: string;
	readonly connectionId: string;
	readonly connector: ConnectorSpec;
	readonly handler: "openai-codex" | "github-copilot";
	readonly deviceCode: string;
	readonly userCode: string;
	readonly verificationUri: string;
	readonly verificationUriComplete?: string | undefined;
	readonly intervalSeconds: number;
	readonly enterpriseUrl?: string | undefined;
	readonly expiresAt: number;
}

export type PendingOAuth = PendingAuthCode | PendingDeviceCode;

export class PendingOAuthStore {
	private readonly entries = new Map<string, PendingOAuth>();

	private prune(now: number): void {
		for (const [key, value] of this.entries) {
			if (value.expiresAt <= now) this.entries.delete(key);
		}
	}

	put(state: string, entry: PendingOAuth): void {
		this.prune(Date.now());
		this.entries.set(state, entry);
	}

	peek(state: string, workspaceId: string, actorId: string): PendingOAuth | undefined {
		this.prune(Date.now());
		const entry = this.entries.get(state);
		if (entry === undefined) return undefined;
		if (entry.workspaceId !== workspaceId || entry.actorId !== actorId) return undefined;
		return entry;
	}

	consume(state: string, workspaceId: string, actorId: string): PendingOAuth | undefined {
		const entry = this.peek(state, workspaceId, actorId);
		if (entry !== undefined) this.entries.delete(state);
		return entry;
	}

	delete(state: string): void {
		this.entries.delete(state);
	}
}

const errorMessage = (cause: unknown): string =>
	cause instanceof Error && cause.message.trim().length > 0 ? cause.message : String(cause);

const parseTokenResponse = (
	data: unknown,
	client: StoredOAuthClient,
	fallbackRefresh?: string,
	fallbackScopes?: ReadonlyArray<string>,
): StoredOAuthSecret => {
	if (!isRecord(data) || typeof data["access_token"] !== "string" || data["access_token"].length === 0) {
		throw new Error("OAuth token endpoint returned no access_token");
	}
	const expiresIn =
		typeof data["expires_in"] === "number" && Number.isFinite(data["expires_in"]) ? data["expires_in"] : undefined;
	const refreshToken =
		typeof data["refresh_token"] === "string" && data["refresh_token"].length > 0
			? data["refresh_token"]
			: fallbackRefresh;
	const scopeStr = typeof data["scope"] === "string" ? data["scope"] : undefined;
	const scopes = scopeStr
		? scopeStr
				.split(/\s+/)
				.map((s) => s.trim())
				.filter((s) => s.length > 0)
		: fallbackScopes;
	return {
		type: "oauth",
		accessToken: data["access_token"],
		...(refreshToken !== undefined ? { refreshToken } : {}),
		...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
		...(typeof data["token_type"] === "string" ? { tokenType: data["token_type"] } : {}),
		...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
		client,
	};
};

export const startAuthCodeFlow = (input: {
	readonly store: PendingOAuthStore;
	readonly connector: ConnectorSpec;
	readonly connection: ConnectionRow;
	readonly redirectUrl: string;
	readonly scopes?: ReadonlyArray<string> | undefined;
	readonly workspaceId: string;
	readonly actorId: string;
	readonly fetch?: typeof globalThis.fetch | undefined;
}) =>
	Effect.tryPromise({
		try: async () => {
			const spec = input.connector.auth.oauth;
			if (spec === undefined) {
				throw new Error(`Connector "${input.connector.id}" does not support OAuth`);
			}
			const now = Date.now();
			const expiresAt = now + PENDING_TTL_MS;

			// Built-in OpenAI Codex browser PKCE flow
			if (spec.handler === "openai-codex") {
				const flow = await createOpenAICodexAuthorizationFlow({
					redirectUri: input.redirectUrl,
					...(input.scopes && input.scopes.length > 0 ? { scope: input.scopes.join(" ") } : {}),
				});
				input.store.put(flow.state, {
					kind: "auth_code",
					workspaceId: input.workspaceId,
					actorId: input.actorId,
					connectionId: input.connection.id,
					connector: input.connector,
					handler: "openai-codex",
					redirectUrl: flow.redirectUri,
					codeVerifier: flow.verifier,
					client: { clientId: "openai-codex" },
					scopes: input.scopes,
					expiresAt,
				});
				return {
					state: flow.state,
					authorizeUrl: flow.url,
					redirectUrl: flow.redirectUri,
					expiresAt,
				};
			}

			if (spec.handler === "github-copilot") {
				throw new Error("GitHub Copilot uses device-code OAuth; start a device flow instead");
			}

			// Standard OAuth 2.1 + PKCE (+ optional discovery, CIMD, & DCR)
			const fetcher = input.fetch ?? globalThis.fetch;
			let authorizeEndpoint = spec.authorizeUrl;
			let tokenEndpoint = spec.tokenUrl;
			let registrationEndpoint: string | undefined;
			let resource: string | undefined = input.connector.capabilities.mcp?.url;
			let discovered: DiscoveredOAuth | undefined;
			const discoveryTarget =
				input.connector.capabilities.mcp?.url ??
				input.connector.capabilities.integration?.baseUrl ??
				input.connector.capabilities.provider?.baseUrl;

			if (spec.discovery === "auto" || !authorizeEndpoint || !tokenEndpoint) {
				if (!discoveryTarget) {
					throw new Error(`Connector "${input.connector.id}" has no OAuth endpoints or discovery URL`);
				}
				discovered = await discoverOAuthMetadata(discoveryTarget, fetcher);
				authorizeEndpoint = authorizeEndpoint ?? discovered.authorizeEndpoint;
				tokenEndpoint = tokenEndpoint ?? discovered.tokenEndpoint;
				registrationEndpoint = discovered.registrationEndpoint;
				resource = discovered.resource ?? resource;
			}

			let clientId = spec.clientId;
			let clientSecret: string | undefined;
			let effectiveRedirectUrl = input.redirectUrl;

			if (!clientId) {
				const cimdResource = discoveryTarget ?? resource;
				const cimd =
					cimdResource !== undefined &&
					OAuthCimd.offersClientMetadataDocument({ clientId: spec.clientId, redirectUrl: input.redirectUrl })
						? OAuthCimd.selectClientMetadataDocument({
								resourceUrl: cimdResource,
								redirectUrl: input.redirectUrl,
								metadata: {
									client_id_metadata_document_supported: discovered?.clientIdMetadataDocumentSupported,
									token_endpoint_auth_methods_supported: discovered?.tokenEndpointAuthMethodsSupported,
									authorization_response_iss_parameter_supported:
										discovered?.authorizationResponseIssParameterSupported,
								},
							})
						: undefined;

				if (cimd !== undefined) {
					clientId = cimd.clientId;
					effectiveRedirectUrl = cimd.redirectUrl;
				} else {
					if (!registrationEndpoint) {
						throw new Error(
							`OAuth server for "${input.connector.id}" does not advertise dynamic client registration`,
						);
					}
					const registered = await registerDynamicClient(registrationEndpoint, effectiveRedirectUrl, fetcher);
					clientId = registered.clientId;
					clientSecret = registered.clientSecret;
				}
			}

			const { verifier, challenge } = generatePkce();
			const state = randomState();
			const scopes = input.scopes ?? input.connection.config.scopes ?? spec.scopes;

			const url = new URL(authorizeEndpoint);
			url.searchParams.set("response_type", "code");
			url.searchParams.set("client_id", clientId);
			url.searchParams.set("redirect_uri", effectiveRedirectUrl);
			url.searchParams.set("state", state);
			if (spec.pkce !== false) {
				url.searchParams.set("code_challenge", challenge);
				url.searchParams.set("code_challenge_method", "S256");
			}
			if (scopes && scopes.length > 0) {
				url.searchParams.set("scope", scopes.join(" "));
			}
			if (resource) {
				url.searchParams.set("resource", resource);
			}

			const client: StoredOAuthClient = {
				clientId,
				...(clientSecret !== undefined ? { clientSecret } : {}),
				authorizeEndpoint,
				tokenEndpoint,
				...(resource !== undefined ? { resource } : {}),
			};

			input.store.put(state, {
				kind: "auth_code",
				workspaceId: input.workspaceId,
				actorId: input.actorId,
				connectionId: input.connection.id,
				connector: input.connector,
				redirectUrl: effectiveRedirectUrl,
				codeVerifier: verifier,
				client,
				...(discovered?.issuer !== undefined ? { issuer: discovered.issuer } : {}),
				...(discovered?.authorizationResponseIssParameterSupported !== undefined
					? { issParameterSupported: discovered.authorizationResponseIssParameterSupported }
					: {}),
				scopes,
				expiresAt,
			});

			return {
				state,
				authorizeUrl: url.toString(),
				redirectUrl: effectiveRedirectUrl,
				expiresAt,
			};
		},
		catch: (cause) => new ConnectorAuthError({ message: errorMessage(cause) }),
	});

export const finishAuthCodeFlow = (input: {
	readonly store: PendingOAuthStore;
	readonly state: string;
	readonly codeOrUrl: string;
	readonly workspaceId: string;
	readonly actorId: string;
	readonly fetch?: typeof globalThis.fetch | undefined;
}) =>
	Effect.tryPromise({
		try: async (): Promise<{ readonly connectionId: string; readonly secret: StoredOAuthSecret }> => {
			const pending = input.store.peek(input.state, input.workspaceId, input.actorId);
			if (pending === undefined || pending.kind !== "auth_code") {
				throw new Error("Invalid, expired, or unauthorized OAuth state");
			}

			if (pending.handler === "openai-codex") {
				const parsedInput = parseOpenAICodexAuthorizationInput(input.codeOrUrl);
				const code = parsedInput.code ?? input.codeOrUrl.trim();
				if (parsedInput.state !== undefined && parsedInput.state !== input.state) {
					throw new Error("OAuth state mismatch");
				}
				if (code.length === 0) {
					throw new Error("Missing authorization code");
				}
				input.store.consume(input.state, input.workspaceId, input.actorId);
				const result = await exchangeOpenAICodexAuthorizationCode(code, pending.codeVerifier, pending.redirectUrl);
				if (result.type !== "success") {
					throw new Error(result.message);
				}
				return {
					connectionId: pending.connectionId,
					secret: {
						type: "oauth",
						accessToken: result.access,
						refreshToken: result.refresh,
						expiresAt: result.expires,
						...codexAccount(result),
					},
				};
			}

			const trimmed = input.codeOrUrl.trim();
			let code: string;
			let exchangeRedirectUrl = pending.redirectUrl;

			if (URL.canParse(trimmed)) {
				const callbackUrl = new URL(trimmed);
				const matchedRedirect = OAuthCimd.matchCallbackRedirect(callbackUrl, new URL(pending.redirectUrl));
				if (matchedRedirect === undefined) {
					throw new Error("The redirect URL does not match this sign-in's redirect URI");
				}
				const callbackError = callbackUrl.searchParams.get("error");
				if (callbackError !== null) {
					throw new Error(callbackUrl.searchParams.get("error_description") ?? callbackError);
				}
				if (callbackUrl.searchParams.get("state") !== input.state) {
					throw new Error("OAuth state mismatch");
				}
				const iss = callbackUrl.searchParams.get("iss") ?? undefined;
				if (pending.issParameterSupported === true) {
					if (iss === undefined) {
						throw new Error("OAuth authorization response is missing required issuer (iss) parameter");
					}
					if (pending.issuer === undefined || iss !== pending.issuer) {
						throw new Error(`OAuth issuer mismatch: expected ${pending.issuer ?? "(unknown)"}, got ${iss}`);
					}
				} else if (iss !== undefined) {
					if (pending.issuer === undefined) {
						throw new Error(
							`The authorization response names issuer ${iss}, but no authorization server metadata was discovered to check it against`,
						);
					}
					if (iss !== pending.issuer) {
						throw new Error(`OAuth issuer mismatch: expected ${pending.issuer}, got ${iss}`);
					}
				}
				const parsedCode = callbackUrl.searchParams.get("code");
				if (parsedCode === null || parsedCode.length === 0) {
					throw new Error("Missing authorization code");
				}
				code = parsedCode;
				exchangeRedirectUrl = matchedRedirect;
			} else {
				if (pending.issParameterSupported === true) {
					throw new Error("Expected the full redirect URL from the browser's address bar");
				}
				const parsedInput = parseOpenAICodexAuthorizationInput(trimmed);
				code = parsedInput.code ?? trimmed;
				if (parsedInput.state !== undefined && parsedInput.state !== input.state) {
					throw new Error("OAuth state mismatch");
				}
				if (code.length === 0) {
					throw new Error("Missing authorization code");
				}
			}

			const tokenEndpoint = pending.client.tokenEndpoint;
			if (!tokenEndpoint) {
				throw new Error("Missing OAuth token endpoint");
			}

			const consumed = input.store.consume(input.state, input.workspaceId, input.actorId);
			if (consumed === undefined || consumed.kind !== "auth_code") {
				throw new Error("Invalid, expired, or unauthorized OAuth state");
			}

			const body = new URLSearchParams({
				grant_type: "authorization_code",
				client_id: pending.client.clientId,
				code,
				redirect_uri: exchangeRedirectUrl,
				code_verifier: pending.codeVerifier,
			});
			if (pending.client.clientSecret) {
				body.set("client_secret", pending.client.clientSecret);
			}
			if (pending.client.resource) {
				body.set("resource", pending.client.resource);
			}

			const fetcher = input.fetch ?? globalThis.fetch;
			const response = await fetcher(tokenEndpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
				body,
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			if (!response.ok) {
				const text = await response.text().catch(() => "");
				const detail = redactOAuthErrorDetail(text || response.statusText, [
					code,
					pending.codeVerifier,
					pending.client.clientSecret,
				]);
				throw new Error(`OAuth token exchange failed (${response.status}): ${detail}`);
			}
			const data: unknown = await response.json();
			return {
				connectionId: pending.connectionId,
				secret: parseTokenResponse(data, pending.client, undefined, pending.scopes),
			};
		},
		catch: (cause) => new ConnectorAuthError({ message: errorMessage(cause) }),
	});

export const startDeviceCodeFlow = (input: {
	readonly store: PendingOAuthStore;
	readonly connector: ConnectorSpec;
	readonly connection: ConnectionRow;
	readonly enterpriseUrl?: string | undefined;
	readonly workspaceId: string;
	readonly actorId: string;
	readonly fetch?: typeof globalThis.fetch | undefined;
}) =>
	Effect.tryPromise({
		try: async () => {
			const spec = input.connector.auth.oauth;
			if (spec === undefined || !spec.grants.includes("device_code")) {
				throw new Error(`Connector "${input.connector.id}" does not support device-code OAuth`);
			}
			const state = randomState();
			const now = Date.now();

			if (spec.handler === "github-copilot") {
				const rawEnterpriseUrl = (input.enterpriseUrl ?? input.connection.config.fields?.["enterpriseUrl"])?.trim();
				const enterpriseUrl = rawEnterpriseUrl && rawEnterpriseUrl.length > 0 ? rawEnterpriseUrl : undefined;
				const domain = normalizeGitHubDomain(enterpriseUrl);
				if (enterpriseUrl !== undefined && domain === undefined) {
					throw new Error("Invalid GitHub Enterprise URL/domain");
				}
				const flow = await createGitHubCopilotDeviceFlow({
					...(domain !== undefined ? { domain } : {}),
					...(input.fetch !== undefined ? { fetch: input.fetch } : {}),
				});
				const expiresAt = now + (flow.expiresInSeconds ?? 900) * 1000;
				input.store.put(state, {
					kind: "device_code",
					workspaceId: input.workspaceId,
					actorId: input.actorId,
					connectionId: input.connection.id,
					connector: input.connector,
					handler: "github-copilot",
					deviceCode: flow.deviceCode,
					userCode: flow.userCode,
					verificationUri: flow.verificationUri,
					...(flow.verificationUriComplete !== undefined
						? { verificationUriComplete: flow.verificationUriComplete }
						: {}),
					intervalSeconds: flow.intervalSeconds,
					...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
					expiresAt,
				});
				return {
					state,
					verificationUri: flow.verificationUri,
					...(flow.verificationUriComplete !== undefined
						? { verificationUriComplete: flow.verificationUriComplete }
						: {}),
					userCode: flow.userCode,
					intervalSeconds: flow.intervalSeconds,
					expiresAt,
				};
			}

			if (spec.handler === "openai-codex") {
				const device = await createOpenAICodexDeviceAuth();
				const expiresAt = now + 15 * 60 * 1000;
				input.store.put(state, {
					kind: "device_code",
					workspaceId: input.workspaceId,
					actorId: input.actorId,
					connectionId: input.connection.id,
					connector: input.connector,
					handler: "openai-codex",
					deviceCode: device.deviceAuthId,
					userCode: device.userCode,
					verificationUri: device.verificationUri,
					...(device.verificationUriComplete !== undefined
						? { verificationUriComplete: device.verificationUriComplete }
						: {}),
					intervalSeconds: device.intervalSeconds,
					expiresAt,
				});
				return {
					state,
					verificationUri: device.verificationUri,
					...(device.verificationUriComplete !== undefined
						? { verificationUriComplete: device.verificationUriComplete }
						: {}),
					userCode: device.userCode,
					intervalSeconds: device.intervalSeconds,
					expiresAt,
				};
			}

			throw new Error(`Unsupported device-code handler for "${input.connector.id}"`);
		},
		catch: (cause) => new ConnectorAuthError({ message: errorMessage(cause) }),
	});

/**
 * Performs one non-blocking poll step for an active device-code login so RPC/UI callers never hang.
 */
export const pollDeviceCodeStep = (input: {
	readonly store: PendingOAuthStore;
	readonly state: string;
	readonly workspaceId: string;
	readonly actorId: string;
	readonly fetch?: typeof globalThis.fetch | undefined;
}) =>
	Effect.tryPromise({
		try: async (): Promise<
			| { readonly status: "pending"; readonly intervalSeconds?: number | undefined }
			| { readonly status: "complete"; readonly connectionId: string; readonly secret: StoredOAuthSecret }
		> => {
			const pending = input.store.peek(input.state, input.workspaceId, input.actorId);
			if (pending === undefined || pending.kind !== "device_code") {
				throw new Error("Invalid, expired, or unauthorized device-code state");
			}
			const fetcher = input.fetch ?? globalThis.fetch;

			if (pending.handler === "github-copilot") {
				const domain = normalizeGitHubDomain(pending.enterpriseUrl) ?? "github.com";
				const response = await fetcher(`https://${domain}/login/oauth/access_token`, {
					method: "POST",
					headers: { Accept: "application/json", "Content-Type": "application/json" },
					body: JSON.stringify({
						client_id: GITHUB_COPILOT_CLIENT_ID,
						device_code: pending.deviceCode,
						grant_type: "urn:ietf:params:oauth:grant-type:device_code",
					}),
					signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
				});
				if (!response.ok) {
					throw new Error(`GitHub device token poll failed (${response.status})`);
				}
				const data: unknown = await response.json();
				if (!isRecord(data)) throw new Error("Invalid GitHub device token response");
				if (typeof data["access_token"] === "string" && data["access_token"].length > 0) {
					input.store.delete(input.state);
					const accessToken = data["access_token"];
					const user = await fetchGitHubCopilotUser(accessToken, {
						domain,
						fetch: fetcher,
					});
					const entitlementIssue = user
						? gitHubCopilotEntitlementError({
								chat_enabled: user.chatEnabled,
								can_signup_for_limited: user.canSignupForLimited,
							})
						: undefined;
					if (entitlementIssue) throw new Error(entitlementIssue);
					const baseURL =
						user?.apiEndpoint ??
						(pending.enterpriseUrl ? gitHubCopilotBaseUrl({ enterpriseUrl: pending.enterpriseUrl }) : undefined);
					const remoteModels = await fetchGitHubCopilotModels(accessToken, {
						domain,
						...(baseURL !== undefined ? { baseURL } : {}),
						fetch: fetcher,
					}).catch(() => undefined);
					const availableModelIds =
						remoteModels === undefined
							? undefined
							: selectGitHubCopilotModelIds(remoteModels, {
									apiEndpoint: baseURL ?? gitHubCopilotBaseUrl({ enterpriseUrl: pending.enterpriseUrl }),
								}).availableModelIds;
					return {
						status: "complete",
						connectionId: pending.connectionId,
						secret: {
							type: "oauth",
							accessToken,
							refreshToken: accessToken,
							...(user?.apiEndpoint !== undefined ? { apiEndpoint: user.apiEndpoint } : {}),
							...(pending.enterpriseUrl !== undefined ? { enterpriseUrl: pending.enterpriseUrl } : {}),
							...(availableModelIds !== undefined ? { availableModelIds } : {}),
							accountLabel: pending.enterpriseUrl ?? "github.com",
						},
					};
				}
				const err = typeof data["error"] === "string" ? data["error"] : undefined;
				if (err === "authorization_pending") {
					return { status: "pending", intervalSeconds: pending.intervalSeconds };
				}
				if (err === "slow_down") {
					const nextInterval =
						typeof data["interval"] === "number" && data["interval"] > 0
							? data["interval"]
							: pending.intervalSeconds + 5;
					return { status: "pending", intervalSeconds: nextInterval };
				}
				input.store.delete(input.state);
				const desc = typeof data["error_description"] === "string" ? `: ${data["error_description"]}` : "";
				throw new Error(`GitHub device authorization failed: ${err ?? "unknown"}${desc}`);
			}

			// OpenAI Codex device poll
			const response = await fetcher(CODEX_DEVICE_TOKEN_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ device_auth_id: pending.deviceCode, user_code: pending.userCode }),
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			if (response.status === 403 || response.status === 404) {
				return { status: "pending", intervalSeconds: pending.intervalSeconds };
			}
			if (response.ok) {
				const data: unknown = await response.json();
				if (
					!isRecord(data) ||
					typeof data["authorization_code"] !== "string" ||
					typeof data["code_verifier"] !== "string"
				) {
					throw new Error("Invalid OpenAI Codex device token response");
				}
				input.store.delete(input.state);
				const exchanged = await exchangeOpenAICodexAuthorizationCode(
					data["authorization_code"],
					data["code_verifier"],
					CODEX_DEVICE_REDIRECT_URI,
				);
				if (exchanged.type !== "success") throw new Error(exchanged.message);
				return {
					status: "complete",
					connectionId: pending.connectionId,
					secret: {
						type: "oauth",
						accessToken: exchanged.access,
						refreshToken: exchanged.refresh,
						expiresAt: exchanged.expires,
						...codexAccount(exchanged),
					},
				};
			}
			const text = await response.text().catch(() => "");
			let errorCode: unknown;
			try {
				const parsed: unknown = JSON.parse(text);
				const err = isRecord(parsed) ? parsed["error"] : undefined;
				errorCode = isRecord(err) ? err["code"] : err;
			} catch {
				// Not JSON.
			}
			if (errorCode === "deviceauth_authorization_pending") {
				return { status: "pending", intervalSeconds: pending.intervalSeconds };
			}
			if (errorCode === "slow_down") {
				return { status: "pending", intervalSeconds: pending.intervalSeconds + 5 };
			}
			input.store.delete(input.state);
			throw new Error(`OpenAI Codex device authorization failed (${response.status})`);
		},
		catch: (cause) => new ConnectorAuthError({ message: errorMessage(cause) }),
	});

// Labelled by the id_token's email, as Codex does. A refresh may send no id_token, so it keeps the
// label it had; without an email the account id stands in.
const codexAccount = (
	token: { readonly access: string; readonly idToken?: string | undefined },
	current?: StoredOAuthSecret,
) => {
	const accountId = getOpenAICodexAccountId(token.access) ?? current?.accountId;
	const label =
		(token.idToken !== undefined ? getOpenAICodexAccountEmail(token.idToken) : current?.accountLabel) ?? accountId;
	return {
		...(accountId !== undefined ? { accountId } : {}),
		...(label !== undefined ? { accountLabel: label } : {}),
	};
};

/**
 * Network refresh step (called under the broker's double-checked lock).
 */
export const refreshOAuthSecret = async (
	connector: ConnectorSpec,
	current: StoredOAuthSecret,
	fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<StoredOAuthSecret> => {
	const handler = connector.auth.oauth?.handler;

	if (handler === "github-copilot") {
		// GitHub OAuth tokens do not expire.
		return current;
	}

	if (!current.refreshToken) {
		throw new Error(`OAuth token for "${connector.id}" expired and has no refresh token`);
	}

	if (handler === "openai-codex") {
		const refreshed = await refreshOpenAICodexToken(current.refreshToken, {
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		return {
			...current,
			accessToken: refreshed.access,
			refreshToken: refreshed.refresh,
			expiresAt: refreshed.expires,
			...codexAccount(refreshed, current),
		};
	}

	const tokenEndpoint = current.client?.tokenEndpoint ?? connector.auth.oauth?.tokenUrl;
	const clientId = current.client?.clientId ?? connector.auth.oauth?.clientId;
	if (!tokenEndpoint || !clientId) {
		throw new Error(`Missing OAuth token endpoint or client_id for "${connector.id}" refresh`);
	}

	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: clientId,
		refresh_token: current.refreshToken,
	});
	if (current.client?.clientSecret) {
		body.set("client_secret", current.client.clientSecret);
	}
	if (current.client?.resource) {
		body.set("resource", current.client.resource);
	}

	const response = await fetcher(tokenEndpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body,
		signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
	});
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		const detail = redactOAuthErrorDetail(text || response.statusText, [
			current.refreshToken,
			current.client?.clientSecret,
		]);
		throw new Error(`OAuth refresh failed (${response.status}): ${detail}`);
	}
	const data: unknown = await response.json();
	const refreshed = parseTokenResponse(
		data,
		current.client ?? { clientId, tokenEndpoint },
		current.refreshToken,
		current.scopes,
	);
	return {
		...current,
		...refreshed,
	};
};

/**
 * Pure request-auth derivation (`toAuth` in Pi's model): maps a valid stored OAuth secret to
 * `{ token, headers?, baseUrl? }` without performing any network calls.
 */
export const deriveOAuthRequestAuth = (
	connector: ConnectorSpec,
	secret: StoredOAuthSecret,
): {
	readonly token: string;
	readonly headers?: Readonly<Record<string, string>> | undefined;
	readonly baseUrl?: string | undefined;
} => {
	const handler = connector.auth.oauth?.handler;
	if (handler === "github-copilot") {
		const creds: GitHubCopilotOAuthCredentials = {
			access: secret.accessToken,
			refresh: secret.refreshToken ?? secret.accessToken,
			expires: 0,
			...(secret.enterpriseUrl !== undefined ? { enterpriseUrl: secret.enterpriseUrl } : {}),
			...(secret.apiEndpoint !== undefined ? { apiEndpoint: secret.apiEndpoint } : {}),
			...(secret.availableModelIds !== undefined ? { availableModelIds: [...secret.availableModelIds] } : {}),
		};
		return {
			token: secret.accessToken,
			headers: gitHubCopilotHeaders(creds),
			baseUrl:
				secret.apiEndpoint ??
				(secret.enterpriseUrl ? gitHubCopilotBaseUrl({ enterpriseUrl: secret.enterpriseUrl }) : undefined),
		};
	}

	if (handler === "openai-codex") {
		const creds: OpenAICodexOAuthCredentials = {
			access: secret.accessToken,
			refresh: secret.refreshToken ?? "",
			expires: secret.expiresAt ?? 0,
			accountId: secret.accountId ?? getOpenAICodexAccountId(secret.accessToken) ?? "",
		};
		return {
			token: secret.accessToken,
			headers: creds.accountId ? openAICodexHeaders(creds) : undefined,
		};
	}

	return {
		token: secret.accessToken,
		headers: { Authorization: `Bearer ${secret.accessToken}` },
	};
};

export const applyHeaderInjection = (
	inject: HeaderInjection | undefined,
	token: string,
): Readonly<Record<string, string>> | undefined => {
	if (inject === undefined) return undefined;
	return { [inject.name]: `${inject.prefix ?? ""}${token}` };
};
