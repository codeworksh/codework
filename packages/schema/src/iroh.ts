import { Schema } from "effect";
import { ActorRef } from "./actor.ts";

// Wire protocol over an Iroh bidirectional QUIC stream (`ALPN = "codeworkrpc/1"`).
// Each frame is a 4-byte big-endian unsigned length followed by that many bytes. `hello` and its reply
// are one UTF-8 JSON frame each. After `welcome`, frame payloads join into one NDJSON Effect RPC byte
// stream, so a message larger than `MAX_FRAME` spans several frames.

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
	/** `owner` and `actor` both answer an `actor` hello: Relay granted control, or view only. */
	Schema.Struct({ type: Schema.Literal("welcome"), principal: Schema.Literals(["device", "owner", "actor"]) }),
	Schema.Struct({ type: Schema.Literal("refused"), reason: Schema.String }),
]);
export type Reply = typeof Reply.Type;

export * as Iroh from "./iroh.ts";
