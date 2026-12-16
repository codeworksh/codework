import { Actor } from "@codeworksh/schema/actor";
import { Door as Knock } from "@codeworksh/schema/door";
import { Forwarded } from "@codeworksh/schema/forwarded";
import { Context, Deferred, Effect, Layer, Option, Predicate, Queue, Schema, Scope } from "effect";
import { Headers, HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import { Socket } from "effect/socket";
import * as Contract from "./contract.ts";
import * as Pairing from "./pairing.ts";
import * as Principal from "./principal.ts";

/**
 * How a caller gets in, and stays in only as long as it may. The door judges a socket's credential
 * once — on HTTP upgrade for WebSockets or on `Hello` for Iroh — and files the connection under a
 * key attached to every RPC request as {@link header}. The door overwrites any client-supplied
 * {@link header} after the client's own headers so no caller can claim another connection.
 */
export const header = "x-codework-connection";

interface Connection {
	readonly principal: Principal.Principal;
	readonly ended: Deferred.Deferred<void>;
}

/** The connections the door let in, by key. */
export class Connections extends Context.Service<
	Connections,
	{
		/** Files a connection for `principal`, answering its key. */
		readonly open: (principal: Principal.Principal) => Effect.Effect<string>;
		/** Who is on the connection `key` names; none once it ended. */
		readonly find: (key: string | undefined) => Principal.Principal | undefined;
		/** The keys of a device's open connections. */
		readonly device: (id: string) => ReadonlyArray<string>;
		/** The keys of all open Relay-admitted connections: owners and workspace members. */
		readonly actors: () => ReadonlyArray<string>;
		/** Ends a connection: its calls stop, and its socket closes. */
		readonly end: (key: string) => Effect.Effect<void>;
		/** Ends every open Relay-admitted connection immediately. */
		readonly endAllActors: Effect.Effect<void>;
		/** Runs an admitted connection's effect until it finishes or the connection is ended. */
		readonly run: <E, R>(key: string, effect: Effect.Effect<void, E, R>) => Effect.Effect<void, E, R>;
		/** Runs `effect`, an HTTP WebSocket upgrade's socket, until it finishes or the connection is ended. */
		readonly serve: <E, R>(
			key: string,
			effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
		) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>;
	}
>()("@codeworksh/cli/server/door/Connections") {}

export const layerConnections = Layer.sync(Connections, () => {
	const held = new Map<string, Connection>();
	const end = (key: string) =>
		Effect.suspend(() => {
			const connection = held.get(key);
			held.delete(key);
			return connection === undefined ? Effect.void : Deferred.succeed(connection.ended, undefined);
		});
	const actors = () =>
		[...held].flatMap(([key, { principal }]) =>
			principal.kind === "actor" || principal.kind === "owner" ? [key] : [],
		);
	return Connections.of({
		open: (principal) =>
			Effect.gen(function* () {
				const key = yield* Knock.make;
				held.set(key, { principal, ended: yield* Deferred.make<void>() });
				return key;
			}),
		find: (key) => (key === undefined ? undefined : held.get(key)?.principal),
		device: (id) =>
			[...held].flatMap(([key, { principal }]) => (principal.kind === "device" && principal.id === id ? [key] : [])),
		actors,
		end,
		endAllActors: Effect.suspend(() => Effect.forEach(actors(), end, { discard: true })),
		run: (key, effect) => {
			const connection = held.get(key);
			if (connection === undefined) return Effect.void;
			return Effect.raceFirst(effect, Deferred.await(connection.ended)).pipe(Effect.ensuring(end(key)));
		},
		serve: (key, effect) => {
			const connection = held.get(key);
			if (connection === undefined) return Effect.succeed(HttpServerResponse.empty({ status: 401 }));
			return Effect.raceFirst(
				effect,
				Deferred.await(connection.ended).pipe(Effect.as(HttpServerResponse.empty())),
			).pipe(Effect.ensuring(end(key)));
		},
	});
});

/** Attaches any admitted `Socket.Socket` (WebSocket or Iroh) to the shared RPC server protocol. */
export class Transport extends Context.Service<
	Transport,
	{
		readonly attach: (
			socket: Socket.Socket,
			key: string,
			upgradeHeaders?: ReadonlyArray<readonly [string, string]>,
		) => Effect.Effect<void, never, Scope.Scope>;
	}
>()("@codeworksh/cli/server/door/Transport") {}

/** Whether unencrypted non-loopback HTTP/WS traffic is permitted (`--allow-insecure-http`). */
export const AllowInsecureHttp = Context.Reference<boolean>("@codeworksh/cli/server/door/AllowInsecureHttp", {
	defaultValue: () => false,
});

const pathname = (request: HttpServerRequest.HttpServerRequest) => URL.parse(request.url, "http://localhost")?.pathname;

const tlsRequiredResponse = HttpServerResponse.jsonUnsafe(
	{
		error: "tls_required",
		message:
			"Plain HTTP/WebSocket from non-loopback peers is refused. Connect over Iroh, place a TLS proxy (such as tailscale serve, Caddy, or NGINX) in front of the server, or start the server with --allow-insecure-http.",
	},
	{ status: 426 },
);

const publicPeerResponse = HttpServerResponse.jsonUnsafe(
	{
		error: "public_peer",
		message:
			"Plain HTTP/WebSocket connections from public IP addresses are refused. Connect over Iroh, place a trusted TLS proxy in front of the server, or start the server with --allow-insecure-http.",
	},
	{ status: 403 },
);

/**
 * The listener's door before any upgrade: no browser origin is served, and non-loopback plain HTTP/WS
 * is refused unless TLS terminated at a trusted proxy or `--allow-insecure-http` is enabled. The
 * pairing routes take no socket credential here, as each checks its own. The socket takes the home's
 * token from a direct loopback peer (with no forwarding headers), or a live ticket, which it spends.
 */
export const listener = Layer.unwrap(
	Effect.gen(function* () {
		const token = yield* Principal.Token;
		const pairing = yield* Pairing.Service;
		const connections = yield* Connections;
		const trusted = yield* Pairing.TrustedProxy;
		const allowInsecureHttp = yield* AllowInsecureHttp;
		const caller = (offered: string, request: HttpServerRequest.HttpServerRequest) =>
			Knock.matches(offered, token)
				? Effect.succeed<Principal.Principal | undefined>(
						Forwarded.isLocal(request) ? { kind: "local" } : undefined,
					)
				: Effect.map(pairing.redeem(offered), (id) =>
						id === undefined ? undefined : ({ kind: "device", id } as const),
					);
		return Knock.layer({
			origins: [],
			admit: (offered, request) =>
				Effect.gen(function* () {
					const path = pathname(request);
					if (path === undefined) return undefined;
					const isPairing = request.method === "POST" && Pairing.paths.includes(path);
					const isRpc = request.method === "GET" && path === Contract.path;
					if (!isPairing && !isRpc) return undefined;
					const transport = Forwarded.checkTransport(request, { trusted, allowInsecureHttp });
					if (transport === "tls_required") return tlsRequiredResponse;
					if (transport === "public_peer") return publicPeerResponse;
					if (isPairing) return request;
					if (offered === undefined) return undefined;
					const principal = yield* caller(offered, request);
					if (principal === undefined) return undefined;
					const key = yield* connections.open(principal);
					return request.modify({ headers: Headers.set(request.headers, header, key) });
				}),
		});
	}),
);

const makeDefectEncoder = (codecFor: RpcSerialization.RpcSerialization["Service"]["codecFor"]) =>
	Schema.encodeUnknownSync(codecFor(Schema.Defect()));

/**
 * Shared RPC server protocol supporting both HTTP WebSocket upgrades and direct socket attachment
 * (Iroh). Strips any client-supplied connection header and appends the server-assigned key last so
 * no caller can spoof another connection.
 */
export const protocol = Layer.effectContext(
	Effect.gen(function* () {
		const serialization = yield* RpcSerialization.RpcSerialization;
		const connections = yield* Connections;
		const router = yield* HttpRouter.HttpRouter;
		const encodeDefect = makeDefectEncoder(serialization.codecFor);
		const disconnects = yield* Queue.make<number>();

		let clientId = 0;
		const clients = new Map<
			number,
			{ readonly write: (response: RpcMessage.FromServerEncoded) => Effect.Effect<void> }
		>();
		const clientIds = new Set<number>();
		let writeRequest!: (clientId: number, message: RpcMessage.FromClientEncoded) => Effect.Effect<void>;

		const attach = Effect.fnUntraced(function* (
			socket: Socket.Socket,
			key: string,
			upgradeHeaders: ReadonlyArray<readonly [string, string]> = [],
		) {
			const scope = yield* Effect.scope;
			const parser = serialization.makeUnsafe();
			const id = clientId++;
			yield* Scope.addFinalizerExit(scope, () => {
				clients.delete(id);
				clientIds.delete(id);
				return Queue.offer(disconnects, id);
			});

			const writer = yield* socket.writer;
			const write = (response: RpcMessage.FromServerEncoded) => {
				try {
					const encoded = parser.encode(response);
					if (encoded === undefined) return Effect.void;
					return Effect.orDie(writer.write(encoded));
				} catch (cause) {
					return Effect.orDie(writer.write(parser.encode(RpcMessage.ResponseDefectEncoded(encodeDefect(cause)))!));
				}
			};
			clients.set(id, { write });
			clientIds.add(id);

			const processData = (data: Uint8Array | string): Effect.Effect<void, Socket.SocketError> => {
				try {
					const decoded = parser.decode(data) as ReadonlyArray<RpcMessage.FromClientEncoded>;
					if (decoded.length === 0) return Effect.void;
					let index = 0;
					return Effect.whileLoop({
						while: () => index < decoded.length,
						body() {
							const message = decoded[index++]!;
							if (message._tag === "Request") {
								const merged = [...upgradeHeaders, ...message.headers].filter(
									([name]) => name.toLowerCase() !== header,
								);
								merged.push([header, key]);
								(message as { headers: ReadonlyArray<readonly [string, string]> }).headers = merged;
							}
							return writeRequest(id, message);
						},
						step: () => undefined,
					});
				} catch (cause) {
					if (Predicate.isTagged(cause, "MaxBufferSizeExceeded")) {
						return writer.write(
							new Socket.CloseEvent(1009, cause instanceof Error ? cause.message : "Buffer exceeded"),
						);
					}
					return writer.write(parser.encode(RpcMessage.ResponseDefectEncoded(encodeDefect(cause)))!);
				}
			};

			yield* Effect.gen(function* () {
				const { pull } = yield* socket.reader;
				while (true) {
					const frames = yield* pull;
					for (let i = 0; i < frames.length; i++) {
						yield* processData(frames[i]!);
					}
				}
			}).pipe(
				Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
				Effect.catchTag("SocketError", () => Effect.void),
			);
		});

		const rpcProtocol = yield* RpcServer.Protocol.make((writeRequest_) => {
			writeRequest = writeRequest_;
			return Effect.succeed({
				disconnects,
				send: (id, response) => {
					const client = clients.get(id);
					return client === undefined ? Effect.void : Effect.orDie(client.write(response));
				},
				end: () => Effect.void,
				clientIds: Effect.sync(() => clientIds),
				initialMessage: Effect.succeedNone,
				supportsAck: true,
				supportsTransferables: false,
				supportsSpanPropagation: true,
				supportsNotifications: true,
				codecFor: serialization.codecFor,
			});
		});

		yield* router.add("GET", Contract.path, (request) => {
			const key = request.headers[header] ?? "";
			return connections.serve(
				key,
				Effect.scoped(
					Effect.flatMap(Effect.orDie(request.upgrade), (socket) =>
						attach(socket, key, Object.entries(request.headers)),
					).pipe(Effect.as(HttpServerResponse.empty())),
				),
			);
		});

		return Context.make(RpcServer.Protocol, rpcProtocol).pipe(Context.add(Transport, Transport.of({ attach })));
	}),
);

/** The door on every call: verifies the connection is still open and enforces the actor read allowlist. */
export const rpc = Layer.effect(
	Principal.Door,
	Effect.gen(function* () {
		const connections = yield* Connections;
		return Principal.Door.of((effect, { headers, rpc }) => {
			const connectionKey = Option.getOrUndefined(Headers.get(headers, header));
			const principal = connections.find(connectionKey);
			if (principal === undefined || connectionKey === undefined) {
				return Effect.fail(new Principal.Unauthorized({ message: "This connection is not open to this server" }));
			}
			if (principal.kind === "actor" && !Principal.actorAllowlist.has(rpc._tag)) {
				return Effect.fail(new Principal.Forbidden({ message: "This caller has read-only access" }));
			}
			return effect.pipe(
				Effect.provideService(Principal.Current, principal),
				Effect.provideService(Principal.ConnectionKey, connectionKey),
				Effect.provideService(Actor.Current, Principal.actorOf(principal).ref),
			);
		});
	}),
);
