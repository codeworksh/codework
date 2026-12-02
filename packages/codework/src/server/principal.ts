import { Global } from "@codeworksh/harness/effect";
import { Actor } from "@codeworksh/schema/actor";
import { Door as Knock } from "@codeworksh/schema/door";
import { NodeServices } from "@effect/platform-node";
import { Current, Forbidden, type Principal } from "@codeworksh/schema/host/principal";
import { Context, Effect, FileSystem, Layer } from "effect";

export { Current, Door, Forbidden, type Principal, Unauthorized } from "@codeworksh/schema/host/principal";

/** Outer-layer actor resolved at the door; the harness only ever receives `ref`. */
export type HostActor =
	| { readonly kind: "root"; readonly ref: Actor.ActorRef }
	| { readonly kind: "user"; readonly ref: Actor.ActorRef; readonly name: string }
	| {
			readonly kind: "app";
			readonly ref: Actor.ActorRef;
			readonly name: string;
			readonly issuer: string;
			readonly owner: string;
	  };

/** Every caller the door admits today (local token or paired device) acts as root on this home. */
export const actorOf = (_principal: Principal): HostActor => ({ kind: "root", ref: Actor.root });

/** `effect`, for a local caller only; a device is refused. */
export const local = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		if ((yield* Current).kind !== "local")
			return yield* new Forbidden({ message: "Only this computer manages its paired devices" });
		return yield* effect;
	});

/** The home's token for the life of the server, which every local client sends. */
export class Token extends Context.Service<Token, string>()("@codeworksh/cli/server/principal/Token") {}

/**
 * A fresh token per start, published in `service.json` alone. A `<home>/token` an earlier build kept
 * is deleted, so no stale copy of a credential stays behind.
 */
export const layerToken = Layer.effect(
	Token,
	Effect.gen(function* () {
		const global = yield* Global.Service;
		const fs = yield* FileSystem.FileSystem;
		yield* fs.remove(`${global.home}/token`).pipe(Effect.ignore);
		return yield* Knock.make;
	}).pipe(Effect.provide(NodeServices.layer)),
);
