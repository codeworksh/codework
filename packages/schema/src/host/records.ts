import { Schema } from "effect";
import { AbsolutePath, optional } from "../common.ts";
import { SessionID, ThreadID } from "../ids.ts";
import { ThinkingLevel } from "../model.ts";
import { SandboxInstance } from "../sandbox/instance.ts";
import {
	HostCapabilities,
	SandboxCapabilities,
	TerminalError,
	TerminalErrorReason,
	TerminalEvent,
	TerminalID,
	TerminalInfo,
	TerminalReadResult,
	TerminalStatus,
} from "../terminal.ts";
import { Delivery } from "../session.ts";
import { MaxTurns, RunError, RunOutcome, RunState } from "../thread.ts";
import { edges, tallyKinds } from "../usage.ts";
import {
	BranchEntry,
	BranchesInfo,
	WorktreeBaseRef,
	WorktreeCreated,
	WorktreeCreateSpec,
	WorktreeDefaultMode,
	WorktreeEntry,
} from "../worktree.ts";
import { Part, ToolCall } from "./part.ts";

/*
 * The host RPC contract's wire records, apart from the `RpcGroup` in `../host.ts` (which re-exports
 * them): consumers such as the desktop UI and app contract import shapes here without pulling in
 * `effect/rpc`, `Host.Api`, or the server's error classes.
 */

/** A computer paired with this machine. */
export const DeviceInfo = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	/** Its key's fingerprint, `SHA256:<thumbprint>`. */
	fingerprint: Schema.String,
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
	/** When it last took a ticket, epoch milliseconds; a device unseen for 30 days is refused. */
	seenAt: Schema.Finite,
	/** Whether it last paired or took a ticket over TLS, which ends at a proxy in front of this server. */
	encrypted: Schema.optional(Schema.Boolean),
});
export type DeviceInfo = typeof DeviceInfo.Type;

export const SandboxInfo = Schema.Struct({
	id: SandboxInstance.ID,
	driver: Schema.String,
	kind: SandboxInstance.Kind,
	providerResourceId: Schema.OptionFromNullOr(Schema.String),
	ownership: SandboxInstance.Ownership,
	status: SandboxInstance.Status,
	usage: SandboxInstance.Usage,
	refCount: Schema.Int,
	capabilities: optional(SandboxCapabilities),
	createdAt: Schema.DateFromString,
	updatedAt: Schema.DateFromString,
});
export type SandboxInfo = typeof SandboxInfo.Type;

export {
	HostCapabilities,
	SandboxCapabilities,
	TerminalError,
	TerminalErrorReason,
	TerminalEvent,
	TerminalID,
	TerminalInfo,
	TerminalReadResult,
	TerminalStatus,
};

/** One logical codebase, whatever env it is checked out in. */
export const ProjectInfo = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	status: Schema.Literals(["active", "archived"]),
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
	updatedAt: Schema.Finite,
});
export type ProjectInfo = typeof ProjectInfo.Type;

/** One directory of a project in one env; sessions attach to it. */
export const SpaceInfo = Schema.Struct({
	id: Schema.String,
	projectId: Schema.String,
	location: AbsolutePath,
	kind: Schema.Literals(["primary", "linked", "copy", "plain"]),
	/** The sandbox it is in; absent for the host. */
	env: optional(Schema.String),
	status: Schema.Literals(["active", "archived"]),
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
	updatedAt: Schema.Finite,
});
export type SpaceInfo = typeof SpaceInfo.Type;

/** The container: where its threads run by default, and which host project it reads. */
export const SessionInfo = Schema.Struct({
	id: SessionID,
	spaceId: Schema.String,
	slug: Schema.String,
	directory: AbsolutePath,
	/** The host directory this session is anchored to. Absent when it has none. */
	hostDir: optional(AbsolutePath),
	sandbox: optional(SandboxInfo),
	/** The project the session's space belongs to. */
	project: optional(Schema.Struct({ id: Schema.String, name: Schema.String })),
	tag: optional(Schema.String),
	metadata: optional(Schema.Record(Schema.String, Schema.String)),
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
	/** Last activity in any of its threads, epoch milliseconds. */
	updatedAt: Schema.Finite,
	/** Where unaddressed prompts go. */
	mainThreadId: ThreadID,
});
export type SessionInfo = typeof SessionInfo.Type;

/** `cut` is the committed seq of `entryId`: the inherited line ends there. */
export const ThreadOrigin = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("main") }),
	Schema.Struct({ kind: Schema.Literal("fork"), threadId: Schema.String, entryId: Schema.String, cut: Schema.Int }),
	Schema.Struct({
		kind: Schema.Literal("subagent"),
		threadId: Schema.String,
		callId: Schema.String,
		entryId: optional(Schema.String),
		/** Present once `entryId` is committed. */
		cut: optional(Schema.Int),
	}),
]);
export type ThreadOrigin = typeof ThreadOrigin.Type;

/** Billed usage of a thread's own entries; what it inherits through a fork point counts for its source. */
export const ThreadUsage = Schema.Struct({
	/** Total cost in US dollars, from the catalog's prices. */
	cost: Schema.Finite,
	input: Schema.Int,
	output: Schema.Int,
	cacheRead: Schema.Int,
	cacheWrite: Schema.Int,
});
export type ThreadUsage = typeof ThreadUsage.Type;

/** The last run of a thread; `error` is set unless it succeeded or is still going. */
export const ThreadRun = Schema.Struct({
	/** Epoch milliseconds. */
	startedAt: Schema.Finite,
	endedAt: optional(Schema.Finite),
	outcome: optional(RunOutcome),
	error: optional(RunError),
});
export type ThreadRun = typeof ThreadRun.Type;

const ThreadFields = {
	id: ThreadID,
	origin: ThreadOrigin,
	/** Absent until its first own prompt; clients show a fork's source title until then. */
	title: optional(Schema.String),
	/** Last activity, epoch milliseconds. */
	updatedAt: Schema.Finite,
	/** The model chosen for this thread; absent when settings decide. */
	model: optional(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	/** The thinking level chosen for this thread; absent when settings decide. */
	thinkingLevel: optional(ThinkingLevel),
	/** The prompt foundation chosen for this thread; absent when prompt plugins render it. */
	foundation: optional(Schema.String),
	/** Maximum tool-calling turns per run chosen for this thread; absent when settings decide. */
	maxTurns: optional(MaxTurns),
	/** Where it runs instead of the session's space and directory. */
	placement: optional(Schema.Struct({ spaceId: Schema.String, directory: AbsolutePath })),
	usage: ThreadUsage,
	/** Where its run is, as the harness stores it: live whenever the server is up. */
	runState: RunState,
	/** When `runState` last changed, epoch milliseconds; absent before the first run. */
	runStateAt: optional(Schema.Finite),
	/** Absent before the first run. */
	lastRun: optional(ThreadRun),
	/** Whether it holds queued prompts that wait for its next prompt instead of running by themselves. */
	parked: Schema.Boolean,
	/** Automatic restarts of the current run. */
	restarts: Schema.Int,
	/** The 1-based provider request in flight; absent when none is. */
	attempt: optional(Schema.Int),
	/** The seq of the session event that created it. */
	createdSeq: Schema.Int,
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
};

/** One linear transcript of a session, with the session embedded. */
export const ThreadInfo = Schema.Struct({ ...ThreadFields, session: SessionInfo });
export type ThreadInfo = typeof ThreadInfo.Type;

/** A thread as `index.sync` sends it: its session is a row of its own. */
export const ThreadSummary = Schema.Struct({ ...ThreadFields, sessionId: SessionID });
export type ThreadSummary = typeof ThreadSummary.Type;

/** An `index.sync` item: a row with the revision that last wrote it, a deletion, or progress. */
export const IndexItem = Schema.Union([
	Schema.TaggedStruct("Project", { project: ProjectInfo, rev: Schema.Int }),
	Schema.TaggedStruct("Space", { space: SpaceInfo, rev: Schema.Int }),
	Schema.TaggedStruct("Session", { session: SessionInfo, rev: Schema.Int }),
	Schema.TaggedStruct("Thread", { thread: ThreadSummary, rev: Schema.Int }),
	Schema.TaggedStruct("Removed", {
		kind: Schema.Literals(["session", "project", "space"]),
		id: Schema.String,
		rev: Schema.Int,
	}),
	/**
	 * Every row with a revision up to `rev` has been sent. `boot` is the store's latest open, for the
	 * next call; `reset` marks the first one after a `boot` off the store's line: the whole index was
	 * sent again from zero, and a client drops what it held of this store that was not sent.
	 */
	Schema.TaggedStruct("Synced", {
		storeId: Schema.String,
		rev: Schema.Int,
		boot: Schema.String,
		reset: optional(Schema.Literal(true)),
	}),
]);
export type IndexItem = typeof IndexItem.Type;

/**
 * Upper bounds in ms of the request duration histogram: bucket `i` of `durations` counts durations
 * below `edges[i]` and at or above `edges[i - 1]`; one more bucket past the last edge is open-ended.
 */
export { edges };

/** Where a `usage.sync` row belongs: a thread's UTC hour. */
const UsageOwner = {
	/** Start of the UTC hour, epoch milliseconds. */
	hour: Schema.Int,
	threadId: ThreadID,
	/** The thread's session and project when the row was first written. */
	sessionId: SessionID,
	projectId: Schema.String,
};

/** A `usage.sync` item: a rollup row with the revision that last wrote it, or progress. */
export const UsageItem = Schema.Union([
	/** Requests of one thread in one hour to one provider, model and thinking level, aborted ones included. */
	Schema.TaggedStruct("Usage", {
		...UsageOwner,
		provider: Schema.String,
		model: Schema.String,
		thinking: Schema.String,
		requests: Schema.Int,
		/** `reasoning` is part of `output`. */
		tokens: Schema.Struct({
			input: Schema.Int,
			output: Schema.Int,
			cacheRead: Schema.Int,
			cacheWrite: Schema.Int,
			reasoning: Schema.Int,
		}),
		/** US dollars, from the catalog's prices. */
		cost: Schema.Struct({
			total: Schema.Finite,
			input: Schema.Finite,
			output: Schema.Finite,
			cacheRead: Schema.Finite,
			cacheWrite: Schema.Finite,
		}),
		/** Total ms of the `timed` requests: the committed ones; aborted requests are never timed. */
		duration: Schema.Finite,
		timed: Schema.Int,
		/** The `timed` requests per bucket of `edges`, one more than there are edges. */
		durations: Schema.Array(Schema.Int),
		rev: Schema.Int,
	}),
	/** Committed prompts (`name` is empty), or tool calls that ran by tool name, of one thread in one hour. */
	Schema.TaggedStruct("Tally", {
		...UsageOwner,
		kind: Schema.Literals(tallyKinds),
		name: Schema.String,
		count: Schema.Int,
		rev: Schema.Int,
	}),
	/**
	 * Every row with a revision up to `rev` has been sent. `boot` is the store's latest open, for the
	 * next call; `reset` marks the first one after a `boot` off the store's line: every row was sent
	 * again from zero, and a client drops what it held of this store.
	 */
	Schema.TaggedStruct("Synced", {
		storeId: Schema.String,
		rev: Schema.Int,
		boot: Schema.String,
		reset: optional(Schema.Literal(true)),
	}),
]);
export type UsageItem = typeof UsageItem.Type;

/** One message in a thread's line (inherited ones first), oldest first. */
export const HistoryEntry = Schema.Struct({
	/** The entry id: what live events and `thread.message` refer to. */
	id: Schema.String,
	/** The thread that wrote it: this one, or a source it was forked from. */
	threadId: Schema.String,
	/** Its place in the session's durable log; live events continue from it. */
	seq: Schema.Int,
	role: Schema.Literals(["user", "assistant"]),
	/** `draft` is a reply still streaming; `aborted` one that was interrupted. */
	state: Schema.Literals(["committed", "draft", "aborted"]),
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
	/** Epoch milliseconds of the last change; for a reply, when it ended once it is no longer a draft. */
	updatedAt: Schema.Finite,
	parts: Schema.Array(Part),
	/** Bytes of its parts as the harness stores them; `thread.sync`'s budget counts it. */
	size: Schema.Int,
	/** Model that generated this assistant reply; absent on user entries and legacy records. */
	model: optional(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	/** Why a reply failed, as `provider/model: reason`; absent for one that ended normally or was stopped. */
	error: optional(Schema.String),
});
export type HistoryEntry = typeof HistoryEntry.Type;

/** A prompt admitted but not yet in the conversation: a steer waiting for the next model request, or a follow-up for the next turn. */
export const QueuedPrompt = Schema.Struct({
	/** The id of the user message it becomes once promoted. */
	id: Schema.String,
	delivery: Delivery,
	text: Schema.String,
	skills: optional(Schema.Array(Schema.String)),
	/** The thread's sequence number at admission; orders the queue. */
	admittedSeq: Schema.Int,
	/** Epoch milliseconds. */
	createdAt: Schema.Finite,
});
export type QueuedPrompt = typeof QueuedPrompt.Type;

/** Text streamed into a reply's part since its last checkpoint; never stored. */
export const LiveDelta = Schema.Struct({
	/** The reply's entry id. */
	entryId: Schema.String,
	partIndex: Schema.Int,
	kind: Schema.Literals(["text", "thinking"]),
	/** The part's text length before this delta: apply it only where the held text ends there. */
	offset: Schema.Int,
	delta: Schema.String,
});
export type LiveDelta = typeof LiveDelta.Type;

/** A `thread.sync` item: a row with the revision that last wrote it, progress, or a live delta. */
export const ThreadItem = Schema.Union([
	/** Upsert by entry id. */
	Schema.TaggedStruct("Entry", { entry: HistoryEntry, rev: Schema.Int }),
	Schema.TaggedStruct("Inbox", {
		prompt: QueuedPrompt,
		state: Schema.Literals(["pending", "promoted", "cancelled"]),
		rev: Schema.Int,
	}),
	/** Every row with a revision up to `rev` has been sent; `floor`, on the first, is the oldest entry's seq. */
	Schema.TaggedStruct("Synced", { storeId: Schema.String, rev: Schema.Int, floor: optional(Schema.Int) }),
	Schema.TaggedStruct("Delta", { delta: LiveDelta }),
]);
export type ThreadItem = typeof ThreadItem.Type;

/** Ends `session.log`'s replay; `seq` is absent when the session has no durable events yet. */
export const LogSynced = Schema.Struct({
	type: Schema.Literal("log.synced"),
	/** The session the log was read for. */
	aggregateId: Schema.String,
	seq: optional(Schema.Int),
});
export type LogSynced = typeof LogSynced.Type;

/** A thread's model, thinking, foundation and turn-limit choices: a given field replaces the stored one, `null` clears it. */
export const RuntimeConfig = Schema.Struct({
	model: optional(Schema.NullOr(Schema.Struct({ provider: Schema.String, id: Schema.String }))),
	thinkingLevel: optional(Schema.NullOr(ThinkingLevel)),
	foundation: optional(Schema.NullOr(Schema.NonEmptyString)),
	maxTurns: optional(Schema.NullOr(MaxTurns)),
});
export type RuntimeConfig = typeof RuntimeConfig.Type;

/** A model to choose, by the catalog's id and display name, with the thinking levels it supports. */
const ModelOption = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	/** In ascending order; `["off"]` for a model that does not reason. */
	thinkingLevels: Schema.Array(ThinkingLevel),
});

/** A provider this server can call, with the models a session may use from it. */
export const ModelProvider = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	icon: optional(Schema.String),
	models: Schema.Array(ModelOption),
});
export type ModelProvider = typeof ModelProvider.Type;

/** What `model.list` answers. */
export const ModelList = Schema.Struct({
	providers: Schema.Array(ModelProvider),
	default: optional(
		Schema.Struct({
			provider: Schema.String,
			id: Schema.String,
			/** As settings name it; a run clamps it to what the model supports. */
			thinkingLevel: ThinkingLevel,
			/** Display names from the catalog, present even when its provider is not listed. */
			name: optional(Schema.String),
			providerName: optional(Schema.String),
		}),
	),
});
export type ModelList = typeof ModelList.Type;

export class OAuthError extends Schema.TaggedError<OAuthError>()("Server.OAuthError", {
	message: Schema.String,
}) {}

/** OAuth providers whose credentials this server stores. */
export const OAuthProvider = Schema.Literals(["openai-codex", "github-copilot"]);
export type OAuthProvider = typeof OAuthProvider.Type;

/**
 * Credentials as the provider's aikit module persists them. The union is
 * discriminated by `provider` so one set of RPCs serves every login.
 */
export const OAuthCredentials = Schema.Union([
	Schema.Struct({
		provider: Schema.Literal("openai-codex"),
		access: Schema.String,
		refresh: Schema.String,
		expires: Schema.Finite,
		accountId: Schema.String,
	}),
	Schema.Struct({
		provider: Schema.Literal("github-copilot"),
		access: Schema.String,
		refresh: Schema.String,
		expires: Schema.Finite,
		enterpriseUrl: optional(Schema.String),
		apiEndpoint: optional(Schema.String),
		availableModelIds: optional(Schema.Array(Schema.String)),
	}),
]);
export type OAuthCredentials = typeof OAuthCredentials.Type;

/** What a login looks like from the outside: never the tokens themselves. */
export const OAuthInfo = Schema.Struct({
	provider: OAuthProvider,
	/** Epoch millis, or 0 for a credential that does not expire. */
	expires: Schema.Finite,
	accountId: optional(Schema.String),
	apiEndpoint: optional(Schema.String),
	enterpriseUrl: optional(Schema.String),
	availableModels: optional(Schema.Int),
});
export type OAuthInfo = typeof OAuthInfo.Type;

/**
 * A host folder operation that failed: unreadable, not a directory, taken, or git/gh refused. `reason`
 * names a path that is not there, or is a file, so a client can offer to create it only when it is missing.
 */
export class HostError extends Schema.TaggedError<HostError>()("Server.HostError", {
	message: Schema.String,
	reason: optional(Schema.Literals(["missing", "file"])),
}) {}

/** A directory on the host, by its name and absolute path. */
export const Folder = Schema.Struct({ name: Schema.String, path: Schema.String });
export type Folder = typeof Folder.Type;

/** A GitHub repository as `gh` names it, with its web and SSH clone URLs. */
export const Repository = Schema.Struct({ nameWithOwner: Schema.String, url: Schema.String, sshUrl: Schema.String });
export type Repository = typeof Repository.Type;

export const CloneStage = Schema.Literals(["connecting", "counting", "receiving", "resolving", "checkout"]);
export type CloneStage = typeof CloneStage.Type;

export const ClonePhase = Schema.Literals(["running", "done", "failed", "cancelled"]);
export type ClonePhase = typeof ClonePhase.Type;

/** A tracked clone; `path` (the absolute destination) is its id. */
export const Clone = Schema.Struct({
	path: Schema.String,
	/** Credentials and query stripped. */
	remote: Schema.String,
	phase: ClonePhase,
	stage: CloneStage,
	/** 0 to 100 within `stage`, when git prints one. */
	percent: Schema.NullOr(Schema.Int),
	/** Git's transfer note, such as its speed; at most 200 characters. */
	detail: Schema.NullOr(Schema.String),
	/** Git has printed no progress for 20 seconds. */
	stalled: Schema.Boolean,
	/** Why it failed; at most 1000 characters. */
	error: Schema.NullOr(Schema.String),
	/** Epoch milliseconds. */
	startedAt: Schema.Finite,
	endedAt: Schema.NullOr(Schema.Finite),
	/** Bumped on every change across all clones; a higher one is newer. */
	sequence: Schema.Int,
});
export type Clone = typeof Clone.Type;

export {
	BranchEntry,
	BranchesInfo,
	Delivery,
	MaxTurns,
	Part,
	RunError,
	RunOutcome,
	RunState,
	ThinkingLevel,
	ToolCall,
	WorktreeBaseRef,
	WorktreeCreated,
	WorktreeCreateSpec,
	WorktreeDefaultMode,
	WorktreeEntry,
};

export * as HostRecords from "./records.ts";
