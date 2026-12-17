import type { Exposure } from "@codeworksh/plugin/plugin/mcp";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import { Forbidden } from "@codeworksh/schema/host/principal";
import type { SessionID, ThreadID } from "@codeworksh/schema/ids";
import { McpBridgeError, type McpBridgeEvent } from "@codeworksh/schema/mcp";
import { type Cause, Context, Effect, Layer, Queue, type Schema, Stream } from "effect";
import { ConnectError } from "./error.ts";

const VALID_NAME = /^[A-Za-z0-9._-]+$/;
const DEFAULT_TIMEOUT_SECONDS = 3600;
const MAX_TIMEOUT_SECONDS = 3600;

export interface BridgeDescriptor {
	readonly name: string;
	readonly attachmentId: string;
	readonly connectionKey: string;
	readonly exposure: Exposure;
	readonly timeout: number;
	readonly description?: string | undefined;
}

export interface AttachInput {
	readonly name: string;
	readonly connectionKey: string;
	readonly exposure?: Exposure | undefined;
	readonly timeout?: number | undefined;
	readonly description?: string | undefined;
}

export interface SendInput {
	readonly name: string;
	readonly connectionKey: string;
	readonly sessionId: SessionID;
	readonly message: Schema.Json;
}

export interface OpenTransportInput {
	readonly name: string;
	readonly sessionId: SessionID;
	readonly threadId?: ThreadID | undefined;
}

export interface Interface {
	/**
	 * Registers a reverse MCP bridge for `name` and streams host-originated JSON-RPC requests to it
	 * until the stream ends or a newer attach takes over (last-writer-wins).
	 */
	readonly attach: (input: AttachInput) => Stream.Stream<McpBridgeEvent, McpBridgeError>;
	/**
	 * Delivers a JSON-RPC response or notification from the active bridge owner to a session's
	 * bridge transport. Refused unless `connectionKey` matches the active owner.
	 */
	readonly send: (input: SendInput) => Effect.Effect<void, Forbidden | McpBridgeError>;
	/** Currently attached bridges, merged in-memory during MCP reconcile without touching `mcp.json`. */
	readonly list: () => ReadonlyArray<BridgeDescriptor>;
	/** Opens a per-session MCP SDK `Transport` bound to the active bridge owner for `name`. */
	readonly openTransport: (input: OpenTransportInput) => Effect.Effect<Transport, ConnectError>;
	/** Updates the active thread id reported on outgoing bridge requests for an open session transport. */
	readonly setThread: (name: string, sessionId: SessionID, threadId: ThreadID) => void;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/mcp/bridge/Service") {}

interface SessionHandle {
	readonly sessionId: SessionID;
	threadId: ThreadID | undefined;
	readonly transport: Transport;
	closed: boolean;
	readonly deliver: (message: Schema.Json) => void;
	readonly close: (reason?: string) => void;
}

interface Owner {
	readonly name: string;
	readonly attachmentId: string;
	readonly connectionKey: string;
	readonly exposure: Exposure;
	readonly timeout: number;
	readonly description: string | undefined;
	readonly queue: Queue.Queue<McpBridgeEvent, Cause.Done>;
	readonly transports: Map<string, SessionHandle>;
	closed: boolean;
}

const clampTimeout = (value: number | undefined) => {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_TIMEOUT_SECONDS;
	return Math.max(1, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(value)));
};

/**
 * In-memory registry of reverse MCP bridges attached over Host RPC.
 *
 * Keeps at most one active owner per server name (last-writer-wins takeover), enforces
 * `connectionKey` ownership on every `send`, and tears down all open per-session transports
 * immediately on disconnect or takeover so in-flight MCP calls never hang.
 */
export const make = (): Interface => {
	const owners = new Map<string, Owner>();
	let nextAttachment = 0;

	const teardownOwner = (owner: Owner, reason: string) => {
		if (owners.get(owner.name) === owner) {
			owners.delete(owner.name);
		}
		if (owner.closed) return;
		owner.closed = true;
		const handles = [...owner.transports.values()];
		owner.transports.clear();
		Queue.endUnsafe(owner.queue);
		for (const handle of handles) {
			handle.close(reason);
		}
	};

	const attach = (input: AttachInput): Stream.Stream<McpBridgeEvent, McpBridgeError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const name = input.name.trim();
				if (name === "" || !VALID_NAME.test(name)) {
					return yield* new McpBridgeError({
						name: input.name,
						message: `Invalid MCP bridge server name "${input.name}"`,
					});
				}
				const queue = yield* Queue.unbounded<McpBridgeEvent, Cause.Done>();
				const owner: Owner = {
					name,
					attachmentId: `bridge_${++nextAttachment}`,
					connectionKey: input.connectionKey,
					exposure: input.exposure ?? "direct",
					timeout: clampTimeout(input.timeout),
					description: input.description,
					queue,
					transports: new Map(),
					closed: false,
				};
				const previous = owners.get(name);
				owners.set(name, owner);
				if (previous !== undefined) {
					teardownOwner(previous, "MCP bridge replaced by a newer connection");
				}
				Queue.offerUnsafe(queue, { _tag: "Ready", name, connectionKey: input.connectionKey });
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => {
						teardownOwner(owner, "MCP bridge disconnected");
					}),
				);
				return Stream.fromQueue(queue);
			}),
		);

	const send = (input: SendInput): Effect.Effect<void, Forbidden | McpBridgeError> =>
		Effect.suspend<void, Forbidden | McpBridgeError, never>(() => {
			const owner = owners.get(input.name);
			if (owner === undefined || owner.closed) {
				return Effect.fail(
					new McpBridgeError({ name: input.name, message: `MCP bridge "${input.name}" is not attached` }),
				);
			}
			if (owner.connectionKey !== input.connectionKey) {
				return Effect.fail(new Forbidden({ message: `Connection does not own MCP bridge "${input.name}"` }));
			}
			const handle = owner.transports.get(input.sessionId);
			if (handle === undefined || handle.closed) return Effect.void;
			handle.deliver(input.message);
			return Effect.void;
		});

	const list = (): ReadonlyArray<BridgeDescriptor> => {
		const active: BridgeDescriptor[] = [];
		for (const owner of owners.values()) {
			if (owner.closed) continue;
			active.push({
				name: owner.name,
				attachmentId: owner.attachmentId,
				connectionKey: owner.connectionKey,
				exposure: owner.exposure,
				timeout: owner.timeout,
				...(owner.description === undefined ? {} : { description: owner.description }),
			});
		}
		return active;
	};

	const openTransport = (input: OpenTransportInput): Effect.Effect<Transport, ConnectError> =>
		Effect.suspend(() => {
			const owner = owners.get(input.name);
			if (owner === undefined || owner.closed) {
				return Effect.fail(
					new ConnectError({ server: input.name, message: `MCP bridge "${input.name}" is not attached` }),
				);
			}
			let started = false;
			const closeHandle = (reason?: string) => {
				if (handle.closed) return;
				handle.closed = true;
				if (owner.transports.get(input.sessionId) === handle) {
					owner.transports.delete(input.sessionId);
				}
				if (!owner.closed) {
					Queue.offerUnsafe(owner.queue, { _tag: "Close", sessionId: input.sessionId });
				}
				if (reason !== undefined) {
					transport.onerror?.(new Error(reason));
				}
				transport.onclose?.();
			};
			const transport: Transport = {
				start: () => {
					if (handle.closed || owner.closed) {
						return Promise.reject(new Error(`MCP bridge "${input.name}" is closed`));
					}
					started = true;
					return Promise.resolve();
				},
				send: (message: JSONRPCMessage) => {
					if (handle.closed || !started || owner.closed) {
						return Promise.reject(new Error(`MCP bridge "${input.name}" is not connected`));
					}
					const offered = Queue.offerUnsafe(owner.queue, {
						_tag: "Request",
						sessionId: input.sessionId,
						...(handle.threadId === undefined ? {} : { threadId: handle.threadId }),
						message: message as Schema.Json,
					});
					if (!offered) {
						closeHandle("MCP bridge stream closed");
						return Promise.reject(new Error(`MCP bridge "${input.name}" stream closed`));
					}
					return Promise.resolve();
				},
				close: () => {
					closeHandle();
					return Promise.resolve();
				},
			};
			const handle: SessionHandle = {
				sessionId: input.sessionId,
				threadId: input.threadId,
				transport,
				closed: false,
				deliver: (message) => {
					if (handle.closed) return;
					transport.onmessage?.(message as JSONRPCMessage);
				},
				close: closeHandle,
			};
			const prior = owner.transports.get(input.sessionId);
			owner.transports.set(input.sessionId, handle);
			if (prior !== undefined) {
				prior.close("MCP bridge transport replaced");
			}
			return Effect.succeed(transport);
		});

	const setThread = (name: string, sessionId: SessionID, threadId: ThreadID) => {
		const owner = owners.get(name);
		if (owner === undefined || owner.closed) return;
		const handle = owner.transports.get(sessionId);
		if (handle !== undefined && !handle.closed) {
			handle.threadId = threadId;
		}
	};

	return { attach, send, list, openTransport, setThread };
};

export const layer = Layer.sync(Service, make);
