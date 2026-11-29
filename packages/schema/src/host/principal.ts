import { Context, Schema } from "effect";
import { RpcMiddleware } from "effect/rpc";

/** Who is calling, decided once per connection by the listener's door. */
export type Principal =
	/** Holds the home's token, from this computer: nothing stored about who. */
	| { readonly kind: "local" }
	/** A paired device, by the id `codework service devices` lists. */
	| { readonly kind: "device"; readonly id: string };

export class Current extends Context.Service<Current, Principal>()("@codeworksh/cli/server/principal/Current") {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Server.Unauthorized", {
	message: Schema.String,
}) {}

/** A call this caller may not make: only this computer manages who is paired, and only a device leaves. */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Server.Forbidden", {
	message: Schema.String,
}) {}

/**
 * Decides the caller of every RPC from the connection it comes on. The contract carries the tag; each
 * listener provides its own implementation where it is built.
 */
export class Door extends RpcMiddleware.Service<Door, { provides: Current }>()(
	"@codeworksh/cli/server/principal/Door",
	{ error: Unauthorized },
) {}

export * as HostPrincipal from "./principal.ts";
