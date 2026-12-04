import { Schema } from "effect";
import { ActorRef } from "./actor.ts";

// Wire protocol over an Iroh bidirectional QUIC stream (`ALPN = "codeworkrpc/1"`).
// Each message is prefixed with a 4-byte big-endian unsigned length followed by UTF-8 JSON.
// After `welcome`, the stream carries NDJSON Effect RPC frames.

export const ALPN = "codeworkrpc/1";
export const MAX_FIRST_FRAME = 16 * 1024;
export const MAX_FRAME = 4 * 1024 * 1024;

/** Client -> machine, first frame on the bidirectional QUIC stream. */
export const Hello = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("hello"),
		protocol: Schema.Literal(1),
		kind: Schema.Literal("pair"),
		code: Schema.String,
		label: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("hello"),
		protocol: Schema.Literal(1),
		kind: Schema.Literal("device"),
		device: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("hello"),
		protocol: Schema.Literal(1),
		kind: Schema.Literal("actor"),
		actor: ActorRef,
	}),
]);
export type Hello = typeof Hello.Type;

/** Machine -> client, second frame on the bidirectional QUIC stream. */
export const Reply = Schema.Union([
	Schema.Struct({ type: Schema.Literal("paired"), id: Schema.String }),
	Schema.Struct({ type: Schema.Literal("welcome"), principal: Schema.Literals(["device", "actor"]) }),
	Schema.Struct({ type: Schema.Literal("refused"), reason: Schema.String }),
]);
export type Reply = typeof Reply.Type;

export * as Iroh from "./iroh.ts";
