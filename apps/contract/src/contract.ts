import { optional } from "@codeworksh/schema/common";
import {
	ConnectionConfig,
	ConnectionSummary,
	ConnectorCategory,
	ConnectorError,
	ConnectorKind,
	ConnectorSpec,
	CustomConnectorInput,
	CustomProviderInput,
	CustomProviderProtocol,
	DevicePollResult,
	DeviceStartResult,
	HeaderInjection,
	Ownership,
	ProviderModelSpec,
	StoredAuthType,
} from "@codeworksh/schema/connector";
import { Machine } from "@codeworksh/schema/machine";
import { McpEdit, McpView } from "@codeworksh/schema/mcp";
import {
	TerminalError,
	TerminalEvent,
	TerminalID,
	TerminalInfo,
	TerminalReadResult,
} from "@codeworksh/schema/terminal";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
	CodeworkUnavailable,
	LineRequest,
	LineThread,
	SyncError,
	SyncThread,
	ThreadLine,
} from "@codeworksh/widget/backend";
import {
	BranchEntry,
	BranchesInfo,
	Clone,
	ClonePhase,
	CloneStage,
	Folder,
	ModelList,
	Repository,
	RunError,
	RunOutcome,
	RunState,
	SpaceInfo,
	UsageItem,
	WorktreeBaseRef,
	WorktreeCreated,
	WorktreeCreateSpec,
	WorktreeDefaultMode,
	WorktreeEntry,
} from "@codeworksh/widget/codework";
import { Event, EventTimeout, Publish, Request, Synced } from "@codeworksh/widget/event";

export { CodeworkUnavailable, LineRequest, LineThread, SyncError, SyncThread, ThreadLine };
export { TerminalError, TerminalEvent, TerminalID, TerminalInfo, TerminalReadResult };

export const TerminalCapability = Schema.Struct({
	supported: Schema.Boolean,
	reason: optional(Schema.String),
	sandboxDriver: optional(Schema.String),
	sandboxStatus: optional(Schema.String),
});
export type TerminalCapability = typeof TerminalCapability.Type;

export class DesktopConnectorError extends Schema.TaggedError<DesktopConnectorError>()("Server.ConnectorError", {
	message: Schema.String,
	code: optional(Schema.String),
}) {}

export const MigrationStatus = Schema.Struct({
	status: Schema.Literals(["idle", "running", "failed"]),
	completed: Schema.Int,
	total: Schema.Int,
	failed: Schema.Int,
	label: optional(Schema.String),
	error: optional(Schema.String),
});
export type MigrationStatus = typeof MigrationStatus.Type;

export const ConnectorCatalogResponse = Schema.Struct({
	schemaVersion: Schema.Literal(1),
	generatedAt: Schema.String,
	categories: Schema.Array(ConnectorCategory),
	connectors: Schema.Array(ConnectorSpec),
});
export type ConnectorCatalogResponse = typeof ConnectorCatalogResponse.Type;

export const OAuthRunEvent = Schema.Union([
	Schema.Struct({
		_tag: Schema.Literal("Authorize"),
		state: Schema.String,
		authorizeUrl: Schema.String,
		redirectUrl: Schema.String,
		expiresAt: Schema.Finite,
	}),
	Schema.Struct({
		_tag: Schema.Literal("Connected"),
		connection: ConnectionSummary,
	}),
]);
export type OAuthRunEvent = typeof OAuthRunEvent.Type;

export {
	ConnectionConfig,
	ConnectionSummary,
	ConnectorCategory,
	ConnectorError,
	ConnectorKind,
	ConnectorSpec,
	CustomConnectorInput,
	CustomProviderInput,
	CustomProviderProtocol,
	DevicePollResult,
	DeviceStartResult,
	HeaderInjection,
	Ownership,
	ProviderModelSpec,
	StoredAuthType,
};

/**
 * Where a thread's work is, as Linear's workflow states. `enqueued` and `working` follow its runs: a
 * run starting sets `working`, which stays when it ends; prompts parked before a run set `enqueued`.
 * The user sets the rest.
 */
export const ThreadStatus = Schema.Literals(["enqueued", "working", "review", "settled", "cancelled"]);
export type ThreadStatus = typeof ThreadStatus.Type;

/** The statuses a user sets; the others follow the thread's runs. */
export const ManualStatus = Schema.Literals(["review", "settled", "cancelled"]);
export type ManualStatus = typeof ManualStatus.Type;

/** Linear's scale: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export const Priority = Schema.Literals([0, 1, 2, 3, 4]);
export type Priority = typeof Priority.Type;

/** A session as the sidebar lists it: its space's kind, its color and its main thread. */
export const SidebarSession = Schema.Struct({
	id: Schema.String,
	/** Its main thread. */
	threadId: Schema.String,
	spaceKind: SpaceInfo.fields.kind,
	/** Its main thread's color, else its own, as All Threads shows it; hex, null is the default. */
	color: Schema.NullOr(Schema.String),
	/** The main thread's title, or what an untitled one is called. */
	title: Schema.String,
	model: Schema.optionalKey(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	runState: RunState,
	runOutcome: optional(RunOutcome),
	runError: optional(RunError),
	status: ThreadStatus,
	priority: Priority,
	/** When it started: its main thread's creation; epoch milliseconds. */
	created: Schema.Finite,
	/** The session's last activity: the newest change to any of its threads, forks included; epoch milliseconds. */
	updated: Schema.Finite,
	/** The host folder it is anchored to, else its directory. */
	path: Schema.String,
});
export type SidebarSession = typeof SidebarSession.Type;

/** An active project with its sessions, newest first, and the machine it is on. */
export const SidebarProject = Schema.Struct({
	machine: Schema.Struct({ id: Schema.String, name: Schema.String }),
	id: Schema.String,
	name: Schema.String,
	/** Its newest primary-space session's folder, else its primary space's location: where a new thread starts. */
	path: Schema.String,
	/** Whether `path` is a folder on its machine; a project only in sandboxes has none to start a session in. */
	onHost: Schema.Boolean,
	/** When it was first seen; epoch milliseconds. */
	created: Schema.Finite,
	sessions: Schema.Array(SidebarSession),
});
export type SidebarProject = typeof SidebarProject.Type;

/** One of a project's directories: its main checkout, a worktree, a copy or a plain folder. */
export const ProjectSpace = Schema.Struct({
	id: Schema.String,
	location: Schema.String,
	kind: SpaceInfo.fields.kind,
	/** The sandbox it is in; null for the host. */
	env: Schema.NullOr(Schema.String),
	status: SpaceInfo.fields.status,
});
export type ProjectSpace = typeof ProjectSpace.Type;

/** One skill as a space's sessions see it: its frontmatter `name` and `description`. */
export const SpaceSkill = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	/** Its frontmatter keeps it out of the prompt. */
	hidden: Schema.Boolean,
});
export type SpaceSkill = typeof SpaceSkill.Type;

/**
 * A space's skills. A host space is read each time; a sandbox only while it runs, else its last read
 * is kept. `skills` is null when it was never read; `syncedAt` is when it was, in epoch milliseconds.
 */
export const SpaceSkills = Schema.Struct({
	space: ProjectSpace,
	/** The sandbox it is in, as last observed; null for the host. */
	sandbox: Schema.NullOr(
		Schema.Struct({
			driver: Schema.String,
			providerResourceId: Schema.NullOr(Schema.String),
			status: Schema.String,
		}),
	),
	skills: Schema.NullOr(Schema.Array(SpaceSkill)),
	syncedAt: Schema.NullOr(Schema.Finite),
});
export type SpaceSkills = typeof SpaceSkills.Type;

const ChangeStatus = Schema.Literals(["added", "deleted", "modified"]);

/** A changed file in a space's working tree. A wholly untracked folder is one `dir/` entry with no counts. */
export const ChangedFile = Schema.Struct({
	file: Schema.String,
	status: ChangeStatus,
	additions: Schema.Int,
	deletions: Schema.Int,
});
export type ChangedFile = typeof ChangedFile.Type;

/**
 * A space's working-tree changes against `HEAD`, as its git daemon last read them: after each run in
 * the space, so a stopped sandbox shows its last read. `observedAt` is when, in epoch milliseconds.
 */
export const SpaceChanges = Schema.Struct({
	observedAt: Schema.Finite,
	available: Schema.Boolean,
	/** Absent before the first commit. */
	head: Schema.optionalKey(Schema.String),
	/** Absent on a detached HEAD. */
	branch: Schema.optionalKey(Schema.String),
	/** Space directory relative to the git work-tree root (trailing slash when non-empty; "" at root). */
	prefix: Schema.optionalKey(Schema.String),
	files: Schema.Array(ChangedFile),
	reason: Schema.optionalKey(Schema.Literals(["not-a-repository", "git-missing", "failed"])),
	message: Schema.optionalKey(Schema.String),
});
export type SpaceChanges = typeof SpaceChanges.Type;

/** One file's patch: a `diff --git` chunk with 3 lines of context. */
export const FileDiff = Schema.Struct({
	file: Schema.String,
	/** Empty when the file was left out (past the caps): read it alone with `files`. */
	patch: Schema.String,
	status: ChangeStatus,
	additions: Schema.Int,
	deletions: Schema.Int,
});
export type FileDiff = typeof FileDiff.Type;

export const SpaceDiff = Schema.Struct({
	files: Schema.Array(FileDiff),
	/** Files were left out: past the daemon's caps (10 MB of patches, 1 MB cached; a 5 MB untracked file), or past 200 untracked files. */
	truncated: Schema.optionalKey(Schema.Literal(true)),
	/** The space is not mounted: these are the patches read after its last run, as old as its changes. */
	cached: Schema.optionalKey(Schema.Literal(true)),
});
export type SpaceDiff = typeof SpaceDiff.Type;

/** A thread working in a space: its session's, or one placed there. */
export const SpaceThread = Schema.Struct({
	id: Schema.String,
	sessionId: Schema.String,
	/** Its session's main thread, whose address is the session's. */
	main: Schema.Boolean,
	/** Its own, else its nearest titled ancestor's; absent while none has one. */
	title: Schema.optionalKey(Schema.String),
	/** Its session's name: the main thread's title, else the session's slug. */
	sessionName: Schema.String,
	runState: RunState,
	/** Epoch milliseconds. */
	updatedAt: Schema.Finite,
});
export type SpaceThread = typeof SpaceThread.Type;

/** Where a space's changes are, and whose they can be: every thread there shares its working tree. */
export const ChangesSpace = Schema.Struct({
	location: Schema.String,
	kind: SpaceInfo.fields.kind,
	/** Its sandbox, as the machine's store has it: null for the host, empty when the machine did not answer. */
	env: Schema.NullOr(
		Schema.Struct({ driver: Schema.optionalKey(Schema.String), status: Schema.optionalKey(Schema.String) }),
	),
	/** Newest activity first; subagents left out. */
	threads: Schema.Array(SpaceThread),
});
export type ChangesSpace = typeof ChangesSpace.Type;

/**
 * The patches could not be read: no git daemon runs in the space yet (`unavailable`, until a run
 * mounts it), it is not mounted and nothing was kept (`detached`), or git failed.
 */
export class ChangesError extends Schema.TaggedError<ChangesError>()("Server.ChangesError", {
	reason: Schema.Literals(["unavailable", "detached", "failed"]),
	message: Schema.String,
}) {}

export const FileEntryKind = Schema.Literals(["file", "directory", "symlink", "other"]);
export type FileEntryKind = typeof FileEntryKind.Type;

export const FilesErrorCode = Schema.Literals([
	"not_found",
	"not_a_directory",
	"is_directory",
	"not_a_file",
	"permission_denied",
	"invalid_path",
]);
export type FilesErrorCode = typeof FilesErrorCode.Type;

export const FilesListEntry = Schema.Struct({
	name: Schema.String,
	kind: FileEntryKind,
	ignored: Schema.optionalKey(Schema.Literal(true)),
});
export type FilesListEntry = typeof FilesListEntry.Type;

export const FilesListOutput = Schema.Struct({
	path: Schema.String,
	entries: Schema.Array(FilesListEntry),
	truncated: Schema.Boolean,
});
export type FilesListOutput = typeof FilesListOutput.Type;

export const FilesReadOutput = Schema.Struct({
	path: Schema.String,
	encoding: Schema.Literals(["utf8", "base64"]),
	content: Schema.String,
	size: Schema.optionalKey(Schema.Int),
	mtime: Schema.optionalKey(Schema.Int),
	mime: Schema.String,
	binary: Schema.Boolean,
	truncated: Schema.Boolean,
});
export type FilesReadOutput = typeof FilesReadOutput.Type;

export const FilesStatOutput = Schema.Struct({
	path: Schema.String,
	kind: FileEntryKind,
	size: Schema.optionalKey(Schema.Int),
	mtime: Schema.optionalKey(Schema.Int),
	mime: Schema.optionalKey(Schema.String),
});
export type FilesStatOutput = typeof FilesStatOutput.Type;

export const FilesFindMatch = Schema.Struct({
	path: Schema.String,
	kind: Schema.Literals(["file", "directory"]),
});
export type FilesFindMatch = typeof FilesFindMatch.Type;

export const FilesFindOutput = Schema.Struct({
	matches: Schema.Array(FilesFindMatch),
	partial: Schema.Boolean,
});
export type FilesFindOutput = typeof FilesFindOutput.Type;

export class FilesError extends Schema.TaggedError<FilesError>()("Server.FilesError", {
	reason: Schema.Literals(["unavailable", "detached", "failed"]),
	code: Schema.optionalKey(FilesErrorCode),
	message: Schema.String,
}) {}

/** A host folder operation that failed: unreadable, not a directory, taken, or git/gh refused; `reason` as the host's. */
export class HostError extends Schema.TaggedError<HostError>()("Server.HostError", {
	message: Schema.String,
	reason: Schema.optionalKey(Schema.Literals(["missing", "file"])),
}) {}

/** A project operation that failed, such as renaming one the server no longer has. */
export class ProjectError extends Schema.TaggedError<ProjectError>()("Server.ProjectError", {
	message: Schema.String,
}) {}

export {
	BranchEntry,
	BranchesInfo,
	Clone,
	ClonePhase,
	CloneStage,
	Folder,
	Repository,
	WorktreeBaseRef,
	WorktreeCreated,
	WorktreeCreateSpec,
	WorktreeDefaultMode,
	WorktreeEntry,
};

/** A git branch or worktree operation refused or failed on the host. */
export class WorktreeError extends Schema.TaggedError<WorktreeError>()("Server.WorktreeError", {
	operation: Schema.String,
	message: Schema.String,
	directory: optional(Schema.String),
	forceRequired: optional(Schema.Boolean),
	inUse: optional(Schema.Boolean),
}) {}

/** The models could not be listed: a settings file or the model catalog, at `path`, is broken. */
export class ModelsError extends Schema.TaggedError<ModelsError>()("Server.ModelsError", {
	source: Schema.Literals(["settings", "catalog"]),
	path: Schema.String,
	message: Schema.String,
}) {}

/** A settings file the runtime would reject, at `path`; nothing was written. */
export class SettingsError extends Schema.TaggedError<SettingsError>()("Server.SettingsError", {
	path: Schema.String,
	message: Schema.String,
}) {}

/** An MCP layer change the server refused, saying why: a server a file locks, an unknown account. */
export class McpRefused extends Schema.TaggedError<McpRefused>()("Server.McpRefused", {
	message: Schema.String,
}) {}

export { McpEdit, McpView };

/** A settings file changed since it was read; nothing was written. */
export class SettingsConflict extends Schema.TaggedError<SettingsConflict>()("Server.SettingsConflict", {
	path: Schema.String,
}) {}

/** `settings.jsonc` or `mcp.json`: the project's with `projectId`, else the user's. */
export const SettingsFileRef = {
	/** The machine whose files these are, by its row id; the default machine when omitted. */
	machineId: Schema.optionalKey(Schema.String),
	projectId: Schema.optionalKey(Schema.String),
	file: Schema.Literals(["settings", "mcp"]),
};

/** A settings file as written. `version` is what a write is held to; `error` is what the runtime would reject. */
export const SettingsFile = Schema.Struct({
	path: Schema.String,
	source: Schema.String,
	exists: Schema.Boolean,
	version: Schema.String,
	/** The file's JSONC as a value; absent when it does not parse. */
	value: optional(Schema.Unknown),
	error: optional(Schema.String),
	/** For `settings.jsonc`: what applies where this file sets nothing. */
	inherited: optional(
		Schema.Struct({
			retry: Schema.Struct({ maxRetries: Schema.Int, baseDelayMs: Schema.Int, maxDelayMs: Schema.Int }),
			worktree: optional(
				Schema.Struct({
					directory: Schema.String,
					branchPrefix: Schema.String,
					baseRef: WorktreeBaseRef,
					defaultMode: WorktreeDefaultMode,
				}),
			),
		}),
	),
	/** For `mcp.json`: the servers as sessions use them, user and project merged. */
	servers: optional(
		Schema.Array(
			Schema.Struct({ name: Schema.String, from: Schema.Literals(["user", "project"]), enabled: Schema.Boolean }),
		),
	),
});
export type SettingsFile = typeof SettingsFile.Type;

/** Every settings call's: only a write can conflict, but one set keeps the app server's mapping single. */
const SettingsErrors = [CodeworkUnavailable, HostError, ProjectError, SettingsError, SettingsConflict] as const;

export const DockPane = Schema.Struct({
	tabs: Schema.Array(Schema.String),
	active: optional(Schema.String),
	ratio: Schema.Finite,
});
export type DockPane = typeof DockPane.Type;

export const PaneDock = Schema.Struct({
	opened: Schema.Boolean,
	size: Schema.Finite,
	panes: Schema.NonEmptyArray(DockPane),
	focused: Schema.Int,
});
export type PaneDock = typeof PaneDock.Type;

export const PaneNode = Schema.Struct({
	_tag: Schema.Literal("pane"),
	id: Schema.String,
	kind: Schema.String,
	address: Schema.String,
	title: optional(Schema.String),
	params: optional(Schema.Record(Schema.String, Schema.Json)),
	maximized: optional(Schema.Literals(["rp", "bp"])),
	rp: PaneDock,
	bp: PaneDock,
});
export type PaneNode = typeof PaneNode.Type;

export interface SplitNode {
	readonly _tag: "split";
	readonly direction: "horizontal" | "vertical";
	readonly ratios: ReadonlyArray<number>;
	readonly children: ReadonlyArray<LayoutNode>;
}

export type LayoutNode = PaneNode | SplitNode;

export const LayoutNode: Schema.Codec<LayoutNode> = Schema.Union([
	PaneNode,
	Schema.Struct({
		_tag: Schema.Literal("split"),
		direction: Schema.Literals(["horizontal", "vertical"]),
		ratios: Schema.Array(Schema.Finite),
		children: Schema.Array(Schema.suspend((): Schema.Codec<LayoutNode> => LayoutNode)),
	}),
]);

export const TabZoom = Schema.Struct({
	paneId: Schema.String,
	target: Schema.Literals(["pane", "rp", "bp"]),
});
export type TabZoom = typeof TabZoom.Type;

export const Tab = Schema.Struct({
	id: Schema.String,
	pos: Schema.Int,
	pinned: Schema.Boolean,
	label: optional(Schema.String),
	layout: LayoutNode,
	focused: Schema.String,
	zoomed: optional(TabZoom),
});
export type Tab = typeof Tab.Type;

export const TabBatch = Schema.Struct({
	upserts: Schema.Array(Tab),
	deletes: Schema.Array(Schema.String),
	order: optional(Schema.Array(Schema.String)),
});
export type TabBatch = typeof TabBatch.Type;

export class TabError extends Schema.TaggedError<TabError>()("Server.TabError", {
	message: Schema.String,
}) {}

export const DockDefault = Schema.Struct({
	context: Schema.String,
	rp: PaneDock,
	bp: PaneDock,
});
export type DockDefault = typeof DockDefault.Type;

export const ColorScheme = Schema.Literals(["system", "dark", "light"]);
export type ColorScheme = typeof ColorScheme.Type;

export const SkinId = Schema.Literals([
	"monochrome",
	"oled",
	"grove",
	"ocean",
	"ember",
	"iris",
	"evernight",
	"catppuccin",
	"tokyonight",
]);
export type SkinId = typeof SkinId.Type;

export const Prefs = Schema.Struct({
	activeTabId: optional(Schema.String),
	lpWidth: Schema.Finite,
	lpOpened: Schema.Boolean,
	theme: ColorScheme,
	skin: optional(SkinId),
	framing: Schema.Literals(["hybrid", "inset", "flush"]),
	tabStyle: Schema.Literals(["capsule", "connected", "underline"]),
	trayGap: Schema.Finite,
	sheetRadius: Schema.Finite,
	titlebarHeight: Schema.Finite,
	extrasHeaderHeight: Schema.Finite,
	inactiveDim: Schema.Finite,
	focusStrength: Schema.Finite,
	shortcuts: Schema.Record(Schema.String, Schema.String),
	dockOverrides: Schema.Record(Schema.String, Schema.Literals(["right", "bottom"])),
	/** Opt-in local loopback UI-as-MCP server (disabled by default). */
	uiMcpEnabled: optional(Schema.Boolean),
});
export type Prefs = typeof Prefs.Type;

/**
 * How this computer accesses a remote machine: full control as a paired device or as the signed-in
 * account that owns it, or read-only through a shared workspace.
 */
export const AccessMode = Schema.Literals(["paired", "owner", "member"]);
export type AccessMode = typeof AccessMode.Type;

export const UiMcpBridgeState = Schema.Literals(["connected", "connecting", "offline", "off", "not_allowed"]);
export type UiMcpBridgeState = typeof UiMcpBridgeState.Type;

export const UiMcpMachineStatus = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	kind: Schema.Literals(["local", "remote"]),
	accessMode: optional(AccessMode),
	enabled: Schema.Boolean,
	eligible: Schema.Boolean,
	online: Schema.Boolean,
	state: UiMcpBridgeState,
	error: optional(Schema.String),
});
export type UiMcpMachineStatus = typeof UiMcpMachineStatus.Type;

export const UiMcpStatus = Schema.Struct({
	enabled: Schema.Boolean,
	httpEnabled: Schema.Boolean,
	running: Schema.Boolean,
	url: Schema.NullOr(Schema.String),
	token: Schema.NullOr(Schema.String),
	clientConnected: Schema.Boolean,
	machines: Schema.Array(UiMcpMachineStatus),
});
export type UiMcpStatus = typeof UiMcpStatus.Type;

export const UiMcpSessionToken = Schema.Struct({
	url: Schema.String,
	token: Schema.String,
	sessionId: Schema.String,
	threadId: optional(Schema.String),
});
export type UiMcpSessionToken = typeof UiMcpSessionToken.Type;

export const uiMcpTopics = {
	bridge: "ui-mcp/bridge",
	reply: "ui-mcp/reply",
	handoff: "ui-mcp/handoff",
} as const;

export const DEFAULT_PREFS: Prefs = {
	lpWidth: 236,
	lpOpened: true,
	theme: "system",
	skin: "monochrome",
	framing: "hybrid",
	tabStyle: "capsule",
	trayGap: 6,
	sheetRadius: 10,
	titlebarHeight: 40,
	extrasHeaderHeight: 30,
	inactiveDim: 14,
	focusStrength: 100,
	shortcuts: {},
	dockOverrides: {},
};

/**
 * The `codework` executable the app uses, and its `--version`, or why that failed. `custom` when it
 * is the path chosen in Settings rather than the one found.
 */
export const CliInstall = Schema.Union([
	Schema.Struct({ path: Schema.String, custom: Schema.Boolean, version: Schema.String }),
	Schema.Struct({ path: Schema.String, custom: Schema.Boolean, failure: Schema.String }),
]);
export type CliInstall = typeof CliInstall.Type;

/**
 * The CodeWork server registered in the home. `Incompatible` answers but its replies do not decode
 * here: another build, even one with the same version.
 */
export const CliServer = Schema.Union([
	Schema.TaggedStruct("Running", { url: Schema.String, pid: Schema.Int, version: Schema.String }),
	Schema.TaggedStruct("Incompatible", { url: Schema.String, pid: Schema.Int, version: Schema.String }),
	Schema.TaggedStruct("Stopped", {}),
	Schema.TaggedStruct("Unreachable", { url: Schema.String, pid: Schema.Int }),
]);
export type CliServer = typeof CliServer.Type;

/**
 * A variable the server is started with. A sensitive one's value never leaves the app server, so
 * it comes without `value`; sent back without one, the saved value stays.
 */
export const CliEnvVar = Schema.Struct({
	name: Schema.String,
	sensitive: Schema.Boolean,
	value: Schema.optionalKey(Schema.String),
});
export type CliEnvVar = typeof CliEnvVar.Type;

/** A server on this computer (local), or one hosted elsewhere that the app reaches at its URL (remote). */
export const ServerKind = Schema.Literals(["local", "remote"]);

/** The server the app always has, which cannot be removed. */
export const LOCAL_SERVER = "local";

/** How a local server is named: the user's `override`, else the `host` name its server reports. */
/** How long the last health check's call to its server took, in ms; none while not connected or not answering. */
const RoundTrip = { rtt: Schema.NullOr(Schema.Finite) };

const ServerNaming = {
	/** As shown. */
	name: Schema.String,
	/** As its server last reported it; none from a server that reports no name or was never reached. */
	host: Schema.NullOr(Schema.String),
	/** As typed in Settings; none when the user named it nothing. */
	override: Schema.NullOr(Schema.String),
};

export const CliChannel = Schema.Literals(["latest", "dev"]);
export type CliChannel = typeof CliChannel.Type;

/** A local server and how it is set up, with its executable and process as found when listed. */
export const LocalServerStatus = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literal("local"),
	...ServerNaming,
	...RoundTrip,
	/** The one the app connects to. */
	isDefault: Schema.Boolean,
	/**
	 * The CodeWork home whose `service.json` names the server; `custom` when chosen in Settings, and
	 * `fallback` the one used otherwise (only the built-in server has one).
	 */
	home: Schema.Struct({ path: Schema.String, custom: Schema.Boolean, fallback: Schema.NullOr(Schema.String) }),
	/** The machine's own id from `<home>/machine.json` or its last connection; none before its first run. */
	machineId: Schema.NullOr(Schema.String),
	/** None when no `codework` was found. */
	cli: Schema.NullOr(CliInstall),
	/** Release channel used when installing and checking updates for the CLI. */
	cliChannel: CliChannel,
	/** Newest published CLI version for the selected channel when known, null otherwise. */
	latestCliVersion: Schema.NullOr(Schema.String),
	server: CliServer,
	/** Extra arguments for `codework service start` and `restart`, as typed. */
	args: Schema.String,
	env: Schema.Array(CliEnvVar),
});
export type LocalServerStatus = typeof LocalServerStatus.Type;

/**
 * What keeps a paired machine from connecting: `machine`, its address answers with another key;
 * `clock`, its clock is past the proof window from this computer's; `insecure`, the server refused
 * an unencrypted HTTP/WebSocket connection.
 */
export const Mismatch = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("machine"),
		/** The fingerprint of the key the address answers with, `SHA256:<thumbprint>`; none when it presents none. */
		fingerprint: Schema.NullOr(Schema.String),
	}),
	Schema.Struct({
		kind: Schema.Literal("clock"),
		/** The machine's clock minus this computer's, in milliseconds; positive when the machine is ahead. */
		skew: Schema.Number,
	}),
	Schema.Struct({
		kind: Schema.Literal("insecure"),
		/** Why the server refused plain HTTP/WebSocket. */
		reason: Schema.Literals(["tls_required", "public_peer"]),
	}),
]);
export type Mismatch = typeof Mismatch.Type;

/**
 * A remote machine: a paired machine reached with a pairing code (full control, via direct URL and/or
 * Iroh), a machine the signed-in account owns (full control over Iroh), or a shared workspace member
 * machine reached read-only over Iroh.
 */
export const RemoteServerStatus = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literal("remote"),
	...RoundTrip,
	/** As shown: its label, else its hostname, else where it is. */
	name: Schema.String,
	/** The computer's own name; none before the machine was ever reached. */
	host: Schema.NullOr(Schema.String),
	/** The friendly name stored on the machine; none when it has none. */
	label: Schema.NullOr(Schema.String),
	isDefault: Schema.Boolean,
	/** Direct WebSocket URL; null when reached over Iroh only. */
	url: Schema.NullOr(Schema.String),
	/** The machine's Iroh endpoint id (64-char lowercase hex); derived from its key when paired. */
	irohEndpointId: Schema.NullOr(Schema.String),
	/** The machine's home iroh-relay URL, when known. */
	irohRelayUrl: Schema.NullOr(Schema.String),
	/** `paired` or `owner` for full access, `member` for read-only workspace access over Iroh. */
	accessMode: AccessMode,
	/** The workspace id an `owner` or `member` row connects as; null for `paired` rows. */
	scope: Schema.NullOr(Schema.String),
	/** Whether this app's key is paired on it; false once the server refuses it (revoked or lapsed): pair again. */
	paired: Schema.Boolean,
	/** The fingerprint of the key it paired with, `SHA256:<thumbprint>`; none on a row from before keys. */
	fingerprint: Schema.NullOr(Schema.String),
	/** What last kept it from connecting while paired; pairing again takes the key a `machine` mismatch answers with. */
	mismatch: Schema.NullOr(Mismatch),
	/** Whether it is answering now. */
	online: Schema.Boolean,
	/** When it last answered, in epoch milliseconds; none before it ever did. */
	seenAt: Schema.NullOr(Schema.Number),
	/** The build it last reported; none before it was ever reached. */
	version: Schema.NullOr(Schema.String),
	/** The machine's own id, as it last reported it; none before it was reached or before its first run. */
	machineId: Schema.NullOr(Schema.String),
	/** The Relay registration it last reported, or null when unregistered. */
	relay: Schema.NullOr(Machine.RelayStatus),
});
export type RemoteServerStatus = typeof RemoteServerStatus.Type;

export const ServerStatus = Schema.Union([LocalServerStatus, RemoteServerStatus]);
export type ServerStatus = typeof ServerStatus.Type;

/** How often every server is checked again in the background. */
export const ServerHealth = Schema.Struct({
	/** Seconds between checks; 0 turns them off. */
	interval: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ServerHealth = typeof ServerHealth.Type;

export const DEFAULT_SERVER_HEALTH: ServerHealth = { interval: 300 };

export const CliAction = Schema.Literals(["start", "restart", "stop"]);
export type CliAction = typeof CliAction.Type;

/**
 * A paired machine: a direct WebSocket URL and/or an Iroh endpoint id, plus a pairing code from
 * `codework machine pair` on that machine; it is named by its own label.
 */
export const ServerAdd = Schema.Struct({
	kind: Schema.Literal("remote"),
	url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	irohEndpointId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	irohRelayUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
	code: Schema.String,
});
export type ServerAdd = typeof ServerAdd.Type;

/**
 * Changes to a server; an absent field is left as it is. A `null` path goes back to the one found;
 * a blank `name` removes the override; `env` replaces every variable. `url`, `irohEndpointId`,
 * `irohRelayUrl` and `code` are for a remote server only, the rest for a local one; a `code` pairs
 * again, at the new `url` or endpoint id when given.
 */
export const ServerUpdate = Schema.Struct({
	id: Schema.String,
	name: Schema.optionalKey(Schema.String),
	executable: Schema.optionalKey(Schema.NullOr(Schema.String)),
	home: Schema.optionalKey(Schema.NullOr(Schema.String)),
	args: Schema.optionalKey(Schema.String),
	env: Schema.optionalKey(Schema.Array(CliEnvVar)),
	url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	irohEndpointId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	irohRelayUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
	code: Schema.optionalKey(Schema.String),
});
export type ServerUpdate = typeof ServerUpdate.Type;

/**
 * One machine Relay lists for the signed-in account: `owner` from its own inventory, with its personal
 * workspace as `workspaceId`, or `member` from a shared workspace it belongs to.
 */
export const RelayMachineEntry = Schema.Struct({
	access: Schema.Literals(["owner", "member"]),
	workspaceId: Schema.String,
	machineId: Schema.String,
	name: Schema.String,
	endpointId: Schema.String,
	irohRelayUrl: Schema.NullOr(Schema.String),
});
export type RelayMachineEntry = typeof RelayMachineEntry.Type;

/** Proof binding this desktop's Iroh device key to the signed-in account, plus paired endpoints to vouch for. */
export const EndpointProof = Schema.Struct({
	endpointId: Schema.String,
	jws: Schema.String,
	vouches: Schema.Array(Schema.String),
});
export type EndpointProof = typeof EndpointProof.Type;

export const ServerId = Schema.Struct({ id: Schema.String });

export class ServersError extends Schema.TaggedError<ServersError>()("Server.ServersError", {
	message: Schema.String,
}) {}

/** A remote server refused the pairing code: wrong, used or expired. */
export class PairingRefused extends Schema.TaggedError<PairingRefused>()("Server.PairingRefused", {
	message: Schema.String,
}) {}

/** The app bus topics the sync publishes on. */
export const syncTopics = {
	/** `SyncChanged` after each applied batch; stored. */
	changed: "sync/changed",
	/** `SyncStatus` whenever a thread's status moves; stored, in the transaction that moved it. */
	status: "sync/status",
	/** A thread's live text and thinking deltas (`LiveDelta`) that continue its draft; never stored. */
	delta: (threadId: string) => `sync/delta/${threadId}`,
	/** `SyncTracking` whenever the user edits a desktop column other than status; stored, in the transaction that wrote it. */
	tracking: "sync/tracking",
	/** `SyncState` whenever a space daemon's mirrored state changed (git status, skills); stored. */
	state: "sync/state",
	/** `SyncUsage` after each applied usage batch that carried rows; stored. */
	usage: "sync/usage",
};

/**
 * The rows one applied batch wrote, by table, for one machine. Projects and spaces are keyed by
 * `machineId` and id, the rest by id. `threadId` names the thread whose detail the batch was;
 * `items` counts the rows it carried; `full` marks the first batch of a full sync.
 */
export const SyncChanged = Schema.Struct({
	machineId: Schema.String,
	threadId: Schema.optionalKey(Schema.String),
	full: Schema.Boolean,
	items: Schema.Int,
	project: Schema.Array(Schema.String),
	space: Schema.Array(Schema.String),
	session: Schema.Array(Schema.String),
	thread: Schema.Array(Schema.String),
	entry: Schema.Array(Schema.String),
	inbox: Schema.Array(Schema.String),
	/** Sessions soft-deleted, with their threads. */
	removed: Schema.Array(Schema.String),
});
export type SyncChanged = typeof SyncChanged.Type;

/** A space daemon's last event of `type` for a space was mirrored anew. */
export const SyncState = Schema.Struct({
	machineId: Schema.String,
	spaceId: Schema.String,
	type: Schema.String,
});
export type SyncState = typeof SyncState.Type;

/** A machine's usage rows from one of its stores were mirrored anew; `items` counts them. */
export const SyncUsage = Schema.Struct({
	machineId: Schema.String,
	storeId: Schema.String,
	items: Schema.Int,
});
export type SyncUsage = typeof SyncUsage.Type;

/** A thread's status moved; `at` is the app server's clock. */
export const SyncStatus = Schema.Struct({
	threadId: Schema.String,
	status: ThreadStatus,
	previous: ThreadStatus,
	at: Schema.Number,
});
export type SyncStatus = typeof SyncStatus.Type;

/** A custom group of threads, in its own `ordering`. */
export const Grouping = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	/** Hex, `#rrggbb`. */
	color: Schema.NullOr(Schema.String),
	ordering: Schema.Number,
});
export type Grouping = typeof Grouping.Type;

/** Where a moved thread or group goes in its list: first, last, or between two neighbours. */
export const Position = Schema.Union([
	Schema.Literals(["first", "last"]),
	Schema.Struct({ after: Schema.String, before: Schema.String }),
]);
export type Position = typeof Position.Type;

/**
 * A user edit of a desktop column: a thread's (only the field that changed; a `null` group is
 * ungrouped, a `null` color falls back to the session's), a session's color, a group created or
 * changed (the whole row), or a group deleted with the threads it left ungrouped.
 */
export const SyncTracking = Schema.Union([
	Schema.TaggedStruct("Thread", {
		threadId: Schema.String,
		priority: Schema.optionalKey(Priority),
		groupingId: Schema.optionalKey(Schema.NullOr(Schema.String)),
		ordering: Schema.optionalKey(Schema.Number),
		color: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	Schema.TaggedStruct("Session", { sessionId: Schema.String, color: Schema.NullOr(Schema.String) }),
	Schema.TaggedStruct("Group", Grouping.fields),
	Schema.TaggedStruct("GroupDeleted", { groupingId: Schema.String, threads: Schema.Array(Schema.String) }),
]);
export type SyncTracking = typeof SyncTracking.Type;

/** What All Threads splits the threads by. */
export const ThreadsBy = Schema.Literals(["status", "priority", "grouping"]);
export type ThreadsBy = typeof ThreadsBy.Type;

/** A thread as All Threads lists it, with its machine and desktop columns. */
export const ListedThread = Schema.Struct({
	id: Schema.String,
	sessionId: Schema.String,
	originKind: Schema.Literals(["main", "fork"]),
	/** The thread a fork was cut from (a fork's, for a fork of a fork); null for a main thread. */
	originThreadId: Schema.NullOr(Schema.String),
	/** Its own title, else its nearest titled ancestor's, else what an untitled one is called. */
	title: Schema.String,
	machine: Schema.Struct({ id: Schema.String, name: Schema.String }),
	project: Schema.Struct({ id: Schema.String, name: Schema.String }),
	runState: RunState,
	runOutcome: optional(RunOutcome),
	runError: optional(RunError),
	status: ThreadStatus,
	priority: Priority,
	groupingId: Schema.NullOr(Schema.String),
	ordering: Schema.Number,
	/** Its own color, else its session's; null is the default. */
	color: Schema.NullOr(Schema.String),
	/** Last activity, epoch milliseconds. */
	updatedAt: Schema.Number,
});
export type ListedThread = typeof ListedThread.Type;

/** One list of All Threads: the threads with one status, one priority, or in one group (`null` is ungrouped), in `ordering`. */
export const ThreadList = Schema.Union([
	Schema.TaggedStruct("Status", { status: ThreadStatus, threads: Schema.Array(ListedThread) }),
	Schema.TaggedStruct("Priority", { priority: Priority, threads: Schema.Array(ListedThread) }),
	Schema.TaggedStruct("Grouping", {
		groupingId: Schema.NullOr(Schema.String),
		threads: Schema.Array(ListedThread),
	}),
]);
export type ThreadList = typeof ThreadList.Type;

/**
 * The threads split into lists, each present even when empty: by status, by priority (urgent first,
 * none last), or by group (groups in their `ordering`, ungrouped last). The groups come with it, in
 * their `ordering`, whatever the split.
 */
export const AllThreads = Schema.Struct({
	lists: Schema.Array(ThreadList),
	groups: Schema.Array(Grouping),
});
export type AllThreads = typeof AllThreads.Type;

/**
 * The topics a client follows to keep each read current; it reads again when one fires.
 * - `sidebar.list`: `sync/changed` naming a project, space, session or thread, or a removed session;
 *   every `sync/status`; `sync/tracking` for a session's color or a thread's priority.
 * - `threads.line`: `sync/changed` whose `threadId` is the thread (its entries and inbox) or that
 *   names a thread (the thread itself, or the ancestor an untitled fork takes its title from);
 *   `sync/delta/<thread>` streams its draft between checkpoints.
 * - `threads.list`: `sync/changed` naming a thread or a removed session; every `sync/status` and
 *   `sync/tracking`.
 * - `metrics.usage` and `metrics.hours`: every `sync/usage`, and every `sync/changed` for the session
 *   titles, deletions and project names they carry.
 */
export const readTopics = {
	sidebar: [syncTopics.changed, syncTopics.status, syncTopics.tracking],
	threads: [syncTopics.changed, syncTopics.status, syncTopics.tracking],
	line: (threadId: string) => [syncTopics.changed, syncTopics.delta(threadId)],
	metrics: [syncTopics.usage, syncTopics.changed],
};

const [UsageWire, TallyWire] = UsageItem.members;

/** A calendar day in the request's `zone`, `YYYY-MM-DD`. */
const LocalDay = Schema.String;

/**
 * What the metrics reads cover: every machine and project unless one is named. `zone` is an IANA
 * time zone; days and hours are its wall clock. The rollup's resolution is a UTC hour, which counts
 * whole in the local hour holding its start: in a zone 30 or 45 minutes off the hour, all of it in
 * the earlier one. A day a clock change shortens has 23 hours, one it lengthens 25, the repeated
 * hour summed into one.
 */
const MetricsScope = {
	zone: Schema.String,
	machineId: Schema.optionalKey(Schema.String),
	projectId: Schema.optionalKey(Schema.String),
};

/** Requests of one session on one local day to one provider, model and thinking level, summed over its threads. */
export const MetricsRow = Schema.Struct({
	day: LocalDay,
	machineId: Schema.String,
	sessionId: Schema.String,
	provider: Schema.String,
	model: Schema.String,
	thinking: Schema.String,
	requests: Schema.Int,
	tokens: UsageWire.fields.tokens,
	cost: UsageWire.fields.cost,
	duration: Schema.Finite,
	timed: Schema.Int,
	/** Over `edges`, as `UsageItem`'s. */
	durations: Schema.Array(Schema.Int),
});
export type MetricsRow = typeof MetricsRow.Type;

/** Prompts (`name` empty) or a tool's calls of one session on one local day. */
export const MetricsTally = Schema.Struct({
	day: LocalDay,
	machineId: Schema.String,
	sessionId: Schema.String,
	kind: TallyWire.fields.kind,
	name: Schema.String,
	count: Schema.Int,
});
export type MetricsTally = typeof MetricsTally.Type;

/** How many of a session's threads had requests or tallies on a local day. */
export const MetricsThreads = Schema.Struct({
	day: LocalDay,
	machineId: Schema.String,
	sessionId: Schema.String,
	threads: Schema.Int,
});
export type MetricsThreads = typeof MetricsThreads.Type;

/**
 * A session the rows name. `title` is its main thread's, or what an untitled one is called; null
 * once the session is deleted or gone from the mirror, its rows kept. Which sandbox it ran in is
 * not mirrored, so it is not here.
 */
export const MetricsSession = Schema.Struct({
	id: Schema.String,
	machineId: Schema.String,
	/** As its rows recorded it. */
	projectId: Schema.String,
	title: Schema.NullOr(Schema.String),
	deleted: Schema.Boolean,
});
export type MetricsSession = typeof MetricsSession.Type;

/** A period's usage at the grain the Metrics page slices, with the names it shows. */
export const MetricsUsage = Schema.Struct({
	rows: Schema.Array(MetricsRow),
	tallies: Schema.Array(MetricsTally),
	threads: Schema.Array(MetricsThreads),
	sessions: Schema.Array(MetricsSession),
	/**
	 * A project id is its repo's, so one on several machines is listed once, named as on the machine
	 * that changed it last; null when no machine has it any more.
	 */
	projects: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) })),
	machines: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
	/** The upper bounds in ms of `durations`' buckets. */
	edges: Schema.Array(Schema.Int),
});
export type MetricsUsage = typeof MetricsUsage.Type;

/** Requests of one session in one local hour (0–23) to one provider and model. */
export const MetricsHour = Schema.Struct({
	hour: Schema.Int,
	machineId: Schema.String,
	sessionId: Schema.String,
	provider: Schema.String,
	model: Schema.String,
	requests: Schema.Int,
	/** Input, output, cache read and cache write. */
	tokens: Schema.Int,
	cost: Schema.Finite,
});
export type MetricsHour = typeof MetricsHour.Type;

/** A metrics read refused: an unknown time zone, a malformed day, or a period ending before it starts. */
export class MetricsError extends Schema.TaggedError<MetricsError>()("Server.MetricsError", {
	message: Schema.String,
}) {}

/** A desktop edit refused: a value out of range, or a thread, session or group not found. */
export class TrackingError extends Schema.TaggedError<TrackingError>()("Server.TrackingError", {
	message: Schema.String,
}) {}

/** Package-scoped JSON storage: `package` namespaces keys so packages never collide. */
const KvKey = { package: Schema.String, key: Schema.String };

/** The machine a host call goes to, by its row id; the default machine when omitted. */
const OnMachine = { machineId: Schema.optionalKey(Schema.String) };

export const Api = RpcGroup.make(
	/**
	 * The active projects, newest activity first, each with its sessions that are not
	 * deleted: on the default machine only, or on every machine. Read from app.db alone.
	 */
	/** A project's directories, its main checkout first; read from app.db alone. */
	Rpc.make("projects.spaces", {
		payload: { machineId: Schema.String, projectId: Schema.String },
		success: Schema.Array(ProjectSpace),
	}),
	/** Each active space's skills, its main checkout first. Never wakes a sandbox. */
	Rpc.make("projects.skills", {
		payload: { machineId: Schema.String, projectId: Schema.String },
		success: Schema.Array(SpaceSkills),
	}),
	/** A space's changes from the mirror of its git daemon; null when it was never read. Never wakes a sandbox. */
	Rpc.make("changes.status", {
		payload: { machineId: Schema.String, spaceId: Schema.String },
		success: Schema.NullOr(SpaceChanges),
	}),
	/** A space's folder, environment and threads, from the app's own rows and the machine's store; null when unknown. Never wakes a sandbox. */
	Rpc.make("changes.space", {
		payload: { machineId: Schema.String, spaceId: Schema.String },
		success: Schema.NullOr(ChangesSpace),
	}),
	/** A space's patches, from its git daemon on the space's machine: all files, or `files`. Never wakes a sandbox. */
	Rpc.make("changes.diff", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
			files: Schema.optionalKey(Schema.Array(Schema.String)),
		},
		success: SpaceDiff,
		error: Schema.Union([CodeworkUnavailable, ChangesError]),
	}),
	/** Live directory listing in a space's env/sandbox; never wakes a stopped sandbox. */
	Rpc.make("files.list", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
			path: Schema.optionalKey(Schema.String),
		},
		success: FilesListOutput,
		error: Schema.Union([CodeworkUnavailable, FilesError]),
	}),
	/** Bounded text or base64 file read in a space's env/sandbox; never wakes a stopped sandbox. */
	Rpc.make("files.read", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
			path: Schema.String,
			offset: Schema.optionalKey(Schema.Int),
			maxBytes: Schema.optionalKey(Schema.Int),
			encoding: Schema.optionalKey(Schema.Literals(["auto", "utf8", "base64"])),
		},
		success: FilesReadOutput,
		error: Schema.Union([CodeworkUnavailable, FilesError]),
	}),
	/** Stat a path (follows symlinks) in a space's env/sandbox; never wakes a stopped sandbox. */
	Rpc.make("files.stat", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
			path: Schema.String,
		},
		success: FilesStatOutput,
		error: Schema.Union([CodeworkUnavailable, FilesError]),
	}),
	/** Fuzzy path search over the lazy space index; never wakes a stopped sandbox. */
	Rpc.make("files.find", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
			query: Schema.String,
			under: Schema.optionalKey(Schema.String),
			kind: Schema.optionalKey(Schema.Literals(["file", "directory"])),
			limit: Schema.optionalKey(Schema.Int),
		},
		success: FilesFindOutput,
		error: Schema.Union([CodeworkUnavailable, FilesError]),
	}),
	/** Wake a space's sandbox if needed and open a browse hold so subsequent files.* reads succeed. */
	Rpc.make("files.wake", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
		},
		success: Schema.Void,
		error: Schema.Union([CodeworkUnavailable, FilesError]),
	}),
	/** Whether interactive Terminal is supported for this space; never wakes a stopped sandbox. */
	Rpc.make("terminal.capability", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
		},
		success: TerminalCapability,
	}),
	/** Wake a space's remote sandbox and acquire a renewable terminal hold (single-flight per space). */
	Rpc.make("terminal.wake", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
		},
		success: Schema.Void,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Open a new interactive terminal in a space; never wakes a stopped remote sandbox. */
	Rpc.make("terminal.open", {
		payload: {
			machineId: Schema.String,
			spaceId: Schema.String,
			cwd: optional(Schema.String),
			cols: Schema.Int,
			rows: Schema.Int,
			shell: optional(Schema.String),
		},
		success: TerminalInfo,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** List active/exited terminals on a machine, optionally filtered by `spaceId`. */
	Rpc.make("terminal.list", {
		payload: {
			machineId: Schema.String,
			spaceId: optional(Schema.String),
		},
		success: Schema.Array(TerminalInfo),
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Attach to a terminal's live VT stream (snapshot or delta cursor + coalesced output). */
	Rpc.make("terminal.attach", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
			afterEpoch: optional(Schema.Int),
			afterSeq: optional(Schema.Int),
			viewerId: optional(Schema.String),
			cols: optional(Schema.Int),
			rows: optional(Schema.Int),
		},
		success: TerminalEvent,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
		stream: true,
	}),
	/** Write raw input bytes (keystrokes / paste) to a running terminal. */
	Rpc.make("terminal.write", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
			data: Schema.Uint8ArrayFromBase64,
		},
		success: Schema.Void,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Read rendered plain-text output from a terminal's host VT buffer, optionally waiting for output to settle. */
	Rpc.make("terminal.read", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
			tailLines: optional(Schema.Int),
			maxChars: optional(Schema.Int),
			waitMs: optional(Schema.Int),
			idleMs: optional(Schema.Int),
			afterSeq: optional(Schema.Int),
		},
		success: TerminalReadResult,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Resize a running terminal PTY and host VT state. */
	Rpc.make("terminal.resize", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
			cols: Schema.Int,
			rows: Schema.Int,
			viewerId: optional(Schema.String),
		},
		success: Schema.Void,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Clear terminal scrollback + viewport and advance clearEpoch. */
	Rpc.make("terminal.clear", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
		},
		success: Schema.Void,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Restart a terminal in place under the same `terminalId` and cwd. */
	Rpc.make("terminal.restart", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
			cols: optional(Schema.Int),
			rows: optional(Schema.Int),
		},
		success: TerminalInfo,
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	/** Kill and remove a terminal slot. */
	Rpc.make("terminal.close", {
		payload: {
			machineId: Schema.String,
			terminalId: TerminalID,
		},
		success: Schema.Struct({ closed: Schema.Boolean }),
		error: Schema.Union([CodeworkUnavailable, TerminalError]),
	}),
	Rpc.make("sidebar.list", {
		payload: { machines: Schema.Literals(["default", "all"]) },
		success: Schema.Array(SidebarProject),
	}),
	/** One page of a thread's line with its pending inbox, read from app.db alone; below `floor`, `sync.page` first. */
	Rpc.make("threads.line", {
		payload: LineRequest,
		success: ThreadLine,
		error: SyncError,
	}),
	/** The threads that are not deleted, subagents left out, split by `by` into lists in `ordering`. Read from app.db alone. */
	Rpc.make("threads.list", {
		payload: { by: ThreadsBy },
		success: AllThreads,
	}),
	/** Usage from `since` to `until`, both local days included, summed over threads and stores. Read from app.db alone. */
	Rpc.make("metrics.usage", {
		payload: { ...MetricsScope, since: LocalDay, until: LocalDay },
		success: MetricsUsage,
		error: MetricsError,
	}),
	/** One local day's usage by local hour, for its chart; its sessions and threads are in `metrics.usage`. Read from app.db alone. */
	Rpc.make("metrics.hours", {
		payload: { ...MetricsScope, day: LocalDay },
		success: Schema.Array(MetricsHour),
		error: MetricsError,
	}),
	/** The models a new session can use; `hostDir` is its folder, whose project settings apply. */
	Rpc.make("models.list", {
		payload: { ...OnMachine, hostDir: Schema.optionalKey(Schema.String) },
		success: ModelList,
		error: Schema.Union([CodeworkUnavailable, ModelsError]),
	}),
	/** The default machine and its Relay registration. */
	Rpc.make("machine.info", {
		success: Machine.Status,
		error: CodeworkUnavailable,
	}),
	/** Names the default machine for people; an empty name goes back to the OS's. */
	Rpc.make("machine.rename", {
		payload: { givenName: Schema.String },
		success: Machine.Status,
		error: CodeworkUnavailable,
	}),
	/** Deregisters the default machine, or the paired machine `serverId`, from Relay. */
	Rpc.make("machine.disconnect", {
		payload: { serverId: Schema.optionalKey(Schema.String) },
		success: Machine.Disconnected,
		error: Schema.Union([CodeworkUnavailable, ServersError, Machine.ConnectError]),
	}),
	/** Registers the default machine, or the paired machine `serverId`, with Relay: the code to approve, then the registration. */
	Rpc.make("machine.connect", {
		payload: {
			serverId: Schema.optionalKey(Schema.String),
			challenge: Schema.optionalKey(Schema.String),
		},
		success: Machine.ConnectEvent,
		error: Schema.Union([CodeworkUnavailable, ServersError, Machine.ConnectError]),
		stream: true,
	}),
	/** The OS home directory, and the folder `host.create` makes projects in. */
	Rpc.make("host.info", {
		payload: OnMachine,
		success: Schema.Struct({ home: Schema.String, projects: Schema.String }),
		error: CodeworkUnavailable,
	}),
	/** The directories in `path` (a leading `~` is the OS home), hidden ones included; an unreadable one lists empty, `readable` false. */
	Rpc.make("host.browse", {
		payload: { ...OnMachine, path: Schema.String },
		success: Schema.Struct({ path: Schema.String, entries: Schema.Array(Folder), readable: Schema.Boolean }),
		error: Schema.Union([CodeworkUnavailable, HostError]),
	}),
	/** A new git-initialised folder under `projects`; `commitError` says why the first commit was skipped. */
	Rpc.make("host.create", {
		payload: { ...OnMachine, name: Schema.String },
		success: Schema.Struct({ path: Schema.String, commitError: optional(Schema.String) }),
		error: Schema.Union([CodeworkUnavailable, HostError]),
	}),
	/** The `origin` URL of a project's main checkout, credentials taken out; null when it has none. */
	Rpc.make("projects.remote", {
		payload: { ...OnMachine, projectId: Schema.String },
		success: Schema.Struct({ url: Schema.NullOr(Schema.String) }),
		error: Schema.Union([CodeworkUnavailable, HostError, ProjectError]),
	}),
	/** A settings file on the CodeWork server, as written. */
	Rpc.make("settings.read", {
		payload: SettingsFileRef,
		success: SettingsFile,
		error: Schema.Union(SettingsErrors),
	}),
	/** The whole file, written only when it is still at `version` and the runtime would accept it. */
	Rpc.make("settings.write", {
		payload: { ...SettingsFileRef, source: Schema.String, version: Schema.String },
		success: Schema.Struct({ version: Schema.String }),
		error: Schema.Union(SettingsErrors),
	}),
	/** One value at `at` set in place, the rest of the file kept as written; no `value` removes it. */
	Rpc.make("settings.set", {
		payload: {
			...SettingsFileRef,
			at: Schema.NonEmptyArray(Schema.Union([Schema.String, Schema.Int])),
			value: Schema.optionalKey(Schema.Unknown),
		},
		success: Schema.Struct({ version: Schema.String }),
		error: Schema.Union(SettingsErrors),
	}),
	/**
	 * A project's MCP servers as Project Settings shows them, and with `sessionId` as This Session shows
	 * them over it, read from the machine the project or session is on.
	 */
	Rpc.make("mcp.view", {
		payload: {
			...OnMachine,
			projectId: Schema.optionalKey(Schema.String),
			sessionId: Schema.optionalKey(Schema.String),
		},
		success: McpView,
		error: Schema.Union([...SettingsErrors, McpRefused]),
	}),
	/** One change to Project Settings (`projectId`) or This Session (`sessionId`); never writes mcp.json. */
	Rpc.make("mcp.edit", {
		payload: {
			...OnMachine,
			projectId: Schema.optionalKey(Schema.String),
			sessionId: Schema.optionalKey(Schema.String),
			edit: McpEdit,
		},
		success: McpView,
		error: Schema.Union([...SettingsErrors, McpRefused]),
	}),
	/** Renames a project on the CodeWork server; the sidebar follows once the change syncs back. */
	Rpc.make("projects.rename", {
		payload: { ...OnMachine, projectId: Schema.String, name: Schema.Trimmed.check(Schema.isNonEmpty()) },
		success: Schema.Struct({ id: Schema.String, name: Schema.String }),
		error: Schema.Union([CodeworkUnavailable, HostError, ProjectError]),
	}),
	/** An existing folder as an absolute path; a missing one is created. */
	Rpc.make("host.add", {
		payload: { ...OnMachine, path: Schema.String },
		success: Schema.Struct({ path: Schema.String }),
		error: Schema.Union([CodeworkUnavailable, HostError]),
	}),
	/** Starts a background clone of `remote` into `path`, which must be missing or empty; `host.clones` follows it. */
	Rpc.make("host.clone", {
		payload: { ...OnMachine, remote: Schema.String, path: Schema.String },
		success: Schema.Struct({ path: Schema.String, remote: Schema.String }),
		error: Schema.Union([CodeworkUnavailable, HostError]),
	}),
	/**
	 * Every tracked clone now, then the whole list again on each change. It fails when the CodeWork
	 * server goes away; subscribe again to pick up the list it has then.
	 */
	Rpc.make("host.clones", {
		payload: OnMachine,
		success: Schema.Array(Clone),
		error: CodeworkUnavailable,
		stream: true,
	}),
	/** Stops a running clone and empties its folder; `applied` is false when it was not running. */
	Rpc.make("host.cancel", {
		payload: { ...OnMachine, path: Schema.String },
		success: Schema.Struct({ applied: Schema.Boolean }),
		error: CodeworkUnavailable,
	}),
	/** Clones a failed or cancelled one again into its emptied folder; `applied` is false otherwise. */
	Rpc.make("host.retry", {
		payload: { ...OnMachine, path: Schema.String },
		success: Schema.Struct({ applied: Schema.Boolean }),
		error: Schema.Union([CodeworkUnavailable, HostError]),
	}),
	/** Stops tracking a clone, stopping it and emptying its folder unless it finished. */
	Rpc.make("host.discard", {
		payload: { ...OnMachine, path: Schema.String },
		success: Schema.Void,
		error: CodeworkUnavailable,
	}),
	/** Branches and dirty status of a git checkout on the target machine. */
	Rpc.make("git.branches", {
		payload: { ...OnMachine, directory: Schema.String },
		success: BranchesInfo,
		error: Schema.Union([CodeworkUnavailable, HostError, WorktreeError]),
	}),
	/** Switch a git checkout to `branch` (never force-overwrites dirty files). */
	Rpc.make("git.checkout", {
		payload: {
			...OnMachine,
			directory: Schema.String,
			branch: Schema.String,
			create: optional(Schema.Boolean),
			startPoint: optional(Schema.String),
		},
		success: Schema.Struct({ branch: Schema.String }),
		error: Schema.Union([CodeworkUnavailable, HostError, WorktreeError]),
	}),
	/** List git worktrees for a project or checkout directory. */
	Rpc.make("worktree.list", {
		payload: {
			...OnMachine,
			projectId: optional(Schema.String),
			directory: optional(Schema.String),
		},
		success: Schema.Array(WorktreeEntry),
		error: Schema.Union([CodeworkUnavailable, HostError, ProjectError, WorktreeError]),
	}),
	/** Reconcile saved spaces with live worktrees on disk. */
	Rpc.make("worktree.refresh", {
		payload: {
			...OnMachine,
			projectId: optional(Schema.String),
			directory: optional(Schema.String),
		},
		success: Schema.Struct({ spaces: Schema.Array(SpaceInfo) }),
		error: Schema.Union([CodeworkUnavailable, HostError, ProjectError, WorktreeError]),
	}),
	/** Create a new worktree off `directory`, copy `.worktreeinclude` files, register its space, and run `worktree.setup`. */
	Rpc.make("worktree.create", {
		payload: {
			...OnMachine,
			directory: Schema.String,
			hostDir: optional(Schema.String),
			baseRef: optional(Schema.String),
			branch: optional(Schema.String),
			name: optional(Schema.String),
			startFromRemote: optional(Schema.Boolean),
			attachExisting: optional(Schema.Boolean),
		},
		success: WorktreeCreated,
		error: Schema.Union([CodeworkUnavailable, HostError, SettingsError, WorktreeError]),
	}),
	/** Safely remove a linked worktree (`force: false` refuses dirty/unpushed/missing-parent with `forceRequired: true`). */
	Rpc.make("worktree.remove", {
		payload: {
			...OnMachine,
			spaceId: optional(Schema.String),
			directory: optional(Schema.String),
			force: optional(Schema.Boolean),
			deleteBranch: optional(Schema.Boolean),
		},
		success: Schema.Struct({ removed: Schema.Boolean }),
		error: Schema.Union([CodeworkUnavailable, HostError, SettingsError, WorktreeError]),
	}),
	/** Whether `gh` is installed and signed in; `hint` says what to do when it is not. */
	Rpc.make("github.status", {
		payload: OnMachine,
		success: Schema.Struct({ ready: Schema.Boolean, hint: optional(Schema.String) }),
		error: CodeworkUnavailable,
	}),
	/** A repository by `owner/name`, `host/owner/name`, its URL, or a bare name of the signed-in user's. */
	Rpc.make("github.lookup", {
		payload: { ...OnMachine, repository: Schema.String },
		success: Repository,
		error: Schema.Union([CodeworkUnavailable, HostError]),
	}),
	Rpc.make("tabs.list", {
		success: Schema.Array(Tab),
	}),
	Rpc.make("tabs.put", {
		payload: Tab,
		success: Schema.Void,
		error: TabError,
	}),
	Rpc.make("tabs.batch", {
		payload: TabBatch,
		success: Schema.Array(Tab),
		error: TabError,
	}),
	Rpc.make("dock.list", {
		success: Schema.Array(DockDefault),
	}),
	Rpc.make("dock.put", {
		payload: DockDefault,
		success: Schema.Void,
	}),
	Rpc.make("prefs.get", {
		success: Schema.NullOr(Prefs),
	}),
	Rpc.make("prefs.put", {
		payload: Prefs,
		success: Schema.Void,
	}),
	/** Status and connection details for Desktop Control (Host RPC bridge + optional loopback HTTP). */
	Rpc.make("uiMcp.status", {
		success: UiMcpStatus,
	}),
	/** Streams Desktop Control status whenever settings, machines, or live bridge connections change. */
	Rpc.make("uiMcp.watch", {
		success: UiMcpStatus,
		stream: true,
	}),
	/** Master switch for Desktop Control (ON by default on fresh installs). */
	Rpc.make("uiMcp.setEnabled", {
		payload: { enabled: Schema.Boolean },
		success: UiMcpStatus,
	}),
	/** Sub-toggle for External Local Clients (Loopback HTTP, OFF by default). */
	Rpc.make("uiMcp.setHttpEnabled", {
		payload: { enabled: Schema.Boolean },
		success: UiMcpStatus,
	}),
	/** Per-machine toggle for the Host RPC reverse MCP bridge (This Machine ON by default, remotes OFF). */
	Rpc.make("uiMcp.setMachineEnabled", {
		payload: { machineId: Schema.String, enabled: Schema.Boolean },
		success: UiMcpStatus,
	}),
	/** Rotates the dedicated loopback UI-as-MCP bearer token without touching Door's admin RPC token. */
	Rpc.make("uiMcp.rotateToken", {
		success: UiMcpStatus,
	}),
	/** Mints a session-bound bearer token for a local session to authenticate to the UI-as-MCP server. */
	Rpc.make("uiMcp.mintSessionToken", {
		payload: { sessionId: Schema.String, threadId: optional(Schema.String) },
		success: Schema.NullOr(UiMcpSessionToken),
	}),
	/**
	 * Every server, the built-in one first, then in the order added: as last checked, then again each
	 * time a check finds a change.
	 */
	Rpc.make("servers.watch", {
		success: Schema.Array(ServerStatus),
		stream: true,
	}),
	/** Checks every server now; done once the new statuses are out. */
	Rpc.make("servers.check", {
		success: Schema.Void,
	}),
	Rpc.make("servers.health", {
		success: ServerHealth,
	}),
	Rpc.make("servers.setHealth", {
		payload: ServerHealth,
		success: Schema.Void,
	}),
	/** A remote server is paired with its code before it is stored. */
	Rpc.make("servers.add", {
		payload: ServerAdd,
		success: Schema.String,
		error: Schema.Union([ServersError, PairingRefused]),
	}),
	/** A new home for the default server reconnects the app at once. */
	Rpc.make("servers.update", {
		payload: ServerUpdate,
		success: Schema.Void,
		error: Schema.Union([ServersError, PairingRefused]),
	}),
	/**
	 * Sets the label stored on a paired machine, over its connection; an empty one clears it. Pairing is
	 * direct access to the machine, so this needs nothing more.
	 */
	Rpc.make("servers.label", {
		payload: { id: Schema.String, label: Schema.String },
		success: Schema.Void,
		error: ServersError,
	}),
	/** The default server and the built-in one stay. */
	Rpc.make("servers.remove", {
		payload: ServerId,
		success: Schema.Void,
		error: ServersError,
	}),
	/** Installs codework with the install script, into its default folder, then starts the local server `id`. */
	Rpc.make("servers.install", {
		payload: { id: Schema.String },
		success: Schema.Void,
		error: ServersError,
	}),
	/** Selects which CLI release channel is used for installs and update checks. */
	Rpc.make("servers.setCliChannel", {
		payload: { channel: CliChannel },
		success: Schema.Void,
	}),
	/** Stops the local server, wipes its SQLite store with `codework cleanup store --force`, and restarts it. */
	Rpc.make("servers.cleanupStore", {
		payload: { id: Schema.String },
		success: Schema.Void,
		error: ServersError,
	}),
	/** Runs `codework service <action>` with a local server's executable, home, arguments and variables. */
	Rpc.make("servers.service", {
		payload: { id: Schema.String, action: CliAction },
		success: Schema.Void,
		error: ServersError,
	}),
	/** Signs an `endpoint.bind` proof for this desktop's device key and lists paired endpoints to vouch for. */
	Rpc.make("servers.endpointProof", {
		payload: {
			accountId: Schema.String,
			extraVouch: Schema.optionalKey(Schema.Array(Schema.String)),
		},
		success: EndpointProof,
	}),
	/** Reconciles `owner` and `member` rows against the machines Relay lists for the account (null accountId clears all). */
	Rpc.make("servers.reconcileRelay", {
		payload: {
			accountId: Schema.NullOr(Schema.String),
			entries: Schema.Array(RelayMachineEntry),
		},
		success: Schema.Void,
	}),
	/**
	 * Keeps a thread's detail in sync while it is open: the first open stores its newest page, a
	 * reopen resumes from where it stopped. Opens are counted; done once the detail is current, or
	 * at once while its machine is unreachable.
	 */
	Rpc.make("sync.open", {
		payload: SyncThread,
		success: Schema.Void,
	}),
	/** Stops syncing a thread's detail once every open is closed; what is stored stays. */
	Rpc.make("sync.close", {
		payload: SyncThread,
		success: Schema.Void,
	}),
	/** Stores up to `limit` entries of an opened thread's line below its floor; `floor` is the new one. */
	Rpc.make("sync.page", {
		payload: { ...SyncThread.fields, limit: Schema.Int },
		success: Schema.Struct({ entries: Schema.Int, floor: Schema.NullOr(Schema.Int) }),
		error: Schema.Union([CodeworkUnavailable, SyncError]),
	}),
	/** Sets a thread's status until its next run starts; published on `sync/status`. */
	Rpc.make("threads.setStatus", {
		payload: { threadId: Schema.String, status: ManualStatus },
		success: Schema.Void,
		error: TrackingError,
	}),
	/** `priority` must be one of `Priority`. */
	Rpc.make("threads.setPriority", {
		payload: { threadId: Schema.String, priority: Schema.Int },
		success: Schema.Void,
		error: TrackingError,
	}),
	/** A hex `#rrggbb` color over the session's; `null` falls back to it. */
	Rpc.make("threads.setColor", {
		payload: { threadId: Schema.String, color: Schema.NullOr(Schema.String) },
		success: Schema.Void,
		error: TrackingError,
	}),
	/** Puts a thread in a group; `null` ungroups it. */
	Rpc.make("threads.setGroup", {
		payload: { threadId: Schema.String, groupingId: Schema.NullOr(Schema.String) },
		success: Schema.Void,
		error: TrackingError,
	}),
	Rpc.make("threads.move", {
		payload: { threadId: Schema.String, to: Position },
		success: Schema.Void,
		error: TrackingError,
	}),
	/** A hex `#rrggbb` color; `null` is the default. */
	Rpc.make("sessions.setColor", {
		payload: { sessionId: Schema.String, color: Schema.NullOr(Schema.String) },
		success: Schema.Void,
		error: TrackingError,
	}),
	/** A new group, last in the list. */
	Rpc.make("groups.create", {
		payload: {
			name: Schema.String,
			color: Schema.optionalKey(Schema.NullOr(Schema.String)),
		},
		success: Grouping,
		error: TrackingError,
	}),
	/** Renames or recolors a group; an absent field is left as it is. */
	Rpc.make("groups.update", {
		payload: {
			groupingId: Schema.String,
			name: Schema.optionalKey(Schema.String),
			color: Schema.optionalKey(Schema.NullOr(Schema.String)),
		},
		success: Schema.Void,
		error: TrackingError,
	}),
	Rpc.make("groups.move", {
		payload: { groupingId: Schema.String, to: Position },
		success: Schema.Void,
		error: TrackingError,
	}),
	/** Its threads are left ungrouped. */
	Rpc.make("groups.delete", {
		payload: { groupingId: Schema.String },
		success: Schema.Void,
		error: TrackingError,
	}),
	Rpc.make("connectors.catalog", {
		payload: {
			...OnMachine,
			kind: optional(ConnectorKind),
			category: optional(Schema.String),
			query: optional(Schema.String),
			refresh: optional(Schema.Boolean),
		},
		success: ConnectorCatalogResponse,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.list", {
		payload: {
			...OnMachine,
			kind: optional(ConnectorKind),
			connectorId: optional(Schema.String),
			enabled: optional(Schema.Boolean),
			includeEnv: optional(Schema.Boolean),
		},
		success: Schema.Array(ConnectionSummary),
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.get", {
		payload: { ...OnMachine, ref: Schema.String },
		success: ConnectionSummary,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.create", {
		payload: {
			...OnMachine,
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
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.createCustom", {
		payload: {
			...OnMachine,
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
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.update", {
		payload: {
			...OnMachine,
			ref: Schema.String,
			uid: optional(Schema.String),
			label: optional(Schema.NullOr(Schema.String)),
			ownership: optional(Ownership),
			enabled: optional(Schema.Boolean),
			isDefault: optional(Schema.Boolean),
			config: optional(ConnectionConfig),
		},
		success: ConnectionSummary,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.updateCustom", {
		payload: {
			...OnMachine,
			ref: Schema.String,
			custom: CustomConnectorInput,
			label: optional(Schema.NullOr(Schema.String)),
		},
		success: ConnectionSummary,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.remove", {
		payload: { ...OnMachine, ref: Schema.String },
		success: Schema.Struct({ removed: Schema.Boolean }),
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.setApiKey", {
		payload: { ...OnMachine, ref: Schema.String, apiKey: Schema.String },
		success: ConnectionSummary,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.disconnect", {
		payload: { ...OnMachine, ref: Schema.String },
		success: ConnectionSummary,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	/**
	 * Runs a client-side loopback OAuth callback flow against the target machine: emits `Authorize`
	 * with the consent URL, waits for the browser redirect on localhost, exchanges the code on the
	 * host machine, and emits `Connected`. Closing the stream cancels and closes the loopback server.
	 */
	Rpc.make("connections.oauth.run", {
		payload: {
			...OnMachine,
			ref: Schema.String,
			scopes: optional(Schema.Array(Schema.String)),
			isCodex: optional(Schema.Boolean),
		},
		success: OAuthRunEvent,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
		stream: true,
	}),
	Rpc.make("connections.oauth.finish", {
		payload: { ...OnMachine, state: Schema.String, code: Schema.String },
		success: ConnectionSummary,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.oauth.deviceStart", {
		payload: {
			...OnMachine,
			ref: Schema.String,
			enterpriseUrl: optional(Schema.String),
		},
		success: DeviceStartResult,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("connections.oauth.devicePoll", {
		payload: { ...OnMachine, state: Schema.String },
		success: DevicePollResult,
		error: Schema.Union([CodeworkUnavailable, DesktopConnectorError]),
	}),
	Rpc.make("migration.watch", {
		success: MigrationStatus,
		stream: true,
	}),
	Rpc.make("migration.retry", {
		success: Schema.Void,
	}),
	Rpc.make("kv.get", {
		payload: KvKey,
		success: Schema.OptionFromNullOr(Schema.Json),
	}),
	Rpc.make("kv.set", {
		payload: { ...KvKey, value: Schema.Json },
		success: Schema.Void,
	}),
	Rpc.make("event.publish", {
		payload: Publish,
		success: Event,
	}),
	/**
	 * Publishes a request and returns its reply: the first event on the same topic whose `cause` is
	 * the request's id. A request republished with its id returns the reply already stored.
	 */
	Rpc.make("event.request", {
		payload: Request,
		success: Event,
		error: EventTimeout,
	}),
	/**
	 * Events on `topics`: those after `after` from the log, then `Synced`, then live ones. Without
	 * `after` nothing is replayed, so `Synced` comes first and carries the current head.
	 */
	Rpc.make("event.subscribe", {
		payload: { topics: Schema.Array(Schema.String), after: Schema.optional(Schema.Int) },
		success: Schema.Union([Event, Synced]),
		stream: true,
	}),
);

export * as Contract from "./contract.ts";
