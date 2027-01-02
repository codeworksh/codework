import { Schema } from "effect";
import { Failure, InterruptReason } from "./session.ts";

/**
 * Where the thread's run is, projected from its lifecycle events: `starting` from
 * `execution.started` until the first `llm.started`, `running` after it, `idle` once it ended.
 */
export const RunState = Schema.Literals(["idle", "starting", "running"]);
export type RunState = typeof RunState.Type;

export const RunOutcome = Schema.Literals(["succeeded", "failed", "interrupted"]);
export type RunOutcome = typeof RunOutcome.Type;

/** Why a run ended without its answer and is not resumed; see `session.run.failed`. */
export const RunFailedReason = Schema.Literals(["crashloop", "interrupted", "truncated", "turn_limit"]);
export type RunFailedReason = typeof RunFailedReason.Type;

/** Maximum tool-calling turns per run; positive integer (`>= 1`), or `-1` for unlimited. */
export const MaxTurns = Schema.Union([Schema.Literal(-1), Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))]);
export type MaxTurns = typeof MaxTurns.Type;

/**
 * Why the last run did not succeed; stored as `thread.run_error` JSON on ended runs. In
 * `ThreadSummary.lastRun.error`, an open stopping run also carries `{ _tag: "interrupted", reason: "user" }`
 * derived from `stop_seq >= run_started_seq`.
 */
export const RunError = Schema.Union([
	Schema.TaggedStruct("failed", { error: Failure }),
	Schema.TaggedStruct("runFailed", { reason: RunFailedReason, message: Schema.String }),
	Schema.TaggedStruct("interrupted", { reason: InterruptReason }),
]);
export type RunError = typeof RunError.Type;

export class ThreadNotFoundError extends Schema.TaggedError<ThreadNotFoundError>()("ThreadNotFoundError", {
	threadId: Schema.String,
}) {
	override get message(): string {
		return `thread ${this.threadId} not found`;
	}
}

/** A fork point the thread's line cannot be cut at. */
export class ForkError extends Schema.TaggedError<ForkError>()("ForkError", {
	threadId: Schema.String,
	entryId: Schema.String,
	reason: Schema.Literals([
		// not in the thread's line
		"entry_not_found",
		// a draft is still changing, an aborted entry is not part of the context
		"entry_not_committed",
		// `before` refills the editor, so it needs a user entry
		"not_a_user_entry",
		// `before` the first entry of main: an empty start is a new session or a reset
		"nothing_before_entry",
	]),
}) {
	override get message(): string {
		return `cannot fork ${this.threadId} at ${this.entryId}: ${this.reason.replaceAll("_", " ")}`;
	}
}

export * as ThreadSchema from "./thread.ts";
