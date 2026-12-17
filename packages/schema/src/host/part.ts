import { Schema } from "effect";

/*
 * A stored message part as clients see it: aikit's part JSON (persisted verbatim by the harness),
 * narrowed to what a client renders. Provider replay data (signatures, namespaces) and tool
 * `details` are left out, so decoding a stored part drops them.
 */

const SkillContent = Schema.Struct({ type: Schema.Literal("skill"), name: Schema.String });

const TextContent = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const ImageContent = Schema.Struct({
	type: Schema.Literal("image"),
	data: Schema.String,
	mimeType: Schema.String,
});
const ThinkingContent = Schema.Struct({
	type: Schema.Literal("thinking"),
	thinking: Schema.String,
	/** The provider withheld the reasoning; `thinking` is then empty. */
	redacted: Schema.optionalKey(Schema.Boolean),
});

/** aikit's ToolStatusEnum. */
const ToolStatus = Schema.Literals(["pending", "running", "completed", "error", "skipped", "aborted"]);

const ToolResult = Schema.Struct({
	content: Schema.Array(Schema.Union([TextContent, ImageContent])),
	isError: Schema.Boolean,
});

export const ToolCall = Schema.Struct({
	type: Schema.Literal("toolCall"),
	callID: Schema.String,
	name: Schema.String,
	arguments: Schema.Record(Schema.String, Schema.Json),
	status: ToolStatus,
	/** Present once the call settled (completed, error, skipped, aborted). */
	result: Schema.optionalKey(ToolResult),
	/** Epoch milliseconds: started, and last lifecycle update. */
	time: Schema.optionalKey(Schema.Struct({ start: Schema.Finite, end: Schema.Finite })),
});
export type ToolCall = typeof ToolCall.Type;

export const Part = Schema.Union([TextContent, ImageContent, ThinkingContent, ToolCall, SkillContent]);
export type Part = typeof Part.Type;

export * as HostPart from "./part.ts";
