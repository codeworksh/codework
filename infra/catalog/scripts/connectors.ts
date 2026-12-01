/*
 * @file Build the connectors catalog for publishing, and decide whether to publish it.
 *
 * `vp run --filter @codeworksh/catalog connectors <out>` validates `infra/catalog/connectors.json`,
 * writes canonical JSON to `<out>`, and compares it with the published catalog. It sets
 * `changed=true|false` in `$GITHUB_OUTPUT` (and prints it); `.github/workflows/catalog.yml`
 * uploads `<out>` only when it changed. A catalog that fails validation exits 1 and is never
 * published.
 */
/* @effect-diagnostics nodeBuiltinImport:off -- standalone Node publishing script run by CI. */
/* @effect-diagnostics preferSchemaOverJson:off -- script canonicalizes raw catalog JSON bytes for MD5 ETag comparison. */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Schema } from "effect";

const DEFAULT_URL = "https://catalog.codework.sh/v1/connectors.json";

/** Connectors a published v1 catalog must always include. */
const REQUIRED = [
	"ai.openrouter",
	"app.linear",
	"com.anthropic",
	"com.github.copilot",
	"com.openai",
	"com.openai.codex",
] as const;

const ConnectorKind = Schema.Literals(["provider", "mcp", "integration"]);
const Ownership = Schema.Literals(["personal", "shared"]);
const ConnectorStatus = Schema.Literals(["stable", "beta", "deprecated"]);
const ConnectorID = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/));

const CredentialInject = Schema.Struct({
	in: Schema.Literals(["header", "query"]),
	name: Schema.NonEmptyString,
	prefix: Schema.optionalKey(Schema.String),
});

const AuthField = Schema.Struct({
	key: Schema.NonEmptyString,
	label: Schema.NonEmptyString,
	description: Schema.optionalKey(Schema.String),
	placeholder: Schema.optionalKey(Schema.String),
	required: Schema.optionalKey(Schema.Boolean),
	secret: Schema.optionalKey(Schema.Boolean),
});

const OAuthGrant = Schema.Literals(["authorization_code", "device_code"]);

const OAuthAuthSpec = Schema.Struct({
	defaultOwnership: Schema.optionalKey(Ownership),
	grants: Schema.NonEmptyArray(OAuthGrant),
	pkce: Schema.optionalKey(Schema.Boolean),
	discovery: Schema.optionalKey(Schema.Literals(["auto", "static"])),
	authorizationUrl: Schema.optionalKey(Schema.String),
	tokenUrl: Schema.optionalKey(Schema.String),
	revocationUrl: Schema.optionalKey(Schema.String),
	clientId: Schema.optionalKey(Schema.String),
	defaultScopes: Schema.optionalKey(Schema.Array(Schema.String)),
	isSubscription: Schema.optionalKey(Schema.Boolean),
	handler: Schema.optionalKey(Schema.Literals(["openai-codex", "github-copilot"])),
	fields: Schema.optionalKey(Schema.Array(AuthField)),
});

const ApiKeyAuthSpec = Schema.Struct({
	defaultOwnership: Schema.optionalKey(Ownership),
	inject: CredentialInject,
	keyUrl: Schema.optionalKey(Schema.String),
	placeholder: Schema.optionalKey(Schema.String),
	fields: Schema.optionalKey(Schema.Array(AuthField)),
});

const EnvAuthSpec = Schema.Struct({
	defaultOwnership: Schema.optionalKey(Schema.Literal("shared")),
	vars: Schema.NonEmptyArray(Schema.NonEmptyString),
	inject: Schema.optionalKey(CredentialInject),
});

const ConnectorAuthSpec = Schema.Struct({
	oauth: Schema.optionalKey(OAuthAuthSpec),
	apikey: Schema.optionalKey(ApiKeyAuthSpec),
	env: Schema.optionalKey(EnvAuthSpec),
});

const ProviderCapability = Schema.Struct({
	providerId: Schema.NonEmptyString,
});

const McpCapability = Schema.Struct({
	url: Schema.NonEmptyString,
	transport: Schema.Literals(["http", "sse"]),
	defaultExposure: Schema.optionalKey(Schema.Literals(["eager", "deferred"])),
});

const CliCapability = Schema.Struct({
	binary: Schema.NonEmptyString,
	envMapping: Schema.Record(Schema.String, Schema.String),
});

const ConnectorCapabilities = Schema.Struct({
	provider: Schema.optionalKey(ProviderCapability),
	mcp: Schema.optionalKey(McpCapability),
	cli: Schema.optionalKey(CliCapability),
});

const ConnectorSpec = Schema.Struct({
	id: ConnectorID,
	alias: Schema.optionalKey(Schema.NonEmptyString),
	name: Schema.NonEmptyString,
	description: Schema.String,
	icon: Schema.optionalKey(Schema.String),
	docsUrl: Schema.optionalKey(Schema.String),
	status: ConnectorStatus,
	kinds: Schema.NonEmptyArray(ConnectorKind),
	categories: Schema.Array(Schema.NonEmptyString),
	featured: Schema.optionalKey(Schema.Boolean),
	allowedHosts: Schema.NonEmptyArray(Schema.NonEmptyString),
	capabilities: ConnectorCapabilities,
	auth: ConnectorAuthSpec,
});

const ConnectorCategory = Schema.Struct({
	id: Schema.NonEmptyString,
	name: Schema.NonEmptyString,
});

const ConnectorCatalog = Schema.Struct({
	schemaVersion: Schema.Literal(1),
	generatedAt: Schema.NonEmptyString,
	categories: Schema.Array(ConnectorCategory),
	connectors: Schema.Record(Schema.String, ConnectorSpec),
});

const sortKeys = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			out[key] = sortKeys((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
};

const out = process.argv[2];
if (!out) throw new Error("usage: connectors <out>");

const sourcePath = new URL("../connectors.json", import.meta.url);
const raw: unknown = JSON.parse(await readFile(sourcePath, "utf8"));

const problems: string[] = [];
let catalog: Schema.Schema.Type<typeof ConnectorCatalog> | undefined;
try {
	catalog = Schema.decodeUnknownSync(ConnectorCatalog)(raw);
} catch (error) {
	problems.push(`schema validation failed: ${error instanceof Error ? error.message : String(error)}`);
}

if (catalog !== undefined) {
	const categoryIds = new Set(catalog.categories.map((category) => category.id));
	const aliases = new Set<string>();

	for (const id of REQUIRED) {
		if (!catalog.connectors[id]) problems.push(`required connector "${id}" is missing`);
	}

	for (const [key, spec] of Object.entries(catalog.connectors)) {
		if (key !== spec.id) problems.push(`connector key "${key}" does not match id "${spec.id}"`);
		if (spec.alias !== undefined) {
			if (aliases.has(spec.alias)) problems.push(`duplicate connector alias "${spec.alias}"`);
			aliases.add(spec.alias);
		}
		for (const category of spec.categories) {
			if (!categoryIds.has(category))
				problems.push(`connector "${spec.id}" references unknown category "${category}"`);
		}
		if (spec.auth.oauth === undefined && spec.auth.apikey === undefined && spec.auth.env === undefined) {
			problems.push(`connector "${spec.id}" declares no auth mode`);
		}
		if (spec.kinds.includes("provider") && spec.capabilities.provider === undefined) {
			problems.push(`connector "${spec.id}" has kind "provider" without capabilities.provider`);
		}
		if (spec.kinds.includes("mcp") && spec.capabilities.mcp === undefined) {
			problems.push(`connector "${spec.id}" has kind "mcp" without capabilities.mcp`);
		}
	}
}

const outPath = resolve(out);
await mkdir(dirname(outPath), { recursive: true });
const bytes = Buffer.from(`${JSON.stringify(sortKeys(raw), null, 2)}\n`, "utf8");
await writeFile(outPath, bytes);

const catalogUrl = process.env.CODEWORK_CONNECTORS_CATALOG_URL?.trim() || DEFAULT_URL;
const response = await fetch(catalogUrl, { signal: AbortSignal.timeout(30_000) }).catch((error: unknown) => {
	problems.push(`published connectors catalog unreachable: ${error instanceof Error ? error.message : String(error)}`);
	return undefined;
});
let changed = true;
if (response === undefined) {
	// Reported above.
} else if (response.ok) {
	const live = Buffer.from(await response.arrayBuffer());
	changed = !live.equals(bytes);
} else if (response.status !== 404) {
	problems.push(`published connectors catalog responded ${response.status} ${response.statusText}`);
}

if (problems.length > 0) {
	console.error(
		`Refusing to publish the connectors catalog:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
	);
	process.exit(1);
}
console.log(`changed=${changed}`);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
