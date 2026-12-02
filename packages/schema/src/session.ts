import { Schema } from "effect";
import { optional } from "./common.ts";

/**
 * Why an execution stopped. Supplied by whoever asked for the interruption --
 * a stop the user asked for and a stop the process imposed on shutdown are
 * different facts, and inspecting the cause cannot tell them apart. `crash` is
 * the startup sweep's: the process that ran the execution died without ending it.
 */
export const InterruptReason = Schema.Literals(["user", "shutdown", "crash"]);
export type InterruptReason = typeof InterruptReason.Type;

/**
 * The public description of a failed execution.
 *
 * Open by design: `type` is a kebab-case category ending in `-error`, not a closed union.
 * A client older than the server degrades to the message instead of failing to
 * decode, and a new category is an additive change. The typed cause stays
 * server-side -- this is what crosses the wire.
 */
export const Failure = Schema.Struct({
	type: Schema.String,
	message: Schema.String,
	/** Provider HTTP status, when the failure came from one. */
	status: optional(Schema.Int),
});
export type Failure = typeof Failure.Type;

/** How a prompt sent while the agent works joins the turn: folded into it, or queued after it. */
export const Delivery = Schema.Literals(["steer", "followUp"]);
export type Delivery = typeof Delivery.Type;

export class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()("SessionNotFoundError", {
	sessionId: Schema.String,
}) {}

// The space a run is placed in is gone — unreachable for a session's own while the FK holds, but a
// thread placement names its space in a document, which no FK guards. Typed so a UI can offer
// `relink` (with `--thread` for a placement) as the repair.
export class SessionLinkedSpaceNotFoundError extends Schema.TaggedError<SessionLinkedSpaceNotFoundError>()(
	"SessionLinkedSpaceNotFoundError",
	{ sessionId: Schema.String, threadId: Schema.optional(Schema.String) },
) {}

// Relink rejections: the target is not a live space, the session would cross
// projects, or an explicit directory would break the containment invariant.
export class RelinkError extends Schema.TaggedError<RelinkError>()("RelinkError", {
	sessionId: Schema.String,
	spaceId: Schema.String,
	reason: Schema.Literals([
		"space_not_found",
		"space_is_archived",
		"project_scope_mismatch",
		"directory_outside_space",
	]),
}) {}
export type RelinkReason = RelinkError["reason"];

/**
 * The prompt could not be admitted under the id it was given: either that id
 * already carries different content, or it has already left the inbox. Typed
 * rather than a defect — a client that retried with a reused id can act on it.
 */
export class PromptConflictError extends Schema.TaggedError<PromptConflictError>()("PromptConflictError", {
	threadId: Schema.String,
	messageId: Schema.String,
}) {}

export * as SessionSchema from "./session.ts";
