import {
	Delivery,
	HistoryEntry,
	LiveDelta,
	QueuedPrompt,
	RunState,
	SpaceInfo,
	ThinkingLevel,
	WorktreeCreateSpec,
} from "@codeworksh/widget/codework";
import { Schema } from "effect";

/*
 * What the Session view and backend agree on: the topics they use and the payloads on them. Both
 * halves import this file, so it stays free of React and the DOM.
 */

/** A thread of a session: `threadId`, or the session's main thread when absent. */
export const ThreadRef = Schema.Struct({ sessionId: Schema.String, threadId: Schema.optionalKey(Schema.String) });
export type ThreadRef = typeof ThreadRef.Type;

/**
 * What names a thread in addresses and topics: its session's id for the main thread, else
 * `<session>/<thread>`. The main thread is never named by its own id, so it has one key.
 */
export const threadKey = ({ sessionId, threadId }: ThreadRef) =>
	threadId === undefined ? sessionId : `${sessionId}/${threadId}`;

export const topics = {
	/** Requests: start following a thread; answered once its detail is current, or at once while its machine is away. */
	follow: "codework/session.follow",
	/** Requests: create a session and send its first prompt; answered with its id. */
	create: "codework/session.create",
	prompt: "codework/session.prompt",
	/** Requests: choose a thread's model or thinking level; they apply from its next turn. */
	configure: "codework/session.configure",
	interrupt: "codework/session.interrupt",
	/** Requests: withdraw a queued prompt before the agent takes it in; answered with `Cancelled`. */
	cancel: "codework/session.cancel",
	/** Requests: move a queued prompt to the other lane, or rewrite it, in place. */
	change: "codework/session.change",
	/** Requests: fork a thread at a committed message; answered with the new thread once app.db holds it. */
	fork: "codework/session.fork",
	/** Requests: relink a session or thread to a new directory or newly created worktree. */
	relink: "codework/session.relink",
	/** Requests: a window of a followed thread's conversation, newest first back from `before`. */
	page: "codework/session.page",
	/** Requests: the materialized instructions snapshot of a skill attached to a user entry. */
	skill: "codework/session.skill",
	/** Updates to one thread's conversation, by its {@link threadKey}. */
	thread: (key: string) => `codework/session/${key}`,
};

export const Follow = Schema.Struct({
	...ThreadRef.fields,
	/** When supplied, the follow reply embeds the newest page so cold session open completes in 1 RTT. */
	limit: Schema.optionalKey(Schema.Int),
});

export const Prompt = Schema.Struct({
	...ThreadRef.fields,
	/** Chosen by the view: the id of the user message this prompt becomes. */
	messageId: Schema.String,
	text: Schema.String,
	skills: Schema.optionalKey(Schema.Array(Schema.String)),
	delivery: Schema.optionalKey(Delivery),
});
export type Prompt = typeof Prompt.Type;

/** Where a new session works: a folder on the host, or a sandbox held only in memory. */
export const Place = Schema.Union([
	Schema.TaggedStruct("Folder", { path: Schema.String }),
	Schema.TaggedStruct("Memory", {}),
]);
export type Place = typeof Place.Type;

export const Create = Schema.Struct({
	place: Place,
	/** The host folder to anchor project settings to when `place` is an existing linked worktree. */
	hostDir: Schema.optionalKey(Schema.String),
	/** Option 1 (Worktree OFF): switch the target checkout to this branch before creating the session. */
	branch: Schema.optionalKey(Schema.String),
	/** Optional base ref when creating a new local branch in Option 1. */
	baseRef: Schema.optionalKey(Schema.String),
	/** Option 2 (Worktree ON): create a new worktree from a base branch and start the session inside it. */
	worktree: Schema.optionalKey(WorktreeCreateSpec),
	/** The machine to create it on, by its row id; the default machine when omitted. */
	machineId: Schema.optionalKey(Schema.String),
	/** Chosen by the view: the id of the first user message. */
	messageId: Schema.String,
	text: Schema.String,
	skills: Schema.optionalKey(Schema.Array(Schema.String)),
	/** The session's model; omitted leaves it to settings. */
	model: Schema.optionalKey(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	/** How hard the model reasons; omitted leaves it to settings. */
	thinkingLevel: Schema.optionalKey(ThinkingLevel),
});
export type Create = typeof Create.Type;

/** The answer to a create request: the new session, or why there is none. */
export const Created = Schema.Union([
	Schema.TaggedStruct("Created", { sessionId: Schema.String }),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type Created = typeof Created.Type;

export const Interrupt = ThreadRef;

export const Cancel = Schema.Struct({ ...ThreadRef.fields, messageId: Schema.String });

/** The answer to a cancel: withdrawn, already in the conversation, or why neither is known. */
export const Cancelled = Schema.Union([
	Schema.TaggedStruct("Cancelled", {}),
	Schema.TaggedStruct("Sent", {}),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type Cancelled = typeof Cancelled.Type;

/** A queued prompt moved to `delivery`, or given new `text`; an absent key is left as it is. */
export const Change = Schema.Struct({
	...ThreadRef.fields,
	messageId: Schema.String,
	delivery: Schema.optionalKey(Delivery),
	text: Schema.optionalKey(Schema.String),
	skills: Schema.optionalKey(Schema.Array(Schema.String)),
});

/** A model or thinking level chosen for a thread; an absent key is left as it is. */
export const Configure = Schema.Struct({
	...ThreadRef.fields,
	model: Schema.optionalKey(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	thinkingLevel: Schema.optionalKey(ThinkingLevel),
});
export type Configure = typeof Configure.Type;

export const Fork = Schema.Struct({
	...ThreadRef.fields,
	entryId: Schema.String,
	worktree: Schema.optionalKey(WorktreeCreateSpec),
});

export const Relink = Schema.Struct({
	...ThreadRef.fields,
	directory: Schema.optionalKey(Schema.String),
	worktree: Schema.optionalKey(WorktreeCreateSpec),
	resumeParked: Schema.optionalKey(Schema.Boolean),
});
export type Relink = typeof Relink.Type;

/** The answer to a fork: the new thread of the same session, or why there is none. */
export const Forked = Schema.Union([
	Schema.TaggedStruct("Forked", { threadId: Schema.String }),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type Forked = typeof Forked.Type;

export const SkillRequest = Schema.Struct({
	...ThreadRef.fields,
	entryId: Schema.String,
	name: Schema.String,
});

export const SkillSnapshot = Schema.Union([
	Schema.TaggedStruct("Found", { text: Schema.String, createdAt: Schema.optionalKey(Schema.Finite) }),
	Schema.TaggedStruct("Missing", {}),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type SkillSnapshot = typeof SkillSnapshot.Type;

export const Page = Schema.Struct({
	...ThreadRef.fields,
	/** The seq of the oldest message the view holds; omitted asks for the newest messages. */
	before: Schema.optionalKey(Schema.Int),
	limit: Schema.Int,
});

/** The answer to every request: done, or why not. */
export const Reply = Schema.Union([
	Schema.TaggedStruct("Done", {}),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type Reply = typeof Reply.Type;

export const Info = Schema.Struct({
	title: Schema.String,
	machineId: Schema.String,
	/** The space the session or thread is placed in. */
	spaceId: Schema.String,
	spaceKind: Schema.optionalKey(SpaceInfo.fields.kind),
	spaceStatus: Schema.optionalKey(SpaceInfo.fields.status),
	/** Working directory of the thread or session. */
	directory: Schema.optionalKey(Schema.String),
	/** The host folder the session is anchored to, whose project settings it reads. */
	hostDir: Schema.optionalKey(Schema.String),
	project: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
	model: Schema.optionalKey(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	/** The thinking level chosen for the session; absent when settings decide. */
	thinkingLevel: Schema.optionalKey(ThinkingLevel),
	/** Last activity, epoch milliseconds. */
	updated: Schema.Number,
	/** Where the thread's run is, as the harness stores it. */
	runState: RunState,
	/** The run is still going, but CodeWork has accepted a stop for it. */
	stopping: Schema.Boolean,
	/** Its queued prompts wait for the next message instead of running by themselves. */
	parked: Schema.Boolean,
	/**
	 * Why the last run failed: CodeWork's failure category (`sandbox-mount-error` and the like) and
	 * its message. Absent once another run starts, or when it did not fail.
	 */
	failure: Schema.optionalKey(Schema.Struct({ kind: Schema.String, message: Schema.String })),
});
export type Info = typeof Info.Type;

/** The answer to a page request: messages up to `before`, oldest first. */
export const Window = Schema.Union([
	Schema.TaggedStruct("Window", {
		info: Info,
		messages: Schema.Array(HistoryEntry),
		queued: Schema.Array(QueuedPrompt),
		/** The bus head before the read: a view subscribes for updates after it. */
		seq: Schema.Int,
		/** Whether older messages remain. */
		more: Schema.Boolean,
	}),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type Window = typeof Window.Type;

/** Follow reply: wire-compatible with `Reply`, optionally embedding the initial `Window` when `limit` was requested. */
export const FollowReply = Schema.Union([
	Schema.TaggedStruct("Done", { window: Schema.optionalKey(Window) }),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
]);
export type FollowReply = typeof FollowReply.Type;

/** Published on a thread's topic as its conversation changes. */
export const Update = Schema.Union([
	Schema.TaggedStruct("Info", { info: Info }),
	/** A message added or changed, replacing any with the same id. */
	Schema.TaggedStruct("Message", { message: HistoryEntry }),
	/** The prompts still waiting to join the conversation, replacing the last list. */
	Schema.TaggedStruct("Queue", { queued: Schema.Array(QueuedPrompt) }),
	/** Text streamed into a draft since its last checkpoint; sent live only, never stored. */
	Schema.TaggedStruct("Delta", { delta: LiveDelta }),
]);
export type Update = typeof Update.Type;

/** JSON codecs for the bus, which carries plain JSON. */
export const Json = {
	Follow: Schema.toCodecJson(Follow),
	Prompt: Schema.toCodecJson(Prompt),
	Create: Schema.toCodecJson(Create),
	Created: Schema.toCodecJson(Created),
	Interrupt: Schema.toCodecJson(Interrupt),
	Cancel: Schema.toCodecJson(Cancel),
	Cancelled: Schema.toCodecJson(Cancelled),
	Change: Schema.toCodecJson(Change),
	Configure: Schema.toCodecJson(Configure),
	Fork: Schema.toCodecJson(Fork),
	Forked: Schema.toCodecJson(Forked),
	Relink: Schema.toCodecJson(Relink),
	SkillRequest: Schema.toCodecJson(SkillRequest),
	SkillSnapshot: Schema.toCodecJson(SkillSnapshot),
	Window: Schema.toCodecJson(Window),
	FollowReply: Schema.toCodecJson(FollowReply),
	Reply: Schema.toCodecJson(Reply),
	Update: Schema.toCodecJson(Update),
};
