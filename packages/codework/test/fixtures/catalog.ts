/* @effect-diagnostics nodeBuiltinImport:off -- the catalog cache is a file in the test's home. */
/* @effect-diagnostics preferSchemaOverJson:off -- the cache is plain JSON. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ConnectorCatalog, DEFAULT_CONNECTOR_CATALOG } from "@codeworksh/schema/connector";

/** Where a spawned CLI fetches the catalog from: nowhere, so it keeps the cache written below. */
export const unreachableCatalog = "http://127.0.0.1:9/connectors.json";

/**
 * The connector catalog cached in `home`, with MCP connectors whose servers are at the given URLs,
 * each signing in with an API key sent as the bearer. A new id is a copy of Linear under its own name.
 */
export const writeCatalog = (
	home: string,
	servers: Readonly<Record<string, { readonly url: string; readonly name?: string }>>,
) => {
	const { alias: _alias, ...linear } = DEFAULT_CONNECTOR_CATALOG.connectors["app.linear"]!;
	const catalog: ConnectorCatalog = {
		...DEFAULT_CONNECTOR_CATALOG,
		connectors: {
			...DEFAULT_CONNECTOR_CATALOG.connectors,
			...Object.fromEntries(
				Object.entries(servers).map(([id, server]) => [
					id,
					{
						...(DEFAULT_CONNECTOR_CATALOG.connectors[id] ?? { ...linear, id }),
						...(server.name === undefined ? {} : { name: server.name }),
						allowedHosts: ["127.0.0.1"],
						capabilities: {
							mcp: { url: server.url, transport: "http" as const, defaultExposure: "eager" as const },
						},
						auth: { apikey: { inject: { in: "header" as const, name: "Authorization", prefix: "Bearer " } } },
					},
				]),
			),
		},
	};
	mkdirSync(join(home, "cache"), { recursive: true });
	writeFileSync(join(home, "cache", "connectors.json"), JSON.stringify(catalog));
};
