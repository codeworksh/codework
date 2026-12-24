import { Context, Schema } from "effect";
import { RpcMiddleware } from "effect/rpc";
import type { ActorRef } from "../actor.ts";

/** Who is calling, decided once per connection by the listener's door. */
export type Principal =
	/** Holds the home's token, from this computer: nothing stored about who. */
	| { readonly kind: "local" }
	/** A paired device, by the id `codework machine devices` lists. */
	| { readonly kind: "device"; readonly id: string }
	/** The machine's owner, admitted via Relay: what a paired device may do. */
	| { readonly kind: "owner"; readonly actor: ActorRef; readonly name: string | null }
	/** A workspace member admitted via Relay: read-only allowlisted RPCs only. */
	| { readonly kind: "actor"; readonly actor: ActorRef; readonly name: string | null };

export class Current extends Context.Service<Current, Principal>()("@codeworksh/schema/host/principal/Current") {}

/** Server-assigned per-connection key injected by the door; never spoofable by clients. */
export class ConnectionKey extends Context.Service<ConnectionKey, string>()(
	"@codeworksh/schema/host/principal/ConnectionKey",
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Server.Unauthorized", {
	message: Schema.String,
}) {}

/** A call this caller may not make: read-only actor on a write RPC, device or owner managing devices, or local leaving. */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Server.Forbidden", {
	message: Schema.String,
}) {}

/**
 * Decides the caller of every RPC from the connection it comes on. The contract carries the tag; each
 * listener provides its own implementation where it is built.
 */
export class Door extends RpcMiddleware.Service<Door, { provides: Current | ConnectionKey }>()(
	"@codeworksh/cli/server/principal/Door",
	{ error: Schema.Union([Unauthorized, Forbidden]) },
) {}

export * as HostPrincipal from "./principal.ts";
