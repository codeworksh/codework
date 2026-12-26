import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AbsolutePath, optional } from "./common.ts";
import {
	ConnectionConfig,
	ConnectionSummary,
	ConnectorCategory,
	ConnectorError,
	ConnectorKind,
	ConnectorSpec,
	CustomConnectorInput,
	DevicePollResult,
	DeviceStartResult,
	OAuthStartResult,
	Ownership,
	StoredAuthType,
} from "./connector.ts";
import { DaemonCallError } from "./daemon.ts";
import { SubscriptionOverflowError } from "./event.ts";
import { EncodingError, EventEnvelope } from "./host/envelope.ts";
import { Door, Forbidden } from "./host/principal.ts";
import {
	BranchesInfo,
	Clone,
	DeviceInfo,
	Folder,
	HistoryEntry,
	HostCapabilities,
	HostError,
	IndexItem,
	LogSynced,
	ModelList,
	OAuthCredentials,
	OAuthError,
	OAuthInfo,
	OAuthProvider,
	QueuedPrompt,
	Repository,
	RuntimeConfig,
	SandboxCapabilities,
	SandboxInfo,
	SessionInfo,
	SpaceInfo,
	TerminalError,
	TerminalEvent,
	TerminalID,
	TerminalInfo,
	TerminalReadResult,
	ThreadInfo,
	ThreadItem,
	UsageItem,
	WorktreeBaseRef,
	WorktreeCreated,
	WorktreeCreateSpec,
	WorktreeDefaultMode,
	WorktreeEntry,
} from "./host/records.ts";
import { MessageID, SessionID, ThreadID } from "./ids.ts";
import { DirectoryNotFoundError, NotDirectoryError } from "./location.ts";
import { Machine } from "./machine.ts";
import {
	McpBridgeError,
	McpBridgeEvent,
	McpBridgeExposure,
	McpEdit,
	McpEditError,
	McpSkipped,
	McpState,
	McpView,
	UnknownServerError,
} from "./mcp.ts";
import { ModelCatalogError } from "./model.ts";
import { ProjectCheckoutError, ProjectNotFoundError } from "./project.ts";
import {
	SandboxBusyError,
	SandboxDriverNotRegisteredError,
	SandboxDriverRegistrationError,
	SandboxNotFoundError,
	SandboxProviderError,
	SandboxRemovedError,
	SandboxTransitionConflictError,
	SandboxUnavailError,
	SandboxUnsupportedError,
} from "./sandbox/errors.ts";
import { SandboxInstance } from "./sandbox/instance.ts";
import {
	Delivery,
	PromptConflictError,
	RelinkError,
	SessionLinkedSpaceNotFoundError,
	SessionNotFoundError,
} from "./session.ts";
import { SettingsConflictError, SettingsError } from "./settings.ts";
import { ForkError, ThreadNotFoundError } from "./thread.ts";
import { WorktreeError } from "./worktree.ts";

/*
 * The contract of a CodeWork RPC server (`codework serve`): what the CLI, the desktop app's server
 * and widget backends call. The server implements it in packages/codework.
 */

/** The HTTP path the RPC endpoint is served on; the version moves with breaking wire changes. */
export const path = "/rpc/v1";

/** A thread of a session: `threadId`, or the session's `main` thread when absent. */
const ThreadRef = {
	sessionId: SessionID,
	threadId: optional(ThreadID),
};

/** A thread's MCP server, by the name its `mcp.json` gives it. */
const McpServerRef = { ...ThreadRef, server: Schema.String };

const SandboxRef = SandboxInstance.Selection;

/** A project's name as a client sets it: trimmed, never empty. */
const ProjectName = Schema.Trimmed.check(Schema.isNonEmpty());

const SessionErrors = Schema.Union([
	SessionNotFoundError,
	ThreadNotFoundError,
	SessionLinkedSpaceNotFoundError,
	RelinkError,
]);

const ThreadErrors = Schema.Union([SessionNotFoundError, ThreadNotFoundError]);

// Every lifecycle error the sandbox control plane can raise; narrowing per
// endpoint would misreport what `withMount` and `stop` actually fail with.
const SandboxErrors = Schema.Union([
	SandboxNotFoundError,
	SandboxDriverNotRegisteredError,
	SandboxDriverRegistrationError,
	SandboxUnsupportedError,
	SandboxProviderError,
	SandboxUnavailError,
	SandboxRemovedError,
	SandboxTransitionConflictError,
	SandboxBusyError,
]);

const LocationErrors = Schema.Union([DirectoryNotFoundError, NotDirectoryError]);

/** One of a thread's MCP servers as that thread sees it. */
const McpStatus = Schema.Struct({
	server: Schema.String,
	state: McpState,
	error: optional(Schema.String),
	/** Tools the server offered when last listed, each with its exposure in the thread. */
	tools: Schema.Array(
		Schema.Struct({ name: Schema.String, exposure: Schema.Literals(["direct", "codemode", "deferred", "hidden"]) }),
	),
	resources: Schema.Boolean,
	/** Tools it listed last that were left out because the MCP SDK rejects them; absent when none were. */
	skipped: optional(McpSkipped),
});
export type McpStatus = typeof McpStatus.Type;

const McpErrors = Schema.Union([ThreadErrors, UnknownServerError]);

const SettingsFileRef = { projectId: optional(Schema.String), file: Schema.Literals(["settings", "mcp"]) };
/** The settings a project's `settings.jsonc` falls back to, as the page shows them. */
const Inherited = Schema.Struct({
	retry: Schema.Struct({ maxRetries: Schema.Int, baseDelayMs: Schema.Int, maxDelayMs: Schema.Int }),
	worktree: optional(
		Schema.Struct({
			directory: Schema.String,
			branchPrefix: Schema.String,
			baseRef: WorktreeBaseRef,
			defaultMode: WorktreeDefaultMode,
		}),
	),
});
const SettingsFileErrors = Schema.Union([SettingsError, ProjectNotFoundError, ProjectCheckoutError]);

export const Api = RpcGroup.make(
	/**
	 * The server's own identity: the process and build a client is talking to.
	 *
	 * The health probe: a discovery registration names a pid and version, and a
	 * caller confirms the process answering is the one that registered before it
	 * trusts the endpoint. Like every other capability it rides the RPC channel,
	 * so there is no separate HTTP surface to keep in step.
	 */
	Rpc.make("server.info", {
		payload: {},
		success: Schema.Struct({
			pid: Schema.Int,
			version: Schema.String,
			/** The harness store this server serves; a sync cursor is only valid against it. */
			storeId: Schema.String,
			/** The store's head: the last revision taken. */
			rev: Schema.Int,
			/** The machine it runs on, by the name its user knows it; absent when the OS names it nothing. */
			host: optional(Schema.Struct({ name: Schema.String })),
			/** The id in the home's `machine.json`; absent until the home has one. */
			machineId: optional(Schema.String),
			/** Runtime host capabilities (absent on older servers). */
			capabilities: optional(HostCapabilities),
		}),
	}),
	/**
	 * The index of this machine: every project, space, session and thread whose revision is past
	 * `after`, in revision order, then `Synced` at the head read when the call began; then the same
	 * live after each commit. `after: 0` reads the whole index. A row written again moves to a later
	 * revision and is sent again; the latest wins. A deleted project, space or session arrives as `Removed`. `boot` is
	 * the one the last `Synced` carried: when the store left that line (a restored backup), it reads
	 * from zero instead.
	 */
	Rpc.make("index.sync", {
		payload: { after: Schema.Int, boot: optional(Schema.String) },
		success: IndexItem,
		stream: true,
	}),
	/**
	 * The usage rollup of this machine: every `usage` and `tally` row whose revision is past `after`,
	 * in revision order, then `Synced` at the head read when the call began; then the same live after
	 * each commit. `after: 0` reads every row. A row written again moves to a later revision and is
	 * sent again in full; the latest wins. Rows carry running totals, not deltas: a client replaces a
	 * row by its key, never adds to it. A deleted session's rows stay. `boot` is the one the last
	 * `Synced` carried: when the store left that line (a restored backup), it reads from zero instead.
	 */
	Rpc.make("usage.sync", {
		payload: { after: Schema.Int, boot: optional(Schema.String) },
		success: UsageItem,
		stream: true,
	}),
	Rpc.make("auth.save", {
		payload: { credentials: OAuthCredentials },
		success: OAuthInfo,
		error: OAuthError,
	}),
	Rpc.make("auth.status", {
		payload: { provider: OAuthProvider },
		success: Schema.NullOr(OAuthInfo),
		error: OAuthError,
	}),
	Rpc.make("auth.refresh", {
		payload: { provider: OAuthProvider },
		success: Schema.NullOr(OAuthInfo),
		error: OAuthError,
	}),
	Rpc.make("auth.logout", {
		payload: { provider: OAuthProvider },
		success: Schema.Void,
		error: OAuthError,
	}),
	/** A session and its `main` thread; the main thread's info, with the session embedded. */
	Rpc.make("session.create", {
		payload: {
			/** The main thread's title; absent = its first prompt names it. */
			title: optional(Schema.String),
			directory: optional(Schema.String),
			/**
			 * The host directory this session is anchored to, usually the caller's project root.
			 * Unrelated to `directory`, which names a place inside the session's space.
			 *
			 * It is an anchor and nothing more: whatever needs a host-side directory resolves from
			 * here rather than from wherever the server happens to be running. What reads it is the
			 * reader's business, not this field's.
			 *
			 * Optional and honoured as given. Omitting it is normal, not a failure.
			 */
			hostDir: optional(AbsolutePath),
			sandbox: optional(SandboxRef),
			runtime: optional(RuntimeConfig),
			/**
			 * Names the project when this session creates it, ahead of the repository's and the
			 * folder's name. A project that already exists keeps its name; `project.rename` changes it.
			 */
			project: optional(Schema.Struct({ name: ProjectName })),
			/** Option 1 (Worktree OFF): switch the target checkout to this branch before creating the session. */
			branch: optional(Schema.String),
			/** Optional base ref when creating a new local branch in Option 1 (ignored if branch already exists). */
			baseRef: optional(Schema.String),
			/** Option 2 (Worktree ON): create a new worktree from a base branch and start the session inside it. */
			worktree: optional(WorktreeCreateSpec),
		},
		success: ThreadInfo,
		/** `HostError` when `hostDir` is a clone still running, failed or cancelled. */
		error: Schema.Union([SessionErrors, SandboxErrors, LocationErrors, WorktreeError, SettingsError, HostError]),
	}),
	/** The `origin` URL of a project's main checkout on the host, credentials taken out; null when there is none. */
	Rpc.make("project.remote", {
		payload: { projectId: Schema.String },
		success: Schema.Struct({ url: Schema.NullOr(Schema.String) }),
		error: ProjectNotFoundError,
	}),
	Rpc.make("project.rename", {
		payload: { projectId: Schema.String, name: ProjectName },
		success: Schema.Struct({ id: Schema.String, name: Schema.String }),
		error: ProjectNotFoundError,
	}),
	/**
	 * A settings file as written: the project's when `projectId` is given -- the one sessions in its
	 * main checkout read -- otherwise the user's. `version` is what `settings.write` is held to;
	 * `error` is what the runtime would reject in the file as it stands.
	 */
	Rpc.make("settings.read", {
		payload: SettingsFileRef,
		success: Schema.Struct({
			path: Schema.String,
			source: Schema.String,
			exists: Schema.Boolean,
			version: Schema.String,
			/** The file's JSONC as a value; absent when it does not parse. */
			value: optional(Schema.Unknown),
			error: optional(Schema.String),
			/**
			 * For `settings.jsonc`: what applies where this file sets nothing -- the user's settings over the
			 * defaults for a project's file, the defaults for the user's. Absent when a lower file is broken.
			 */
			inherited: optional(Inherited),
			/**
			 * For `mcp.json`: the servers as sessions use them, user and project merged; entries the runtime
			 * skips are left out. `from` is the file that defines the server, not one that only overrides it.
			 */
			servers: optional(
				Schema.Array(
					Schema.Struct({
						name: Schema.String,
						from: Schema.Literals(["user", "project"]),
						enabled: Schema.Boolean,
					}),
				),
			),
		}),
		error: SettingsFileErrors,
	}),
	/** The whole file, written only when it is still at `version` and the runtime would accept it. */
	Rpc.make("settings.write", {
		payload: { ...SettingsFileRef, source: Schema.String, version: Schema.String },
		success: Schema.Struct({ version: Schema.String }),
		error: Schema.Union([SettingsFileErrors, SettingsConflictError]),
	}),
	/**
	 * One value at `at` set in place, keeping the rest of the file as written; no `value` removes it.
	 * Refused when the result would not be accepted.
	 */
	Rpc.make("settings.set", {
		payload: {
			...SettingsFileRef,
			at: Schema.NonEmptyArray(Schema.Union([Schema.String, Schema.Int])),
			value: optional(Schema.Unknown),
		},
		success: Schema.Struct({ version: Schema.String }),
		error: SettingsFileErrors,
	}),
	/**
	 * The models a session anchored at `hostDir` can use: providers this server holds credentials
	 * for, in the catalog plus that project's settings, and the model a session runs when it names
	 * none: the one settings name, else one picked from those providers. `default` is absent when
	 * neither gives one. Without `hostDir`, only the user's settings apply. Credentials are checked
	 * for presence, not validity.
	 */
	Rpc.make("model.list", {
		payload: { hostDir: optional(AbsolutePath) },
		success: ModelList,
		error: Schema.Union([SettingsError, ModelCatalogError]),
	}),
	/**
	 * Point an existing session at a host directory, or clear it with `null`.
	 *
	 * Not `session.relink`: that moves where the *work* happens, this changes which host directory
	 * the session is *anchored to*. Conflating them would recreate exactly the `cwd`/`hostDir`
	 * confusion the split exists to remove, which is why they sound alike and stay apart.
	 */
	Rpc.make("session.link", {
		payload: {
			sessionId: SessionID,
			/** Absent clears the anchor, leaving the session with no host directory. */
			hostDir: optional(AbsolutePath),
		},
		success: SessionInfo,
		error: SessionNotFoundError,
	}),
	/**
	 * Moves where the work happens. Without `threadId`, the session's default space and directory,
	 * which every thread without its own placement follows; with it, that thread's placement only.
	 * Answers with the addressed thread (`main` when absent): its `placement` and embedded session
	 * show where it now runs.
	 */
	Rpc.make("session.relink", {
		payload: {
			sessionId: SessionID,
			threadId: optional(ThreadID),
			sandbox: optional(SandboxRef),
			directory: optional(Schema.String),
			/** Create a new worktree for this project and relink the session/thread to it. */
			worktree: optional(WorktreeCreateSpec),
		},
		success: ThreadInfo,
		error: Schema.Union([SessionErrors, SandboxErrors, LocationErrors, WorktreeError, SettingsError, HostError]),
	}),
	/** Stops every thread, then removes the session with its log. `deleted` is false when it did not exist. */
	Rpc.make("session.delete", {
		payload: { sessionId: SessionID },
		success: Schema.Struct({ deleted: Schema.Boolean }),
	}),
	/** Interrupts every running thread of the session. */
	Rpc.make("session.interrupt", {
		payload: { sessionId: SessionID },
		success: Schema.Struct({ interrupted: Schema.Boolean }),
	}),
	/**
	 * A session's durable events after `after` (exclusive; omitted reads from the start), then a
	 * `log.synced` marker at the head read when the call began. With `follow`, each event then
	 * streams as it commits; without it the stream ends at the marker. Every thread of the session
	 * writes this one log; events name their `threadId`.
	 * Ephemeral events (text and tool progress deltas) are never stored, so they are not here;
	 * `event.subscribe` carries them live. To resume, pass the higher of the last event's
	 * `durable.seq` and the last marker's `seq`: the marker can sit past the last event sent.
	 * With `threadId`, only that thread's events; the marker still names the session's head. A fork's
	 * own log starts at its `session.thread.forked`: what it inherits is in `thread.history`.
	 */
	Rpc.make("session.log", {
		payload: {
			sessionId: SessionID,
			threadId: optional(ThreadID),
			after: optional(Schema.Int),
			follow: optional(Schema.Boolean),
		},
		success: Schema.Union([EventEnvelope, LogSynced]),
		error: Schema.Union([SessionNotFoundError, EncodingError]),
		stream: true,
	}),
	/** Threads newest first, each with its session embedded: of one session, or all. */
	Rpc.make("thread.list", {
		payload: { sessionId: optional(SessionID) },
		success: Schema.Array(ThreadInfo),
	}),
	Rpc.make("thread.info", {
		payload: ThreadRef,
		success: ThreadInfo,
		error: ThreadErrors,
	}),
	/**
	 * The conversation in a thread's line: user and assistant messages, inherited ones first, oldest
	 * first. The harness's own entries (compactions, resets, notices) are left out.
	 */
	Rpc.make("thread.history", {
		payload: ThreadRef,
		success: Schema.Struct({ entries: Schema.Array(HistoryEntry) }),
		error: ThreadErrors,
	}),
	/**
	 * Prompts admitted to the thread but not yet promoted, in admission order. Admission and
	 * promotion are durable events, so a client following `session.log` rereads this whenever the
	 * log moves.
	 */
	Rpc.make("thread.queue", {
		payload: ThreadRef,
		success: Schema.Struct({ entries: Schema.Array(QueuedPrompt) }),
		error: ThreadErrors,
	}),
	/**
	 * One thread's detail. Without `after`, the newest entries of its line (inherited ones
	 * included) within `budget` bytes (default 1 MiB) and its pending inbox, then `Synced` with
	 * `floor`. With `after`, its own entries and inbox rows whose revision is past it, then
	 * `Synced`. Then the same live after each commit, with the thread's text and thinking deltas
	 * as `Delta` between.
	 */
	Rpc.make("thread.sync", {
		payload: {
			sessionId: SessionID,
			threadId: ThreadID,
			after: optional(Schema.Int),
			budget: optional(Schema.Int),
		},
		success: ThreadItem,
		error: Schema.Union([ThreadErrors, SubscriptionOverflowError, EncodingError]),
		stream: true,
	}),
	/**
	 * Older entries of a thread's line (inherited ones included), oldest first: the newest `limit`
	 * whose `seq` is below `before`, cut to `budget` bytes (default 1 MiB). The newest is always sent.
	 */
	Rpc.make("thread.page", {
		payload: {
			sessionId: SessionID,
			threadId: ThreadID,
			before: Schema.Int,
			limit: Schema.Int,
			budget: optional(Schema.Int),
		},
		success: Schema.Struct({ entries: Schema.Array(HistoryEntry) }),
		error: ThreadErrors,
	}),
	Rpc.make("thread.configure", {
		payload: { ...ThreadRef, runtime: RuntimeConfig },
		success: ThreadInfo,
		error: ThreadErrors,
	}),
	/**
	 * A new thread whose history continues from this one's line through `entryId`, which must be
	 * committed. `before` stops at the entry's predecessor and returns its text to edit again.
	 */
	Rpc.make("thread.fork", {
		payload: {
			...ThreadRef,
			entryId: Schema.String,
			mode: optional(Schema.Literals(["at", "before"])),
			/** Optional: create a new worktree and place the forked thread inside it (omitted inherits parent placement). */
			worktree: optional(WorktreeCreateSpec),
		},
		success: Schema.Struct({ thread: ThreadInfo, text: optional(Schema.String) }),
		error: Schema.Union([
			ThreadErrors,
			ForkError,
			SessionLinkedSpaceNotFoundError,
			RelinkError,
			SandboxErrors,
			LocationErrors,
			WorktreeError,
			SettingsError,
			HostError,
		]),
	}),
	Rpc.make("thread.prompt", {
		payload: {
			...ThreadRef,
			text: Schema.String,
			skills: optional(Schema.Array(Schema.String)),
			delivery: optional(Delivery),
			id: optional(MessageID),
		},
		success: Schema.Struct({ threadId: ThreadID }),
		error: Schema.Union([ThreadErrors, PromptConflictError]),
	}),
	/**
	 * Withdraws a queued prompt before it joins the conversation. `cancelled` is false when it had
	 * already been promoted (it then stays in the conversation) or no pending prompt has that id.
	 */
	Rpc.make("thread.cancel", {
		payload: { ...ThreadRef, messageId: MessageID },
		success: Schema.Struct({ cancelled: Schema.Boolean }),
		error: ThreadErrors,
	}),
	/**
	 * Moves a queued prompt to the other lane or rewrites it, keeping its place in the queue.
	 * `delivery: "steer"` also wakes the thread, so a prompt left waiting after a stop runs now.
	 * `updated` is false when it had already been promoted or cancelled, or no pending prompt has that id.
	 */
	Rpc.make("thread.update", {
		payload: {
			...ThreadRef,
			messageId: MessageID,
			delivery: optional(Delivery),
			text: optional(Schema.String),
			skills: optional(Schema.Array(Schema.String)),
		},
		success: Schema.Struct({ updated: Schema.Boolean }),
		error: ThreadErrors,
	}),
	Rpc.make("thread.interrupt", {
		payload: ThreadRef,
		success: Schema.Struct({ interrupted: Schema.Boolean }),
		error: ThreadErrors,
	}),
	/**
	 * Whether a prompt materialized into the thread's conversation. An admitted prompt that is still
	 * queued has no entry yet, so this is the projection a client reconciles against when the
	 * volatile stream left it unsure.
	 */
	Rpc.make("thread.message", {
		payload: { ...ThreadRef, messageId: MessageID },
		success: Schema.Struct({ found: Schema.Boolean }),
		error: ThreadErrors,
	}),
	/**
	 * The materialized instructions snapshot of a skill attached to a committed user entry on the
	 * thread's line, read straight from SQLite without waking a sandbox.
	 */
	Rpc.make("thread.skill", {
		payload: { ...ThreadRef, entryId: Schema.String, name: Schema.String },
		success: Schema.Struct({ text: optional(Schema.String), createdAt: optional(Schema.Finite) }),
		error: ThreadErrors,
	}),
	Rpc.make("thread.wait", {
		payload: ThreadRef,
		success: Schema.Void,
		error: ThreadErrors,
	}),
	/**
	 * Re-import every configured plugin, for the whole server.
	 *
	 * The one thing an exchange cannot notice on its own: a local plugin whose contents changed
	 * while its path did not. A failure keeps the previous set and is reported here rather than
	 * emptying a running server's tool registry.
	 */
	Rpc.make("plugin.reload", {
		payload: {},
		// No error channel: a reload that fails keeps the previous set and reports why, because a
		// server that empties its tool registry over a typo is worse than one that says so.
		success: Schema.Struct({ plugins: Schema.Int, failure: optional(Schema.String) }),
	}),
	/**
	 * Close the instance behind a thread's MCP server, or its attempt, and connect it afresh, for
	 * every thread sharing it. Answers once that attempt finished, with the server's state then.
	 */
	Rpc.make("mcp.connect", {
		payload: McpServerRef,
		success: McpStatus,
		error: McpErrors,
	}),
	/** Close it, for every thread sharing it, and keep it closed until `mcp.connect` or a config change. */
	Rpc.make("mcp.disconnect", {
		payload: McpServerRef,
		success: McpStatus,
		error: McpErrors,
	}),
	/**
	 * A project's MCP servers as Project Settings shows them, and with `sessionId` also as This Session
	 * shows them over it: every `mcp.json` entry resolved through the soft layers and the vault, and what
	 * Add Connector offers at each layer. `sessionId` alone reads the project from the session;
	 * `directory` names it by a host directory inside it, without creating one.
	 */
	Rpc.make("mcp.view", {
		payload: {
			projectId: optional(Schema.String),
			sessionId: optional(SessionID),
			directory: optional(AbsolutePath),
		},
		success: McpView,
		error: Schema.Union([SessionNotFoundError, ProjectNotFoundError, ProjectCheckoutError, SettingsError]),
	}),
	/**
	 * Change a soft layer: Project Settings with `projectId`, This Session with `sessionId`. Never
	 * writes `mcp.json`. Answers with the view after the change.
	 */
	Rpc.make("mcp.edit", {
		payload: {
			projectId: optional(Schema.String),
			sessionId: optional(SessionID),
			directory: optional(AbsolutePath),
			edit: McpEdit,
		},
		success: McpView,
		error: Schema.Union([
			SessionNotFoundError,
			ProjectNotFoundError,
			ProjectCheckoutError,
			SettingsError,
			McpEditError,
		]),
	}),
	/**
	 * Attaches a reverse MCP bridge (such as Desktop UI's `ui` server) for the life of this stream.
	 * Only one active bridge owner exists per `(host, name)` (last-writer-wins takeover); ending the
	 * stream detaches the server immediately without touching `mcp.json`.
	 */
	Rpc.make("mcp.bridge.attach", {
		payload: {
			name: Schema.String,
			exposure: optional(McpBridgeExposure),
			timeout: optional(Schema.Int),
			description: optional(Schema.String),
		},
		success: McpBridgeEvent,
		error: Schema.Union([Forbidden, McpBridgeError]),
		stream: true,
	}),
	/**
	 * Sends a JSON-RPC response or notification from an attached reverse MCP bridge back to a session's
	 * bridge transport. Refused unless the caller's connection matches the active `mcp.bridge.attach` owner.
	 */
	Rpc.make("mcp.bridge.send", {
		payload: {
			name: Schema.String,
			sessionId: SessionID,
			message: Schema.Json,
		},
		success: Schema.Void,
		error: Schema.Union([Forbidden, McpBridgeError]),
	}),
	/** This machine and its Relay registration. */
	Rpc.make("machine.info", {
		payload: {},
		success: Machine.Status,
	}),
	/** Names this machine for people; an empty name goes back to the OS's. */
	Rpc.make("machine.rename", {
		payload: { givenName: Schema.String },
		success: Machine.Status,
	}),
	/** Deregisters this machine from Relay, or marks it leaving if Relay cannot be reached. */
	Rpc.make("machine.disconnect", {
		payload: {},
		success: Machine.Disconnected,
		error: Machine.ConnectError,
	}),
	/** Registers this machine with Relay: the code to approve, then the registration once approved. */
	Rpc.make("machine.connect", {
		payload: { challenge: optional(Schema.String) },
		success: Machine.ConnectEvent,
		error: Machine.ConnectError,
		stream: true,
	}),
	/**
	 * A one-time code another computer exchanges at `POST /api/v1/devices` to pair its key, and the
	 * fingerprint of this machine's key, which that computer keeps. Valid 10 minutes, once; held in
	 * memory, so a restart forgets it. Local callers only.
	 */
	Rpc.make("device.pair", {
		payload: {},
		success: Schema.Struct({
			code: Schema.String,
			expiresAt: Schema.Finite,
			fingerprint: Schema.String,
			endpointId: Schema.String,
			irohRelayUrl: Schema.NullOr(Schema.String),
		}),
		error: Forbidden,
	}),
	/** Every paired device, oldest first. Local callers only. */
	Rpc.make("device.list", {
		payload: {},
		success: Schema.Array(DeviceInfo),
		error: Forbidden,
	}),
	/** Forgets a device and ends its open connections; `applied` is false when none has `id`. Local callers only. */
	Rpc.make("device.revoke", {
		payload: { id: Schema.String },
		success: Schema.Struct({ applied: Schema.Boolean }),
		error: Forbidden,
	}),
	/**
	 * Ends the calling device's own pairing, as `device.revoke` would. Its sockets end with it, this one
	 * too, so the reply may never arrive: the connection dropping after the call is sent means it left.
	 * Devices only; a local caller has no pairing to leave.
	 */
	Rpc.make("device.leave", {
		payload: {},
		error: Forbidden,
	}),
	/** The OS home directory, and the folder `host.create` makes projects in. */
	Rpc.make("host.info", {
		payload: {},
		success: Schema.Struct({ home: Schema.String, projects: Schema.String }),
	}),
	/**
	 * The directories in `path` (a leading `~` is the OS home), hidden ones included, symlinks and
	 * files left out. One the server may not read lists as empty with `readable` false: it can still
	 * be added, as a folder macOS keeps from the server can.
	 */
	Rpc.make("host.browse", {
		payload: { path: Schema.String },
		// Optional: a client of this contract may reach a server from before it, which lists every folder as readable.
		success: Schema.Struct({
			path: Schema.String,
			entries: Schema.Array(Folder),
			readable: optional(Schema.Boolean),
		}),
		error: HostError,
	}),
	/**
	 * A new folder under `host.info`'s `projects`, named after `name`, with a git repository and a
	 * README. A first commit git refused is not fatal: `commitError` says why it was skipped.
	 */
	Rpc.make("host.create", {
		payload: { name: Schema.String },
		success: Schema.Struct({ path: Schema.String, commitError: optional(Schema.String) }),
		error: HostError,
	}),
	/** An existing folder as an absolute path; a missing one is created. */
	Rpc.make("host.add", {
		payload: { path: Schema.String },
		success: Schema.Struct({ path: Schema.String }),
		error: HostError,
	}),
	/**
	 * Starts a background clone of `remote` into `path`, which must be missing or empty, and answers
	 * at once with the destination and the redacted remote; `host.clones` follows it. Git never prompts.
	 */
	Rpc.make("host.clone", {
		payload: { remote: Schema.String, path: Schema.String },
		success: Schema.Struct({ path: Schema.String, remote: Schema.String }),
		error: HostError,
	}),
	/** Every tracked clone now, then the whole list again on each change. A finished one leaves 30 seconds after. */
	Rpc.make("host.clones", {
		payload: {},
		success: Schema.Array(Clone),
		stream: true,
	}),
	/** Stops a running clone and empties its folder; `applied` is false when it was not running. */
	Rpc.make("host.cancel", {
		payload: { path: Schema.String },
		success: Schema.Struct({ applied: Schema.Boolean }),
	}),
	/** Clones a failed or cancelled one again into its emptied folder; `applied` is false otherwise. */
	Rpc.make("host.retry", {
		payload: { path: Schema.String },
		success: Schema.Struct({ applied: Schema.Boolean }),
		error: HostError,
	}),
	/** Stops tracking a clone, stopping it and emptying its folder unless it finished. */
	Rpc.make("host.discard", {
		payload: { path: Schema.String },
		success: Schema.Void,
	}),
	/** Branches and dirty status of a git checkout at `directory`. */
	Rpc.make("git.branches", {
		payload: {
			directory: AbsolutePath,
			sandbox: optional(SandboxRef),
		},
		success: BranchesInfo,
		error: Schema.Union([LocationErrors, SandboxErrors, HostError]),
	}),
	/** Switch a git checkout to `branch` (never force-overwrites dirty files). */
	Rpc.make("git.checkout", {
		payload: {
			directory: AbsolutePath,
			branch: Schema.String,
			create: optional(Schema.Boolean),
			startPoint: optional(Schema.String),
			sandbox: optional(SandboxRef),
		},
		success: Schema.Struct({ branch: Schema.String }),
		error: Schema.Union([LocationErrors, SandboxErrors, WorktreeError, HostError]),
	}),
	/** List worktrees of a project or checkout directory. */
	Rpc.make("worktree.list", {
		payload: {
			projectId: optional(Schema.String),
			directory: optional(AbsolutePath),
			sandbox: optional(SandboxRef),
		},
		success: Schema.Array(WorktreeEntry),
		error: Schema.Union([ProjectNotFoundError, LocationErrors, SandboxErrors, WorktreeError, HostError]),
	}),
	/** Reconcile saved spaces with live worktrees on disk in the target env (never wakes stopped sandboxes). */
	Rpc.make("worktree.refresh", {
		payload: {
			projectId: optional(Schema.String),
			directory: optional(AbsolutePath),
			sandbox: optional(SandboxRef),
		},
		success: Schema.Struct({ spaces: Schema.Array(SpaceInfo) }),
		error: Schema.Union([ProjectNotFoundError, LocationErrors, SandboxErrors, WorktreeError, HostError]),
	}),
	/** Create a new worktree off `directory`, copy `.worktreeinclude` files, register its space, and run `worktree.setup`. */
	Rpc.make("worktree.create", {
		payload: {
			directory: AbsolutePath,
			hostDir: optional(AbsolutePath),
			baseRef: optional(Schema.String),
			branch: optional(Schema.String),
			name: optional(Schema.String),
			startFromRemote: optional(Schema.Boolean),
			attachExisting: optional(Schema.Boolean),
			sandbox: optional(SandboxRef),
		},
		success: WorktreeCreated,
		error: Schema.Union([LocationErrors, SandboxErrors, WorktreeError, SettingsError, HostError]),
	}),
	/** Safely remove a linked worktree (`force: false` refuses dirty/unpushed/missing-parent with `forceRequired: true`). */
	Rpc.make("worktree.remove", {
		payload: {
			spaceId: optional(Schema.String),
			directory: optional(AbsolutePath),
			force: optional(Schema.Boolean),
			deleteBranch: optional(Schema.Boolean),
			sandbox: optional(SandboxRef),
		},
		success: Schema.Struct({ removed: Schema.Boolean }),
		error: Schema.Union([LocationErrors, SandboxErrors, WorktreeError, SettingsError, HostError]),
	}),
	/** Whether `gh` is installed and signed in; `hint` says what to do when it is not. */
	Rpc.make("github.status", {
		payload: {},
		success: Schema.Struct({ ready: Schema.Boolean, hint: optional(Schema.String) }),
	}),
	/** A repository by `owner/name`, `host/owner/name`, its URL, or a bare name of the signed-in user's. */
	Rpc.make("github.lookup", {
		payload: { repository: Schema.String },
		success: Repository,
		error: HostError,
	}),
	Rpc.make("sandbox.drivers", {
		payload: {},
		success: Schema.Array(
			Schema.Struct({
				name: Schema.String,
				kind: Schema.String,
				capabilities: optional(SandboxCapabilities),
			}),
		),
	}),
	Rpc.make("sandbox.list", {
		payload: {},
		success: Schema.Array(SandboxInfo),
	}),
	Rpc.make("sandbox.create", {
		payload: { driver: Schema.String },
		success: SandboxInfo,
		error: SandboxErrors,
	}),
	Rpc.make("sandbox.register", {
		payload: { driver: Schema.String, providerResourceId: Schema.String },
		success: SandboxInfo,
		error: SandboxErrors,
	}),
	Rpc.make("sandbox.stop", {
		payload: { sandboxId: SandboxInstance.ID },
		success: Schema.Void,
		error: SandboxErrors,
	}),
	/**
	 * Calls a method of a space daemon running in `spaceId`, such as `git.diff`. Never starts a daemon
	 * and never wakes a sandbox: `unavailable` when none runs there, `detached` when the space is not
	 * mounted.
	 */
	Rpc.make("daemon.call", {
		payload: {
			plugin: Schema.String,
			spaceId: Schema.String,
			method: Schema.String,
			input: optional(Schema.Unknown),
		},
		success: Schema.Unknown,
		error: DaemonCallError,
	}),
	/**
	 * Wakes a space's sandbox if needed, ensures its daemons are started, and opens a browse hold
	 * keeping the sandbox borrowable for interactive reads. Concurrent calls for one space share one
	 * wake attempt.
	 */
	Rpc.make("daemon.wake", {
		payload: { spaceId: Schema.String },
		success: Schema.Void,
		error: Schema.Union([DaemonCallError, SandboxErrors]),
	}),
	/** Wakes a space's remote sandbox and opens a renewable terminal hold (single-flight per space). */
	Rpc.make("terminal.wake", {
		payload: { spaceId: Schema.String },
		success: Schema.Void,
		error: Schema.Union([TerminalError, SandboxErrors]),
	}),
	/** Opens a new interactive PTY session inside `spaceId` (refused if sandbox lacks `capabilities.pty`). */
	Rpc.make("terminal.open", {
		payload: {
			spaceId: Schema.String,
			cwd: optional(Schema.String),
			cols: Schema.Int,
			rows: Schema.Int,
			shell: optional(Schema.String),
		},
		success: TerminalInfo,
		error: Schema.Union([TerminalError, SandboxErrors]),
	}),
	/** Lists live/exited terminal sessions on this host, optionally filtered to one space. */
	Rpc.make("terminal.list", {
		payload: { spaceId: optional(Schema.String) },
		success: Schema.Array(TerminalInfo),
	}),
	/** Attaches to a terminal's authoritative VT stream (snapshot or delta cursor + live coalesced output). */
	Rpc.make("terminal.attach", {
		payload: {
			terminalId: TerminalID,
			afterEpoch: optional(Schema.Int),
			afterSeq: optional(Schema.Int),
			viewerId: optional(Schema.String),
			cols: optional(Schema.Int),
			rows: optional(Schema.Int),
		},
		success: TerminalEvent,
		error: TerminalError,
		stream: true,
	}),
	/** Writes raw input bytes (keystrokes / paste) to a running terminal. */
	Rpc.make("terminal.write", {
		payload: {
			terminalId: TerminalID,
			data: Schema.Uint8ArrayFromBase64,
		},
		success: Schema.Void,
		error: TerminalError,
	}),
	/** Reads rendered plain-text output directly from the host VT buffer, optionally waiting for output to settle. */
	Rpc.make("terminal.read", {
		payload: {
			terminalId: TerminalID,
			tailLines: optional(Schema.Int),
			maxChars: optional(Schema.Int),
			waitMs: optional(Schema.Int),
			idleMs: optional(Schema.Int),
			afterSeq: optional(Schema.Int),
		},
		success: TerminalReadResult,
		error: TerminalError,
	}),
	/** Resizes a running terminal and sends SIGWINCH to the PTY. */
	Rpc.make("terminal.resize", {
		payload: {
			terminalId: TerminalID,
			cols: Schema.Int,
			rows: Schema.Int,
			viewerId: optional(Schema.String),
		},
		success: Schema.Void,
		error: TerminalError,
	}),
	/** Clears host scrollback/VT buffer, bumps `clearEpoch`, and notifies all attached clients. */
	Rpc.make("terminal.clear", {
		payload: { terminalId: TerminalID },
		success: Schema.Void,
		error: TerminalError,
	}),
	/** Restarts a terminal in place under the same `terminalId` and cwd. */
	Rpc.make("terminal.restart", {
		payload: {
			terminalId: TerminalID,
			cols: optional(Schema.Int),
			rows: optional(Schema.Int),
		},
		success: TerminalInfo,
		error: Schema.Union([TerminalError, SandboxErrors]),
	}),
	/** Explicitly kills a terminal PTY and tears down its slot. */
	Rpc.make("terminal.close", {
		payload: { terminalId: TerminalID },
		success: Schema.Struct({ closed: Schema.Boolean }),
	}),
	/** Browse the static connector catalog, filtered by page group (`provider`, `mcp`, `integration`), category, or search text. */
	Rpc.make("connectors.catalog", {
		payload: {
			kind: optional(ConnectorKind),
			category: optional(Schema.String),
			query: optional(Schema.String),
			refresh: optional(Schema.Boolean),
		},
		success: Schema.Struct({
			schemaVersion: Schema.Literal(1),
			generatedAt: Schema.String,
			categories: Schema.Array(ConnectorCategory),
			connectors: Schema.Array(ConnectorSpec),
		}),
	}),
	/** List workspace connections (plus read-only host env projections unless `includeEnv: false`). */
	Rpc.make("connections.list", {
		payload: {
			kind: optional(ConnectorKind),
			connectorId: optional(Schema.String),
			enabled: optional(Schema.Boolean),
			includeEnv: optional(Schema.Boolean),
		},
		success: Schema.Array(ConnectionSummary),
		error: ConnectorError,
	}),
	/** Inspect a single connection by workspace-unique `uid` or opaque `id`. */
	Rpc.make("connections.get", {
		payload: { ref: Schema.String },
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Create a new workspace connection from a catalog connector. */
	Rpc.make("connections.create", {
		payload: {
			connector: Schema.String,
			slug: optional(Schema.String),
			label: optional(Schema.String),
			authType: optional(StoredAuthType),
			ownership: optional(Ownership),
			enabled: optional(Schema.Boolean),
			isDefault: optional(Schema.Boolean),
			config: optional(ConnectionConfig),
		},
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Create a custom connector connection from a kind-scoped input, optionally storing its API key atomically. */
	Rpc.make("connections.createCustom", {
		payload: {
			custom: CustomConnectorInput,
			slug: optional(Schema.String),
			label: optional(Schema.String),
			apiKey: optional(Schema.String),
			ownership: optional(Ownership),
			enabled: optional(Schema.Boolean),
			isDefault: optional(Schema.Boolean),
			config: optional(ConnectionConfig),
		},
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Update non-secret connection metadata, default status, or enabled flag. */
	Rpc.make("connections.update", {
		payload: {
			ref: Schema.String,
			uid: optional(Schema.String),
			label: optional(Schema.NullOr(Schema.String)),
			ownership: optional(Ownership),
			enabled: optional(Schema.Boolean),
			isDefault: optional(Schema.Boolean),
			config: optional(ConnectionConfig),
		},
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Update a custom connector connection from a kind-scoped input; the host recompiles its spec and allowed hosts. */
	Rpc.make("connections.updateCustom", {
		payload: {
			ref: Schema.String,
			custom: CustomConnectorInput,
			label: optional(Schema.NullOr(Schema.String)),
		},
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Delete a connection and cascade-delete all stored credentials for it. */
	Rpc.make("connections.remove", {
		payload: { ref: Schema.String },
		success: Schema.Struct({ removed: Schema.Boolean }),
		error: ConnectorError,
	}),
	/** Store or rotate the secret API key for an `apikey` connection (write-only; never returned). */
	Rpc.make("connections.setApiKey", {
		payload: { ref: Schema.String, apiKey: Schema.String },
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Clear stored credentials for the current subject without deleting the connection config. */
	Rpc.make("connections.disconnect", {
		payload: { ref: Schema.String },
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Start an OAuth 2.1 + PKCE authorization flow; the client handles the loopback callback and browser. */
	Rpc.make("connections.oauth.start", {
		payload: {
			ref: Schema.String,
			redirectUrl: Schema.String,
			scopes: optional(Schema.Array(Schema.String)),
		},
		success: OAuthStartResult,
		error: ConnectorError,
	}),
	/** Finish an OAuth authorization-code flow by handing the one-time code (or pasted redirect URL) to the host. */
	Rpc.make("connections.oauth.finish", {
		payload: { state: Schema.String, code: Schema.String },
		success: ConnectionSummary,
		error: ConnectorError,
	}),
	/** Start a device-code OAuth flow (e.g. GitHub Copilot, headless OpenAI Codex). */
	Rpc.make("connections.oauth.deviceStart", {
		payload: {
			ref: Schema.String,
			enterpriseUrl: optional(Schema.String),
		},
		success: DeviceStartResult,
		error: ConnectorError,
	}),
	/** Perform one non-blocking poll step for a pending device-code login. */
	Rpc.make("connections.oauth.devicePoll", {
		payload: { state: Schema.String },
		success: DevicePollResult,
		error: ConnectorError,
	}),
	/**
	 * Every event the server publishes, live, after a `server.connected` frame. With `threadId`,
	 * only the events naming that thread; the frame still comes first.
	 */
	Rpc.make("event.subscribe", {
		payload: {
			threadId: optional(ThreadID),
			/**
			 * Only these event types. The last event of each type that a space daemon published is sent
			 * first, after `server.connected`: a client that was away catches up without a change.
			 */
			types: optional(Schema.Array(Schema.String)),
			// With `threadId` too, only events naming that thread pass: daemon events name none.
		},
		success: EventEnvelope,
		error: Schema.Union([SubscriptionOverflowError, EncodingError]),
		stream: true,
	}),
).middleware(Door);

export * from "./host/records.ts";
export { EventEnvelope };
export {
	DaemonCallError,
	EncodingError,
	ForkError,
	Forbidden,
	ModelCatalogError,
	ProjectCheckoutError,
	ProjectNotFoundError,
	PromptConflictError,
	RelinkError,
	SessionLinkedSpaceNotFoundError,
	SessionNotFoundError,
	SettingsConflictError,
	SettingsError,
	SubscriptionOverflowError,
	ThreadNotFoundError,
	UnknownServerError,
	WorktreeError,
};

export * as Host from "./host.ts";
