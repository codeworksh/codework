import type { ConnectorKind } from "@codeworksh/contract";
import { Cause, Effect, Stream } from "effect";
import { Atom } from "effect/reactivity";

import { Server } from "../../kernel/rpc";

/** Selected machine row id across Connectors settings pages; none targets the default machine. */
export const connectorsMachineAtom = Atom.make<string | undefined>(undefined).pipe(Atom.keepAlive);

export const catalogAtom = (kind: ConnectorKind, machineId?: string) =>
	Server.query("connectors.catalog", machineId === undefined ? { kind } : { kind, machineId }, {
		reactivityKeys: ["connectors", kind, machineId ?? "default"],
	});

export const connectionsAtom = (kind: ConnectorKind, machineId?: string) =>
	// MCP uses stored connections only, so an environment variable is never listed as one.
	Server.query(
		"connections.list",
		{ kind, ...(kind === "mcp" ? { includeEnv: false } : {}), ...(machineId === undefined ? {} : { machineId }) },
		{
			reactivityKeys: ["connections", kind, machineId ?? "default"],
		},
	);

export const createConnectionAtom = Server.mutation("connections.create");
export const createCustomConnectionAtom = Server.mutation("connections.createCustom");
export const updateConnectionAtom = Server.mutation("connections.update");
export const updateCustomConnectionAtom = Server.mutation("connections.updateCustom");
export const removeConnectionAtom = Server.mutation("connections.remove");
export const setApiKeyAtom = Server.mutation("connections.setApiKey");
export const disconnectConnectionAtom = Server.mutation("connections.disconnect");
export const oauthFinishAtom = Server.mutation("connections.oauth.finish");
export const deviceStartAtom = Server.mutation("connections.oauth.deviceStart");
export const devicePollAtom = Server.mutation("connections.oauth.devicePoll");

/**
 * Runs a loopback OAuth flow while subscribed; unmounting closes the stream and stops the
 * app server's temporary localhost callback listener.
 */
export const oauthRunAtom = Atom.family((key: string) => {
	const [machineId = "", ref = "", codexFlag = "0"] = key.split("\0");
	return Server.runtime.atom(
		Stream.unwrap(
			Server.use((client) =>
				Effect.succeed(
					client("connections.oauth.run", {
						...(machineId.length > 0 ? { machineId } : {}),
						ref,
						isCodex: codexFlag === "1",
					}),
				),
			),
		),
	);
});

export function slugOf(uid: string): string {
	const slash = uid.indexOf("/");
	return slash === -1 ? uid : uid.slice(slash + 1);
}

export function errorMessage(cause: unknown): string {
	const raw = Cause.isCause(cause) ? Cause.squash(cause) : cause;
	if (typeof raw === "object" && raw !== null && "message" in raw && typeof raw.message === "string") {
		return raw.message;
	}
	return String(raw);
}
