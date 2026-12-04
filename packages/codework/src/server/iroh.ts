import { Global } from "@codeworksh/harness/effect";
import { Iroh as Wire } from "@codeworksh/schema/iroh";
import { Jws } from "@codeworksh/schema/jws";
import { NodeServices } from "@effect/platform-node";
import type { BiStream, Connection, Endpoint, Incoming } from "@number0/iroh";
import { Config, Context, Deferred, Effect, Layer, Option, Schema, Scope, Semaphore } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import * as MachineFile from "../machine/file.ts";
import * as MachineRelay from "../machine/relay.ts";
import * as Authority from "./authority.ts";
import * as Door from "./door.ts";
import loadBinding, { type Binding } from "./iroh-binding.ts";
import * as Pairing from "./pairing.ts";

const ALPN_BYTES = Array.from(new TextEncoder().encode(Wire.ALPN));
const CHUNK = 64 * 1024;
const MAX_HANDSHAKES = 32;
const MAX_HANDSHAKES_PER_PEER = 2;
const HANDSHAKE_DEADLINE = "10 seconds";
const STALL_TIMEOUT = "60 seconds";
const FLUSH_TIMEOUT = "5 seconds";
const CLOSE_CODE = 1008n;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const decodeHello = Schema.decodeUnknownEffect(Schema.fromJsonString(Wire.Hello));
const encodeHello = Schema.encodeSync(Schema.fromJsonString(Wire.Hello));
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Wire.Reply));
const encodeReply = Schema.encodeSync(Schema.fromJsonString(Wire.Reply));

export class IrohError extends Schema.TaggedError<IrohError>()("Iroh.IrohError", {
	reason: Schema.String,
	message: Schema.String,
}) {}

/** Test hooks: `offline` binds loopback with relays disabled; `load` overrides the native binding loader. */
export interface TestingConfig {
	readonly offline: boolean;
	readonly load: typeof loadBinding;
	readonly watch?: (endpoint: Endpoint) => void;
}

export const Testing = Context.Reference<TestingConfig>("@codeworksh/cli/server/iroh/Testing", {
	defaultValue: () => ({ offline: false, load: loadBinding }),
});

/** Live Iroh listener state for this server (empty when the native binding is absent). */
export class Service extends Context.Service<
	Service,
	{
		readonly endpointId: Effect.Effect<string | null>;
		readonly homeRelayUrl: Effect.Effect<string | null>;
		readonly directAddrs: Effect.Effect<ReadonlyArray<string>>;
	}
>()("@codeworksh/cli/server/iroh/Service") {}

/** No-op Iroh service used when the native binding is absent or disabled. */
export const disabled = Layer.succeed(
	Service,
	Service.of({
		endpointId: Effect.succeed(null),
		homeRelayUrl: Effect.succeed(null),
		directAddrs: Effect.succeed([]),
	}),
);

interface FrameReader {
	readonly read: (maxBytes: number) => Effect.Effect<Uint8Array, IrohError>;
}

const readChunk = (stream: BiStream, onAbort?: () => void): Effect.Effect<ReadonlyArray<number>, IrohError> =>
	Effect.callback<ReadonlyArray<number>, IrohError>((resume) => {
		let settled = false;
		stream.recv.read(CHUNK).then(
			(chunk) => {
				if (settled) return;
				settled = true;
				resume(Effect.succeed(chunk));
			},
			(cause) => {
				if (settled) return;
				settled = true;
				resume(Effect.fail(new IrohError({ reason: "closed", message: String(cause) })));
			},
		);
		return Effect.sync(() => {
			settled = true;
			onAbort?.();
		});
	});

const makeFrameReader = (stream: BiStream, onAbort?: () => void): FrameReader => {
	let held = new Uint8Array(0);
	let offset = 0;
	let end = 0;

	const fill = (needed: number) =>
		Effect.gen(function* () {
			while (end - offset < needed) {
				const chunk = yield* readChunk(stream, onAbort);
				if (chunk.length === 0) {
					return yield* new IrohError({ reason: "closed", message: "Stream closed" });
				}
				if (held.length - end < chunk.length) {
					const next = new Uint8Array(Math.max(needed, end - offset + chunk.length));
					next.set(held.subarray(offset, end));
					held = next;
					end -= offset;
					offset = 0;
				}
				held.set(chunk, end);
				end += chunk.length;
			}
		});

	return {
		read: (maxBytes) =>
			Effect.gen(function* () {
				yield* fill(4);
				const view = new DataView(held.buffer, held.byteOffset + offset, 4);
				const length = view.getUint32(0, false);
				if (length === 0 || length > maxBytes) {
					return yield* new IrohError({
						reason: "frame_too_large",
						message: `Invalid frame length ${length} (max ${maxBytes})`,
					});
				}
				yield* fill(4 + length);
				const frame = held.slice(offset + 4, offset + 4 + length);
				offset += 4 + length;
				if (offset === end) {
					offset = 0;
					end = 0;
				}
				return frame;
			}),
	};
};

interface FrameWriter {
	readonly write: (payload: Uint8Array) => Effect.Effect<void, IrohError>;
	readonly flush: Effect.Effect<void>;
}

const makeFrameWriter = (stream: BiStream): FrameWriter => {
	const lock = Semaphore.makeUnsafe(1);
	const write = (payload: Uint8Array) =>
		lock.withPermits(1)(
			Effect.gen(function* () {
				if (payload.length > Wire.MAX_FRAME) {
					return yield* new IrohError({
						reason: "frame_too_large",
						message: `Frame length ${payload.length} exceeds ${Wire.MAX_FRAME}`,
					});
				}
				const framed = new Uint8Array(4 + payload.length);
				new DataView(framed.buffer).setUint32(0, payload.length, false);
				framed.set(payload, 4);
				yield* Effect.tryPromise({
					try: () => stream.send.writeAll(Array.from(framed)),
					catch: (cause) => new IrohError({ reason: "write_failed", message: String(cause) }),
				}).pipe(
					Effect.timeoutOrElse({
						duration: STALL_TIMEOUT,
						orElse: () => Effect.fail(new IrohError({ reason: "timeout", message: "Write timed out" })),
					}),
				);
			}),
		);

	const flush = Effect.tryPromise(async () => {
		await stream.send.finish();
		await stream.send.stopped();
	}).pipe(Effect.timeoutOption(FLUSH_TIMEOUT), Effect.ignore);

	return { write, flush };
};

const closeSocketError = (code = 1000, closeReason?: string) =>
	new Socket.SocketError({
		reason: new Socket.SocketCloseError({
			code,
			...(closeReason === undefined ? {} : { closeReason }),
		}),
	});

/** Wraps an admitted framed `BiStream` as an Effect `Socket.Socket` carrying NDJSON RPC messages. */
const toSocket = (reader: FrameReader, writer: FrameWriter, drop: () => void): Socket.Socket => {
	let ended = false;
	const end = () => {
		ended = true;
		drop();
	};
	return Socket.make({
		reader: Effect.gen(function* () {
			if (ended) return yield* closeSocketError(1000, "closed");
			const closed = yield* Deferred.make<void>();
			yield* Scope.addFinalizerExit(yield* Effect.scope, () =>
				Deferred.succeed(closed, undefined).pipe(Effect.andThen(Effect.sync(end))),
			);
			const pull = Effect.raceFirst(
				reader.read(Wire.MAX_FRAME).pipe(
					Effect.map((frame) => [frame] as const),
					Effect.mapError((error) => {
						ended = true;
						return closeSocketError(1000, error.message);
					}),
				),
				Deferred.await(closed).pipe(Effect.andThen(Effect.fail(closeSocketError(1000, "closed")))),
			);
			return {
				pull,
				upgrade: Socket.SocketUpgradeError.unsupported,
			};
		}),
		writer: Effect.succeed({
			write: (chunk) => {
				if (Socket.isCloseEvent(chunk)) {
					return Effect.sync(end);
				}
				const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
				return writer
					.write(bytes)
					.pipe(
						Effect.mapError(
							(cause) => new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
						),
					);
			},
			writeAll: (chunks) =>
				Effect.forEach(
					chunks,
					(chunk) => {
						const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
						return writer
							.write(bytes)
							.pipe(
								Effect.mapError(
									(cause) => new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
								),
							);
					},
					{ discard: true },
				),
		}),
	});
};

const parseRelays = (raw: string): ReadonlyArray<string> =>
	raw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);

const bindEndpoint = (
	binding: Binding,
	options: {
		readonly seed: Uint8Array;
		readonly alpns?: ReadonlyArray<Array<number>>;
		readonly relays?: ReadonlyArray<string>;
		readonly offline?: boolean;
	},
) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: async () => {
				const builder = binding.Endpoint.builder();
				builder.applyMinimal();
				if (options.offline === true) {
					builder.relayMode(binding.RelayMode.disabled());
					builder.bindAddr("127.0.0.1:0");
				} else if (options.relays !== undefined && options.relays.length > 0) {
					builder.relayMode(binding.RelayMode.customFromUrls([...options.relays]));
				} else {
					builder.relayMode(binding.RelayMode.disabled());
				}
				builder.secretKey(Array.from(options.seed));
				if (options.alpns !== undefined) builder.alpns([...options.alpns]);
				return builder.bind();
			},
			catch: (cause) => new IrohError({ reason: "bind_failed", message: String(cause) }),
		}),
		(endpoint) =>
			Effect.promise(() => (endpoint.isClosed() ? Promise.resolve() : endpoint.close())).pipe(Effect.ignore),
	);

/**
 * Binds the machine's Iroh endpoint with its `machine.json` identity key (`ALPN = "codeworkrpc/1"`)
 * and serves the three admissions (`pair`, `device`, `actor`) into `Door.Transport`. If `@number0/iroh`
 * is missing on this platform, logs a warning and degrades cleanly to WebSocket-only serving.
 */
export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const global = yield* Global.Service;
		const testing = yield* Testing;
		const pairing = yield* Pairing.Service;
		const authority = yield* Authority.Service;
		const connections = yield* Door.Connections;
		const transport = yield* Door.Transport;
		const relaysEnv = yield* Config.String("CODEWORK_IROH_RELAYS").pipe(Config.option, Effect.orDie);
		// The environment overrides Relay's list, for development, tests and self-hosted relays.
		const configuredRelays = testing.offline
			? []
			: Option.isSome(relaysEnv)
				? parseRelays(relaysEnv.value)
				: yield* MachineRelay.irohRelays(global.home).pipe(Effect.provide(NodeServices.layer));

		const binding = yield* Effect.tryPromise(() => testing.load()).pipe(Effect.orElseSucceed(() => undefined));
		if (binding === undefined) {
			yield* Effect.logWarning("Iroh native binding unavailable; serving over WebSocket only");
			return Service.of({
				endpointId: Effect.succeed(null),
				homeRelayUrl: Effect.succeed(null),
				directAddrs: Effect.succeed([]),
			});
		}

		const identity = yield* MachineFile.identity(global.home).pipe(
			Effect.provide(NodeServices.layer),
			Effect.catch((error) =>
				Effect.logWarning("Could not load machine identity for Iroh listener", error).pipe(Effect.as(undefined)),
			),
		);
		if (identity === undefined) {
			return Service.of({
				endpointId: Effect.succeed(null),
				homeRelayUrl: Effect.succeed(null),
				directAddrs: Effect.succeed([]),
			});
		}

		const seed = yield* Jws.seedOf(identity.key).pipe(Effect.orDie);
		const bound = yield* bindEndpoint(binding, {
			seed,
			alpns: [ALPN_BYTES],
			relays: configuredRelays,
			offline: testing.offline,
		}).pipe(
			Effect.catch((error) =>
				Effect.logWarning("Could not bind Iroh endpoint; serving over WebSocket only", error).pipe(
					Effect.as(undefined),
				),
			),
		);
		if (bound === undefined) {
			return Service.of({
				endpointId: Effect.succeed(null),
				homeRelayUrl: Effect.succeed(null),
				directAddrs: Effect.succeed([]),
			});
		}

		testing.watch?.(bound);
		let currentRelay: string | null = bound.addr().relayUrl() ?? configuredRelays[0] ?? null;
		// NAPI-RS invokes watchHomeRelay with (err, relayUrls) at runtime despite its .d.ts typing.
		const onRelay = (first: unknown, second?: unknown) => {
			const urls = Array.isArray(first) ? first : Array.isArray(second) ? second : undefined;
			if (urls === undefined) return;
			currentRelay = (typeof urls[0] === "string" ? urls[0] : undefined) ?? configuredRelays[0] ?? null;
		};
		const relayWatch = bound.watchHomeRelay(onRelay);
		yield* Effect.addFinalizer(() => Effect.promise(() => relayWatch.stop()).pipe(Effect.ignore));

		const globalHandshakes = Semaphore.makeUnsafe(MAX_HANDSHAKES);
		const peerHandshakes = new Map<string, number>();

		const sendReply = (writer: FrameWriter, reply: Wire.Reply) =>
			writer.write(encoder.encode(encodeReply(reply))).pipe(Effect.ignore);

		const handleIncoming = (incoming: Incoming) =>
			Effect.gen(function* () {
				const drop = (conn: Connection) => () => {
					try {
						conn.close(CLOSE_CODE, []);
					} catch {
						// Already closed.
					}
				};

				const handshakeResult = yield* globalHandshakes.withPermitsIfAvailable(1)(
					Effect.gen(function* () {
						const connection = yield* Effect.acquireRelease(
							Effect.tryPromise(async (signal) => {
								const conn = await (await incoming.accept()).connect();
								// Native handshake keeps running if Effect timed out; close it immediately.
								if (signal.aborted) conn.close(CLOSE_CODE, []);
								return conn;
							}).pipe(Effect.timeout(HANDSHAKE_DEADLINE)),
							(conn) => Effect.sync(drop(conn)),
						);

						const remoteId = connection.remoteId().toString();
						const active = peerHandshakes.get(remoteId) ?? 0;
						if (active >= MAX_HANDSHAKES_PER_PEER) {
							connection.close(CLOSE_CODE, []);
							return undefined;
						}
						peerHandshakes.set(remoteId, active + 1);

						return yield* Effect.gen(function* () {
							const stream = yield* Effect.tryPromise(() => connection.acceptBi()).pipe(
								Effect.timeout(HANDSHAKE_DEADLINE),
							);
							const reader = makeFrameReader(stream, drop(connection));
							const writer = makeFrameWriter(stream);

							const firstBytes = yield* reader
								.read(Wire.MAX_FIRST_FRAME)
								.pipe(Effect.timeout(HANDSHAKE_DEADLINE));
							const parsedHello = yield* decodeHello(decoder.decode(firstBytes)).pipe(Effect.option);
							if (Option.isNone(parsedHello)) {
								yield* sendReply(writer, { type: "refused", reason: "invalid_hello" });
								yield* writer.flush;
								return undefined;
							}
							const hello = parsedHello.value;
							const remoteKey = yield* Jws.publicOfEndpoint(remoteId).pipe(Effect.option);
							if (Option.isNone(remoteKey)) {
								yield* sendReply(writer, { type: "refused", reason: "invalid_key" });
								yield* writer.flush;
								return undefined;
							}

							switch (hello.kind) {
								case "pair": {
									const device = yield* pairing.exchange(hello.code, hello.label, remoteKey.value, true);
									if (device === undefined) {
										yield* sendReply(writer, { type: "refused", reason: "invalid_code" });
									} else {
										yield* sendReply(writer, { type: "paired", id: device.id });
									}
									yield* writer.flush;
									return undefined;
								}
								case "device": {
									const ok = yield* pairing.admit(hello.device, remoteKey.value);
									if (!ok) {
										yield* sendReply(writer, { type: "refused", reason: "unauthorized" });
										yield* writer.flush;
										return undefined;
									}
									const key = yield* connections.open({ kind: "device", id: hello.device });
									yield* sendReply(writer, { type: "welcome", principal: "device" });
									return { key, connection, reader, writer, actor: undefined } as const;
								}
								case "actor": {
									const decision = yield* authority.admit(remoteId, hello.actor);
									if (!decision.allowed) {
										yield* sendReply(writer, { type: "refused", reason: "forbidden" });
										yield* writer.flush;
										return undefined;
									}
									const key = yield* connections.open({
										kind: "actor",
										actor: hello.actor,
										name: decision.name,
									});
									yield* sendReply(writer, { type: "welcome", principal: "actor" });
									return {
										key,
										connection,
										reader,
										writer,
										actor: { endpoint: remoteId, ref: hello.actor },
									} as const;
								}
							}
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									const count = (peerHandshakes.get(remoteId) ?? 1) - 1;
									if (count <= 0) peerHandshakes.delete(remoteId);
									else peerHandshakes.set(remoteId, count);
								}),
							),
						);
					}),
				);

				if (Option.isNone(handshakeResult)) {
					yield* Effect.promise(() => incoming.refuse()).pipe(Effect.ignore);
					return;
				}
				const admitted = handshakeResult.value;
				if (admitted === undefined) return;

				const socket = toSocket(admitted.reader, admitted.writer, drop(admitted.connection));
				yield* Effect.scoped(
					Effect.gen(function* () {
						if (admitted.actor !== undefined) {
							yield* Effect.forkScoped(
								authority.watch(admitted.key, admitted.actor.endpoint, admitted.actor.ref).pipe(
									// However the watch ends, a defect included, the connection never stays open unwatched.
									Effect.ensuring(connections.end(admitted.key)),
								),
							);
						}
						yield* connections.run(admitted.key, Effect.scoped(transport.attach(socket, admitted.key)));
					}),
				);
			}).pipe(Effect.scoped, Effect.ignore);

		yield* Effect.forkScoped(
			Effect.gen(function* () {
				while (true) {
					const incoming = yield* Effect.tryPromise(() => bound.acceptNext());
					if (incoming === null) return;
					yield* Effect.forkScoped(handleIncoming(incoming));
				}
			}).pipe(Effect.ignore),
		);
		// Close before scope finalizers await the accept fiber, since acceptNext() only resolves once closed.
		yield* Effect.addFinalizer(() =>
			Effect.promise(() => (bound.isClosed() ? Promise.resolve() : bound.close())).pipe(Effect.ignore),
		);

		return Service.of({
			endpointId: Effect.sync(() => bound.id().toString()),
			homeRelayUrl: Effect.sync(() => bound.addr().relayUrl() ?? currentRelay),
			directAddrs: Effect.sync(() => bound.addr().directAddresses()),
		});
	}),
);

// ---------------------------------------------------------------------------
// Iroh Client Carrier (used by desktop apps/server and Slice 2/3 E2E suites)
// ---------------------------------------------------------------------------

export interface DialTarget {
	readonly endpointId: string;
	readonly relayUrl?: string | null;
	readonly directAddrs?: ReadonlyArray<string>;
}

export interface ClientEndpoint {
	readonly endpoint: Endpoint;
	readonly binding: Binding;
	readonly endpointId: string;
}

/** Binds a client-side Iroh endpoint backed by a 32-byte Ed25519 seed (typically a device key). */
export const bindClient = Effect.fn("Iroh.bindClient")(function* (options: {
	readonly seed: Uint8Array;
	readonly relays?: ReadonlyArray<string>;
	readonly offline?: boolean;
}) {
	const testing = yield* Testing;
	const binding = yield* Effect.tryPromise({
		try: () => testing.load(),
		catch: (cause) => new IrohError({ reason: "binding_unavailable", message: String(cause) }),
	});
	if (binding === undefined) {
		return yield* new IrohError({ reason: "binding_unavailable", message: "Iroh native binding is not available" });
	}
	const endpoint = yield* bindEndpoint(binding, {
		seed: options.seed,
		...(options.relays === undefined ? {} : { relays: options.relays }),
		offline: options.offline ?? testing.offline,
	});
	return { endpoint, binding, endpointId: endpoint.id().toString() } satisfies ClientEndpoint;
});

const toEndpointAddr = (binding: Binding, target: DialTarget) =>
	new binding.EndpointAddr(
		binding.EndpointId.fromString(target.endpointId),
		target.relayUrl ?? null,
		target.directAddrs !== undefined && target.directAddrs.length > 0 ? [...target.directAddrs] : null,
	);

const dialStream = (client: ClientEndpoint, target: DialTarget) =>
	Effect.gen(function* () {
		const addr = toEndpointAddr(client.binding, target);
		const connection = yield* Effect.acquireRelease(
			Effect.tryPromise({
				try: async (signal) => {
					const conn = await client.endpoint.connect(addr, ALPN_BYTES);
					if (signal.aborted) conn.close(CLOSE_CODE, []);
					return conn;
				},
				catch: (cause) => new IrohError({ reason: "connect_failed", message: String(cause) }),
			}).pipe(
				Effect.timeoutOrElse({
					duration: HANDSHAKE_DEADLINE,
					orElse: () => Effect.fail(new IrohError({ reason: "timeout", message: "Iroh connect timed out" })),
				}),
			),
			(conn) =>
				Effect.sync(() => {
					try {
						conn.close(CLOSE_CODE, []);
					} catch {
						// Already closed.
					}
				}),
		);
		const stream = yield* Effect.tryPromise({
			try: () => connection.openBi(),
			catch: (cause) => new IrohError({ reason: "stream_failed", message: String(cause) }),
		}).pipe(
			Effect.timeoutOrElse({
				duration: HANDSHAKE_DEADLINE,
				orElse: () => Effect.fail(new IrohError({ reason: "timeout", message: "Opening stream timed out" })),
			}),
		);
		const drop = () => {
			try {
				connection.close(CLOSE_CODE, []);
			} catch {
				// Already closed.
			}
		};
		return { connection, stream, reader: makeFrameReader(stream, drop), writer: makeFrameWriter(stream) };
	});

/** Exchanges a one-time pairing code over Iroh, binding `client`'s endpoint key as a paired device. */
export const pair = Effect.fn("Iroh.pair")(function* (options: {
	readonly client: ClientEndpoint;
	readonly target: DialTarget;
	readonly code: string;
	readonly label: string;
}) {
	return yield* Effect.scoped(
		Effect.gen(function* () {
			const { reader, writer } = yield* dialStream(options.client, options.target);
			const hello: Wire.Hello = {
				type: "hello",
				protocol: 1,
				kind: "pair",
				code: options.code,
				label: options.label,
			};
			yield* writer.write(encoder.encode(encodeHello(hello)));
			const replyBytes = yield* reader.read(Wire.MAX_FIRST_FRAME).pipe(
				Effect.timeoutOrElse({
					duration: HANDSHAKE_DEADLINE,
					orElse: () => Effect.fail(new IrohError({ reason: "timeout", message: "Pairing reply timed out" })),
				}),
			);
			const reply = yield* decodeReply(decoder.decode(replyBytes)).pipe(
				Effect.mapError((cause) => new IrohError({ reason: "invalid_reply", message: String(cause) })),
			);
			if (reply.type === "paired") return { id: reply.id };
			return yield* new IrohError({
				reason: reply.type === "refused" ? reply.reason : "unexpected_reply",
				message: reply.type === "refused" ? `Pairing refused: ${reply.reason}` : "Unexpected pairing reply",
			});
		}),
	);
});

/** Opens an authenticated RPC socket (`device` or `actor`) to a remote machine over Iroh. */
export const connect = Effect.fn("Iroh.connect")(function* (options: {
	readonly client: ClientEndpoint;
	readonly target: DialTarget;
	readonly hello: Extract<Wire.Hello, { readonly kind: "device" | "actor" }>;
}) {
	const { connection, reader, writer } = yield* dialStream(options.client, options.target);
	yield* writer.write(encoder.encode(encodeHello(options.hello)));
	const replyBytes = yield* reader.read(Wire.MAX_FIRST_FRAME).pipe(
		Effect.timeoutOrElse({
			duration: HANDSHAKE_DEADLINE,
			orElse: () => Effect.fail(new IrohError({ reason: "timeout", message: "Handshake reply timed out" })),
		}),
	);
	const reply = yield* decodeReply(decoder.decode(replyBytes)).pipe(
		Effect.mapError((cause) => new IrohError({ reason: "invalid_reply", message: String(cause) })),
	);
	if (reply.type !== "welcome") {
		return yield* new IrohError({
			reason: reply.type === "refused" ? reply.reason : "unexpected_reply",
			message: reply.type === "refused" ? `Connection refused: ${reply.reason}` : "Unexpected handshake reply",
		});
	}
	const socket = toSocket(reader, writer, () => {
		try {
			connection.close(CLOSE_CODE, []);
		} catch {
			// Already closed.
		}
	});
	return { principal: reply.principal, socket, connection };
});

/** Builds an Effect `RpcClient.Protocol` layer over an authenticated Iroh stream. */
export const rpcLayer = (options: {
	readonly client: ClientEndpoint;
	readonly target: DialTarget;
	readonly hello: Extract<Wire.Hello, { readonly kind: "device" | "actor" }>;
}): Layer.Layer<RpcClient.Protocol, IrohError> =>
	Layer.unwrap(
		Effect.map(connect(options), ({ socket }) =>
			RpcClient.layerProtocolSocket().pipe(
				Layer.provide(Layer.succeed(Socket.Socket, socket)),
				Layer.provide(RpcSerialization.layerNdjson),
			),
		),
	);
