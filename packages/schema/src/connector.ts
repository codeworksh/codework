import { Schema } from "effect";
import { uuidv7 } from "uuidv7";
import { optional, withStatics } from "./common.ts";

/**
 * Opaque, unprefixed UUIDv7 connection identifier.
 *
 * Crosses the wire, SQLite foreign keys, and future authorization boundaries without revealing the
 * underlying service or user-chosen slug. Branded so a connection ID cannot be confused with a
 * session, thread, or message ID.
 */
export const ConnectionID = Schema.String.pipe(
	Schema.brand("Connection.ID"),
	withStatics((schema) => ({
		create: () => schema.make(uuidv7()),
		from: (id: string) => schema.make(id),
	})),
);
export type ConnectionID = typeof ConnectionID.Type;

export const CONNECTOR_ID_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const CONNECTION_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const CONNECTION_UID_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[a-z0-9][a-z0-9-]{0,62}$/;

/** Reverse-DNS connector identifier (e.g. `app.linear`, `com.anthropic`, `com.openai.codex`). */
export const ConnectorID = Schema.String.check(Schema.isPattern(CONNECTOR_ID_PATTERN));
export type ConnectorID = typeof ConnectorID.Type;

/** Instance slug within a connector namespace (e.g. `default`, `prems-mcp-account`). */
export const ConnectionSlug = Schema.String.check(Schema.isPattern(CONNECTION_SLUG_PATTERN));
export type ConnectionSlug = typeof ConnectionSlug.Type;

/** Workspace-unique human-readable connection handle: `<reverse-domain>/<slug>`. */
export const ConnectionUid = Schema.String.check(Schema.isPattern(CONNECTION_UID_PATTERN));
export type ConnectionUid = typeof ConnectionUid.Type;

export const formatUid = (connectorId: string, slug: string): string => `${connectorId}/${slug}`;

export const parseUid = (uid: string): { readonly connectorId: string; readonly slug: string } | undefined => {
	if (!CONNECTION_UID_PATTERN.test(uid)) return undefined;
	const slash = uid.indexOf("/");
	return { connectorId: uid.slice(0, slash), slug: uid.slice(slash + 1) };
};

/** Top-level UI and CLI page groups: Providers, MCP Connectors, Integrations. */
export const ConnectorKind = Schema.Literals(["provider", "mcp", "integration"]);
export type ConnectorKind = typeof ConnectorKind.Type;

/** Stored connection auth modes (`env` is auto-detected from host process.env, never stored). */
export const StoredAuthType = Schema.Literals(["oauth", "apikey"]);
export type StoredAuthType = typeof StoredAuthType.Type;

/** All auth modes surfaced to clients, including machine-global auto-detected `env`. */
export const AuthType = Schema.Literals(["oauth", "apikey", "env"]);
export type AuthType = typeof AuthType.Type;

/** Who owns the credential for a connection: workspace-shared (`app`) or per-actor (`user`). */
export const Ownership = Schema.Literals(["shared", "personal"]);
export type Ownership = typeof Ownership.Type;

/** Where a connection's connector specification came from. */
export const ConnectorSource = Schema.Literals(["catalog", "custom"]);
export type ConnectorSource = typeof ConnectorSource.Type;

/** Non-secret health state of a connection's credential for the current actor. */
export const CredentialStatus = Schema.Literals(["active", "not_connected", "expired", "revoked", "error"]);
export type CredentialStatus = typeof CredentialStatus.Type;

export const ConnectorStatus = Schema.Literals(["stable", "beta", "experimental"]);
export type ConnectorStatus = typeof ConnectorStatus.Type;

export const OAuthGrant = Schema.Literals(["authorization_code", "device_code"]);
export type OAuthGrant = typeof OAuthGrant.Type;

export const OAuthHandler = Schema.Literals(["openai-codex", "github-copilot", "openrouter"]);
export type OAuthHandler = typeof OAuthHandler.Type;

export const McpExposure = Schema.Literals(["eager", "deferred"]);
export type McpExposure = typeof McpExposure.Type;

export const HeaderInjection = Schema.Struct({
	in: Schema.Literal("header"),
	name: Schema.String,
	prefix: optional(Schema.String),
});
export type HeaderInjection = typeof HeaderInjection.Type;

/** Non-secret configuration field collected on a connection (e.g. Copilot Enterprise URL, region). */
export const ConfigFieldSpec = Schema.Struct({
	key: Schema.String,
	label: Schema.String,
	placeholder: optional(Schema.String),
	required: optional(Schema.Boolean),
	envFallback: optional(Schema.String),
});
export type ConfigFieldSpec = typeof ConfigFieldSpec.Type;

export const OAuthAuthSpec = Schema.Struct({
	defaultOwnership: optional(Ownership),
	grants: Schema.Array(OAuthGrant),
	pkce: optional(Schema.Boolean),
	isSubscription: optional(Schema.Boolean),
	discovery: optional(Schema.Literals(["auto", "manual"])),
	authorizeUrl: optional(Schema.String),
	tokenUrl: optional(Schema.String),
	deviceAuthUrl: optional(Schema.String),
	clientId: optional(Schema.String),
	scopes: optional(Schema.Array(Schema.String)),
	fields: optional(Schema.Array(ConfigFieldSpec)),
	handler: optional(OAuthHandler),
});
export type OAuthAuthSpec = typeof OAuthAuthSpec.Type;

export const ApiKeyAuthSpec = Schema.Struct({
	defaultOwnership: optional(Ownership),
	inject: HeaderInjection,
	keyUrl: optional(Schema.String),
	placeholder: optional(Schema.String),
	fields: optional(Schema.Array(ConfigFieldSpec)),
});
export type ApiKeyAuthSpec = typeof ApiKeyAuthSpec.Type;

export const EnvAuthSpec = Schema.Struct({
	defaultOwnership: optional(Schema.Literal("shared")),
	vars: Schema.Array(Schema.String),
	inject: optional(HeaderInjection),
});
export type EnvAuthSpec = typeof EnvAuthSpec.Type;

export const ProviderModelCostTier = Schema.Struct({
	inputTokensAbove: Schema.Finite,
	input: Schema.Finite,
	output: Schema.Finite,
	cacheRead: Schema.Finite,
	cacheWrite: Schema.Finite,
});
export type ProviderModelCostTier = typeof ProviderModelCostTier.Type;

export const ProviderModelCost = Schema.Struct({
	input: optional(Schema.Finite),
	output: optional(Schema.Finite),
	imageInput: optional(Schema.Finite),
	imageOutput: optional(Schema.Finite),
	cacheRead: optional(Schema.Finite),
	cacheWrite: optional(Schema.Finite),
	tiers: optional(Schema.Array(ProviderModelCostTier)),
	serviceTierMultipliers: optional(Schema.Record(Schema.String, Schema.Finite)),
});
export type ProviderModelCost = typeof ProviderModelCost.Type;

export const ProviderModelApi = Schema.Struct({
	id: optional(Schema.String),
	url: optional(Schema.String),
	method: optional(Schema.String),
});
export type ProviderModelApi = typeof ProviderModelApi.Type;

const ProviderModelSpecStruct = Schema.Struct({
	id: Schema.String,
	name: optional(Schema.String),
	contextWindow: optional(Schema.Finite),
	maxTokens: optional(Schema.Finite),
	reasoning: optional(Schema.Boolean),
	input: optional(Schema.Array(Schema.Literals(["text", "image"]))),
	cost: optional(ProviderModelCost),
	headers: optional(Schema.Record(Schema.String, Schema.String)),
	compat: optional(Schema.Record(Schema.String, Schema.Unknown)),
	capabilities: optional(Schema.Record(Schema.String, Schema.Unknown)),
	thinkingLevelMap: optional(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
	thinkingBudgets: optional(Schema.Record(Schema.String, Schema.Finite)),
	api: optional(ProviderModelApi),
	options: optional(Schema.Record(Schema.String, Schema.Unknown)),
	providerOptions: optional(Schema.Record(Schema.String, Schema.Unknown)),
	providerOptionsKey: optional(Schema.String),
	npm: optional(Schema.String),
});
export interface ProviderModelSpec extends Schema.Schema.Type<typeof ProviderModelSpecStruct> {}
/** Model entry declared by a custom provider connector; defaults are filled by the harness when omitted. */
export const ProviderModelSpec: Schema.Codec<ProviderModelSpec> = ProviderModelSpecStruct;

export const ProviderCapability = Schema.Struct({
	providerId: Schema.String,
	protocol: optional(Schema.String),
	baseUrl: optional(Schema.String),
	models: optional(Schema.Array(ProviderModelSpec)),
	headers: optional(Schema.Record(Schema.String, Schema.String)),
	options: optional(Schema.Record(Schema.String, Schema.Unknown)),
	providerOptions: optional(Schema.Record(Schema.String, Schema.Unknown)),
	providerOptionsKey: optional(Schema.String),
});
export type ProviderCapability = typeof ProviderCapability.Type;

export const CustomProviderProtocol = Schema.Literals([
	"openai-compatible",
	"anthropic",
	"openai",
	"google",
	"xai",
	"google-vertex",
	"google-vertex-anthropic",
	"openrouter",
]);
export type CustomProviderProtocol = typeof CustomProviderProtocol.Type;

const CustomProviderInputStruct = Schema.Struct({
	kind: Schema.Literal("provider"),
	name: Schema.String,
	baseUrl: Schema.String,
	protocol: CustomProviderProtocol,
	models: Schema.Array(ProviderModelSpec),
	icon: optional(Schema.String),
	description: optional(Schema.String),
	allowedHosts: optional(Schema.Array(Schema.String)),
	headers: optional(Schema.Record(Schema.String, Schema.String)),
	options: optional(Schema.Record(Schema.String, Schema.Unknown)),
	providerOptions: optional(Schema.Record(Schema.String, Schema.Unknown)),
	providerOptionsKey: optional(Schema.String),
	authHeader: optional(HeaderInjection),
});
export interface CustomProviderInput extends Schema.Schema.Type<typeof CustomProviderInputStruct> {}
/** Kind-scoped domain input for creating or updating a custom LLM provider connector. */
export const CustomProviderInput: Schema.Codec<CustomProviderInput> = CustomProviderInputStruct;

/** Discriminated union of custom connector inputs by `kind` (`provider` today; `mcp`/`integration` later). */
export type CustomConnectorInput = CustomProviderInput;
export const CustomConnectorInput: Schema.Codec<CustomConnectorInput> = Schema.Union([CustomProviderInput]);

export const McpCapability = Schema.Struct({
	url: Schema.String,
	transport: optional(Schema.Literals(["http", "sse"])),
	defaultExposure: optional(McpExposure),
});
export type McpCapability = typeof McpCapability.Type;

export const IntegrationCliHint = Schema.Struct({
	binary: Schema.String,
	envVar: optional(Schema.String),
});

export const IntegrationCapability = Schema.Struct({
	baseUrl: optional(Schema.String),
	cli: optional(Schema.Array(IntegrationCliHint)),
});
export type IntegrationCapability = typeof IntegrationCapability.Type;

export const ConnectorCapabilities = Schema.Struct({
	provider: optional(ProviderCapability),
	mcp: optional(McpCapability),
	integration: optional(IntegrationCapability),
});
export type ConnectorCapabilities = typeof ConnectorCapabilities.Type;

export const ConnectorAuth = Schema.Struct({
	oauth: optional(OAuthAuthSpec),
	apikey: optional(ApiKeyAuthSpec),
	env: optional(EnvAuthSpec),
});
export type ConnectorAuth = typeof ConnectorAuth.Type;

const ConnectorSpecStruct = Schema.Struct({
	id: ConnectorID,
	alias: optional(Schema.String),
	name: Schema.String,
	description: Schema.String,
	icon: optional(Schema.String),
	docsUrl: optional(Schema.String),
	status: optional(ConnectorStatus),
	kinds: Schema.Array(ConnectorKind),
	categories: Schema.Array(Schema.String),
	featured: optional(Schema.Boolean),
	allowedHosts: Schema.Array(Schema.String),
	capabilities: ConnectorCapabilities,
	auth: ConnectorAuth,
});
export interface ConnectorSpec extends Schema.Schema.Type<typeof ConnectorSpecStruct> {}
export const ConnectorSpec: Schema.Codec<ConnectorSpec> = ConnectorSpecStruct;

export const ConnectorCategory = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
});
export type ConnectorCategory = typeof ConnectorCategory.Type;

export const ConnectorCatalog = Schema.Struct({
	schemaVersion: Schema.Literal(1),
	generatedAt: Schema.String,
	categories: Schema.Array(ConnectorCategory),
	connectors: Schema.Record(Schema.String, ConnectorSpec),
});
export type ConnectorCatalog = typeof ConnectorCatalog.Type;

/** Non-secret per-connection configuration stored in `connection.config`. */
export const ConnectionConfig = Schema.Struct({
	scopes: optional(Schema.Array(Schema.String)),
	fields: optional(Schema.Record(Schema.String, Schema.String)),
	mcp: optional(
		Schema.Struct({
			exposure: optional(McpExposure),
		}),
	),
});
export type ConnectionConfig = typeof ConnectionConfig.Type;

const ConnectionSummaryStruct = Schema.Struct({
	id: Schema.String,
	uid: ConnectionUid,
	connectorId: ConnectorID,
	workspaceId: Schema.String,
	label: optional(Schema.String),
	source: ConnectorSource,
	kinds: Schema.Array(ConnectorKind),
	authType: AuthType,
	ownership: Ownership,
	enabled: Schema.Boolean,
	isDefault: Schema.Boolean,
	status: CredentialStatus,
	sourceLabel: Schema.String,
	envVar: optional(Schema.String),
	accountLabel: optional(Schema.String),
	plan: optional(Schema.String),
	/** Live `codework auth` login. Its credentials are read-only; it can be selected as default. */
	cliLogin: optional(Schema.Boolean),
	lastError: optional(Schema.String),
	expiresAt: optional(Schema.Number),
	allowedHosts: Schema.Array(Schema.String),
	config: ConnectionConfig,
	/** Inline connector spec, present when `source === "custom"`. Never carries secrets. */
	spec: optional(ConnectorSpec),
	readOnly: Schema.Boolean,
	createdAt: Schema.Number,
	updatedAt: Schema.Number,
});
export interface ConnectionSummary extends Schema.Schema.Type<typeof ConnectionSummaryStruct> {}
/**
 * Non-secret projection of a connection sent across RPC and rendered in CLI/Desktop UI.
 * Never carries raw tokens or API keys.
 */
export const ConnectionSummary: Schema.Codec<ConnectionSummary> = ConnectionSummaryStruct;

export const OAuthStartResult = Schema.Struct({
	state: Schema.String,
	authorizeUrl: Schema.String,
	redirectUrl: Schema.String,
	expiresAt: Schema.Number,
});
export type OAuthStartResult = typeof OAuthStartResult.Type;

export const DeviceStartResult = Schema.Struct({
	state: Schema.String,
	verificationUri: Schema.String,
	verificationUriComplete: optional(Schema.String),
	userCode: Schema.String,
	intervalSeconds: Schema.Number,
	expiresAt: Schema.Number,
});
export type DeviceStartResult = typeof DeviceStartResult.Type;

export const DevicePollResult = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("pending"),
		intervalSeconds: optional(Schema.Number),
	}),
	Schema.Struct({
		status: Schema.Literal("complete"),
		connection: ConnectionSummary,
	}),
]);
export type DevicePollResult = typeof DevicePollResult.Type;

export class ConnectorNotFoundError extends Schema.TaggedError<ConnectorNotFoundError>()("Connector.NotFoundError", {
	connectorId: Schema.String,
	message: Schema.String,
}) {}

export class ConnectionNotFoundError extends Schema.TaggedError<ConnectionNotFoundError>()("Connection.NotFoundError", {
	ref: Schema.String,
	message: Schema.String,
}) {}

export class ConnectionConflictError extends Schema.TaggedError<ConnectionConflictError>()("Connection.ConflictError", {
	uid: Schema.String,
	message: Schema.String,
}) {}

export class ConnectorValidationError extends Schema.TaggedError<ConnectorValidationError>()(
	"Connector.ValidationError",
	{
		message: Schema.String,
	},
) {}

export class AuthRequiredError extends Schema.TaggedError<AuthRequiredError>()("Connector.AuthRequiredError", {
	connectionId: Schema.String,
	uid: Schema.String,
	connectorId: Schema.String,
	reason: Schema.Literals(["not_connected", "expired", "revoked", "insufficient_scope"]),
	message: Schema.String,
}) {}

export class HostNotAllowedError extends Schema.TaggedError<HostNotAllowedError>()("Connector.HostNotAllowedError", {
	connectionId: Schema.String,
	uid: Schema.String,
	host: Schema.String,
	allowedHosts: Schema.Array(Schema.String),
	message: Schema.String,
}) {}

export class ConnectorAuthError extends Schema.TaggedError<ConnectorAuthError>()("Connector.AuthError", {
	message: Schema.String,
}) {}

export const ConnectorError = Schema.Union([
	ConnectorNotFoundError,
	ConnectionNotFoundError,
	ConnectionConflictError,
	ConnectorValidationError,
	AuthRequiredError,
	HostNotAllowedError,
	ConnectorAuthError,
]);
export type ConnectorError = typeof ConnectorError.Type;

const normalizeHost = (raw: string): string => {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed.includes("://")) {
		try {
			return new URL(trimmed).hostname.toLowerCase();
		} catch {
			return trimmed;
		}
	}
	return trimmed.replace(/:\d+$/, "");
};

/**
 * Checks whether a target hostname (or full URL) matches a connection's snapshotted `allowedHosts`.
 * Supports exact hostnames and leading wildcard patterns (`*.example.com`).
 */
export const hostMatches = (target: string, allowedHosts: ReadonlyArray<string>): boolean => {
	const host = normalizeHost(target);
	if (host.length === 0) return false;
	return allowedHosts.some((entry) => {
		const pattern = entry.trim().toLowerCase();
		if (pattern.length === 0) return false;
		if (pattern.startsWith("*.")) {
			const suffix = pattern.slice(1); // ".example.com"
			return host.endsWith(suffix) && host.length > suffix.length;
		}
		return host === pattern;
	});
};

export const DEFAULT_CONNECTORS_CATALOG_URL = "https://catalog.codework.sh/v1/connectors.json";

/**
 * Bundled v1 catalog snapshot used both as the build source for `catalog.codework.sh/v1/connectors.json`
 * and as the offline fallback when the catalog endpoint has not yet been fetched.
 */
export const DEFAULT_CONNECTOR_CATALOG: ConnectorCatalog = {
	schemaVersion: 1,
	generatedAt: "2026-12-01T00:00:00Z",
	categories: [
		{ id: "ai", name: "AI" },
		{ id: "developer", name: "Developer" },
		{ id: "productivity", name: "Productivity" },
	],
	connectors: {
		"com.anthropic": {
			id: "com.anthropic",
			alias: "anthropic",
			name: "Anthropic",
			description: "Claude models via the Anthropic Messages API.",
			icon: "icons/com.anthropic.svg",
			docsUrl: "https://docs.anthropic.com/",
			status: "stable",
			kinds: ["provider"],
			categories: ["ai"],
			featured: true,
			allowedHosts: ["api.anthropic.com"],
			capabilities: {
				provider: {
					providerId: "anthropic",
				},
			},
			auth: {
				apikey: {
					defaultOwnership: "shared",
					inject: { in: "header", name: "x-api-key" },
					keyUrl: "https://console.anthropic.com/settings/keys",
					placeholder: "sk-ant-...",
				},
				env: {
					defaultOwnership: "shared",
					vars: ["ANTHROPIC_API_KEY"],
					inject: { in: "header", name: "x-api-key" },
				},
			},
		},
		"com.openai": {
			id: "com.openai",
			alias: "openai",
			name: "OpenAI",
			description: "GPT and reasoning models via the OpenAI API.",
			icon: "icons/com.openai.svg",
			docsUrl: "https://platform.openai.com/docs",
			status: "stable",
			kinds: ["provider"],
			categories: ["ai"],
			featured: true,
			allowedHosts: ["api.openai.com"],
			capabilities: {
				provider: {
					providerId: "openai",
				},
			},
			auth: {
				apikey: {
					defaultOwnership: "shared",
					inject: { in: "header", name: "Authorization", prefix: "Bearer " },
					keyUrl: "https://platform.openai.com/api-keys",
					placeholder: "sk-...",
				},
				env: {
					defaultOwnership: "shared",
					vars: ["OPENAI_API_KEY"],
					inject: { in: "header", name: "Authorization", prefix: "Bearer " },
				},
			},
		},
		"com.openai.codex": {
			id: "com.openai.codex",
			alias: "openai-codex",
			name: "OpenAI Codex",
			description: "ChatGPT Plus and Pro models via OpenAI Codex OAuth.",
			icon: "icons/com.openai.svg",
			docsUrl: "https://openai.com/codex/",
			status: "stable",
			kinds: ["provider"],
			categories: ["ai"],
			featured: true,
			allowedHosts: ["chatgpt.com", "api.openai.com", "auth.openai.com"],
			capabilities: {
				provider: {
					providerId: "openai-codex",
				},
			},
			auth: {
				oauth: {
					defaultOwnership: "personal",
					grants: ["authorization_code", "device_code"],
					pkce: true,
					isSubscription: true,
					handler: "openai-codex",
				},
				env: {
					defaultOwnership: "shared",
					vars: ["OPENAI_CODEX_API_KEY"],
				},
			},
		},
		"com.github.copilot": {
			id: "com.github.copilot",
			alias: "github-copilot",
			name: "GitHub Copilot",
			description: "Models included with your GitHub Copilot subscription.",
			icon: "icons/com.github.svg",
			docsUrl: "https://docs.github.com/en/copilot",
			status: "stable",
			kinds: ["provider"],
			categories: ["ai"],
			featured: true,
			allowedHosts: ["api.githubcopilot.com", "api.github.com", "github.com", "*.githubcopilot.com"],
			capabilities: {
				provider: {
					providerId: "github-copilot",
				},
			},
			auth: {
				oauth: {
					defaultOwnership: "personal",
					grants: ["device_code"],
					isSubscription: true,
					handler: "github-copilot",
					fields: [
						{
							key: "enterpriseUrl",
							label: "GitHub Enterprise URL",
							placeholder: "https://company.ghe.com",
							required: false,
						},
					],
				},
				env: {
					defaultOwnership: "shared",
					vars: ["COPILOT_GITHUB_TOKEN"],
				},
			},
		},
		"ai.openrouter": {
			id: "ai.openrouter",
			alias: "openrouter",
			name: "OpenRouter",
			description: "Unified access to hundreds of models through OpenRouter.",
			icon: "icons/ai.openrouter.svg",
			docsUrl: "https://openrouter.ai/docs",
			status: "stable",
			kinds: ["provider"],
			categories: ["ai"],
			featured: true,
			allowedHosts: ["openrouter.ai"],
			capabilities: {
				provider: {
					providerId: "openrouter",
				},
			},
			auth: {
				apikey: {
					defaultOwnership: "shared",
					inject: { in: "header", name: "Authorization", prefix: "Bearer " },
					keyUrl: "https://openrouter.ai/keys",
					placeholder: "sk-or-...",
				},
				env: {
					defaultOwnership: "shared",
					vars: ["OPENROUTER_API_KEY"],
					inject: { in: "header", name: "Authorization", prefix: "Bearer " },
				},
			},
		},
		"app.linear": {
			id: "app.linear",
			alias: "linear",
			name: "Linear",
			description: "Issues, projects, and cycles via Linear's hosted MCP server.",
			icon: "icons/app.linear.svg",
			docsUrl: "https://developers.linear.app/",
			status: "stable",
			kinds: ["mcp"],
			categories: ["developer", "productivity"],
			featured: true,
			allowedHosts: ["mcp.linear.app", "api.linear.app"],
			capabilities: {
				mcp: {
					url: "https://mcp.linear.app/mcp",
					transport: "http",
					defaultExposure: "eager",
				},
			},
			auth: {
				oauth: {
					defaultOwnership: "personal",
					grants: ["authorization_code"],
					pkce: true,
					discovery: "auto",
				},
				apikey: {
					defaultOwnership: "shared",
					inject: { in: "header", name: "Authorization", prefix: "Bearer " },
					keyUrl: "https://linear.app/settings/api",
					placeholder: "lin_api_...",
				},
				env: {
					defaultOwnership: "shared",
					vars: ["LINEAR_API_KEY"],
					inject: { in: "header", name: "Authorization", prefix: "Bearer " },
				},
			},
		},
	},
};

export * as ConnectorSchema from "./connector.ts";
