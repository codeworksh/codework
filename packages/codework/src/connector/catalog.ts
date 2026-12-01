/* @effect-diagnostics nodeBuiltinImport:off -- catalog cache lives on the local host filesystem. */
/* @effect-diagnostics asyncFunction:off -- catalog fetch wraps Promise-based globalThis.fetch. */
/* @effect-diagnostics preferSchemaOverJson:off -- catalog reads JSON from disk/HTTP and validates with Schema. */
/* @effect-diagnostics schemaSync:off -- local fallback reads cache synchronously at service startup. */
/* @effect-diagnostics processEnv:off -- catalog URL override reads CODEWORK_CONNECTORS_CATALOG_URL. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	ConnectorCatalog,
	type ConnectorKind,
	type ConnectorSpec,
	DEFAULT_CONNECTOR_CATALOG,
	DEFAULT_CONNECTORS_CATALOG_URL,
} from "@codeworksh/schema/connector";
import { Effect, Schema } from "effect";

const decodeCatalog = Schema.decodeUnknownSync(ConnectorCatalog);

export interface CatalogOptions {
	readonly home: string;
	readonly url?: string | undefined;
	readonly fetch?: typeof globalThis.fetch | undefined;
}

const catalogUrl = (override?: string): string =>
	override ?? process.env["CODEWORK_CONNECTORS_CATALOG_URL"] ?? DEFAULT_CONNECTORS_CATALOG_URL;

const cachePath = (home: string): string => join(home, "cache", "connectors.json");
const etagPath = (home: string): string => join(home, "cache", "connectors.etag");

const readCachedCatalog = (home: string): ConnectorCatalog | undefined => {
	const file = cachePath(home);
	if (!existsSync(file)) return undefined;
	try {
		return decodeCatalog(JSON.parse(readFileSync(file, "utf-8")));
	} catch {
		return undefined;
	}
};

const readCachedEtag = (home: string): string | undefined => {
	const file = etagPath(home);
	if (!existsSync(file)) return undefined;
	try {
		const tag = readFileSync(file, "utf-8").trim();
		return tag.length > 0 ? tag : undefined;
	} catch {
		return undefined;
	}
};

const writeCachedCatalog = (home: string, raw: string, etag: string | undefined): void => {
	const file = cachePath(home);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, raw, { encoding: "utf-8", mode: 0o600 });
	const tag = etag ?? `"${createHash("md5").update(raw).digest("hex")}"`;
	writeFileSync(etagPath(home), tag, { encoding: "utf-8", mode: 0o600 });
};

/**
 * Load the connector catalog from cache or bundled fallback without hitting the network.
 */
export const loadLocalCatalog = (home: string): ConnectorCatalog =>
	readCachedCatalog(home) ?? DEFAULT_CONNECTOR_CATALOG;

/**
 * Refresh the connector catalog from `catalog.codework.sh/v1/connectors.json` (using `If-None-Match`
 * so unchanged catalogs answer `304`), falling back cleanly to the disk cache or bundled snapshot.
 */
export const fetchCatalog = (options: CatalogOptions) =>
	Effect.tryPromise({
		try: async (): Promise<ConnectorCatalog> => {
			const cached = readCachedCatalog(options.home);
			const url = catalogUrl(options.url);
			const fetcher = options.fetch ?? globalThis.fetch;
			const headers: Record<string, string> = { Accept: "application/json" };
			const etag = readCachedEtag(options.home);
			if (cached && etag) headers["If-None-Match"] = etag;

			try {
				const response = await fetcher(url, {
					headers,
					signal: AbortSignal.timeout(5_000),
				});
				if (response.status === 304 && cached) return cached;
				if (!response.ok) return cached ?? DEFAULT_CONNECTOR_CATALOG;
				const text = await response.text();
				const parsed = decodeCatalog(JSON.parse(text));
				writeCachedCatalog(options.home, text, response.headers.get("etag") ?? undefined);
				return parsed;
			} catch {
				return cached ?? DEFAULT_CONNECTOR_CATALOG;
			}
		},
		catch: () => undefined,
	}).pipe(Effect.orElseSucceed(() => loadLocalCatalog(options.home)));

/** Look up a connector by exact reverse-DNS `id` or short `alias` (case-insensitive). */
export const findConnector = (catalog: ConnectorCatalog, idOrAlias: string): ConnectorSpec | undefined => {
	const needle = idOrAlias.trim().toLowerCase();
	if (needle.length === 0) return undefined;
	const exact = catalog.connectors[needle];
	if (exact !== undefined) return exact;
	for (const spec of Object.values(catalog.connectors)) {
		if (spec.id.toLowerCase() === needle || spec.alias?.toLowerCase() === needle) return spec;
	}
	return undefined;
};

/** Find the catalog connector powering a given `aikit` providerId (e.g. `"anthropic"`, `"openai-codex"`). */
export const findConnectorByProviderId = (catalog: ConnectorCatalog, providerId: string): ConnectorSpec | undefined => {
	for (const spec of Object.values(catalog.connectors)) {
		if (spec.capabilities.provider?.providerId === providerId) return spec;
	}
	return undefined;
};

export interface CatalogFilter {
	readonly kind?: ConnectorKind | undefined;
	readonly category?: string | undefined;
	readonly query?: string | undefined;
}

export const filterConnectors = (
	catalog: ConnectorCatalog,
	filter: CatalogFilter = {},
): ReadonlyArray<ConnectorSpec> => {
	const q = filter.query?.trim().toLowerCase();
	const cat = filter.category?.trim().toLowerCase();
	return Object.values(catalog.connectors)
		.filter((spec) => {
			if (filter.kind !== undefined && !spec.kinds.includes(filter.kind)) return false;
			if (cat !== undefined && cat.length > 0 && !spec.categories.some((c) => c.toLowerCase() === cat)) {
				return false;
			}
			if (q !== undefined && q.length > 0) {
				const haystack = [spec.id, spec.alias ?? "", spec.name, spec.description, ...spec.categories]
					.join(" ")
					.toLowerCase();
				if (!haystack.includes(q)) return false;
			}
			return true;
		})
		.sort((a, b) => {
			if (Boolean(a.featured) !== Boolean(b.featured)) return a.featured ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
};
