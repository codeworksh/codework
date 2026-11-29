import { Schema } from "effect";
import { optional } from "../common.ts";
import { ID } from "../event.ts";

/**
 * The wire form of an event payload. `data` is carried in its encoded form — decoded payloads are
 * not wire-safe (`Schema.Duration`, aikit class transforms) — so clients decode it lazily through
 * their own copy of the registry and can skip types they do not know.
 */
export const EventEnvelope = Schema.Struct({
	id: ID,
	type: Schema.String,
	durable: optional(Schema.Struct({ aggregateId: Schema.String, seq: Schema.Int, version: Schema.Int })),
	metadata: optional(Schema.Record(Schema.String, Schema.String)),
	data: Schema.Unknown,
});
export type EventEnvelope = typeof EventEnvelope.Type;

/** The server could not encode an event for the wire; it disconnects every live subscriber. */
export class EncodingError extends Schema.TaggedError<EncodingError>()("EventEncodingError", {
	type: Schema.String,
	cause: Schema.Defect(),
}) {}

export * as HostEnvelope from "./envelope.ts";
