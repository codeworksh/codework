import {
	AuthRequiredError,
	ConnectorAuthError,
	HostNotAllowedError,
	type AuthType,
	type ConnectorError,
	type CredentialStatus,
	type HeaderInjection,
	type McpExposure,
} from "@codeworksh/schema/connector";
import { Context, type Effect, type Redacted } from "effect";

export { AuthRequiredError, ConnectorAuthError, HostNotAllowedError };

/** Resolved request-time credential returned by {@link Broker} inside the host process. */
export interface ResolvedCredential {
	readonly connectionId: string;
	readonly uid: string;
	readonly token: Redacted.Redacted<string>;
	readonly headers?: Readonly<Record<string, string>>;
	readonly baseUrl?: string;
	readonly fields?: Readonly<Record<string, string>>;
	readonly sourceLabel: string;
	readonly expiresAt?: number;
}

/** An active MCP connection projected for harness session auto-registration. */
export interface ActiveMcpConnection {
	readonly id: string;
	readonly uid: string;
	readonly connectorId: string;
	readonly name: string;
	readonly url: string;
	readonly transport: "http" | "sse";
	readonly exposure: McpExposure;
	readonly authType: AuthType;
	readonly inject?: HeaderInjection;
	readonly allowedHosts: ReadonlyArray<string>;
}

/** Side-effect-free availability summary for a configured provider connection. */
export interface ProviderConnectionState {
	readonly providerId: string;
	readonly connectorId: string;
	readonly uid: string;
	readonly authType: AuthType;
	readonly status: CredentialStatus;
	readonly sourceLabel: string;
	readonly apiEndpoint?: string;
	readonly availableModelIds?: ReadonlyArray<string>;
}

/**
 * Host-supplied credential broker injected into `@codeworksh/harness`.
 *
 * Keeps `@codeworksh/harness` embeddable and storage-agnostic while allowing the host RPC server
 * (and CLI) to resolve workspace- and actor-scoped credentials from `<home>/connections.db`
 * using `Actor.Current`.
 */
export interface BrokerInterface {
	/** Resolve a connection by workspace-unique `uid` or opaque `id` under `Actor.Current`. */
	readonly resolve: (input: {
		readonly ref: string;
		readonly targetHost?: string;
		readonly scopes?: ReadonlyArray<string>;
		readonly minValidityMs?: number;
	}) => Effect.Effect<ResolvedCredential, ConnectorError>;

	/**
	 * Resolve the active default connection for an aikit `providerId` under `Actor.Current`.
	 * Returns `undefined` when no explicit connection or ambient env exists for that provider.
	 */
	readonly resolveProvider: (providerId: string) => Effect.Effect<ResolvedCredential | undefined, ConnectorError>;

	/** List enabled MCP connections for `Actor.Current` so sessions can auto-register them. */
	readonly listMcpConnections: () => Effect.Effect<ReadonlyArray<ActiveMcpConnection>, ConnectorError>;

	/** Side-effect-free summary of provider connections for `ModelCatalog.available()`. */
	readonly listProviderStates: () => Effect.Effect<ReadonlyArray<ProviderConnectionState>, ConnectorError>;
}

export class Broker extends Context.Service<Broker, BrokerInterface>()("@codeworksh/plugin/connector/Broker") {}

export * as Connector from "./connector.ts";
