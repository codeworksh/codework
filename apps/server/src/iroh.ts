import { Iroh as Wire } from "@codeworksh/schema/iroh";
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import type { BiStream, Connection, Endpoint } from "@number0/iroh";
import { Config, Context, Deferred, Duration, Effect, Layer, Option, Schema, Scope, Semaphore } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Socket } from "effect/socket";
import loadBinding from "./iroh-binding.ts";
import { Kv } from "./kv.ts";

const ALPN_BYTES = Array.from(new TextEncoder().encode(Wire.ALPN));
const CHUNK = 64 * 1024;
const HANDSHAKE_DEADLINE = "10 seconds";
const PAIR_CONNECT_DEADLINE = "35 seconds";
const STALL_TIMEOUT = "60 seconds";
const CLOSE_CODE = 1008n;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encodeHello = Schema.encodeEffect(Schema.fromJsonString(Wire.Hello));
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Wire.Reply));

export class IrohError extends Schema.TaggedError<IrohError>()("Server.IrohError", {
	reason: Schema.String,
	message: Schema.String,
}) {}

export interface DialTarget {
	readonly endpointId: string;
	readonly relayUrl?: string | null;
	readonly directAddrs?: ReadonlyArray<string>;
}

/** Test hooks: `offline` binds loopback with relays disabled; `directAddrsOf` supplies loopback addrs for offline tests. */
export interface TestingConfig {
	readonly offline: boolean;
	readonly load: typeof loadBinding;
	readonly directAddrsOf?: (endpointId: string) => ReadonlyArray<string> | undefined;
}

export const Testing = Context.Reference<TestingConfig>("@codeworksh/server/iroh/Testing", {
	defaultValue: () => ({ offline: false, load: loadBinding }),
});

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
	return { write };
};

const closeSocketError = (code = 1000, closeReason?: string) =>
	new Socket.SocketError({
		reason: new Socket.SocketCloseError({
			code,
			...(closeReason === undefined ? {} : { closeReason }),
		}),
	});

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
				if (Socket.isCloseEvent(chunk)) return Effect.sync(end);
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

const relaysStore = { package: "@codeworksh/server", key: "irohRelays" };
const isRelays = Schema.is(Relay.IrohRelays.fields.relays);

/**
 * The `iroh-relay` hosts Relay lists, cached so a start without Relay keeps the last list. Empty when
 * neither answers: the endpoint then binds without a relay.
 */
export const irohRelays = Effect.gen(function* () {
	const kv = yield* Kv.Service;
	const url = yield* Config.String("CODEWORK_RELAY_URL").pipe(Config.withDefault("https://relay.codework.sh"));
	const fetched = yield* HttpApiClient.make(Relay.Api, { baseUrl: url }).pipe(
		Effect.flatMap((api) => api.iroh.relays()),
		Effect.provide(FetchHttpClient.layer),
		Effect.timeout(Duration.seconds(5)),
		Effect.option,
	);
	if (Option.isSome(fetched)) {
		yield* kv.set(relaysStore.package, relaysStore.key, [...fetched.value.relays]);
		return fetched.value.relays;
	}
	yield* Effect.logWarning(`Relay at ${url} did not list iroh-relay hosts; using the last known list`);
	const cached = yield* kv.get(relaysStore.package, relaysStore.key);
	return Option.isSome(cached) && isRelays(cached.value) ? cached.value : [];
}).pipe(Effect.orDie);

const dropConnection = (conn: Connection) => () => {
	try {
		conn.close(CLOSE_CODE, []);
	} catch {
		// Already closed.
	}
};

/**
 * The app server's single Iroh client endpoint, keyed by the desktop's `deviceKey`. Degrades cleanly
 * when `@number0/iroh` is absent so local and direct WebSocket routes continue working.
 */
export class Service extends Context.Service<
	Service,
	{
		readonly available: boolean;
		readonly endpointId: string;
		/** Exchanges a one-time pairing code over Iroh, returning the paired device id and machine public key. */
		readonly pair: (options: {
			readonly target: DialTarget;
			readonly code: string;
			readonly label: string;
		}) => Effect.Effect<{ readonly id: string; readonly machine: Jws.PublicKey }, IrohError>;
		/** Opens an authenticated RPC socket (`device` or `actor`) to a remote machine over Iroh. */
		readonly connect: (options: {
			readonly target: DialTarget;
			readonly hello: Extract<Wire.Hello, { readonly kind: "device" | "actor" }>;
		}) => Effect.Effect<
			{ readonly principal: "device" | "actor"; readonly socket: Socket.Socket },
			IrohError,
			Scope.Scope
		>;
	}
>()("@codeworksh/server/iroh/Service") {}

/**
 * Builds the app server's Iroh client service bound to `deviceKey`, with `relays` (such as
 * {@link irohRelays}) unless `CODEWORK_IROH_RELAYS` overrides it; none when neither is given.
 */
export const layer = <R = never>(deviceKey: Jws.PrivateKey, relays?: Effect.Effect<ReadonlyArray<string>, never, R>) =>
	Layer.effect(
		Service,
		Effect.gen(function* () {
			const testing = yield* Testing;
			const relaysEnv = yield* Config.String("CODEWORK_IROH_RELAYS").pipe(Config.option, Effect.orDie);
			// The environment overrides Relay's list, for development, tests and self-hosted relays.
			const configuredRelays = testing.offline
				? []
				: Option.isSome(relaysEnv)
					? parseRelays(relaysEnv.value)
					: yield* relays ?? Effect.succeed([]);
			const endpointId = yield* Jws.irohEndpointId(deviceKey).pipe(Effect.orDie);

			const binding = yield* Effect.tryPromise(() => testing.load()).pipe(Effect.orElseSucceed(() => undefined));
			if (binding === undefined) {
				yield* Effect.logWarning("Iroh native binding unavailable; using direct WebSocket routes only");
				const unavailable = () =>
					Effect.fail(
						new IrohError({ reason: "unavailable", message: "Iroh transport is not available on this platform" }),
					);
				return Service.of({
					available: false,
					endpointId,
					pair: () => unavailable(),
					connect: () => unavailable(),
				});
			}

			const seed = yield* Jws.seedOf(deviceKey).pipe(Effect.orDie);
			const endpoint = yield* Effect.acquireRelease(
				Effect.tryPromise({
					try: async () => {
						const builder = binding.Endpoint.builder();
						builder.applyMinimal();
						if (testing.offline) {
							builder.relayMode(binding.RelayMode.disabled());
							builder.bindAddr("127.0.0.1:0");
						} else if (configuredRelays.length > 0) {
							builder.relayMode(binding.RelayMode.customFromUrls([...configuredRelays]));
						} else {
							builder.relayMode(binding.RelayMode.disabled());
						}
						builder.secretKey(Array.from(seed));
						return builder.bind();
					},
					catch: (cause) => new IrohError({ reason: "bind_failed", message: String(cause) }),
				}).pipe(
					Effect.catch((error) =>
						Effect.logWarning("Could not bind Iroh client endpoint; using direct routes only", error).pipe(
							Effect.as(undefined as Endpoint | undefined),
						),
					),
				),
				(ep) =>
					ep === undefined
						? Effect.void
						: Effect.promise(() => (ep.isClosed() ? Promise.resolve() : ep.close())).pipe(Effect.ignore),
			);

			if (endpoint === undefined) {
				const unavailable = () =>
					Effect.fail(new IrohError({ reason: "unavailable", message: "Iroh transport could not start" }));
				return Service.of({
					available: false,
					endpointId,
					pair: () => unavailable(),
					connect: () => unavailable(),
				});
			}

			const addrOf = (target: DialTarget) => {
				const direct = target.directAddrs ?? testing.directAddrsOf?.(target.endpointId);
				const relay = testing.offline ? null : (target.relayUrl ?? configuredRelays[0] ?? null);
				if (relay === null && (direct === undefined || direct.length === 0)) {
					throw new Error("No relay or direct address available for Iroh endpoint");
				}
				return new binding.EndpointAddr(
					binding.EndpointId.fromString(target.endpointId),
					relay,
					direct !== undefined && direct.length > 0 ? [...direct] : null,
				);
			};

			const dial = (
				target: DialTarget,
				connectDeadline: typeof HANDSHAKE_DEADLINE | typeof PAIR_CONNECT_DEADLINE = HANDSHAKE_DEADLINE,
			) =>
				Effect.gen(function* () {
					const addr = yield* Effect.try({
						try: () => addrOf(target),
						catch: (cause) => new IrohError({ reason: "invalid_target", message: String(cause) }),
					});
					const connection = yield* Effect.acquireRelease(
						Effect.tryPromise({
							try: async (signal) => {
								const conn = await endpoint.connect(addr, ALPN_BYTES);
								if (signal.aborted) conn.close(CLOSE_CODE, []);
								return conn;
							},
							catch: (cause) => new IrohError({ reason: "connect_failed", message: String(cause) }),
						}).pipe(
							Effect.timeoutOrElse({
								duration: connectDeadline,
								orElse: () =>
									Effect.fail(new IrohError({ reason: "timeout", message: "Iroh connect timed out" })),
							}),
						),
						(conn) => Effect.sync(dropConnection(conn)),
					);
					const stream = yield* Effect.tryPromise({
						try: () => connection.openBi(),
						catch: (cause) => new IrohError({ reason: "stream_failed", message: String(cause) }),
					}).pipe(
						Effect.timeoutOrElse({
							duration: HANDSHAKE_DEADLINE,
							orElse: () =>
								Effect.fail(new IrohError({ reason: "timeout", message: "Opening Iroh stream timed out" })),
						}),
					);
					const drop = dropConnection(connection);
					return { connection, reader: makeFrameReader(stream, drop), writer: makeFrameWriter(stream), drop };
				});

			const sendHello = (writer: FrameWriter, hello: Wire.Hello) =>
				encodeHello(hello).pipe(
					Effect.mapError((cause) => new IrohError({ reason: "encode_failed", message: String(cause) })),
					Effect.flatMap((json) => writer.write(encoder.encode(json))),
				);

			return Service.of({
				available: true,
				endpointId,
				pair: Effect.fn("Iroh.pair")(function* ({ target, code, label }) {
					const machine = yield* Jws.publicOfEndpoint(target.endpointId).pipe(
						Effect.mapError((cause) => new IrohError({ reason: "invalid_target", message: String(cause) })),
					);
					return yield* Effect.scoped(
						Effect.gen(function* () {
							const { reader, writer } = yield* dial(target, PAIR_CONNECT_DEADLINE);
							yield* sendHello(writer, { type: "hello", protocol: 1, kind: "pair", code, label });
							const replyBytes = yield* reader.read(Wire.MAX_FIRST_FRAME).pipe(
								Effect.timeoutOrElse({
									duration: HANDSHAKE_DEADLINE,
									orElse: () =>
										Effect.fail(new IrohError({ reason: "timeout", message: "Pairing reply timed out" })),
								}),
							);
							const reply = yield* decodeReply(decoder.decode(replyBytes)).pipe(
								Effect.mapError((cause) => new IrohError({ reason: "invalid_reply", message: String(cause) })),
							);
							if (reply.type === "paired") return { id: reply.id, machine };
							return yield* new IrohError({
								reason: reply.type === "refused" ? reply.reason : "unexpected_reply",
								message:
									reply.type === "refused" ? `Pairing refused: ${reply.reason}` : "Unexpected pairing reply",
							});
						}),
					);
				}),
				connect: Effect.fn("Iroh.connect")(function* ({ target, hello }) {
					const { reader, writer, drop } = yield* dial(target);
					yield* sendHello(writer, hello);
					const replyBytes = yield* reader.read(Wire.MAX_FIRST_FRAME).pipe(
						Effect.timeoutOrElse({
							duration: HANDSHAKE_DEADLINE,
							orElse: () =>
								Effect.fail(new IrohError({ reason: "timeout", message: "Handshake reply timed out" })),
						}),
					);
					const reply = yield* decodeReply(decoder.decode(replyBytes)).pipe(
						Effect.mapError((cause) => new IrohError({ reason: "invalid_reply", message: String(cause) })),
					);
					if (reply.type !== "welcome") {
						return yield* new IrohError({
							reason: reply.type === "refused" ? reply.reason : "unexpected_reply",
							message:
								reply.type === "refused" ? `Connection refused: ${reply.reason}` : "Unexpected handshake reply",
						});
					}
					return { principal: reply.principal, socket: toSocket(reader, writer, drop) };
				}),
			});
		}),
	);

export * as Iroh from "./iroh.ts";
