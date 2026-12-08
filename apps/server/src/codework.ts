import { Host as Mirror } from "@codeworksh/schema/host";
import { Codework as Client } from "@codeworksh/widget/backend";
import { NodeSocket } from "@effect/platform-node";
import { Deferred, Duration, Effect, FileSystem, Latch, Layer, Option, Schedule, Schema, Scope, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
/* @effect-diagnostics nodeBuiltinImport:off -- a home's registration is a file path. */
import path from "node:path";
import { CodeworkUnavailable, HostError } from "@codeworksh/contract";
import { Door } from "@codeworksh/schema/door";
import { Pairing } from "./pairing.ts";
import { Servers } from "./servers.ts";

/** How a running server advertises itself: `<home>/service.json`, written by `codework serve`. */
const Registration = Schema.fromJsonString(
	Schema.Struct({
		pid: Schema.Int,
		version: Schema.String,
		url: Schema.String,
		port: Schema.Int,
		/** The home's token, offered as the socket opens. */
		token: Schema.String,
	}),
);

/** The server `<home>/service.json` names, read fresh; a missing or unreadable file is none. */
export const registrationAt = (home: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return yield* fs
			.readFileString(path.join(home, "service.json"))
			.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Registration)), Effect.option);
	});

/** Where a server is reached, and the credential its door takes: the home's token, or a ticket. */
interface Target {
	readonly url: string;
	readonly token: string | undefined;
}

/**
 * A socket to the server `target` reads, read afresh on every open, so its URL and token always
 * belong to the same server: a restarted one may have another port.
 */
const open = <R>(
	target: Effect.Effect<Target, Socket.SocketError, R>,
	options?: { readonly openTimeout?: Duration.Input },
) =>
	Socket.WebSocketConstructor.use((make) =>
		Socket.fromWebSocket(
			Effect.acquireRelease(
				Effect.map(target, ({ url, token }) => make(url, Door.protocols(token))),
				(ws) => Effect.sync(() => ws.close(1000)),
			),
			options,
		),
	);

/**
 * Whether a server lets this app in at `target`: its WebSocket opens. A registration's pid says
 * nothing here, since the server may run on another OS than this app, as one in WSL does for the
 * Windows app.
 */
export const reachable = (target: Target) =>
	open(Effect.succeed(target), { openTimeout: "2 seconds" }).pipe(
		Effect.flatMap((socket) => Effect.scoped(socket.reader)),
		Effect.isSuccess,
		Effect.provide(NodeSocket.layerWebSocketConstructor),
	);

/** The server the default server's home names: the one the app connects to. */
export const registration = Effect.gen(function* () {
	return yield* registrationAt(yield* (yield* Servers.Service).defaultHome);
});

/**
 * The connection ends when the home changes, as if the server went away: the client reconnects, and
 * so reads the new home's registration, and its callers resubscribe as after any drop.
 */
const endOnHomeChange = (socket: Socket.Socket, changes: Stream.Stream<string>): Socket.Socket => ({
	...socket,
	// Watched from when the connection opens, so a change between two reads still ends it.
	reader: Effect.gen(function* () {
		const reader = yield* socket.reader;
		const changed = yield* Deferred.make<void>();
		yield* Stream.runHead(changes).pipe(Effect.andThen(Deferred.succeed(changed, undefined)), Effect.forkScoped);
		const closed = Deferred.await(changed).pipe(
			Effect.andThen(Effect.fail(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }))),
		);
		return { ...reader, pull: reader.pull.pipe(Effect.raceFirst(closed)) };
	}),
});

/** A client over `socket`, which reconnects on its own. */
const connect = <R>(socket: Layer.Layer<Socket.Socket, never, R>) =>
	Layer.effect(Client, RpcClient.make(Mirror.Api, { flatten: true })).pipe(
		Layer.provide(RpcClient.layerProtocolSocket({ retryTransientErrors: true })),
		Layer.provide(socket.pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))),
		Layer.provide(RpcSerialization.layerNdjson),
		Layer.orDie,
	);

type Found = { readonly url: string; readonly token: string };

/**
 * What `registered` reads, waited for until there is one. The socket reads it while opening,
 * which Effect runs uninterruptibly; waiting there for a server to register would otherwise keep the
 * app server from ever shutting down.
 */
const waitFor = (registered: Effect.Effect<Option.Option<Found>>) =>
	registered.pipe(
		Effect.flatMap(Effect.fromOption),
		Effect.retry(Schedule.spaced("1 second")),
		Effect.orDie,
		Effect.interruptible,
	);

/** A client of the local server `registered` names, read on every connect. */
const local = <R>(
	registered: Effect.Effect<Option.Option<Found>, never, R>,
	wrap: (socket: Socket.Socket) => Effect.Effect<Socket.Socket, never, R> = Effect.succeed,
) =>
	Layer.unwrap(
		Effect.gen(function* () {
			const found = waitFor(Effect.provideContext(registered, yield* Effect.context<R>()));
			return connect(Layer.effect(Socket.Socket, open(found).pipe(Effect.flatMap(wrap))));
		}),
	);

/**
 * The app's connection to the default server. The registration is read on every connect, so a server
 * restarted on a new port, a new home or a new default is picked up without restarting this app;
 * until one is registered, connecting waits.
 */
export const layer = local(registration, (socket) =>
	Servers.Service.use((servers) => Effect.succeed(endOnHomeChange(socket, servers.homeChanges))),
);

const openError = (cause: unknown) =>
	new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) });

/**
 * Wraps a per-connection `acquire` into a reconnectable `Socket.Socket`: each `reader` acquisition
 * dials a fresh transport (direct WebSocket or Iroh) and binds `writer` to it while open.
 */
const reconnectingSocket = (
	acquire: Effect.Effect<
		{ readonly reader: Socket.Reader; readonly writer: Socket.Writer },
		Socket.SocketError,
		Scope.Scope
	>,
): Socket.Socket => {
	let currentWriter: Socket.Writer | undefined;
	const latch = Latch.makeUnsafe(false);

	return Socket.make({
		reader: Effect.gen(function* () {
			const scope = yield* Effect.scope;
			const { reader, writer } = yield* acquire.pipe(Effect.interruptible);
			currentWriter = writer;
			latch.openUnsafe();
			yield* Scope.addFinalizer(
				scope,
				Effect.sync(() => {
					if (currentWriter === writer) {
						currentWriter = undefined;
						latch.closeUnsafe();
					}
				}),
			);
			return reader;
		}),
		writer: Effect.succeed({
			write: (chunk) =>
				latch.await.pipe(
					Effect.andThen(
						Effect.suspend(() =>
							currentWriter === undefined
								? Effect.fail(
										new Socket.SocketError({
											reason: new Socket.SocketWriteError({ cause: "Socket closed" }),
										}),
									)
								: currentWriter.write(chunk),
						),
					),
				),
			writeAll: (chunks) =>
				latch.await.pipe(
					Effect.andThen(
						Effect.suspend(() =>
							currentWriter === undefined
								? Effect.fail(
										new Socket.SocketError({
											reason: new Socket.SocketWriteError({ cause: "Socket closed" }),
										}),
									)
								: currentWriter.writeAll(chunks),
						),
					),
				),
		}),
	});
};

/**
 * Dials a paired machine: tries its direct WebSocket URL first when it has one (keeping mismatch,
 * clock-skew and unpair semantics exact), and falls back to Iroh when no URL is set or the direct
 * route is unreachable.
 */
const pairedSocket = (row: Servers.RemoteRow) =>
	Effect.gen(function* () {
		const servers = yield* Servers.Service;
		const makeWs = yield* Socket.WebSocketConstructor;

		const dialWs = (url: string, device: string, machineKey: NonNullable<Servers.RemoteRow["machineKey"]>) =>
			Effect.gen(function* () {
				const answer = yield* Pairing.ticket(url, device, servers.deviceKey, machineKey).pipe(
					Effect.mapError((cause) => ({ _tag: "Transport" as const, cause })),
				);
				switch (answer._tag) {
					case "Ticket": {
						yield* servers.answered(row.id, null);
						const wsSocket = yield* open(Effect.succeed({ url, token: answer.ticket }), {
							openTimeout: "5 seconds",
						}).pipe(Effect.provideService(Socket.WebSocketConstructor, makeWs));
						const writer = yield* wsSocket.writer;
						const reader = yield* wsSocket.reader.pipe(
							Effect.mapError((cause) => ({ _tag: "Transport" as const, cause })),
						);
						return { reader, writer };
					}
					case "Stranger":
						yield* servers.answered(row.id, { kind: "machine", fingerprint: answer.fingerprint });
						return yield* Effect.fail({
							_tag: "Terminal" as const,
							error: openError("The address answers as a different Machine"),
						});
					case "Clock":
						yield* servers.answered(row.id, { kind: "clock", skew: answer.skew });
						return yield* Effect.fail({
							_tag: "Terminal" as const,
							error: openError("This computer's clock differs from the Machine's"),
						});
					case "Insecure":
						return yield* Effect.fail({
							_tag: "Insecure" as const,
							reason: answer.reason,
							error: openError(
								answer.reason === "public_peer"
									? "The Machine refused an unencrypted connection from a public IP address"
									: "The Machine refused an unencrypted connection",
							),
						});
					case "Refused":
						yield* servers.unpair(row.id, device);
						return yield* Effect.never;
				}
			});

		const dialIroh = (device: string, endpointId: string) =>
			Effect.gen(function* () {
				const { socket } = yield* servers.iroh
					.connect({
						target: { endpointId, relayUrl: row.irohRelayUrl },
						hello: { type: "hello", protocol: 1, kind: "device", device },
					})
					.pipe(
						Effect.catch((error) => {
							if (error.reason === "unauthorized") {
								return servers.unpair(row.id, device).pipe(Effect.andThen(Effect.never));
							}
							return Effect.fail(openError(error));
						}),
					);
				yield* servers.answered(row.id, null);
				const writer = yield* socket.writer;
				const reader = yield* socket.reader;
				return { reader, writer };
			});

		return reconnectingSocket(
			Effect.gen(function* () {
				const { device, machineKey, url, irohEndpointId, secureTransport } = row;
				if (device === null || machineKey === null) return yield* Effect.never;
				if (url !== null) {
					if (secureTransport && URL.parse(url)?.protocol !== "wss:") {
						// Never downgrade a machine paired over Iroh or wss:// to plain ws://.
						if (irohEndpointId !== null && servers.iroh.available) {
							return yield* dialIroh(device, irohEndpointId);
						}
						yield* servers.answered(row.id, { kind: "insecure", reason: "tls_required" });
						return yield* Effect.fail(openError("Refusing to downgrade an encrypted machine to plain ws://"));
					}
					type WsFallback =
						| {
								readonly _tag: "Insecure";
								readonly reason: Pairing.InsecureReason;
								readonly cause: Socket.SocketError;
						  }
						| { readonly _tag: "Fallback"; readonly cause: unknown };
					const wsAttempt = yield* dialWs(url, device, machineKey).pipe(
						Effect.map((ok) => ({ _tag: "Ok" as const, value: ok })),
						Effect.catch((failure): Effect.Effect<WsFallback, Socket.SocketError> =>
							failure._tag === "Terminal"
								? Effect.fail(failure.error)
								: failure._tag === "Insecure"
									? Effect.succeed({
											_tag: "Insecure" as const,
											reason: failure.reason,
											cause: failure.error,
										})
									: Effect.succeed({ _tag: "Fallback" as const, cause: failure.cause }),
						),
					);
					if (wsAttempt._tag === "Ok") return wsAttempt.value;
					if (irohEndpointId !== null && servers.iroh.available) {
						return yield* dialIroh(device, irohEndpointId).pipe(
							Effect.tapError(() =>
								wsAttempt._tag === "Insecure"
									? servers.answered(row.id, { kind: "insecure", reason: wsAttempt.reason })
									: Effect.void,
							),
						);
					}
					if (wsAttempt._tag === "Insecure") {
						yield* servers.answered(row.id, { kind: "insecure", reason: wsAttempt.reason });
					}
					return yield* Effect.fail(openError(wsAttempt.cause));
				}
				if (irohEndpointId === null || !servers.iroh.available) {
					return yield* Effect.fail(openError("No reachable route for paired machine"));
				}
				return yield* dialIroh(device, irohEndpointId);
			}),
		);
	});

/**
 * Dials a machine Relay vouches for, over Iroh only, as the signed-in account. An owner row must be
 * welcomed as the owner: everything the app does with it assumes full control.
 */
const actorSocket = (row: Servers.RemoteRow) =>
	Effect.gen(function* () {
		const servers = yield* Servers.Service;
		return reconnectingSocket(
			Effect.gen(function* () {
				const accountId = yield* servers.accountId;
				const { scope, irohEndpointId, irohRelayUrl } = row;
				if (accountId === null || scope === null || irohEndpointId === null || !servers.iroh.available) {
					return yield* Effect.never;
				}
				const { principal, socket } = yield* servers.iroh
					.connect({
						target: { endpointId: irohEndpointId, relayUrl: irohRelayUrl },
						hello: {
							type: "hello",
							protocol: 1,
							kind: "actor",
							actor: { id: accountId, scope },
						},
					})
					.pipe(
						Effect.tapError((error) =>
							error.reason === "forbidden" && row.accessMode === "member"
								? servers.rotateScope(row.id, scope).pipe(Effect.asVoid)
								: Effect.void,
						),
						Effect.mapError(openError),
					);
				if (row.accessMode === "owner" && principal !== "owner")
					return yield* Effect.fail(openError("The machine did not grant this account owner access"));
				const writer = yield* socket.writer;
				const reader = yield* socket.reader;
				return { reader, writer };
			}),
		);
	});

/**
 * A connection to one machine's server: a paired remote one tries its direct URL then Iroh, an
 * owner or member remote one uses Iroh only, and a local one reads its home's `service.json`.
 */
export const machine = (row: Servers.Row) =>
	row.kind === "remote"
		? connect(Layer.effect(Socket.Socket, row.accessMode === "paired" ? pairedSocket(row) : actorSocket(row)))
		: local(
				Effect.gen(function* () {
					return yield* registrationAt((yield* Servers.Service).homeOf(row).path);
				}),
			);

export interface CallOptions {
	/** How long the server has to answer; 5 seconds unless given. */
	readonly timeout?: Duration.Input;
}

/**
 * One call on behalf of the app's own RPC handlers. A server that is down, or of another build (a
 * reply this mirror cannot decode), surfaces as `CodeworkUnavailable`.
 */
export const call = <A, E>(use: (client: typeof Client.Service) => Effect.Effect<A, E>, options: CallOptions = {}) =>
	Client.use(use).pipe(
		Effect.timeout(options.timeout ?? "5 seconds"),
		Effect.catchCause(() => Effect.fail(unavailable())),
	);

const unavailable = () =>
	new CodeworkUnavailable({
		message:
			"No usable reply from the CodeWork server. Start one with codework service start; it may also be running a build older than this app.",
	});

/**
 * A stream on behalf of the app's own RPC handlers. A dropped connection, or a reply this mirror
 * cannot decode, ends it as `CodeworkUnavailable`, so its subscriber subscribes again.
 */
export const stream = <A, E>(use: (client: typeof Client.Service) => Stream.Stream<A, E>) =>
	Stream.unwrap(Client.use((client) => Effect.succeed(use(client)))).pipe(
		Stream.catchCause(() => Stream.fail(unavailable())),
	);

const isHostError = Schema.is(Mirror.HostError);

/** {@link call} for a host operation: the server's `HostError` reaches the app as its own, with its message. */
export const callHost = <A, E>(
	use: (client: typeof Client.Service) => Effect.Effect<A, E | Mirror.HostError>,
	options: CallOptions = {},
) =>
	call(
		(client) =>
			use(client).pipe(
				Effect.map((value) => ({ value })),
				Effect.catchIf(isHostError, (error) =>
					Effect.succeed({
						failed: new HostError(
							error.reason === undefined
								? { message: error.message }
								: { message: error.message, reason: error.reason },
						),
					}),
				),
			),
		options,
	).pipe(Effect.flatMap((reply) => ("failed" in reply ? Effect.fail(reply.failed) : Effect.succeed(reply.value))));

export * as Codework from "./codework.ts";
