import { Schema } from "effect";

export class DaemonCallError extends Schema.TaggedError<DaemonCallError>()("DaemonCallError", {
	reason: Schema.Literals([
		"unavailable",
		"detached",
		"method_not_found",
		"invalid_input",
		"invalid_output",
		"failed",
	]),
	/** Optional plugin-specific machine-readable code (e.g. "not_found", "is_directory"). */
	code: Schema.optional(Schema.String),
	message: Schema.String,
}) {}

export * as DaemonSchema from "./daemon.ts";
