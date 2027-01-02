import { Schema } from "effect";
import { ToolReplay } from "@codeworksh/plugin/tool";
import { DateTimeUtcFromMillis, NonNegativeInt, optional } from "../schema.ts";
import * as SessionFailure from "../session/failure.ts";
import * as SessionMessageSchema from "../session/message/schema.ts";
import * as PromptSchema from "../session/prompt/schema.ts";
import * as SessionSchema from "../session/schema.ts";
import * as DocumentSchema from "../document/schema.ts";
import * as ThreadSchema from "../thread/schema.ts";
import { AbsolutePath } from "../schema.ts";
import { EventSchema } from "./schema.ts";
import { McpSkipped, McpState } from "@codeworksh/schema/mcp";

const sessionOptions = {
	timestamp: DateTimeUtcFromMillis,
	sessionId: SessionSchema.ID,
};
// The aggregate stays the session: every thread of it writes one log, one seq space.
const baseOptions = {
	...sessionOptions,
	threadId: ThreadSchema.ID,
};
const durableOptions = {
	durable: {
		aggregate: "sessionId",
		version: 1,
	},
} as const;

const PromptFields = {
	...baseOptions,
	messageId: SessionMessageSchema.ID,
	prompt: PromptSchema.Prompt,
	delivery: PromptSchema.Delivery,
};

export const PromptAdmitted = EventSchema.define({
	type: "session.prompt.admitted",
	...durableOptions,
	schema: PromptFields,
});
export type PromptAdmitted = typeof PromptAdmitted.Type;

export const Prompted = EventSchema.define({
	type: "session.prompt.promoted",
	...durableOptions,
	schema: {
		...PromptFields,
		skills: optional(Schema.Array(PromptSchema.MaterializedSkill)),
	},
});
export type Prompted = typeof Prompted.Type;

/** A pending prompt withdrawn before promotion; it never enters the conversation. */
export const PromptCancelled = EventSchema.define({
	type: "session.prompt.cancelled",
	...durableOptions,
	schema: { ...baseOptions, messageId: SessionMessageSchema.ID },
});
export type PromptCancelled = typeof PromptCancelled.Type;

/**
 * A pending prompt moved to the other lane or rewritten before promotion; it keeps its place. Only
 * what changed is carried, so two updates of different fields both stand.
 */
export const PromptUpdated = EventSchema.define({
	type: "session.prompt.updated",
	...durableOptions,
	schema: {
		...baseOptions,
		messageId: SessionMessageSchema.ID,
		prompt: PromptSchema.Prompt.pipe(optional),
		delivery: PromptSchema.Delivery.pipe(optional),
	},
});
export type PromptUpdated = typeof PromptUpdated.Type;

/** A session and its `main` thread, whose `agent` document starts at `agent`. */
export const SessionCreated = EventSchema.define({
	type: "session.created",
	...durableOptions,
	schema: {
		...baseOptions,
		spaceId: Schema.String,
		slug: Schema.String,
		directory: AbsolutePath,
		hostDir: optional(AbsolutePath),
		tag: optional(Schema.String),
		metadata: optional(Schema.Record(Schema.String, Schema.String)),
		title: optional(Schema.String),
		agent: DocumentSchema.Agent,
	},
});
export type SessionCreated = typeof SessionCreated.Type;

/**
 * A new thread whose history continues from `originThreadId` through `entryId`. `sourceThreadId` is
 * the thread the fork was asked of; the origin is the thread that owns the entry.
 */
export const ThreadForked = EventSchema.define({
	type: "session.thread.forked",
	...durableOptions,
	schema: {
		...baseOptions,
		sourceThreadId: ThreadSchema.ID,
		originThreadId: ThreadSchema.ID,
		entryId: Schema.String,
	},
});
export type ThreadForked = typeof ThreadForked.Type;

/** A change to a thread's `agent` document; one revision at this event's seq. */
export const ThreadConfigured = EventSchema.define({
	type: "session.thread.configured",
	...durableOptions,
	schema: { ...baseOptions, change: DocumentSchema.AgentChange },
});
export type ThreadConfigured = typeof ThreadConfigured.Type;

/**
 * The prompt sections or tools for a thread's next request differ from those its transcript
 * declares: the first request, a changed section, or `toolsearch` loading a tool. Appends a
 * `system` entry carrying the change.
 */
export const SystemChanged = EventSchema.define({
	type: "session.thread.system.changed",
	...durableOptions,
	schema: { ...baseOptions, messageId: SessionMessageSchema.ID, ...SessionSchema.SystemChange.fields },
});
export type SystemChanged = typeof SystemChanged.Type;

const LLMFields = {
	...baseOptions,
	messageId: SessionMessageSchema.ID,
};

const LLMPartFields = {
	...LLMFields,
	partIndex: NonNegativeInt,
};

export const TurnAbortCause = Schema.Union([
	Schema.TaggedStruct("interrupted", {}),
	Schema.TaggedStruct("error", { message: Schema.String }),
	Schema.TaggedStruct("deferred", { message: Schema.String }),
]);
export type TurnAbortCause = typeof TurnAbortCause.Type;

export const TurnStarted = EventSchema.define({
	type: "session.turn.started",
	schema: baseOptions,
});
export type TurnStarted = typeof TurnStarted.Type;

/**
 * A draft committed. `recovered` marks the commit a restart makes of a turn the host died in while
 * its tools ran: no progress, so the restart count keeps counting.
 */
export const TurnEnded = EventSchema.define({
	type: "session.turn.ended",
	...durableOptions,
	schema: { ...LLMFields, recovered: optional(Schema.Literal(true)) },
});
export type TurnEnded = typeof TurnEnded.Type;

export const TurnAborted = EventSchema.define({
	type: "session.turn.aborted",
	schema: { ...baseOptions, cause: TurnAbortCause },
});
export type TurnAborted = typeof TurnAborted.Type;

/**
 * A failed provider request will be repeated after `delayMs`. `attempt` counts retries from 1, so
 * the request that failed was attempt `attempt - 1`; the failed draft is already settled.
 */
export const RetryScheduled = EventSchema.define({
	type: "session.retry.scheduled",
	...durableOptions,
	schema: {
		...baseOptions,
		attempt: NonNegativeInt,
		maxRetries: NonNegativeInt,
		delayMs: NonNegativeInt,
		message: Schema.String,
	},
});
export type RetryScheduled = typeof RetryScheduled.Type;

/** Once per turn that retried: whether a retry succeeded, after how many. */
export const RetryFinished = EventSchema.define({
	type: "session.retry.finished",
	schema: {
		...baseOptions,
		attempt: NonNegativeInt,
		success: Schema.Boolean,
		message: optional(Schema.String),
	},
});
export type RetryFinished = typeof RetryFinished.Type;

/** Durable insertion of the request's draft assistant placeholder. */
export const LLMStarted = EventSchema.define({
	type: "session.llm.started",
	...durableOptions,
	schema: { ...LLMFields, message: EventSchema.AikitAssistantMessage },
});
export type LLMStarted = typeof LLMStarted.Type;

export const LLMTextStart = EventSchema.define({
	type: "session.llm.text.start",
	schema: LLMPartFields,
});
export type LLMTextStart = typeof LLMTextStart.Type;

/**
 * `offset` is the part's text length before this delta, in JS string length (UTF-16 code units),
 * so a client compares it with its draft's `text.length`. A delta at 0 starts its part.
 */
const LLMDeltaFields = { ...LLMPartFields, offset: NonNegativeInt, delta: Schema.String };

export const LLMTextDelta = EventSchema.define({
	type: "session.llm.text.delta",
	schema: LLMDeltaFields,
});
export type LLMTextDelta = typeof LLMTextDelta.Type;

export const LLMTextEnd = EventSchema.define({
	type: "session.llm.text.end",
	schema: { ...LLMPartFields, content: Schema.String },
});
export type LLMTextEnd = typeof LLMTextEnd.Type;

export const LLMThinkingStart = EventSchema.define({
	type: "session.llm.thinking.start",
	schema: LLMPartFields,
});
export type LLMThinkingStart = typeof LLMThinkingStart.Type;

export const LLMThinkingDelta = EventSchema.define({
	type: "session.llm.thinking.delta",
	schema: LLMDeltaFields,
});
export type LLMThinkingDelta = typeof LLMThinkingDelta.Type;

export const LLMThinkingEnd = EventSchema.define({
	type: "session.llm.thinking.end",
	schema: { ...LLMPartFields, content: Schema.String },
});
export type LLMThinkingEnd = typeof LLMThinkingEnd.Type;

/**
 * What one streamed part gained since the draft's last checkpoint: `append` extends a text or
 * thinking part's text, `set` writes a new or otherwise changed part whole.
 */
export const LLMProgressChange = Schema.Union([
	Schema.TaggedStruct("append", { partIndex: NonNegativeInt, text: Schema.String }),
	Schema.TaggedStruct("set", { partIndex: NonNegativeInt, part: EventSchema.AikitAssistantPart }),
]);
export type LLMProgressChange = typeof LLMProgressChange.Type;

/**
 * A checkpoint of the streaming reply into its draft, at most one a second, so a host that dies
 * mid-reply leaves what was streamed. Carries only what changed since the previous checkpoint.
 */
export const LLMProgress = EventSchema.define({
	type: "session.llm.progress",
	...durableOptions,
	schema: { ...LLMFields, changes: Schema.Array(LLMProgressChange) },
});
export type LLMProgress = typeof LLMProgress.Type;

/** aikit `done`: replace the LLMStarted payload in place; state stays draft. */
export const LLMEnded = EventSchema.define({
	type: "session.llm.ended",
	...durableOptions,
	schema: {
		...LLMFields,
		reason: Schema.Literals(["stop", "length", "toolUse"]),
		message: EventSchema.AikitAssistantMessage,
	},
});
export type LLMEnded = typeof LLMEnded.Type;

/**
 * End the draft as aborted, keeping the output it streamed. Its unfinished tool calls are aborted,
 * never run. An aborted entry stays out of the model's context.
 */
export const LLMFailed = EventSchema.define({
	type: "session.llm.failed",
	...durableOptions,
	schema: {
		...LLMFields,
		reason: Schema.Literals(["aborted", "error"]),
		message: EventSchema.AikitAssistantMessage,
	},
});
export type LLMFailed = typeof LLMFailed.Type;

export const ToolStarted = EventSchema.define({
	type: "session.tool.started",
	...durableOptions,
	schema: {
		...LLMFields,
		callID: Schema.String,
		name: Schema.String,
		/** The tool's display label, when its definition declares one. */
		label: optional(Schema.String),
		arguments: Schema.Record(Schema.String, Schema.Json),
		replay: optional(ToolReplay),
	},
});
export type ToolStarted = typeof ToolStarted.Type;

export const ToolProgress = EventSchema.define({
	type: "session.tool.progress",
	schema: { ...LLMFields, callID: Schema.String, partial: Schema.Unknown },
});
export type ToolProgress = typeof ToolProgress.Type;

export const ToolSettled = EventSchema.define({
	type: "session.tool.settled",
	...durableOptions,
	schema: {
		...LLMFields,
		callID: Schema.String,
		part: EventSchema.AikitToolCallTerminalPart,
	},
});
export type ToolSettled = typeof ToolSettled.Type;

const NestedToolBaseFields = {
	...LLMFields,
	callID: Schema.String,
	parentCallId: Schema.String,
	rootCallId: Schema.String,
};

export const ToolNestedStarted = EventSchema.define({
	type: "session.tool.nested.started",
	schema: {
		...NestedToolBaseFields,
		name: Schema.String,
		label: optional(Schema.String),
		arguments: optional(Schema.Record(Schema.String, Schema.Json)),
		argumentsBytes: optional(NonNegativeInt),
		subject: optional(Schema.Record(Schema.String, Schema.Json)),
	},
});
export type ToolNestedStarted = typeof ToolNestedStarted.Type;

export const ToolNestedProgress = EventSchema.define({
	type: "session.tool.nested.progress",
	schema: {
		...NestedToolBaseFields,
		partial: Schema.Unknown,
	},
});
export type ToolNestedProgress = typeof ToolNestedProgress.Type;

export const ToolNestedSettled = EventSchema.define({
	type: "session.tool.nested.settled",
	schema: {
		...NestedToolBaseFields,
		name: Schema.String,
		status: Schema.Literals(["completed", "error", "aborted"]),
		isError: Schema.Boolean,
		durationMs: NonNegativeInt,
		subject: optional(Schema.Record(Schema.String, Schema.Json)),
		error: optional(Schema.String),
	},
});
export type ToolNestedSettled = typeof ToolNestedSettled.Type;

/**
 * Lifecycle of one run: a drain that ran, from `started`, published before it promotes anything, to
 * exactly one terminal (or `session.run.failed`). The terminals are separate types rather than one
 * event with a status, so each carries only what its outcome actually has: a failure has an error,
 * an interruption has a reason, and a success has neither. A failure or a user stop parks the queue;
 * see `thread.head`.
 */
export const ExecutionStarted = EventSchema.define({
	type: "session.execution.started",
	...durableOptions,
	/** `resumed`: recovery started it after a restart, for a run the last process left unfinished. */
	schema: { ...baseOptions, resumed: Schema.Boolean },
});
export type ExecutionStarted = typeof ExecutionStarted.Type;

export const ExecutionSucceeded = EventSchema.define({
	type: "session.execution.succeeded",
	...durableOptions,
	schema: baseOptions,
});
export type ExecutionSucceeded = typeof ExecutionSucceeded.Type;

export const ExecutionFailed = EventSchema.define({
	type: "session.execution.failed",
	...durableOptions,
	schema: { ...baseOptions, error: SessionFailure.Error },
});
export type ExecutionFailed = typeof ExecutionFailed.Type;

/**
 * A user stop accepted for the run that is open, recorded before anything is interrupted: the run's
 * terminal follows once its cleanup settles, and a host that dies in between still ends it as the
 * user's stop rather than resuming it as a crash.
 */
export const ExecutionStopping = EventSchema.define({
	type: "session.execution.stopping",
	...durableOptions,
	schema: baseOptions,
});
export type ExecutionStopping = typeof ExecutionStopping.Type;

export const ExecutionInterrupted = EventSchema.define({
	type: "session.execution.interrupted",
	...durableOptions,
	schema: { ...baseOptions, reason: SessionSchema.InterruptReason },
});
export type ExecutionInterrupted = typeof ExecutionInterrupted.Type;

/**
 * A run ended without its answer and is not resumed: the host died in it too often (`crashloop`),
 * with no retry left for the request it cut off (`interrupted`), replies kept hitting the output
 * limit with tool calls (`truncated`), or it reached the configured tool-calling turn limit
 * (`turn_limit`). Queued prompts stay parked until the next prompt.
 */
export const RunFailed = EventSchema.define({
	type: "session.run.failed",
	...durableOptions,
	schema: {
		...baseOptions,
		reason: ThreadSchema.RunFailedReason,
		message: Schema.String,
	},
});
export type RunFailed = typeof RunFailed.Type;

/**
 * The one way a run ends, whatever the outcome: a consumer waiting for a run reads this and nothing
 * else, as an io_uring consumer waits on one completion queue. A terminal left out of it is the hang
 * a client cannot see.
 */
export const RunEnded = Schema.Union([ExecutionSucceeded, ExecutionFailed, ExecutionInterrupted, RunFailed]);
export type RunEnded = typeof RunEnded.Type;
export const isRunEnded = Schema.is(RunEnded);

/**
 * Kernel lifecycle notice for one plugin module.
 * The `plugin.<id>.` namespace belongs to plugin-declared types, so this kernel type can never collide with one.
 */
export const PluginUpdated = EventSchema.define({
	type: "plugin.updated",
	schema: {
		status: Schema.Literals(["loaded", "dropped", "failed"]),
		reference: optional(Schema.String),
		id: optional(Schema.String),
		file: optional(Schema.String),
		error: optional(Schema.String),
		/**
		 * The thread whose turn triggered the event, when one did -- `failed` from a
		 * turn's own `follow` names it. Absent on `reload` and boot, which no thread owns:
		 * the pool is process-wide, so this is the trigger, never an attribution of ownership.
		 */
		sessionId: optional(SessionSchema.ID),
		threadId: optional(ThreadSchema.ID),
	},
});
export type PluginUpdated = typeof PluginUpdated.Type;

export { McpSkipped, McpState };

/**
 * One MCP server's state as a thread runs it. `tools` names every tool the server offered, as the
 * server names them, whatever their exposure; `skipped`, present only when some were left out, the
 * ones it offered that cannot be used.
 */
export const McpServerState = Schema.Union([
	Schema.Struct({
		server: Schema.String,
		state: McpState.pick(["connected"]),
		tools: Schema.Array(Schema.String),
		skipped: optional(McpSkipped),
	}),
	Schema.Struct({ server: Schema.String, state: McpState.pick(["failed", "authenticate"]), error: Schema.String }),
	Schema.Struct({ server: Schema.String, state: McpState.pick(["disconnected"]), error: optional(Schema.String) }),
	Schema.Struct({ server: Schema.String, state: McpState.pick(["connecting", "disabled"]) }),
]);
export type McpServerState = typeof McpServerState.Type;

/** An MCP server a thread uses changed state. */
export const McpServerStatus = EventSchema.define({
	type: "mcp.server.status",
	schema: { ...baseOptions, status: McpServerState },
});
export type McpServerStatus = typeof McpServerStatus.Type;

/**
 * A drain of the thread mounted a space and its directory checks passed: from here until the
 * matching `detached`, the thread's session events belong to that space.
 */
export const SpaceMountAttached = EventSchema.define({
	type: "space.mount.attached",
	schema: { ...baseOptions, spaceId: Schema.String },
});
export type SpaceMountAttached = typeof SpaceMountAttached.Type;

/** The drain is releasing the space; its lease is still held while this publishes. */
export const SpaceMountDetached = EventSchema.define({
	type: "space.mount.detached",
	schema: { ...baseOptions, spaceId: Schema.String },
});
export type SpaceMountDetached = typeof SpaceMountDetached.Type;

/**
 * Everything the kernel can publish. `PublicDefinitions` is the narrower set
 * that reaches clients -- adding an event here does not publish it.
 */
export const Definitions = EventSchema.inventory(
	ExecutionStarted,
	ExecutionSucceeded,
	ExecutionFailed,
	ExecutionStopping,
	ExecutionInterrupted,
	PromptAdmitted,
	Prompted,
	PromptCancelled,
	PromptUpdated,
	SessionCreated,
	ThreadForked,
	ThreadConfigured,
	SystemChanged,
	TurnStarted,
	TurnEnded,
	TurnAborted,
	RetryScheduled,
	RetryFinished,
	LLMStarted,
	LLMTextStart,
	LLMTextDelta,
	LLMTextEnd,
	LLMThinkingStart,
	LLMThinkingDelta,
	LLMThinkingEnd,
	LLMProgress,
	LLMEnded,
	LLMFailed,
	RunFailed,
	ToolStarted,
	ToolProgress,
	ToolSettled,
	ToolNestedStarted,
	ToolNestedProgress,
	ToolNestedSettled,
	PluginUpdated,
	McpServerStatus,
	SpaceMountAttached,
	SpaceMountDetached,
);

/**
 * The wire contract: what a client is allowed to receive. Identical to
 * `Definitions` today, and separate so that adding a kernel event is not by
 * itself a decision to publish it.
 *
 * @alias
 */
export const PublicDefinitions = Definitions;

export const DurableDefinitions = EventSchema.inventory(
	ExecutionStarted,
	ExecutionSucceeded,
	ExecutionFailed,
	ExecutionStopping,
	ExecutionInterrupted,
	PromptAdmitted,
	Prompted,
	PromptCancelled,
	PromptUpdated,
	SessionCreated,
	ThreadForked,
	ThreadConfigured,
	SystemChanged,
	TurnEnded,
	RetryScheduled,
	LLMStarted,
	LLMProgress,
	LLMEnded,
	LLMFailed,
	RunFailed,
	ToolStarted,
	ToolSettled,
);
