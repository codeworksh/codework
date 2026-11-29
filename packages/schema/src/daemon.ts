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
	message: Schema.String,
}) {}

export * as DaemonSchema from "./daemon.ts";
