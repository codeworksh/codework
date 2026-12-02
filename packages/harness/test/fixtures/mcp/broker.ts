import type { BrokerInterface, McpConnection } from "@codeworksh/plugin/connector";
import { AuthRequiredError } from "@codeworksh/schema/connector";
import { Effect, Redacted } from "effect";

/** A connection vault a test changes as it goes: turn one off, move the Default, delete one. */
export interface Vault {
	readonly broker: BrokerInterface;
	readonly connections: Array<McpConnection>;
}

/** A stored MCP connection on `url`; its token is `token:<uid>`. */
export const connection = (uid: string, url: string, fields: Partial<McpConnection> = {}): McpConnection => ({
	uid,
	connectorId: uid.split("/")[0] ?? uid,
	name: "Remote",
	isDefault: false,
	enabled: true,
	status: "active",
	url,
	transport: "http",
	exposure: "eager",
	authType: "apikey",
	allowedHosts: ["127.0.0.1"],
	createdAt: 0,
	...fields,
});

export const vault = (connections: Array<McpConnection>): Vault => ({
	connections,
	broker: {
		resolve: ({ ref }) => {
			const found = connections.find((one) => one.uid === ref);
			return found === undefined || !found.enabled
				? Effect.fail(
						new AuthRequiredError({
							connectionId: ref,
							uid: ref,
							connectorId: ref.split("/")[0] ?? ref,
							reason: "not_connected",
							message: `Connection "${ref}" is disabled`,
						}),
					)
				: Effect.succeed({
						connectionId: ref,
						uid: ref,
						token: Redacted.make(`token:${ref}`),
						sourceLabel: "test",
					});
		},
		resolveProvider: () => Effect.succeed(undefined),
		mcpConnections: () => Effect.sync(() => [...connections]),
		listProviderStates: () => Effect.succeed([]),
	},
});
