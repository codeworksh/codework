import { Context, Schema } from "effect";

// Minimal runtime actor identity the core harness sees — two opaque strings, like Unix uid + gid.
// The outer layer builds richer actors (users, apps, display names, membership) and resolves them
// down to an ActorRef when entering core.

export const ActorRef = Schema.Struct({
	id: Schema.String,
	scope: Schema.String,
});
export type ActorRef = typeof ActorRef.Type;

/** Single-user baseline (uid 0 / gid 0): full authority on this home, never asks Relay. */
export const root: ActorRef = { id: "local", scope: "local" };

export const isRoot = (actor: ActorRef): boolean => actor.id === root.id && actor.scope === root.scope;

/**
 * The runtime actor for the current fiber, defaulting to {@link root} so in-process CLI, ACP,
 * SDK callers and background recovery drains run as root with no extra setup.
 */
export const Current = Context.Reference<ActorRef>("@codeworksh/schema/actor/Current", {
	defaultValue: () => root,
});

export * as Actor from "./actor.ts";
