import {
	DEFAULT_PREFS,
	type LayoutNode,
	LOCAL_SERVER,
	type PaneNode,
	Prefs as PrefsSchema,
	SkinId as SkinIdSchema,
	TerminalID,
	type TerminalInfo,
	type UiMcpMachineStatus,
	type UiMcpSessionToken,
	type UiMcpStatus,
	uiMcpTopics,
} from "@codeworksh/contract";
import { type HistoryEntry, ThinkingLevel } from "@codeworksh/schema/host/records";
import { AbsolutePath } from "@codeworksh/schema/common";
import { Door } from "@codeworksh/schema/door";
import { MessageID, SessionID, ThreadID } from "@codeworksh/schema/ids";
import type { WorktreeCreateSpec } from "@codeworksh/schema/worktree";
import { Codework as Client } from "@codeworksh/widget/backend";
import {
	Cause,
	Clock,
	Context,
	Crypto,
	Deferred,
	Duration,
	Effect,
	Fiber,
	FiberMap,
	FiberSet,
	Layer,
	Option,
	Schema,
	Semaphore,
	Stream,
	SubscriptionRef,
} from "effect";
import { SqlClient } from "effect/sql";
/* @effect-diagnostics nodeBuiltinImport:off -- the loopback UI MCP server binds a raw Node HTTP listener. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	type BridgeRuntimeState,
	checkMachinePin,
	computeMachineBridgeState,
	DEFAULT_CONNECT_CONFIG,
	decodeConnectConfig,
	type DesktopConnectConfig,
	extractUriPinTarget,
	isMachineEligible,
	isMachineOptedIn,
	pruneConfig,
	setMachineToggle,
	shouldAttachBridge,
	shouldRunHttp,
} from "./connect-policy.ts";
import * as Event from "./event.ts";
import * as Kv from "./kv.ts";
import * as Servers from "./servers.ts";
import * as Sync from "./sync.ts";
import * as Terminal from "./terminal.ts";

const utf8Encoder = new TextEncoder();
const DEFAULT_TERMINAL_READ_LINES = 120;
const DEFAULT_TERMINAL_WAIT_MS = 1_500;
const MAX_TERMINAL_WAIT_MS = 30_000;

const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_BRIDGE_TIMEOUT_MS = 15_000;
const DEFAULT_PROMPT_TIMEOUT_SEC = 300;
const MAX_PROMPT_TIMEOUT_SEC = 3600;
const DEFAULT_WAIT_TIMEOUT_SEC = 120;
const MAX_WAIT_TIMEOUT_SEC = 600;
const DEFAULT_READ_LIMIT = 5;
const MAX_READ_LIMIT = 50;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_REPLY_CHARS = 16_000;
const MAX_HANDOFF_HOPS = 5;
const MAX_MCP_SESSIONS = 128;
const MCP_SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_SESSION_TOKENS = 256;

type HandoffRecord = {
	readonly fromSessionId: string;
	readonly fromThreadId?: string;
	readonly fromTitle: string;
	readonly hop: number;
};

const PrefsText = Schema.fromJsonString(PrefsSchema);
const decodePrefs = Schema.decodeUnknownEffect(PrefsText);
const encodePrefs = Schema.encodeEffect(PrefsText);
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePath = Schema.decodeUnknownEffect(AbsolutePath);
const isThinkingLevel = Schema.is(ThinkingLevel);

const CONNECT_KV_PACKAGE = "codework";
const CONNECT_KV_KEY = "desktop-connect";
const BRIDGE_SERVER_NAME = "desktop";
const BRIDGE_DESCRIPTION =
	"CodeWork Desktop Control tools and resources (input, pick, confirm, notify, open, command, status, snapshot, query, act, prefs).";

interface CallerIdentity {
	readonly machineId?: string | undefined;
	readonly sessionId?: string | undefined;
	readonly threadId?: string | undefined;
	readonly bound: boolean;
}

interface McpSessionRecord {
	readonly id: string;
	readonly caller: CallerIdentity;
	lastSeen: number;
}

interface JsonRpcRequest {
	readonly jsonrpc?: string;
	readonly id?: string | number | null;
	readonly method?: string;
	readonly params?: Record<string, unknown>;
}

interface JsonRpcResponse {
	readonly jsonrpc: "2.0";
	readonly id: string | number | null;
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string };
}

interface BridgeError {
	readonly ok: false;
	readonly why: "disconnected" | "timeout" | "unsupported" | "failed" | "busy" | "cancelled";
	readonly detail?: string;
}

export interface Interface {
	readonly status: Effect.Effect<UiMcpStatus>;
	readonly watch: Stream.Stream<UiMcpStatus>;
	readonly setEnabled: (enabled: boolean) => Effect.Effect<UiMcpStatus>;
	readonly setHttpEnabled: (enabled: boolean) => Effect.Effect<UiMcpStatus>;
	readonly setMachineEnabled: (machineId: string, enabled: boolean) => Effect.Effect<UiMcpStatus>;
	readonly rotateToken: Effect.Effect<UiMcpStatus>;
	readonly mintSessionToken: (input: {
		readonly sessionId: string;
		readonly threadId?: string | undefined;
	}) => Effect.Effect<UiMcpSessionToken | null>;
	readonly revokeSessionToken: (sessionId: string) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/server/uimcp/Service") {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asStringArray = (value: unknown): ReadonlyArray<string> | undefined => {
	if (!Array.isArray(value)) return undefined;
	const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
	return items.length === 0 ? undefined : items;
};
const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const asNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

const parseWorktreeSpec = (
	raw: unknown,
	fallback?: {
		readonly baseRef?: string | undefined;
		readonly branch?: string | undefined;
		readonly name?: string | undefined;
		readonly startFromRemote?: boolean | undefined;
		readonly attachExisting?: boolean | undefined;
	},
):
	| { readonly ok: true; readonly value: WorktreeCreateSpec | undefined }
	| { readonly ok: false; readonly error: string } => {
	if (raw === undefined || raw === false) return { ok: true, value: undefined };
	if (raw === true) {
		return {
			ok: true,
			value: {
				...(fallback?.baseRef === undefined ? {} : { baseRef: fallback.baseRef }),
				...(fallback?.branch === undefined ? {} : { branch: fallback.branch }),
				...(fallback?.name === undefined ? {} : { name: fallback.name }),
				...(fallback?.startFromRemote === undefined ? {} : { startFromRemote: fallback.startFromRemote }),
				...(fallback?.attachExisting === undefined ? {} : { attachExisting: fallback.attachExisting }),
			},
		};
	}
	if (!isRecord(raw)) {
		return {
			ok: false,
			error: "worktree must be a boolean or an object { baseRef?, branch?, name?, startFromRemote?, attachExisting? }.",
		};
	}
	const baseRef = asString(raw.baseRef) ?? fallback?.baseRef;
	const branch = asString(raw.branch) ?? fallback?.branch;
	const name = asString(raw.name) ?? fallback?.name;
	const startFromRemote = asBoolean(raw.startFromRemote) ?? fallback?.startFromRemote;
	const attachExisting = asBoolean(raw.attachExisting) ?? fallback?.attachExisting;
	return {
		ok: true,
		value: {
			...(baseRef === undefined || baseRef.trim() === "" ? {} : { baseRef: baseRef.trim() }),
			...(branch === undefined || branch.trim() === "" ? {} : { branch: branch.trim() }),
			...(name === undefined || name.trim() === "" ? {} : { name: name.trim() }),
			...(startFromRemote === undefined ? {} : { startFromRemote }),
			...(attachExisting === undefined ? {} : { attachExisting }),
		},
	};
};

interface HostCallFailure {
	readonly detail: string;
	readonly forceRequired?: boolean | undefined;
	readonly inUse?: boolean | undefined;
}

const toHostFailure = (error: unknown): HostCallFailure => {
	const detail =
		isRecord(error) && typeof error.message === "string"
			? error.message
			: error instanceof Error
				? error.message
				: String(error);
	if (isRecord(error) && error._tag === "Worktree.WorktreeError") {
		return {
			detail,
			...(error.forceRequired === true ? { forceRequired: true } : {}),
			...(error.inUse === true ? { inUse: true } : {}),
		};
	}
	return { detail };
};

const clampTimeoutSec = (raw: unknown): number => {
	const value = asNumber(raw) ?? DEFAULT_PROMPT_TIMEOUT_SEC;
	return Math.max(1, Math.min(MAX_PROMPT_TIMEOUT_SEC, Math.floor(value)));
};

const readBody = (request: IncomingMessage): Promise<string> =>
	new Promise((resolve, reject) => {
		const chunks: Array<Buffer> = [];
		let size = 0;
		const limit = 2 * 1024 * 1024;
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("Request body exceeds 2 MB limit"));
				request.destroy();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});

const findPaneInLayout = (node: LayoutNode, paneId: string): PaneNode | undefined => {
	if (node._tag === "pane") return node.id === paneId ? node : undefined;
	for (const child of node.children) {
		const found = findPaneInLayout(child, paneId);
		if (found !== undefined) return found;
	}
	return undefined;
};

const findPaneBySession = (node: LayoutNode, sessionId: string): PaneNode | undefined => {
	if (node._tag === "pane") {
		const base = node.address.split("?")[0] ?? node.address;
		if (base === `codework://session/${sessionId}` || base.startsWith(`codework://session/${sessionId}/`)) {
			return node;
		}
		return undefined;
	}
	for (const child of node.children) {
		const found = findPaneBySession(child, sessionId);
		if (found !== undefined) return found;
	}
	return undefined;
};

const decodeHandoffRecord = (raw: unknown): HandoffRecord | undefined => {
	if (!isRecord(raw)) return undefined;
	const fromSessionId = asString(raw.fromSessionId);
	const fromTitle = asString(raw.fromTitle);
	const hop = asNumber(raw.hop);
	if (fromSessionId === undefined || fromTitle === undefined || hop === undefined) return undefined;
	const fromThreadId = asString(raw.fromThreadId);
	return {
		fromSessionId,
		...(fromThreadId === undefined ? {} : { fromThreadId }),
		fromTitle,
		hop,
	};
};

const truncateText = (text: string, maxChars: number): string =>
	text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n… (truncated ${text.length - maxChars} chars)`;

const entryText = (entry: HistoryEntry): string =>
	entry.parts.flatMap((part) => (part.type === "text" && part.text.trim() !== "" ? [part.text] : [])).join("\n\n");

const summarizeEntry = (entry: HistoryEntry) => {
	const toolCalls = entry.parts.flatMap((part) =>
		part.type === "toolCall" ? [{ name: part.name, status: part.status }] : [],
	);
	return {
		id: entry.id,
		role: entry.role,
		state: entry.state,
		createdAt: entry.createdAt,
		updatedAt: entry.updatedAt,
		...(entry.model === undefined ? {} : { model: entry.model }),
		...(entry.error === undefined ? {} : { error: entry.error }),
		text: truncateText(entryText(entry), MAX_MESSAGE_CHARS),
		...(toolCalls.length === 0 ? {} : { toolCalls }),
	};
};

const clampWaitTimeout = (raw: unknown): number =>
	Math.min(Math.max(asNumber(raw) ?? DEFAULT_WAIT_TIMEOUT_SEC, 1), MAX_WAIT_TIMEOUT_SEC);

const clampReadLimit = (raw: unknown): number =>
	Math.min(Math.max(Math.floor(asNumber(raw) ?? DEFAULT_READ_LIMIT), 1), MAX_READ_LIMIT);

const HOST_COMMANDS = [
	{
		id: "models.list",
		title: "List Available Models",
		group: "Sessions",
		risk: "read",
		args: {
			machineId: "string (optional machine id)",
			hostDir: "string (optional absolute host path)",
		},
	},
	{
		id: "session.configure",
		title: "Configure Session Model / Thinking Level",
		group: "Sessions",
		risk: "host",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			model: "{ provider: string, id: string } (optional)",
			thinkingLevel: "string (optional)",
		},
	},
	{
		id: "session.create",
		title: "Create Session",
		group: "Sessions",
		risk: "host",
		args: {
			directory:
				"string (optional absolute host path; defaults to the caller session's directory when omitted along with projectId)",
			projectId:
				"string (optional project id; resolves to that project's primary local space and fails if none exists)",
			memory:
				"boolean (optional, default false; creates an isolated in-memory session — only set true when the user explicitly asks for one)",
			machineId: "string (optional machine id; defaults to the caller session's machine)",
			branch:
				"string (optional; when worktree is omitted/false, switch the checkout to this local branch before creating the session)",
			baseRef:
				"string (optional base branch/ref such as 'canary' or 'origin/main'; used when creating a worktree or a new local branch)",
			startFromRemote: "boolean (optional; shorthand for worktree.startFromRemote when worktree is true)",
			worktree:
				"boolean | { baseRef?: string, branch?: string, name?: string, startFromRemote?: boolean, attachExisting?: boolean } (optional; create an isolated git worktree forked from baseRef and start the session inside it)",
			model: "{ provider: string, id: string } (optional; defaults to the caller thread's model when omitted)",
			thinkingLevel: "string (optional; defaults to the caller thread's thinkingLevel when omitted)",
			prompt: "string (optional initial prompt)",
			skills: "string[] (optional skill names to attach to the initial prompt)",
			title: "string (optional title)",
			where: '"background" | "tab" | "split-right" | "split-down" (default "background")',
			focus: "boolean (default false)",
			wait: "boolean (optional; when prompt is set, wait for the turn to settle and return the reply)",
			timeout: "number (optional wait timeout in seconds, default 120, max 600)",
		},
	},
	{
		id: "session.relink",
		title: "Relink Session to Another Space or Worktree",
		group: "Sessions",
		risk: "host",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			directory: "string (optional absolute path of an existing checkout or worktree)",
			useMainCheckout: "boolean (optional; relink the session/thread back to its project's main checkout hostDir)",
			baseRef: "string (optional shorthand base ref when worktree is true)",
			branch: "string (optional shorthand branch name when worktree is true)",
			startFromRemote: "boolean (optional shorthand when worktree is true)",
			worktree:
				"boolean | { baseRef?: string, branch?: string, name?: string, startFromRemote?: boolean, attachExisting?: boolean } (optional; create a new worktree and relink the session/thread to it)",
		},
	},
	{
		id: "session.prompt",
		title: "Send Prompt to Session",
		group: "Sessions",
		risk: "host",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			text: "string (required)",
			skills: "string[] (optional skill names to attach to the prompt)",
			delivery: '"steer" | "followUp" (optional)',
			wait: "boolean (optional; wait for the turn to settle and return the reply)",
			timeout: "number (optional wait timeout in seconds, default 120, max 600)",
		},
	},
	{
		id: "session.read",
		title: "Read Session Status and Recent Messages",
		group: "Sessions",
		risk: "read",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			limit: "number (optional max recent messages, default 5, max 50)",
		},
	},
	{
		id: "session.wait",
		title: "Wait for Session Turn to Settle",
		group: "Sessions",
		risk: "read",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			timeout: "number (optional timeout in seconds, default 120, max 600)",
		},
	},
	{
		id: "session.draft",
		title: "Set Session Composer Draft",
		group: "Sessions",
		risk: "ui",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			text: "string (required)",
			skills: "string[] (optional skill names to attach to the prompt)",
		},
	},
	{
		id: "session.stop",
		title: "Interrupt Running Session",
		group: "Sessions",
		risk: "host",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
		},
	},
	{
		id: "thread.fork",
		title: "Fork Thread",
		group: "Sessions",
		risk: "host",
		args: {
			sessionId: "string (required)",
			threadId: "string (optional)",
			entryId: "string (optional; defaults to latest committed entry)",
			worktree:
				"boolean | { baseRef?: string, branch?: string, name?: string, startFromRemote?: boolean, attachExisting?: boolean } (optional; create a new git worktree and place the forked thread inside it)",
			where: '"background" | "tab" | "split-right" | "split-down" (default "background")',
			focus: "boolean (default false)",
		},
	},
	{
		id: "git.branches",
		title: "List Git Branches and Dirty Status",
		group: "Worktrees",
		risk: "read",
		args: {
			directory: "string (optional absolute host path; defaults to the caller session's repo)",
			projectId: "string (optional project id)",
			machineId: "string (optional machine id)",
		},
	},
	{
		id: "git.checkout",
		title: "Switch Git Branch in Checkout",
		group: "Worktrees",
		risk: "host",
		args: {
			branch: "string (required branch name)",
			directory: "string (optional absolute host path; defaults to the caller session's repo)",
			projectId: "string (optional project id)",
			machineId: "string (optional machine id)",
			create: "boolean (optional; create branch if it does not exist)",
			startPoint: "string (optional base ref when creating a branch)",
		},
	},
	{
		id: "worktree.list",
		title: "List Git Worktrees",
		group: "Worktrees",
		risk: "read",
		args: {
			directory: "string (optional absolute host path; defaults to the caller session's repo)",
			projectId: "string (optional project id)",
			machineId: "string (optional machine id)",
		},
	},
	{
		id: "worktree.create",
		title: "Create Git Worktree",
		group: "Worktrees",
		risk: "host",
		args: {
			directory: "string (optional absolute host path; defaults to the caller session's repo)",
			projectId: "string (optional project id)",
			machineId: "string (optional machine id)",
			baseRef: "string (optional base branch/ref such as 'canary' or 'origin/main')",
			branch: "string (optional explicit branch name for the new worktree)",
			name: "string (optional worktree folder slug)",
			startFromRemote: "boolean (optional; fetch and branch from the tracked remote branch)",
			attachExisting: "boolean (optional; attach an existing unchecked-out local branch)",
		},
	},
	{
		id: "worktree.remove",
		title: "Remove Git Worktree",
		group: "Worktrees",
		risk: "host",
		args: {
			spaceId: "string (optional space id of the worktree)",
			directory: "string (optional absolute path of the worktree)",
			machineId: "string (optional machine id)",
			force: "boolean (optional, default false; override dirty/unpushed guard after user confirmation)",
			deleteBranch: "boolean (optional, default false; also delete the worktree's local git branch)",
		},
	},
	{
		id: "worktree.refresh",
		title: "Refresh Git Worktrees",
		group: "Worktrees",
		risk: "host",
		args: {
			directory: "string (optional absolute host path; defaults to the caller session's repo)",
			projectId: "string (optional project id)",
			machineId: "string (optional machine id)",
		},
	},
	{
		id: "terminal.list",
		title: "List Interactive Terminals",
		group: "Terminal",
		risk: "read",
		args: {
			sessionId: "string (optional session id; defaults to the caller session or focused session pane)",
			spaceId: "string (optional space id)",
			machineId: "string (optional machine id)",
		},
	},
	{
		id: "terminal.create",
		title: "Create Interactive Terminal",
		group: "Terminal",
		risk: "host",
		args: {
			sessionId: "string (optional session id; defaults to the caller session or focused session pane)",
			spaceId: "string (optional space id)",
			machineId: "string (optional machine id)",
			cwd: "string (optional absolute working directory inside the space)",
			cols: "number (optional columns, default 120)",
			rows: "number (optional rows, default 32)",
			shell: "string (optional shell executable)",
			command: "string (optional shell command to execute once the terminal is ready)",
			show: "boolean (optional, default true; opens and selects the terminal in the Desktop Terminal panel)",
			side: '"bottom" | "right" (optional dock side when show is true, default "bottom")',
			waitMs: "number (optional ms to wait for initial command output, default 2000 when command is set, max 30000)",
			tailLines: "number (optional max lines returned when reading output, default 120, max 500)",
		},
	},
	{
		id: "terminal.write",
		title: "Write Input to Interactive Terminal",
		group: "Terminal",
		risk: "host",
		args: {
			terminalId: "string (required terminal id from terminal.list or terminal.create)",
			data: "string (required text or control characters to send, e.g. '\\u0003' for Ctrl+C)",
			enter: "boolean (optional; appends Enter / '\\r' so the shell executes the command)",
			machineId: "string (optional machine id)",
			waitMs:
				"number (optional ms to wait for resulting output; defaults to 1500 when enter is true or data contains a newline, 0 otherwise; max 30000)",
			tailLines: "number (optional max lines returned when reading output, default 120, max 500)",
		},
	},
	{
		id: "terminal.read",
		title: "Read Interactive Terminal Output",
		group: "Terminal",
		risk: "read",
		args: {
			terminalId: "string (required terminal id from terminal.list or terminal.create)",
			machineId: "string (optional machine id)",
			tailLines: "number (optional max lines from the end of the buffer, default 120, max 500)",
			waitMs: "number (optional ms to wait for additional live output before returning, default 0, max 30000)",
		},
	},
	{
		id: "terminal.restart",
		title: "Restart Interactive Terminal",
		group: "Terminal",
		risk: "host",
		args: {
			terminalId: "string (required terminal id)",
			machineId: "string (optional machine id)",
			cols: "number (optional columns)",
			rows: "number (optional rows)",
		},
	},
	{
		id: "terminal.close",
		title: "Close Interactive Terminal",
		group: "Terminal",
		risk: "host",
		args: {
			terminalId: "string (required terminal id)",
			machineId: "string (optional machine id)",
		},
	},
] as const;

const MCP_RESOURCES = [
	{
		uri: "desktop://self",
		name: "Caller Self Identity",
		description:
			"Caller's own { sessionId, threadId, paneId, tabId, machineId, readOnly, project, spaceId, spaceKind, spaceStatus, directory, hostDir, model, thinkingLevel, handoff } even when running in a background tab; handoff holds { sessionId, threadId, title, hop } when another session started or prompted this one.",
		mimeType: "application/json",
	},
	{
		uri: "desktop://workspace",
		name: "Workspace Layout",
		description: "Open MP tabs, split tree, focused pane, open RP/BP tabs, and sidebar state.",
		mimeType: "application/json",
	},
	{
		uri: "desktop://pane/focused",
		name: "Focused Pane Context",
		description: "Focused MP pane title, address, session context, and attached RP/BP dock tabs.",
		mimeType: "application/json",
	},
	{
		uri: "desktop://controls",
		name: "Visible UI Controls",
		description: "Bounded @ui-sdk snapshot of up to 100 live mounted controls.",
		mimeType: "application/json",
	},
	{
		uri: "desktop://commands",
		name: "Registered Commands",
		description: "Registered shell Command Palette commands and host-client session commands.",
		mimeType: "application/json",
	},
	{
		uri: "desktop://prefs",
		name: "Tier 1 Skin & Layout Prefs",
		description: "Current desktop visual, framing, tab style, geometry, shortcut, and dock preferences.",
		mimeType: "application/json",
	},
] as const;

const normalizeResourceUri = (uri: string): string =>
	uri.startsWith("ui://") ? `desktop://${uri.slice("ui://".length)}` : uri;

const MCP_TOOLS = [
	{
		name: "input",
		description:
			"Prompt the human for text input (inline in the session composer seat when sessionId is known, else Command Palette) and wait for the answer.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string", description: "Prompt heading shown to the user." },
				placeholder: { type: "string" },
				value: { type: "string", description: "Initial input value." },
				confirm: { type: "string", description: "Confirm button label." },
				restoreDefault: {
					type: "object",
					properties: { label: { type: "string" }, value: { type: "string" } },
					required: ["label", "value"],
					additionalProperties: false,
				},
				timeout: { type: "number", description: "Timeout in seconds (default 300, max 3600)." },
				sessionId: { type: "string", description: "Optional session scope for inline composer-seat placement." },
			},
			required: ["title"],
			additionalProperties: false,
		},
	},
	{
		name: "pick",
		description:
			"Show a searchable option list (single select, multiple select, or free-text allowOther; up to 2,000 items) and wait for the human's choice.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string" },
				items: {
					type: "array",
					description:
						"Strings or option objects { id, title?, subtitle?, icon?, detail?, selected? } (max 2,000).",
					items: {
						oneOf: [
							{ type: "string" },
							{
								type: "object",
								properties: {
									id: { type: "string" },
									title: { type: "string" },
									subtitle: { type: "string" },
									icon: { type: "string" },
									detail: { type: "string" },
									selected: { type: "boolean" },
								},
								required: ["id"],
								additionalProperties: false,
							},
						],
					},
				},
				placeholder: { type: "string" },
				value: { type: "string" },
				confirm: { type: "string" },
				multiple: { type: "boolean" },
				allowOther: { type: "boolean" },
				timeout: { type: "number", description: "Timeout in seconds (default 300, max 3600)." },
				sessionId: { type: "string" },
			},
			required: ["title", "items"],
			additionalProperties: false,
		},
	},
	{
		name: "confirm",
		description:
			"Ask the human a Yes/No confirmation question (danger: true focuses Cancel by default) and wait for the answer.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string" },
				description: { type: "string" },
				confirm: { type: "string" },
				cancel: { type: "string" },
				danger: { type: "boolean" },
				timeout: { type: "number", description: "Timeout in seconds (default 300, max 3600)." },
				sessionId: { type: "string" },
			},
			required: ["title"],
			additionalProperties: false,
		},
	},
	{
		name: "notify",
		description: "Show a non-blocking toast notification (and OS notification when the desktop window is unfocused).",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string" },
				body: { type: "string" },
				tone: { type: "string", enum: ["info", "success", "warning", "error"] },
			},
			required: ["title"],
			additionalProperties: false,
		},
	},
	{
		name: "open",
		description:
			"Open a canonical codework:// URI in a new MP tab, split-right, split-down, right (RP), bottom (BP), or current pane. Defaults focus to false for agent calls.",
		inputSchema: {
			type: "object",
			properties: {
				address: { type: "string", description: "Canonical codework:// URI." },
				where: { type: "string", enum: ["tab", "split-right", "split-down", "right", "bottom", "current"] },
				focus: { type: "boolean", description: "Whether to steal focus (default false for agents)." },
			},
			required: ["address"],
			additionalProperties: false,
		},
	},
	{
		name: "command",
		description: `Run any registered shell command or host-client command (${HOST_COMMANDS.map((cmd) => cmd.id).join(", ")}) by id.`,
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "Command id from desktop://commands." },
				args: { type: "object", description: "Optional structured command arguments." },
			},
			required: ["id"],
			additionalProperties: false,
		},
	},
	{
		name: "status",
		description: "Set or clear a scoped desktop status indicator (working, blocked, done, error, idle, or clear).",
		inputSchema: {
			type: "object",
			properties: {
				scope: {
					oneOf: [
						{ type: "string", const: "app" },
						{
							type: "object",
							properties: { sessionId: { type: "string" } },
							required: ["sessionId"],
							additionalProperties: false,
						},
						{
							type: "object",
							properties: { paneId: { type: "string" } },
							required: ["paneId"],
							additionalProperties: false,
						},
					],
				},
				id: { type: "string", description: "Hierarchical status key, e.g. 'run' or 'changes/git'." },
				state: { type: "string", enum: ["idle", "working", "blocked", "done", "error", "clear"] },
				kind: { type: "string", enum: ["approval", "question", "auth"] },
				msg: { type: "string", description: "Single-line status message (<= 240 chars)." },
				progress: { type: "number", description: "Progress percentage 0..100 for working state." },
			},
			required: ["scope", "id", "state"],
			additionalProperties: false,
		},
	},
	{
		name: "snapshot",
		description: "Read a compact JSON snapshot of up to 100 live mounted @ui-sdk controls.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
	{
		name: "query",
		description: "Search mounted @ui-sdk controls or list items by text, within ref, kind, closed state, or offset.",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string" },
				within: { type: "string" },
				kind: { type: "string" },
				closed: { type: "boolean" },
				from: { type: "number" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "act",
		description: "Execute batched semantic actions on @ui-sdk controls (source: 'agent', gated by allow()).",
		inputSchema: {
			type: "object",
			properties: {
				steps: {
					type: "array",
					items: {
						type: "object",
						properties: {
							ref: { type: "string" },
							action: { type: "string" },
							args: { type: "array" },
						},
						required: ["ref", "action"],
						additionalProperties: false,
					},
				},
			},
			required: ["steps"],
			additionalProperties: false,
		},
	},
	{
		name: "prefs",
		description:
			"Read or update Tier 1 visual and layout preferences (theme, skin, framing, tabStyle, geometry, shortcuts, dockOverrides).",
		inputSchema: {
			type: "object",
			properties: {
				patch: {
					type: "object",
					description: "Optional partial Tier 1 preferences to update; omit to read current preferences.",
					properties: {
						theme: { type: "string", enum: ["system", "dark", "light"] },
						skin: { type: "string", enum: [...SkinIdSchema.literals] },
						framing: { type: "string", enum: ["hybrid", "inset", "flush"] },
						tabStyle: { type: "string", enum: ["capsule", "connected", "underline"] },
						lpWidth: { type: "number" },
						lpOpened: { type: "boolean" },
						trayGap: { type: "number" },
						sheetRadius: { type: "number" },
						titlebarHeight: { type: "number" },
						extrasHeaderHeight: { type: "number" },
						inactiveDim: { type: "number" },
						focusStrength: { type: "number" },
						shortcuts: { type: "object" },
						dockOverrides: { type: "object" },
					},
					additionalProperties: false,
				},
			},
			additionalProperties: false,
		},
	},
] as const;

const toolText = (data: unknown, isError = false) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
	...(isError ? { isError: true } : {}),
});

const validatePrefsPatch = (
	patch: Record<string, unknown>,
): { readonly ok: true; readonly value: Partial<PrefsSchema> } | { readonly ok: false; readonly error: string } => {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patch)) {
		switch (key) {
			case "theme":
				if (value !== "system" && value !== "dark" && value !== "light") {
					return { ok: false, error: "theme must be 'system', 'dark', or 'light'" };
				}
				out.theme = value;
				break;
			case "skin":
				if (!Schema.is(SkinIdSchema)(value)) {
					return {
						ok: false,
						error: `skin must be one of ${SkinIdSchema.literals.map((s) => `'${s}'`).join(", ")}`,
					};
				}
				out.skin = value;
				break;
			case "framing":
				if (value !== "hybrid" && value !== "inset" && value !== "flush") {
					return { ok: false, error: "framing must be 'hybrid', 'inset', or 'flush'" };
				}
				out.framing = value;
				break;
			case "tabStyle":
				if (value !== "capsule" && value !== "connected" && value !== "underline") {
					return { ok: false, error: "tabStyle must be 'capsule', 'connected', or 'underline'" };
				}
				out.tabStyle = value;
				break;
			case "lpOpened":
				if (typeof value !== "boolean") return { ok: false, error: "lpOpened must be a boolean" };
				out.lpOpened = value;
				break;
			case "lpWidth":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 180 || value > 420) {
					return { ok: false, error: "lpWidth must be a number between 180 and 420" };
				}
				out.lpWidth = Math.round(value);
				break;
			case "trayGap":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 32) {
					return { ok: false, error: "trayGap must be a number between 0 and 32" };
				}
				out.trayGap = Math.round(value);
				break;
			case "sheetRadius":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 24) {
					return { ok: false, error: "sheetRadius must be a number between 0 and 24" };
				}
				out.sheetRadius = Math.round(value);
				break;
			case "titlebarHeight":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 32 || value > 56) {
					return { ok: false, error: "titlebarHeight must be a number between 32 and 56" };
				}
				out.titlebarHeight = Math.round(value);
				break;
			case "extrasHeaderHeight":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 24 || value > 48) {
					return { ok: false, error: "extrasHeaderHeight must be a number between 24 and 48" };
				}
				out.extrasHeaderHeight = Math.round(value);
				break;
			case "inactiveDim":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 50) {
					return { ok: false, error: "inactiveDim must be a number between 0 and 50" };
				}
				out.inactiveDim = Math.round(value);
				break;
			case "focusStrength":
				if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
					return { ok: false, error: "focusStrength must be a number between 0 and 100" };
				}
				out.focusStrength = Math.round(value);
				break;
			case "shortcuts": {
				if (!isRecord(value) || !Object.values(value).every((v) => typeof v === "string")) {
					return { ok: false, error: "shortcuts must map command ids to shortcut strings" };
				}
				out.shortcuts = value;
				break;
			}
			case "dockOverrides": {
				if (!isRecord(value) || !Object.values(value).every((v) => v === "right" || v === "bottom")) {
					return { ok: false, error: "dockOverrides must map view ids to 'right' or 'bottom'" };
				}
				out.dockOverrides = value;
				break;
			}
			default:
				return { ok: false, error: `Preference '${key}' cannot be modified via UI MCP.` };
		}
	}
	return { ok: true, value: out as Partial<PrefsSchema> };
};

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const events = yield* Event.Service;
		const kv = yield* Kv.Service;
		const sync = yield* Sync.Service;
		const servers = yield* Servers.Service;
		const defaultClient = yield* Client;
		const crypto = yield* Crypto.Crypto;
		const nextUuid = crypto.randomUUIDv4().pipe(Effect.orDie);

		let httpServer: ReturnType<typeof createServer> | null = null;
		let port: number | null = null;
		let masterToken: string | null = null;
		const saved = yield* kv.get(CONNECT_KV_PACKAGE, CONNECT_KV_KEY);
		let config: DesktopConnectConfig = Option.isSome(saved)
			? decodeConnectConfig(saved.value)
			: DEFAULT_CONNECT_CONFIG;
		let clientCount = 0;
		let latestRows: ReadonlyArray<Servers.Row> = [];

		const bridgeFibers = yield* FiberMap.make<string>();
		const bridgeStates = new Map<string, BridgeRuntimeState>();
		const bridgeActive = new Set<string>();
		const configLock = Semaphore.makeUnsafe(1);

		const sessionTokens = new Map<string, { readonly sessionId: string; readonly threadId?: string | undefined }>();
		const mcpSessions = new Map<string, McpSessionRecord>();
		const pending = new Map<string, Deferred.Deferred<unknown>>();

		const pruneMcpSessions = (now: number) => {
			for (const [id, rec] of mcpSessions.entries()) {
				if (now - rec.lastSeen > MCP_SESSION_TTL_MS) mcpSessions.delete(id);
			}
			while (mcpSessions.size >= MAX_MCP_SESSIONS) {
				const oldest = mcpSessions.keys().next().value;
				if (oldest === undefined) break;
				mcpSessions.delete(oldest);
			}
		};

		const registerSessionToken = (
			token: string,
			info: { readonly sessionId: string; readonly threadId?: string | undefined },
		) => {
			while (sessionTokens.size >= MAX_SESSION_TOKENS) {
				const oldest = sessionTokens.keys().next().value;
				if (oldest === undefined) break;
				sessionTokens.delete(oldest);
			}
			sessionTokens.set(token, info);
		};

		const persistConfig = (next: DesktopConnectConfig) =>
			Effect.gen(function* () {
				config = next;
				yield* kv.set(CONNECT_KV_PACKAGE, CONNECT_KV_KEY, {
					enabled: next.enabled,
					httpEnabled: next.httpEnabled,
					machines: { ...next.machines },
				});
			});

		const machineStatuses = (): ReadonlyArray<UiMcpMachineStatus> =>
			latestRows.map((row) => {
				const eligible = isMachineEligible(row);
				const optedIn = eligible && isMachineOptedIn(config, row.id);
				const computed = computeMachineBridgeState(config, row, bridgeStates.get(row.id));
				const online = row.kind === "local" ? true : row.online;
				return {
					id: row.id,
					name: row.name,
					kind: row.kind,
					...(row.kind === "remote" ? { accessMode: row.accessMode } : {}),
					enabled: optedIn,
					eligible,
					online,
					state: computed.state,
					...(computed.error === undefined ? {} : { error: computed.error }),
				};
			});

		const currentStatus = (): UiMcpStatus => ({
			enabled: config.enabled,
			httpEnabled: config.httpEnabled,
			running: httpServer !== null && port !== null,
			url: httpServer !== null && port !== null ? `http://127.0.0.1:${port}/mcp` : null,
			token: masterToken,
			clientConnected: clientCount > 0,
			machines: machineStatuses(),
		});

		const statusRef = yield* SubscriptionRef.make<UiMcpStatus>(currentStatus());
		const publishStatus = Effect.suspend(() => SubscriptionRef.set(statusRef, currentStatus()));

		const readPrefs = Effect.gen(function* () {
			const rows = yield* sql<{ readonly value: string }>`SELECT value FROM prefs WHERE id = 1`.pipe(Effect.orDie);
			if (rows.length === 0) return DEFAULT_PREFS;
			const decoded = yield* decodePrefs(rows[0]!.value).pipe(Effect.orElseSucceed(() => DEFAULT_PREFS));
			return { ...DEFAULT_PREFS, ...decoded };
		});

		const writePrefs = (next: PrefsSchema) =>
			Effect.gen(function* () {
				const updated = yield* Clock.currentTimeMillis;
				const text = yield* encodePrefs(next).pipe(Effect.orDie);
				yield* sql`
					INSERT INTO prefs (id, value, updated)
					VALUES (1, ${text}, ${updated})
					ON CONFLICT (id) DO UPDATE SET
						value = excluded.value,
						updated = excluded.updated
				`.pipe(Effect.orDie);
			});

		const readStoredTabs = Effect.gen(function* () {
			const rows = yield* sql<{
				readonly id: string;
				readonly pos: number;
				readonly pinned: number;
				readonly label: string | null;
				readonly layout: string;
				readonly focused: string;
				readonly zoomed: string | null;
			}>`SELECT id, pos, pinned, label, layout, focused, zoomed FROM tab ORDER BY pos`.pipe(Effect.orDie);
			return rows.map((row) => ({
				id: row.id,
				pos: row.pos,
				pinned: row.pinned === 1,
				...(row.label === null ? {} : { label: row.label }),
				layout: JSON.parse(row.layout) as LayoutNode,
				focused: row.focused,
				...(row.zoomed === null ? {} : { zoomed: JSON.parse(row.zoomed) as unknown }),
			}));
		});

		const sessionMeta = (sessionId: string) =>
			sql<{
				readonly sessionId: string;
				readonly machineId: string;
				readonly spaceId: string;
				readonly spaceEnv: string | null;
				readonly spaceKind: string | null;
				readonly spaceStatus: string | null;
				readonly projectId: string | null;
				readonly projectName: string | null;
				readonly dir: string;
				readonly hostdir: string | null;
				readonly mainThreadId: string | null;
				readonly title: string | null;
				readonly kind: string;
				readonly accessMode: string;
			}>`
				SELECT
					session.id AS session_id,
					session.machine_id,
					session.space_id,
					space.env AS space_env,
					space.kind AS space_kind,
					space.status AS space_status,
					project.id AS project_id,
					project.name AS project_name,
					session.dir,
					session.hostdir,
					(SELECT thread.id FROM thread WHERE thread.session_id = session.id AND thread.origin_kind = 'main' AND thread.deleted_at IS NULL LIMIT 1) AS main_thread_id,
					(SELECT thread.title FROM thread WHERE thread.session_id = session.id AND thread.origin_kind = 'main' AND thread.deleted_at IS NULL LIMIT 1) AS title,
					machine.kind,
					machine.access_mode
				FROM session
				JOIN machine ON machine.id = session.machine_id
				LEFT JOIN space ON space.machine_id = session.machine_id AND space.id = session.space_id
				LEFT JOIN project ON project.machine_id = space.machine_id AND project.id = space.project_id
				WHERE session.id = ${sessionId} AND session.deleted_at IS NULL
				LIMIT 1
			`.pipe(
				Effect.map((rows) => rows[0]),
				Effect.orDie,
			);

		const threadPlacement = (threadId: string) =>
			sql<{
				readonly spaceId: string;
				readonly dir: string;
				readonly spaceKind: string | null;
				readonly spaceStatus: string | null;
			}>`
				SELECT
					thread.placement_space_id AS space_id,
					thread.placement_dir AS dir,
					space.kind AS space_kind,
					space.status AS space_status
				FROM thread
				JOIN session ON session.id = thread.session_id
				LEFT JOIN space ON space.machine_id = session.machine_id AND space.id = thread.placement_space_id
				WHERE thread.id = ${threadId} AND thread.deleted_at IS NULL AND thread.placement_space_id IS NOT NULL AND thread.placement_dir IS NOT NULL
				LIMIT 1
			`.pipe(
				Effect.map((rows) => rows[0]),
				Effect.orDie,
			);

		const spaceMeta = (machineId: string, spaceId: string) =>
			sql<{
				readonly kind: string | null;
				readonly status: string | null;
			}>`
				SELECT kind, status
				FROM space
				WHERE machine_id = ${machineId} AND id = ${spaceId}
				LIMIT 1
			`.pipe(
				Effect.map((rows) => rows[0]),
				Effect.orDie,
			);

		const threadRuntime = (threadId: string) =>
			sql<{
				readonly modelProvider: string | null;
				readonly modelId: string | null;
				readonly thinkingLevel: string | null;
			}>`
				SELECT model_provider, model_id, thinking_level
				FROM thread
				WHERE id = ${threadId} AND deleted_at IS NULL
				LIMIT 1
			`.pipe(
				Effect.map((rows) => {
					const row = rows[0];
					if (row === undefined) return undefined;
					const model =
						row.modelProvider !== null && row.modelId !== null
							? { provider: row.modelProvider, id: row.modelId }
							: undefined;
					const thinkingLevel =
						row.thinkingLevel !== null && isThinkingLevel(row.thinkingLevel) ? row.thinkingLevel : undefined;
					return { model, thinkingLevel };
				}),
				Effect.orDie,
			);

		const isSessionReadOnly = (sessionId: string) =>
			sessionMeta(sessionId).pipe(
				Effect.map((row) => row !== undefined && row.kind === "remote" && row.accessMode === "member"),
			);

		const resolveSessionMachine = (sessionId: string) =>
			Effect.gen(function* () {
				const meta = yield* sessionMeta(sessionId);
				if (meta !== undefined) return meta.machineId;
				const synced = yield* sync.machineOf(sessionId);
				return Option.isSome(synced) ? synced.value : undefined;
			});

		const clientForMachine = (machineId: string | undefined) =>
			Effect.gen(function* () {
				if (machineId === undefined || machineId === LOCAL_SERVER) {
					return yield* sync.client(LOCAL_SERVER).pipe(Effect.orElseSucceed(() => defaultClient));
				}
				return yield* sync.client(machineId);
			});

		const clientForSession = (sessionId: string, caller: CallerIdentity) =>
			Effect.gen(function* () {
				const machineId = caller.machineId ?? (yield* resolveSessionMachine(sessionId));
				return yield* clientForMachine(machineId);
			});

		const callBridge = (method: string, params: Record<string, unknown>, timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS) =>
			Effect.gen(function* () {
				if (clientCount <= 0) {
					return {
						ok: false,
						why: "disconnected",
						detail: "No desktop UI window is currently connected.",
					} satisfies BridgeError;
				}
				const id = `uimcp_${yield* nextUuid}`;
				const deferred = yield* Deferred.make<unknown>();
				pending.set(id, deferred);
				return yield* Effect.ensuring(
					Effect.gen(function* () {
						yield* events.publish({
							id,
							topic: uiMcpTopics.bridge,
							source: "ui-mcp",
							ephemeral: true,
							payload: { method, params } as Schema.Json,
						});
						return yield* Deferred.await(deferred).pipe(
							Effect.timeoutOrElse({
								duration: Duration.millis(timeoutMs),
								orElse: () =>
									Effect.succeed<BridgeError>({
										ok: false,
										why: "timeout",
										detail: `Desktop UI bridge request '${method}' timed out.`,
									}),
							}),
						);
					}),
					Effect.sync(() => {
						pending.delete(id);
					}),
				);
			});

		// Watch desktop UI client bridge subscriptions: disconnecting immediately unblocks waiting calls.
		const watcherFiber = yield* events.watchers(uiMcpTopics.bridge).pipe(
			Stream.runForEach((count) =>
				Effect.gen(function* () {
					clientCount = count;
					if (count === 0 && pending.size > 0) {
						const failure: BridgeError = {
							ok: false,
							why: "disconnected",
							detail: "Desktop UI client disconnected.",
						};
						for (const deferred of pending.values()) {
							yield* Deferred.succeed(deferred, failure);
						}
						pending.clear();
					}
					yield* publishStatus;
				}),
			),
			Effect.forkScoped,
		);

		// Receive ephemeral replies from the browser bridge and resolve pending Deferreds in O(1).
		const replyFiber = yield* events.subscribe({ topics: [uiMcpTopics.reply] }).pipe(
			Stream.runForEach((item) =>
				Effect.gen(function* () {
					if ("_tag" in item || item.cause === undefined) return;
					const deferred = pending.get(item.cause);
					if (deferred === undefined) return;
					pending.delete(item.cause);
					yield* Deferred.succeed(deferred, item.payload);
				}),
			),
			Effect.forkScoped,
		);

		const checkSessionPin = (caller: CallerIdentity, targetSessionId: string, action: string) =>
			Effect.gen(function* () {
				if (caller.machineId === undefined) return null;
				const targetMachine = yield* resolveSessionMachine(targetSessionId);
				if (targetMachine === undefined) {
					return {
						ok: false,
						why: "unsupported",
						detail: `Cannot verify machine ownership for session '${targetSessionId}'.`,
					} satisfies BridgeError;
				}
				return checkMachinePin(caller.machineId, targetMachine, action);
			});

		const checkMutationAllowed = (caller: CallerIdentity, targetSessionId?: string, action = "mutation") =>
			Effect.gen(function* () {
				const checkId = targetSessionId ?? caller.sessionId;
				if (checkId !== undefined && (yield* isSessionReadOnly(checkId))) {
					return {
						ok: false,
						why: "unsupported",
						detail: "Read-only member sessions cannot mutate the desktop UI.",
					} satisfies BridgeError;
				}
				if (targetSessionId !== undefined) {
					return yield* checkSessionPin(caller, targetSessionId, action);
				}
				return null;
			});

		/**
		 * Resolves the active handoff into a session/thread:
		 * - Checks the thread's latest `user` entry on the host (falling back to mirrored `app.db`
		 *   entries when offline): if it carries `handoff/<entryId>`, that is the active handoff;
		 *   if it doesn't, a human prompted last so handoff clears and `hop` resets to 0.
		 * - Before any user entry exists (e.g. a freshly created empty session), falls back to
		 *   `handoff/session/<sessionId>`.
		 */
		const resolveActiveHandoff = (sessionId: string, threadId?: string | null, callerMachineId?: string) =>
			Effect.gen(function* () {
				const targetThread = threadId ?? (yield* sessionMeta(sessionId))?.mainThreadId ?? null;
				const latestUserId = yield* Effect.gen(function* () {
					const machineId = callerMachineId ?? (yield* resolveSessionMachine(sessionId));
					const client = yield* clientForMachine(machineId);
					const history = yield* client("thread.history", {
						sessionId: SessionID.make(sessionId),
						...(targetThread === null ? {} : { threadId: ThreadID.make(targetThread) }),
					});
					return history.entries.findLast((entry) => entry.role === "user")?.id;
				}).pipe(
					Effect.catch(() =>
						targetThread === null
							? Effect.succeed(undefined)
							: sql<{ readonly id: string }>`
									SELECT id FROM entry
									WHERE thread_id = ${targetThread} AND type = 'user'
									ORDER BY seq DESC
									LIMIT 1
								`.pipe(
									Effect.map((rows) => rows[0]?.id),
									Effect.orDie,
								),
					),
				);
				if (latestUserId !== undefined) {
					const entryHandoff = yield* kv.get("codework", `handoff/${latestUserId}`);
					return Option.isSome(entryHandoff) ? decodeHandoffRecord(entryHandoff.value) : undefined;
				}
				const sessionHandoff = yield* kv.get("codework", `handoff/session/${sessionId}`);
				return Option.isSome(sessionHandoff) ? decodeHandoffRecord(sessionHandoff.value) : undefined;
			});

		const resolveCallerHop = (caller: CallerIdentity) =>
			Effect.gen(function* () {
				if (caller.sessionId === undefined) return 0;
				const active = yield* resolveActiveHandoff(caller.sessionId, caller.threadId, caller.machineId);
				return active?.hop ?? 0;
			});

		const readSessionSnapshot = (
			client: Effect.Success<ReturnType<typeof clientForSession>>,
			sessionId: string,
			threadId: string | undefined,
			limit: number,
		) =>
			Effect.gen(function* () {
				const ref = {
					sessionId: SessionID.make(sessionId),
					...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
				};
				const [info, history] = yield* Effect.all([client("thread.info", ref), client("thread.history", ref)]).pipe(
					Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
				);
				const lastAssistant = history.entries.findLast((entry) => entry.role === "assistant");
				const messages = history.entries.slice(-limit).map(summarizeEntry);
				const error =
					lastAssistant?.error !== undefined
						? lastAssistant.error
						: info.lastRun?.error !== undefined
							? info.lastRun.error
							: undefined;
				return {
					ok: true as const,
					sessionId,
					threadId: info.id,
					...(info.title === undefined ? {} : { title: info.title }),
					runState: info.runState,
					...(info.lastRun?.outcome === undefined ? {} : { outcome: info.lastRun.outcome }),
					...(error === undefined ? {} : { error }),
					lastReply: lastAssistant === undefined ? null : truncateText(entryText(lastAssistant), MAX_REPLY_CHARS),
					messages,
				};
			});

		const waitForSession = (
			client: Effect.Success<ReturnType<typeof clientForSession>>,
			sessionId: string,
			threadId: string | undefined,
			timeoutSec: number,
		) =>
			Effect.gen(function* () {
				const ref = {
					sessionId: SessionID.make(sessionId),
					...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
				};
				const settled = yield* client("thread.wait", ref).pipe(
					Effect.as(true),
					Effect.timeoutOption(Duration.seconds(timeoutSec)),
					Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
				);
				const info = yield* client("thread.info", ref).pipe(
					Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
				);
				if (Option.isNone(settled)) {
					return {
						settled: false as const,
						threadId: info.id,
						runState: info.runState,
					};
				}
				const history = yield* client("thread.history", ref).pipe(
					Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
				);
				const lastAssistant = history.entries.findLast((entry) => entry.role === "assistant");
				const error =
					lastAssistant?.error !== undefined
						? lastAssistant.error
						: info.lastRun?.error !== undefined
							? info.lastRun.error
							: undefined;
				return {
					settled: true as const,
					threadId: info.id,
					runState: info.runState,
					...(info.lastRun?.outcome === undefined ? {} : { outcome: info.lastRun.outcome }),
					...(error === undefined ? {} : { error }),
					reply: lastAssistant === undefined ? null : truncateText(entryText(lastAssistant), MAX_REPLY_CHARS),
				};
			});

		const readResource = (uri: string, caller: CallerIdentity): Effect.Effect<unknown> =>
			Effect.gen(function* () {
				switch (normalizeResourceUri(uri)) {
					case "desktop://self": {
						const sessionId = caller.sessionId ?? null;
						const meta = sessionId === null ? undefined : yield* sessionMeta(sessionId);
						const threadId = caller.threadId ?? meta?.mainThreadId ?? null;
						const tabs = yield* readStoredTabs;
						let paneId: string | null = null;
						let tabId: string | null = null;
						if (sessionId !== null) {
							for (const tab of tabs) {
								const pane = findPaneBySession(tab.layout, sessionId);
								if (pane !== undefined) {
									paneId = pane.id;
									tabId = tab.id;
									break;
								}
							}
						}
						const activeHandoff =
							sessionId === null
								? undefined
								: yield* resolveActiveHandoff(sessionId, threadId, caller.machineId);
						const runtime = threadId === null ? undefined : yield* threadRuntime(threadId);
						const placed = threadId === null ? undefined : yield* threadPlacement(threadId);
						return {
							sessionId,
							threadId,
							paneId,
							tabId,
							machineId: meta?.machineId ?? caller.machineId ?? null,
							readOnly: meta !== undefined && meta.kind === "remote" && meta.accessMode === "member",
							project:
								meta !== undefined && meta.projectId !== null && meta.projectName !== null
									? { id: meta.projectId, name: meta.projectName }
									: null,
							spaceId: placed?.spaceId ?? meta?.spaceId ?? null,
							spaceKind: placed?.spaceKind ?? meta?.spaceKind ?? null,
							spaceStatus: placed?.spaceStatus ?? meta?.spaceStatus ?? null,
							directory: placed?.dir ?? meta?.dir ?? null,
							hostDir: meta?.hostdir ?? null,
							model: runtime?.model ?? null,
							thinkingLevel: runtime?.thinkingLevel ?? null,
							handoff:
								activeHandoff === undefined
									? null
									: {
											sessionId: activeHandoff.fromSessionId,
											threadId: activeHandoff.fromThreadId ?? null,
											title: activeHandoff.fromTitle,
											hop: activeHandoff.hop,
										},
						};
					}
					case "desktop://workspace": {
						if (clientCount > 0) {
							const live = yield* callBridge("workspace.read", {});
							if (isRecord(live) && live.ok === true && "value" in live) return live.value;
						}
						const [tabs, prefs] = yield* Effect.all([readStoredTabs, readPrefs]);
						return {
							activeTabId: prefs.activeTabId ?? tabs[0]?.id ?? null,
							activeRegion: "mp",
							lpOpened: prefs.lpOpened,
							lpWidth: prefs.lpWidth,
							settingsOpen: false,
							workspaceView: null,
							tabs,
						};
					}
					case "desktop://pane/focused": {
						if (clientCount > 0) {
							const live = yield* callBridge("pane.focused", {});
							if (isRecord(live) && live.ok === true && "value" in live) return live.value;
						}
						const [tabs, prefs] = yield* Effect.all([readStoredTabs, readPrefs]);
						const activeTab = tabs.find((t) => t.id === prefs.activeTabId) ?? tabs[0];
						const pane =
							activeTab === undefined ? undefined : findPaneInLayout(activeTab.layout, activeTab.focused);
						return pane === undefined
							? null
							: {
									tabId: activeTab!.id,
									paneId: pane.id,
									kind: pane.kind,
									address: pane.address,
									title: pane.title ?? null,
									maximized: pane.maximized ?? null,
									rp: pane.rp,
									bp: pane.bp,
								};
					}
					case "desktop://controls": {
						const reply = yield* callBridge("snapshot", {});
						if (isRecord(reply) && reply.ok === true && "value" in reply) return reply.value;
						return reply;
					}
					case "desktop://commands": {
						const uiCommands =
							clientCount > 0
								? yield* callBridge("commands.list", {}).pipe(
										Effect.map((reply) =>
											isRecord(reply) && reply.ok === true && Array.isArray(reply.value) ? reply.value : [],
										),
									)
								: [];
						return [...HOST_COMMANDS, ...uiCommands];
					}
					case "desktop://prefs":
						return yield* readPrefs;
					default:
						return { error: `Unknown resource URI: ${uri}` };
				}
			});

		const resolveRepoTarget = (
			args: Record<string, unknown>,
			caller: CallerIdentity,
			action: string,
		): Effect.Effect<
			| {
					readonly ok: true;
					readonly machineId: string | undefined;
					readonly projectId: string | undefined;
					readonly directory: AbsolutePath;
			  }
			| BridgeError
		> =>
			Effect.gen(function* () {
				const requestedMachine = asString(args.machineId);
				const pinError = checkMachinePin(caller.machineId, requestedMachine, action);
				if (pinError !== null) return pinError;
				const callerMeta = caller.sessionId === undefined ? undefined : yield* sessionMeta(caller.sessionId);
				let machineId = requestedMachine ?? caller.machineId ?? callerMeta?.machineId;
				const directoryArg = asString(args.directory) ?? asString(args.cwd) ?? asString(args.path);
				const projectIdArg = asString(args.projectId);

				if (directoryArg !== undefined) {
					const decoded = yield* decodePath(directoryArg).pipe(Effect.option);
					if (Option.isNone(decoded)) {
						return {
							ok: false,
							why: "failed",
							detail: `${action} requires an absolute directory path.`,
						} satisfies BridgeError;
					}
					return { ok: true, machineId, projectId: projectIdArg, directory: decoded.value };
				}

				if (projectIdArg !== undefined) {
					const projRows =
						machineId !== undefined
							? yield* sql<{ readonly machineId: string }>`
									SELECT machine_id FROM project WHERE machine_id = ${machineId} AND id = ${projectIdArg} AND deleted_at IS NULL LIMIT 1
								`.pipe(Effect.orDie)
							: yield* sql<{ readonly machineId: string }>`
									SELECT machine_id FROM project
									WHERE id = ${projectIdArg} AND deleted_at IS NULL
									ORDER BY machine_id = ${LOCAL_SERVER} DESC
									LIMIT 1
								`.pipe(Effect.orDie);
					if (projRows.length === 0) {
						if (machineId !== undefined && caller.machineId !== undefined) {
							const other = yield* sql<{ readonly machineId: string }>`
								SELECT machine_id FROM project WHERE id = ${projectIdArg} AND deleted_at IS NULL LIMIT 1
							`.pipe(Effect.orDie);
							const projPin = checkMachinePin(caller.machineId, other[0]?.machineId, action);
							if (projPin !== null) return projPin;
						}
						return {
							ok: false,
							why: "unsupported",
							detail: `Project '${projectIdArg}' was not found.`,
						} satisfies BridgeError;
					}
					const projectMachineId = projRows[0]!.machineId;
					machineId = projectMachineId;
					const rows = yield* sql<{ readonly location: string }>`
						SELECT location FROM space
						WHERE machine_id = ${projectMachineId} AND project_id = ${projectIdArg} AND env IS NULL AND deleted_at IS NULL
						ORDER BY kind = 'primary' DESC, created_at ASC
						LIMIT 1
					`.pipe(Effect.orDie);
					const location = rows[0]?.location;
					if (location === undefined) {
						return {
							ok: false,
							why: "unsupported",
							detail: `Project '${projectIdArg}' has no local host directory.`,
						} satisfies BridgeError;
					}
					const decoded = yield* decodePath(location).pipe(Effect.option);
					if (Option.isNone(decoded)) {
						return {
							ok: false,
							why: "failed",
							detail: `Invalid project directory '${location}'.`,
						} satisfies BridgeError;
					}
					return { ok: true, machineId, projectId: projectIdArg, directory: decoded.value };
				}

				if (callerMeta === undefined) {
					return {
						ok: false,
						why: "failed",
						detail: `${action} requires directory or projectId.`,
					} satisfies BridgeError;
				}
				if (requestedMachine !== undefined && requestedMachine !== callerMeta.machineId) {
					return {
						ok: false,
						why: "failed",
						detail: `${action} targeting machine '${requestedMachine}' cannot inherit the caller's directory from '${callerMeta.machineId}'. Pass directory or projectId.`,
					} satisfies BridgeError;
				}
				const inheritedDir = callerMeta.hostdir ?? (callerMeta.spaceEnv === null ? callerMeta.dir : null);
				if (inheritedDir === null) {
					return {
						ok: false,
						why: "failed",
						detail: `Caller session has no host directory for ${action}. Pass directory or projectId.`,
					} satisfies BridgeError;
				}
				const decoded = yield* decodePath(inheritedDir).pipe(Effect.option);
				if (Option.isNone(decoded)) {
					return {
						ok: false,
						why: "failed",
						detail: `Invalid directory '${inheritedDir}'.`,
					} satisfies BridgeError;
				}
				return {
					ok: true,
					machineId,
					projectId: callerMeta.projectId ?? undefined,
					directory: decoded.value,
				};
			});

		const clampTerminalWaitMs = (raw: unknown, fallback: number): number => {
			const parsed = asNumber(raw);
			const value = parsed === undefined ? fallback : parsed;
			return Math.max(0, Math.min(MAX_TERMINAL_WAIT_MS, Math.floor(value)));
		};

		const formatTerminalWriteData = (data: string, enter: boolean): string => {
			if (!enter) return data;
			if (data.endsWith("\r")) return data;
			if (data.endsWith("\n")) return `${data.slice(0, -1)}\r`;
			return `${data}\r`;
		};

		const formatTerminalSummary = (info: TerminalInfo, index: number) => ({
			id: info.id,
			label: `Terminal ${index + 1}`,
			spaceId: info.spaceId,
			cwd: info.cwd,
			shell: info.shell,
			cols: info.cols,
			rows: info.rows,
			status: info.status,
			...(info.title === undefined ? {} : { title: info.title }),
			...(info.busy === undefined ? {} : { busy: info.busy }),
			...(info.process === undefined ? {} : { process: info.process }),
			...(info.exitCode === undefined ? {} : { exitCode: info.exitCode }),
		});

		const resolveTerminalSpaceTarget = (
			args: Record<string, unknown>,
			caller: CallerIdentity,
			action: string,
		): Effect.Effect<
			| {
					readonly ok: true;
					readonly machineId: string;
					readonly spaceId: string;
					readonly sessionId?: string | undefined;
					readonly directory?: string | undefined;
			  }
			| BridgeError
		> =>
			Effect.gen(function* () {
				const requestedMachine = asString(args.machineId)?.trim() || undefined;
				const pinError = checkMachinePin(caller.machineId, requestedMachine, action);
				if (pinError !== null) return pinError;

				const requestedSessionId = asString(args.sessionId)?.trim() || undefined;
				const requestedSpaceId = asString(args.spaceId)?.trim() || undefined;

				const resolveFromSession = (sid: string, tid?: string) =>
					Effect.gen(function* () {
						const sessionPin = yield* checkSessionPin(caller, sid, action);
						if (sessionPin !== null) return sessionPin;
						const meta = yield* sessionMeta(sid);
						if (meta === undefined) {
							return {
								ok: false,
								why: "failed",
								detail: `Session '${sid}' was not found.`,
							} satisfies BridgeError;
						}
						const placement = tid !== undefined ? yield* threadPlacement(tid) : undefined;
						const spaceId = placement?.spaceId ?? meta.spaceId;
						const directory = placement?.dir ?? meta.dir;
						if (spaceId === null) {
							return {
								ok: false,
								why: "unsupported",
								detail: `Session '${sid}' has no space attached for ${action}.`,
							} satisfies BridgeError;
						}
						return {
							ok: true as const,
							machineId: meta.machineId,
							spaceId,
							sessionId: sid,
							...(directory === null ? {} : { directory }),
						};
					});

				if (requestedSessionId !== undefined) {
					return yield* resolveFromSession(requestedSessionId, asString(args.threadId));
				}

				if (requestedSpaceId !== undefined) {
					const explicitMachine = requestedMachine ?? caller.machineId;
					const rows =
						explicitMachine !== undefined
							? yield* sql<{ readonly machineId: string; readonly location: string }>`
									SELECT machine_id, location FROM space
									WHERE machine_id = ${explicitMachine} AND id = ${requestedSpaceId} AND deleted_at IS NULL
									LIMIT 1
								`.pipe(Effect.orDie)
							: yield* sql<{ readonly machineId: string; readonly location: string }>`
									SELECT machine_id, location FROM space
									WHERE id = ${requestedSpaceId} AND deleted_at IS NULL
									ORDER BY machine_id = ${LOCAL_SERVER} DESC
									LIMIT 1
								`.pipe(Effect.orDie);
					const row = rows[0];
					if (row === undefined) {
						return {
							ok: false,
							why: "failed",
							detail: `Space '${requestedSpaceId}' was not found.`,
						} satisfies BridgeError;
					}
					const spacePin = checkMachinePin(caller.machineId, row.machineId, action);
					if (spacePin !== null) return spacePin;
					return {
						ok: true as const,
						machineId: row.machineId,
						spaceId: requestedSpaceId,
						directory: row.location,
					};
				}

				if (caller.sessionId !== undefined) {
					return yield* resolveFromSession(caller.sessionId, caller.threadId);
				}

				// Unbound caller: inherit the focused session pane when one is open.
				if (clientCount > 0) {
					const focused = yield* callBridge("pane.focused", {}).pipe(Effect.orElseSucceed(() => null));
					const address =
						isRecord(focused) && focused.ok === true && isRecord(focused.value)
							? asString(focused.value.address)
							: undefined;
					if (address !== undefined && address.startsWith("codework://session/")) {
						const rest = (address.split("?")[0] ?? address).slice("codework://session/".length);
						const [focusedSid, focusedTid] = rest.split("/");
						if (focusedSid !== undefined && focusedSid.trim() !== "") {
							return yield* resolveFromSession(focusedSid.trim(), focusedTid?.trim() || undefined);
						}
					}
				}

				return {
					ok: false,
					why: "failed",
					detail: `${action} requires sessionId or spaceId when no caller or focused session is active.`,
				} satisfies BridgeError;
			});

		const runHostCommand = (
			id: string,
			args: Record<string, unknown>,
			caller: CallerIdentity,
		): Effect.Effect<unknown> =>
			Effect.gen(function* () {
				switch (id) {
					case "models.list": {
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "models.list");
						if (pinError !== null) return pinError;
						const machineId = requestedMachine ?? caller.machineId;
						const hostDirRaw = asString(args.hostDir);
						const hostDir =
							hostDirRaw === undefined
								? undefined
								: yield* decodePath(hostDirRaw).pipe(Effect.mapError((e) => String(e)));
						const client = yield* clientForMachine(machineId).pipe(Effect.mapError((e) => e.message));
						const listed = yield* client("model.list", hostDir === undefined ? {} : { hostDir }).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);
						return { ok: true, ...listed };
					}

					case "session.configure": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "session.configure requires sessionId." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId, "session.configure");
						if (denied !== null) return denied;
						const modelArg = isRecord(args.model)
							? { provider: asString(args.model.provider), id: asString(args.model.id) }
							: undefined;
						const model =
							modelArg !== undefined && modelArg.provider !== undefined && modelArg.id !== undefined
								? { provider: modelArg.provider, id: modelArg.id }
								: undefined;
						const thinkingLevel = asString(args.thinkingLevel);
						if (model === undefined && thinkingLevel === undefined) {
							return {
								ok: false,
								why: "failed",
								detail: "session.configure requires at least model or thinkingLevel.",
							};
						}
						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));
						yield* client("thread.configure", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
							runtime: {
								...(model === undefined ? {} : { model }),
								...(thinkingLevel === undefined
									? {}
									: {
											thinkingLevel: thinkingLevel as
												| "off"
												| "minimal"
												| "low"
												| "medium"
												| "high"
												| "xhigh"
												| "max",
										}),
							},
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);
						yield* sync.settle(sessionId);
						return {
							ok: true,
							sessionId,
							...(threadId === undefined ? {} : { threadId }),
							...(model === undefined ? {} : { model }),
							...(thinkingLevel === undefined ? {} : { thinkingLevel }),
						};
					}

					case "session.create": {
						const denied = yield* checkMutationAllowed(caller, undefined, "session.create");
						if (denied !== null) return denied;
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "session.create");
						if (pinError !== null) return pinError;
						const nextHop = caller.sessionId === undefined ? 0 : (yield* resolveCallerHop(caller)) + 1;
						if (nextHop > MAX_HANDOFF_HOPS) {
							return {
								ok: false,
								why: "failed",
								detail: `Agent handoff hop cap (${MAX_HANDOFF_HOPS}) exceeded.`,
							};
						}
						const callerMeta = caller.sessionId === undefined ? undefined : yield* sessionMeta(caller.sessionId);
						const callerThreadId = caller.threadId ?? callerMeta?.mainThreadId ?? null;
						const callerRuntime = callerThreadId === null ? undefined : yield* threadRuntime(callerThreadId);
						let machineId = requestedMachine ?? caller.machineId ?? callerMeta?.machineId;
						const title = asString(args.title);
						const promptText = asString(args.prompt) ?? asString(args.text);
						const promptSkills = asStringArray(args.skills);
						const where = asString(args.where) ?? "background";
						const focus = asBoolean(args.focus) ?? false;
						const directoryArg = asString(args.directory) ?? asString(args.cwd) ?? asString(args.path);
						const projectIdArg = asString(args.projectId);
						const wantMemory = asBoolean(args.memory) === true;
						const branchArg = asString(args.branch)?.trim() || undefined;
						const baseRefArg = asString(args.baseRef)?.trim() || undefined;
						const startFromRemoteArg = asBoolean(args.startFromRemote);
						const parsedWorktree = parseWorktreeSpec(args.worktree, {
							baseRef: baseRefArg,
							branch: branchArg,
							startFromRemote: startFromRemoteArg,
						});
						if (!parsedWorktree.ok) {
							return { ok: false, why: "failed", detail: parsedWorktree.error };
						}
						const worktreeSpec = parsedWorktree.value;
						const thinkingLevelArg = asString(args.thinkingLevel);
						if (thinkingLevelArg !== undefined && !isThinkingLevel(thinkingLevelArg)) {
							return {
								ok: false,
								why: "failed",
								detail: `Invalid thinkingLevel '${thinkingLevelArg}'.`,
							};
						}
						const modelArg = isRecord(args.model)
							? { provider: asString(args.model.provider), id: asString(args.model.id) }
							: undefined;
						const explicitModel =
							modelArg !== undefined && modelArg.provider !== undefined && modelArg.id !== undefined
								? { provider: modelArg.provider, id: modelArg.id }
								: undefined;
						const model = explicitModel ?? callerRuntime?.model;
						const thinkingLevel = thinkingLevelArg ?? callerRuntime?.thinkingLevel;

						if (wantMemory && (directoryArg !== undefined || projectIdArg !== undefined)) {
							return {
								ok: false,
								why: "failed",
								detail: "session.create cannot combine memory: true with directory or projectId.",
							};
						}
						if (
							wantMemory &&
							(worktreeSpec !== undefined || branchArg !== undefined || baseRefArg !== undefined)
						) {
							return {
								ok: false,
								why: "failed",
								detail: "session.create cannot combine memory: true with worktree, branch, or baseRef.",
							};
						}

						let projectMachineId: string | undefined;
						if (projectIdArg !== undefined) {
							if (machineId !== undefined) {
								const proj = yield* sql<{ readonly machineId: string }>`
									SELECT machine_id FROM project WHERE machine_id = ${machineId} AND id = ${projectIdArg} AND deleted_at IS NULL LIMIT 1
								`.pipe(Effect.orDie);
								if (proj.length === 0) {
									if (caller.machineId !== undefined) {
										const other = yield* sql<{ readonly machineId: string }>`
											SELECT machine_id FROM project WHERE id = ${projectIdArg} AND deleted_at IS NULL LIMIT 1
										`.pipe(Effect.orDie);
										const projPin = checkMachinePin(caller.machineId, other[0]?.machineId, "session.create");
										if (projPin !== null) return projPin;
									}
									return {
										ok: false,
										why: "unsupported",
										detail: `Project '${projectIdArg}' was not found on machine '${machineId}'.`,
									};
								}
								projectMachineId = proj[0]!.machineId;
							} else {
								const proj = yield* sql<{ readonly machineId: string }>`
									SELECT machine_id FROM project
									WHERE id = ${projectIdArg} AND deleted_at IS NULL
									ORDER BY machine_id = ${LOCAL_SERVER} DESC
									LIMIT 1
								`.pipe(Effect.orDie);
								if (proj.length === 0) {
									return {
										ok: false,
										why: "unsupported",
										detail: `Project '${projectIdArg}' was not found.`,
									};
								}
								projectMachineId = proj[0]!.machineId;
								machineId = projectMachineId;
							}
						}

						type SessionPlace =
							| {
									readonly sandbox: { readonly driver: "memory" };
									readonly project: { readonly name: "Memory" };
							  }
							| { readonly directory: AbsolutePath; readonly hostDir?: AbsolutePath };
						let place: SessionPlace;
						if (wantMemory) {
							place = { sandbox: { driver: "memory" }, project: { name: "Memory" } };
						} else if (directoryArg !== undefined) {
							const decoded = yield* decodePath(directoryArg).pipe(Effect.mapError((e) => String(e)));
							place = { directory: decoded, hostDir: decoded };
						} else if (projectIdArg !== undefined && projectMachineId !== undefined) {
							const rows = yield* sql<{ readonly location: string }>`
								SELECT location FROM space
								WHERE machine_id = ${projectMachineId} AND project_id = ${projectIdArg} AND env IS NULL AND deleted_at IS NULL
								ORDER BY kind = 'primary' DESC, created_at ASC
								LIMIT 1
							`.pipe(Effect.orDie);
							const location = rows[0]?.location;
							if (location === undefined) {
								return {
									ok: false,
									why: "unsupported",
									detail: `Project '${projectIdArg}' has no local host directory. Pass directory explicitly, or memory: true if the user asked for an in-memory session.`,
								};
							}
							const decoded = yield* decodePath(location).pipe(Effect.mapError((e) => String(e)));
							place = { directory: decoded, hostDir: decoded };
						} else if (callerMeta === undefined) {
							return {
								ok: false,
								why: "failed",
								detail:
									"session.create requires directory or projectId (or memory: true if the user explicitly asked for an in-memory session).",
							};
						} else if (requestedMachine !== undefined && requestedMachine !== callerMeta.machineId) {
							return {
								ok: false,
								why: "failed",
								detail: `session.create targeting machine '${requestedMachine}' cannot inherit the caller's directory from '${callerMeta.machineId}'. Pass directory or projectId, or memory: true if the user explicitly asked for an in-memory session.`,
							};
						} else {
							const inheritedDir =
								worktreeSpec !== undefined
									? (callerMeta.hostdir ?? (callerMeta.spaceEnv === null ? callerMeta.dir : null))
									: callerMeta.spaceEnv === null
										? callerMeta.dir
										: callerMeta.hostdir;
							if (inheritedDir === null) {
								return {
									ok: false,
									why: "failed",
									detail:
										"Caller session has no host directory to inherit (it is in a memory or sandbox space). Pass directory or projectId, or memory: true if the user explicitly asked for an in-memory session.",
								};
							}
							const decodedDir = yield* decodePath(inheritedDir).pipe(Effect.mapError((e) => String(e)));
							const decodedHostDir =
								callerMeta.hostdir === null
									? undefined
									: yield* decodePath(callerMeta.hostdir).pipe(Effect.mapError((e) => String(e)));
							place = {
								directory: decodedDir,
								...(decodedHostDir === undefined ? {} : { hostDir: decodedHostDir }),
							};
						}

						const client = yield* clientForMachine(machineId).pipe(Effect.mapError((e) => e.message));

						const created = yield* client("session.create", {
							...place,
							...(title === undefined ? {} : { title }),
							...(worktreeSpec !== undefined
								? { worktree: worktreeSpec }
								: {
										...(branchArg === undefined ? {} : { branch: branchArg }),
										...(baseRefArg === undefined ? {} : { baseRef: baseRefArg }),
									}),
							runtime: {
								...(model === undefined ? {} : { model }),
								...(thinkingLevel === undefined ? {} : { thinkingLevel }),
							},
						}).pipe(Effect.mapError(toHostFailure));

						const sessionId = created.session.id;
						const threadId = created.id;
						const shouldWait = asBoolean(args.wait) === true;
						const waitTimeoutSec = clampWaitTimeout(args.timeout);
						yield* sync.claim(sessionId, machineId);
						yield* sync.settle(sessionId);
						const resolvedMachineId = machineId ?? LOCAL_SERVER;
						const createdSpace = yield* spaceMeta(resolvedMachineId, created.session.spaceId);

						let provenance: HandoffRecord | undefined;
						if (caller.sessionId !== undefined) {
							provenance = {
								fromSessionId: caller.sessionId,
								...(callerThreadId === null ? {} : { fromThreadId: callerThreadId }),
								fromTitle: callerMeta?.title ?? caller.sessionId,
								hop: nextHop,
							};
							yield* kv.set("codework", `handoff/session/${sessionId}`, provenance);
						}

						const hasPrompt = promptText !== undefined && promptText.trim() !== "";
						if (hasPrompt) {
							const messageId = MessageID.make(yield* nextUuid);
							if (provenance !== undefined) {
								yield* kv.set("codework", `handoff/${messageId}`, provenance);
								yield* events.publish({
									topic: uiMcpTopics.handoff,
									source: "ui-mcp",
									ephemeral: true,
									payload: { sessionId, threadId, messageId, ...provenance } as Schema.Json,
								});
							}
							yield* client("thread.prompt", {
								sessionId,
								id: messageId,
								text: promptText,
								...(promptSkills === undefined ? {} : { skills: promptSkills }),
							}).pipe(
								Effect.mapError((e) =>
									"message" in e && typeof e.message === "string" ? e.message : String(e),
								),
							);
						}

						if (where !== "background" && clientCount > 0) {
							yield* callBridge("open", {
								address: `codework://session/${sessionId}`,
								where,
								focus,
							});
						}

						const createdBase = {
							ok: true as const,
							sessionId,
							threadId,
							address: `codework://session/${sessionId}`,
							where,
							machineId: resolvedMachineId,
							project: created.session.project ?? null,
							spaceId: created.session.spaceId,
							spaceKind: createdSpace?.kind ?? (worktreeSpec !== undefined ? "linked" : "primary"),
							spaceStatus: createdSpace?.status ?? "active",
							directory: created.session.directory,
							hostDir: created.session.hostDir ?? null,
							sandbox: created.session.sandbox?.driver ?? "local",
							model: created.model ?? null,
							thinkingLevel: created.thinkingLevel ?? null,
						};

						if (hasPrompt && shouldWait) {
							const waited = yield* waitForSession(client, sessionId, threadId, waitTimeoutSec);
							return {
								...createdBase,
								threadId: waited.threadId,
								...(waited.settled
									? {
											runState: waited.runState,
											...(waited.outcome === undefined ? {} : { outcome: waited.outcome }),
											...(waited.error === undefined ? {} : { error: waited.error }),
											reply: waited.reply,
										}
									: {
											timedOut: true,
											runState: waited.runState,
										}),
							};
						}

						return createdBase;
					}

					case "session.prompt": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const text = asString(args.text) ?? asString(args.prompt);
						const skills = asStringArray(args.skills);
						const delivery = asString(args.delivery);
						const shouldWait = asBoolean(args.wait) === true;
						const waitTimeoutSec = clampWaitTimeout(args.timeout);
						if (sessionId === undefined || text === undefined || text.trim() === "") {
							return {
								ok: false,
								why: "failed",
								detail: "session.prompt requires non-empty sessionId and text.",
							};
						}
						const denied = yield* checkMutationAllowed(caller, sessionId, "session.prompt");
						if (denied !== null) return denied;

						const nextHop = caller.sessionId === undefined ? 0 : (yield* resolveCallerHop(caller)) + 1;
						if (nextHop > MAX_HANDOFF_HOPS) {
							return {
								ok: false,
								why: "failed",
								detail: `Agent handoff hop cap (${MAX_HANDOFF_HOPS}) exceeded.`,
							};
						}

						const messageId = MessageID.make(yield* nextUuid);
						let provenance: HandoffRecord | undefined;
						if (caller.sessionId !== undefined) {
							const fromMeta = yield* sessionMeta(caller.sessionId);
							const fromThreadId = caller.threadId ?? fromMeta?.mainThreadId ?? undefined;
							provenance = {
								fromSessionId: caller.sessionId,
								...(fromThreadId === undefined ? {} : { fromThreadId }),
								fromTitle: fromMeta?.title ?? caller.sessionId,
								hop: nextHop,
							};
							yield* kv.set("codework", `handoff/${messageId}`, provenance);
							yield* kv.set("codework", `handoff/session/${sessionId}`, provenance);
							yield* events.publish({
								topic: uiMcpTopics.handoff,
								source: "ui-mcp",
								ephemeral: true,
								payload: {
									sessionId,
									...(threadId === undefined ? {} : { threadId }),
									messageId,
									...provenance,
								} as Schema.Json,
							});
						}

						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));
						yield* client("thread.prompt", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
							id: messageId,
							text,
							...(skills === undefined ? {} : { skills }),
							...(delivery === "steer" || delivery === "followUp" ? { delivery } : {}),
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);

						if (shouldWait) {
							const waited = yield* waitForSession(client, sessionId, threadId, waitTimeoutSec);
							return {
								ok: true,
								sessionId,
								threadId: waited.threadId,
								messageId,
								...(provenance === undefined ? {} : { provenance }),
								...(waited.settled
									? {
											runState: waited.runState,
											...(waited.outcome === undefined ? {} : { outcome: waited.outcome }),
											...(waited.error === undefined ? {} : { error: waited.error }),
											reply: waited.reply,
										}
									: {
											timedOut: true,
											runState: waited.runState,
										}),
							};
						}

						return {
							ok: true,
							sessionId,
							...(threadId === undefined ? {} : { threadId }),
							messageId,
							...(provenance === undefined ? {} : { provenance }),
						};
					}

					case "session.read": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const limit = clampReadLimit(args.limit);
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "session.read requires sessionId." };
						}
						const pinError = yield* checkSessionPin(caller, sessionId, "session.read");
						if (pinError !== null) return pinError;
						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));
						return yield* readSessionSnapshot(client, sessionId, threadId, limit);
					}

					case "session.wait": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const timeoutSec = clampWaitTimeout(args.timeout);
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "session.wait requires sessionId." };
						}
						const pinError = yield* checkSessionPin(caller, sessionId, "session.wait");
						if (pinError !== null) return pinError;
						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));
						const waited = yield* waitForSession(client, sessionId, threadId, timeoutSec);
						if (!waited.settled) {
							return {
								ok: false,
								why: "timeout",
								sessionId,
								threadId: waited.threadId,
								runState: waited.runState,
								detail: `Timed out after ${timeoutSec}s waiting for session '${sessionId}' to settle.`,
							};
						}
						return {
							ok: true,
							sessionId,
							threadId: waited.threadId,
							runState: waited.runState,
							...(waited.outcome === undefined ? {} : { outcome: waited.outcome }),
							...(waited.error === undefined ? {} : { error: waited.error }),
							reply: waited.reply,
						};
					}

					case "session.draft": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const text = asString(args.text) ?? asString(args.prompt);
						if (sessionId === undefined || text === undefined) {
							return { ok: false, why: "failed", detail: "session.draft requires sessionId and text." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId, "session.draft");
						if (denied !== null) return denied;
						const key = threadId === undefined ? sessionId : `${sessionId}/${threadId}`;
						yield* kv.set("codework", `draft/${key}`, text);
						if (clientCount > 0) {
							yield* callBridge("draft.sync", { key, text });
						}
						return { ok: true, key, length: text.length };
					}

					case "session.stop": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "session.stop requires sessionId." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId, "session.stop");
						if (denied !== null) return denied;
						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));
						yield* client("thread.interrupt", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);
						return { ok: true, sessionId, ...(threadId === undefined ? {} : { threadId }) };
					}

					case "session.relink": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "session.relink requires sessionId." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId, "session.relink");
						if (denied !== null) return denied;
						const useMainCheckout = asBoolean(args.useMainCheckout) === true;
						const directoryArg = asString(args.directory) ?? asString(args.cwd) ?? asString(args.path);
						const parsedWorktree = parseWorktreeSpec(args.worktree, {
							baseRef: asString(args.baseRef)?.trim() || undefined,
							branch: asString(args.branch)?.trim() || undefined,
							startFromRemote: asBoolean(args.startFromRemote),
						});
						if (!parsedWorktree.ok) {
							return { ok: false, why: "failed", detail: parsedWorktree.error };
						}
						const worktreeSpec = parsedWorktree.value;
						if (worktreeSpec !== undefined && (useMainCheckout || directoryArg !== undefined)) {
							return {
								ok: false,
								why: "failed",
								detail: "session.relink cannot combine worktree with directory or useMainCheckout.",
							};
						}
						let directory = directoryArg;
						if (useMainCheckout) {
							const meta = yield* sessionMeta(sessionId);
							if (meta?.hostdir == null) {
								return {
									ok: false,
									why: "failed",
									detail: `Session '${sessionId}' has no main checkout hostDir to relink to.`,
								};
							}
							directory = meta.hostdir;
						}
						if (directory === undefined && worktreeSpec === undefined) {
							return {
								ok: false,
								why: "failed",
								detail: "session.relink requires directory, useMainCheckout: true, or worktree.",
							};
						}
						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));
						const relinked = yield* client("session.relink", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
							...(directory === undefined ? {} : { directory }),
							...(worktreeSpec === undefined ? {} : { worktree: worktreeSpec }),
						}).pipe(Effect.mapError(toHostFailure));
						yield* sync.settle(sessionId);
						const nextSpaceId = relinked.placement?.spaceId ?? relinked.session.spaceId;
						const nextDirectory = relinked.placement?.directory ?? relinked.session.directory;
						return {
							ok: true,
							sessionId,
							threadId: relinked.id,
							spaceId: nextSpaceId,
							directory: nextDirectory,
						};
					}

					case "thread.fork": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const where = asString(args.where) ?? "background";
						const focus = asBoolean(args.focus) ?? false;
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "thread.fork requires sessionId." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId, "thread.fork");
						if (denied !== null) return denied;
						const parsedWorktree = parseWorktreeSpec(args.worktree, {
							baseRef: asString(args.baseRef)?.trim() || undefined,
							branch: asString(args.branch)?.trim() || undefined,
							startFromRemote: asBoolean(args.startFromRemote),
						});
						if (!parsedWorktree.ok) {
							return { ok: false, why: "failed", detail: parsedWorktree.error };
						}
						const worktreeSpec = parsedWorktree.value;

						const client = yield* clientForSession(sessionId, caller).pipe(Effect.mapError((e) => e.message));

						let entryId = asString(args.entryId);
						if (entryId === undefined) {
							const meta = yield* sessionMeta(sessionId);
							const targetThread = threadId ?? meta?.mainThreadId;
							if (targetThread !== null && targetThread !== undefined) {
								const rows = yield* sql<{ readonly id: string }>`
									SELECT id FROM entry WHERE thread_id = ${targetThread} ORDER BY seq DESC LIMIT 1
								`.pipe(Effect.orDie);
								entryId = rows[0]?.id;
							}
							if (entryId === undefined) {
								const history = yield* client("thread.history", {
									sessionId: SessionID.make(sessionId),
									...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
								}).pipe(Effect.mapError(toHostFailure));
								entryId = history.entries.at(-1)?.id;
							}
						}
						if (entryId === undefined) {
							return { ok: false, why: "failed", detail: "No committed history entry found to fork from." };
						}

						const forked = yield* client("thread.fork", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
							entryId,
							...(worktreeSpec === undefined ? {} : { worktree: worktreeSpec }),
						}).pipe(Effect.mapError(toHostFailure));
						yield* sync.settle(sessionId);

						const address = `codework://session/${sessionId}/${forked.thread.id}`;
						if (where !== "background" && clientCount > 0) {
							yield* callBridge("open", { address, where, focus });
						}
						return {
							ok: true,
							sessionId,
							threadId: forked.thread.id,
							spaceId: forked.thread.placement?.spaceId ?? forked.thread.session.spaceId,
							directory: forked.thread.placement?.directory ?? forked.thread.session.directory,
							address,
							where,
						};
					}

					case "git.branches": {
						const target = yield* resolveRepoTarget(args, caller, "git.branches");
						if (!target.ok) return target;
						const client = yield* clientForMachine(target.machineId).pipe(Effect.mapError((e) => e.message));
						const info = yield* client("git.branches", { directory: target.directory }).pipe(
							Effect.mapError(toHostFailure),
						);
						return { ok: true, directory: target.directory, ...info };
					}

					case "git.checkout": {
						const branch = asString(args.branch)?.trim();
						if (branch === undefined || branch === "") {
							return { ok: false, why: "failed", detail: "git.checkout requires a non-empty branch." };
						}
						const denied = yield* checkMutationAllowed(caller, undefined, "git.checkout");
						if (denied !== null) return denied;
						const target = yield* resolveRepoTarget(args, caller, "git.checkout");
						if (!target.ok) return target;
						const create = asBoolean(args.create);
						const startPoint = asString(args.startPoint)?.trim() || undefined;
						const client = yield* clientForMachine(target.machineId).pipe(Effect.mapError((e) => e.message));
						const switched = yield* client("git.checkout", {
							directory: target.directory,
							branch,
							...(create === undefined ? {} : { create }),
							...(startPoint === undefined ? {} : { startPoint }),
						}).pipe(Effect.mapError(toHostFailure));
						return { ok: true, directory: target.directory, branch: switched.branch };
					}

					case "worktree.list": {
						const target = yield* resolveRepoTarget(args, caller, "worktree.list");
						if (!target.ok) return target;
						const client = yield* clientForMachine(target.machineId).pipe(Effect.mapError((e) => e.message));
						const worktrees = yield* client("worktree.list", {
							...(target.projectId === undefined ? {} : { projectId: target.projectId }),
							directory: target.directory,
						}).pipe(Effect.mapError(toHostFailure));
						return { ok: true, directory: target.directory, worktrees };
					}

					case "worktree.create": {
						const denied = yield* checkMutationAllowed(caller, undefined, "worktree.create");
						if (denied !== null) return denied;
						const target = yield* resolveRepoTarget(args, caller, "worktree.create");
						if (!target.ok) return target;
						const baseRef = asString(args.baseRef)?.trim() || undefined;
						const branch = asString(args.branch)?.trim() || undefined;
						const name = asString(args.name)?.trim() || undefined;
						const startFromRemote = asBoolean(args.startFromRemote);
						const attachExisting = asBoolean(args.attachExisting);
						const client = yield* clientForMachine(target.machineId).pipe(Effect.mapError((e) => e.message));
						const created = yield* client("worktree.create", {
							directory: target.directory,
							hostDir: target.directory,
							...(baseRef === undefined ? {} : { baseRef }),
							...(branch === undefined ? {} : { branch }),
							...(name === undefined ? {} : { name }),
							...(startFromRemote === undefined ? {} : { startFromRemote }),
							...(attachExisting === undefined ? {} : { attachExisting }),
						}).pipe(Effect.mapError(toHostFailure));
						return { ok: true, ...created };
					}

					case "worktree.remove": {
						const denied = yield* checkMutationAllowed(caller, undefined, "worktree.remove");
						if (denied !== null) return denied;
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "worktree.remove");
						if (pinError !== null) return pinError;
						const spaceId = asString(args.spaceId)?.trim() || undefined;
						const directoryArg = asString(args.directory) ?? asString(args.path);
						if (spaceId === undefined && directoryArg === undefined) {
							return { ok: false, why: "failed", detail: "worktree.remove requires spaceId or directory." };
						}
						const decodedDir =
							directoryArg === undefined
								? undefined
								: yield* decodePath(directoryArg).pipe(Effect.mapError((e) => String(e)));
						const callerMeta = caller.sessionId === undefined ? undefined : yield* sessionMeta(caller.sessionId);
						const machineId = requestedMachine ?? caller.machineId ?? callerMeta?.machineId;
						const force = asBoolean(args.force);
						const deleteBranch = asBoolean(args.deleteBranch);
						const client = yield* clientForMachine(machineId).pipe(Effect.mapError((e) => e.message));
						const removed = yield* client("worktree.remove", {
							...(spaceId === undefined ? {} : { spaceId }),
							...(decodedDir === undefined ? {} : { directory: decodedDir }),
							...(force === undefined ? {} : { force }),
							...(deleteBranch === undefined ? {} : { deleteBranch }),
						}).pipe(Effect.mapError(toHostFailure));
						return { ok: true, removed: removed.removed };
					}

					case "worktree.refresh": {
						const denied = yield* checkMutationAllowed(caller, undefined, "worktree.refresh");
						if (denied !== null) return denied;
						const target = yield* resolveRepoTarget(args, caller, "worktree.refresh");
						if (!target.ok) return target;
						const client = yield* clientForMachine(target.machineId).pipe(Effect.mapError((e) => e.message));
						const refreshed = yield* client("worktree.refresh", {
							...(target.projectId === undefined ? {} : { projectId: target.projectId }),
							directory: target.directory,
						}).pipe(Effect.mapError(toHostFailure));
						return { ok: true, directory: target.directory, spaces: refreshed.spaces };
					}

					case "terminal.list": {
						const target = yield* resolveTerminalSpaceTarget(args, caller, "terminal.list");
						if (!target.ok) return target;
						const machine = clientForMachine(target.machineId);
						const capability = yield* Terminal.capability(
							{ machineId: target.machineId, spaceId: target.spaceId },
							machine,
						).pipe(Effect.provideService(SqlClient.SqlClient, sql));
						if (!capability.supported) {
							return {
								ok: true,
								machineId: target.machineId,
								spaceId: target.spaceId,
								capability,
								terminals: [],
							};
						}
						const listed = yield* Terminal.list(
							{ machineId: target.machineId, spaceId: target.spaceId },
							machine,
						).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
						return {
							ok: true,
							machineId: target.machineId,
							spaceId: target.spaceId,
							capability,
							terminals: listed.map((item, idx) => formatTerminalSummary(item, idx)),
						};
					}

					case "terminal.create": {
						const target = yield* resolveTerminalSpaceTarget(args, caller, "terminal.create");
						if (!target.ok) return target;
						const denied = yield* checkMutationAllowed(caller, target.sessionId, "terminal.create");
						if (denied !== null) return denied;
						const machine = clientForMachine(target.machineId);
						const capability = yield* Terminal.capability(
							{ machineId: target.machineId, spaceId: target.spaceId },
							machine,
						).pipe(Effect.provideService(SqlClient.SqlClient, sql));
						if (!capability.supported) {
							return {
								ok: false,
								why: "unsupported",
								detail: capability.reason ?? "Interactive terminal is not supported in this space.",
							} satisfies BridgeError;
						}
						if (capability.sandboxDriver !== undefined && capability.sandboxStatus !== "online") {
							yield* Terminal.wake({ machineId: target.machineId, spaceId: target.spaceId }, machine).pipe(
								Effect.provideService(SqlClient.SqlClient, sql),
								Effect.mapError(toHostFailure),
							);
						}
						const cols = Math.max(20, Math.min(400, Math.floor(asNumber(args.cols) ?? 120)));
						const rows = Math.max(5, Math.min(200, Math.floor(asNumber(args.rows) ?? 32)));
						const cwdArg = asString(args.cwd)?.trim() || target.directory;
						const shellArg = asString(args.shell)?.trim() || undefined;
						const command = asString(args.command);
						const show = asBoolean(args.show) ?? true;
						const side = asString(args.side) === "right" ? "right" : "bottom";
						const tailLines = asNumber(args.tailLines) ?? DEFAULT_TERMINAL_READ_LINES;

						const created = yield* Terminal.open(
							{
								machineId: target.machineId,
								spaceId: target.spaceId,
								...(cwdArg === undefined ? {} : { cwd: cwdArg }),
								cols,
								rows,
								...(shellArg === undefined ? {} : { shell: shellArg }),
							},
							machine,
						).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));

						let shown = false;
						if (show && clientCount > 0) {
							const openRes = yield* callBridge("command.run", {
								id: "terminal.open",
								args: {
									side,
									terminalId: created.id,
									focus: false,
									...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
								},
							}).pipe(Effect.orElseSucceed(() => undefined));
							shown = isRecord(openRes) && openRes.ok === true;
						} else if (clientCount > 0) {
							yield* callBridge("terminal.sync", { terminalId: created.id }).pipe(Effect.ignore);
						}

						const listed = yield* Terminal.list(
							{ machineId: target.machineId, spaceId: target.spaceId },
							machine,
						).pipe(
							Effect.provideService(SqlClient.SqlClient, sql),
							Effect.orElseSucceed(() => [created]),
						);
						const index = Math.max(
							0,
							listed.findIndex((item) => item.id === created.id),
						);

						if (command !== undefined && command !== "") {
							const waitMs = clampTerminalWaitMs(args.waitMs, 2_000);
							const payload = formatTerminalWriteData(command, true);
							const prompt = yield* Terminal.read(
								{
									machineId: target.machineId,
									terminalId: created.id,
									tailLines: 1,
									waitMs: 600,
									idleMs: 120,
									afterSeq: 0,
								},
								machine,
							).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
							yield* Terminal.write(
								{ machineId: target.machineId, terminalId: created.id, data: utf8Encoder.encode(payload) },
								machine,
							).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
							const collected = yield* Terminal.read(
								{
									machineId: target.machineId,
									terminalId: created.id,
									tailLines,
									waitMs,
									afterSeq: prompt.seq,
								},
								machine,
							).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
							return {
								ok: true,
								machineId: target.machineId,
								spaceId: target.spaceId,
								shown,
								terminal: formatTerminalSummary(created, index),
								output: collected.text,
								lineStart: collected.lineStart,
								lineEnd: collected.lineEnd,
								totalLines: collected.totalLines,
								truncated: collected.truncated,
								exited: collected.status === "exited",
								...(collected.exitCode === undefined ? {} : { exitCode: collected.exitCode }),
							};
						}

						return {
							ok: true,
							machineId: target.machineId,
							spaceId: target.spaceId,
							shown,
							terminal: formatTerminalSummary(created, index),
						};
					}

					case "terminal.write": {
						const rawId = asString(args.terminalId)?.trim();
						if (rawId === undefined || rawId === "") {
							return { ok: false, why: "failed", detail: "terminal.write requires terminalId." };
						}
						const data = asString(args.data) ?? asString(args.text);
						if (data === undefined) {
							return { ok: false, why: "failed", detail: "terminal.write requires string data." };
						}
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "terminal.write");
						if (pinError !== null) return pinError;
						const denied = yield* checkMutationAllowed(caller, undefined, "terminal.write");
						if (denied !== null) return denied;

						const machineId = requestedMachine ?? caller.machineId ?? LOCAL_SERVER;
						const terminalId = TerminalID.make(rawId);
						const enter = asBoolean(args.enter) ?? false;
						const payload = formatTerminalWriteData(data, enter);
						const bytes = utf8Encoder.encode(payload);
						const defaultWait =
							enter || data.includes("\r") || data.includes("\n") ? DEFAULT_TERMINAL_WAIT_MS : 0;
						const waitMs = clampTerminalWaitMs(args.waitMs, defaultWait);
						const tailLines = asNumber(args.tailLines) ?? DEFAULT_TERMINAL_READ_LINES;
						const machine = clientForMachine(machineId);

						if (waitMs > 0) {
							const before = yield* Terminal.read(
								{ machineId, terminalId, tailLines: 1, waitMs: 0 },
								machine,
							).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
							yield* Terminal.write({ machineId, terminalId, data: bytes }, machine).pipe(
								Effect.provideService(SqlClient.SqlClient, sql),
								Effect.mapError(toHostFailure),
							);
							const collected = yield* Terminal.read(
								{ machineId, terminalId, tailLines, waitMs, afterSeq: before.seq },
								machine,
							).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
							return {
								ok: true,
								machineId,
								terminalId,
								bytesWritten: bytes.byteLength,
								output: collected.text,
								lineStart: collected.lineStart,
								lineEnd: collected.lineEnd,
								totalLines: collected.totalLines,
								truncated: collected.truncated,
								exited: collected.status === "exited",
								...(collected.exitCode === undefined ? {} : { exitCode: collected.exitCode }),
							};
						}

						yield* Terminal.write({ machineId, terminalId, data: bytes }, machine).pipe(
							Effect.provideService(SqlClient.SqlClient, sql),
							Effect.mapError(toHostFailure),
						);
						return {
							ok: true,
							machineId,
							terminalId,
							bytesWritten: bytes.byteLength,
						};
					}

					case "terminal.read": {
						const rawId = asString(args.terminalId)?.trim();
						if (rawId === undefined || rawId === "") {
							return { ok: false, why: "failed", detail: "terminal.read requires terminalId." };
						}
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "terminal.read");
						if (pinError !== null) return pinError;
						const machineId = requestedMachine ?? caller.machineId ?? LOCAL_SERVER;
						const terminalId = TerminalID.make(rawId);
						const waitMs = clampTerminalWaitMs(args.waitMs, 0);
						const tailLines = asNumber(args.tailLines) ?? DEFAULT_TERMINAL_READ_LINES;
						const machine = clientForMachine(machineId);

						const collected = yield* Terminal.read({ machineId, terminalId, tailLines, waitMs }, machine).pipe(
							Effect.provideService(SqlClient.SqlClient, sql),
							Effect.mapError(toHostFailure),
						);
						return {
							ok: true,
							machineId,
							terminalId,
							text: collected.text,
							lineStart: collected.lineStart,
							lineEnd: collected.lineEnd,
							totalLines: collected.totalLines,
							truncated: collected.truncated,
							exited: collected.status === "exited",
							...(collected.exitCode === undefined ? {} : { exitCode: collected.exitCode }),
						};
					}

					case "terminal.restart": {
						const rawId = asString(args.terminalId)?.trim();
						if (rawId === undefined || rawId === "") {
							return { ok: false, why: "failed", detail: "terminal.restart requires terminalId." };
						}
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "terminal.restart");
						if (pinError !== null) return pinError;
						const denied = yield* checkMutationAllowed(caller, undefined, "terminal.restart");
						if (denied !== null) return denied;
						const machineId = requestedMachine ?? caller.machineId ?? LOCAL_SERVER;
						const terminalId = TerminalID.make(rawId);
						const cols = asNumber(args.cols);
						const rows = asNumber(args.rows);
						const machine = clientForMachine(machineId);
						const restarted = yield* Terminal.restart(
							{
								machineId,
								terminalId,
								...(cols === undefined ? {} : { cols: Math.max(20, Math.min(400, Math.floor(cols))) }),
								...(rows === undefined ? {} : { rows: Math.max(5, Math.min(200, Math.floor(rows))) }),
							},
							machine,
						).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(toHostFailure));
						if (clientCount > 0) {
							yield* callBridge("terminal.sync", { terminalId: restarted.id }).pipe(Effect.ignore);
						}
						return { ok: true, machineId, terminal: restarted };
					}

					case "terminal.close": {
						const rawId = asString(args.terminalId)?.trim();
						if (rawId === undefined || rawId === "") {
							return { ok: false, why: "failed", detail: "terminal.close requires terminalId." };
						}
						const requestedMachine = asString(args.machineId);
						const pinError = checkMachinePin(caller.machineId, requestedMachine, "terminal.close");
						if (pinError !== null) return pinError;
						const denied = yield* checkMutationAllowed(caller, undefined, "terminal.close");
						if (denied !== null) return denied;
						const machineId = requestedMachine ?? caller.machineId ?? LOCAL_SERVER;
						const terminalId = TerminalID.make(rawId);
						const machine = clientForMachine(machineId);
						yield* Terminal.close({ machineId, terminalId }, machine).pipe(
							Effect.provideService(SqlClient.SqlClient, sql),
							Effect.mapError(toHostFailure),
						);
						if (clientCount > 0) {
							yield* callBridge("terminal.sync", {}).pipe(Effect.ignore);
						}
						return { ok: true, machineId, terminalId, closed: true };
					}

					default:
						return undefined;
				}
			}).pipe(
				Effect.catch((error) => {
					const failure =
						isRecord(error) && typeof error.detail === "string"
							? (error as unknown as HostCallFailure)
							: toHostFailure(error);
					return Effect.succeed({
						ok: false,
						why: "failed",
						detail: failure.detail,
						...(failure.forceRequired === true ? { forceRequired: true } : {}),
						...(failure.inUse === true ? { inUse: true } : {}),
					});
				}),
			);

		const callTool = (
			name: string,
			rawArgs: Record<string, unknown>,
			caller: CallerIdentity,
		): Effect.Effect<ReturnType<typeof toolText>> =>
			Effect.gen(function* () {
				switch (name) {
					case "input": {
						const title = asString(rawArgs.title);
						if (title === undefined || title.trim() === "") {
							return toolText({ ok: false, why: "failed", detail: "input requires a non-empty title." }, true);
						}
						const targetSession = asString(rawArgs.sessionId) ?? caller.sessionId;
						const denied = yield* checkMutationAllowed(caller, targetSession);
						if (denied !== null) return toolText(denied, true);
						const timeoutSec = clampTimeoutSec(rawArgs.timeout);
						const result = yield* callBridge(
							"interact.input",
							{
								title,
								...(asString(rawArgs.placeholder) === undefined ? {} : { placeholder: rawArgs.placeholder }),
								...(asString(rawArgs.value) === undefined ? {} : { value: rawArgs.value }),
								...(asString(rawArgs.confirm) === undefined ? {} : { confirm: rawArgs.confirm }),
								...(isRecord(rawArgs.restoreDefault) ? { restoreDefault: rawArgs.restoreDefault } : {}),
								timeout: timeoutSec,
								...(targetSession === undefined ? {} : { scope: { sessionId: targetSession } }),
							},
							(timeoutSec + 5) * 1000,
						);
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "pick": {
						const title = asString(rawArgs.title);
						const items = rawArgs.items;
						if (title === undefined || title.trim() === "" || !Array.isArray(items)) {
							return toolText(
								{ ok: false, why: "failed", detail: "pick requires title and items array." },
								true,
							);
						}
						const targetSession = asString(rawArgs.sessionId) ?? caller.sessionId;
						const denied = yield* checkMutationAllowed(caller, targetSession);
						if (denied !== null) return toolText(denied, true);
						const timeoutSec = clampTimeoutSec(rawArgs.timeout);
						const result = yield* callBridge(
							"interact.pick",
							{
								title,
								items,
								...(asString(rawArgs.placeholder) === undefined ? {} : { placeholder: rawArgs.placeholder }),
								...(asString(rawArgs.value) === undefined ? {} : { value: rawArgs.value }),
								...(asString(rawArgs.confirm) === undefined ? {} : { confirm: rawArgs.confirm }),
								...(asBoolean(rawArgs.multiple) === undefined ? {} : { multiple: rawArgs.multiple }),
								...(asBoolean(rawArgs.allowOther) === undefined ? {} : { allowOther: rawArgs.allowOther }),
								timeout: timeoutSec,
								...(targetSession === undefined ? {} : { scope: { sessionId: targetSession } }),
							},
							(timeoutSec + 5) * 1000,
						);
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "confirm": {
						const title = asString(rawArgs.title);
						if (title === undefined || title.trim() === "") {
							return toolText({ ok: false, why: "failed", detail: "confirm requires a non-empty title." }, true);
						}
						const targetSession = asString(rawArgs.sessionId) ?? caller.sessionId;
						const denied = yield* checkMutationAllowed(caller, targetSession);
						if (denied !== null) return toolText(denied, true);
						const timeoutSec = clampTimeoutSec(rawArgs.timeout);
						const result = yield* callBridge(
							"interact.confirm",
							{
								title,
								...(asString(rawArgs.description) === undefined ? {} : { description: rawArgs.description }),
								...(asString(rawArgs.confirm) === undefined ? {} : { confirm: rawArgs.confirm }),
								...(asString(rawArgs.cancel) === undefined ? {} : { cancel: rawArgs.cancel }),
								...(asBoolean(rawArgs.danger) === undefined ? {} : { danger: rawArgs.danger }),
								timeout: timeoutSec,
								...(targetSession === undefined ? {} : { scope: { sessionId: targetSession } }),
							},
							(timeoutSec + 5) * 1000,
						);
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "notify": {
						const title = asString(rawArgs.title);
						if (title === undefined || title.trim() === "") {
							return toolText({ ok: false, why: "failed", detail: "notify requires a non-empty title." }, true);
						}
						const result = yield* callBridge("interact.notify", {
							title,
							...(asString(rawArgs.body) === undefined ? {} : { body: rawArgs.body }),
							...(asString(rawArgs.tone) === undefined ? {} : { tone: rawArgs.tone }),
						});
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "open": {
						const address = asString(rawArgs.address);
						if (address === undefined || !address.startsWith("codework://")) {
							return toolText(
								{ ok: false, why: "failed", detail: "open requires a canonical codework:// URI." },
								true,
							);
						}
						const uriPin = extractUriPinTarget(address);
						const machinePin = checkMachinePin(caller.machineId, uriPin.machineId, "open");
						if (machinePin !== null) return toolText(machinePin, true);
						const denied = yield* checkMutationAllowed(caller, uriPin.sessionId, "open");
						if (denied !== null) return toolText(denied, true);
						const where = asString(rawArgs.where);
						// Focus defaults to false for agent opens so background work does not steal focus.
						const focus = asBoolean(rawArgs.focus) ?? false;
						const result = yield* callBridge("open", {
							address,
							...(where === undefined ? {} : { where }),
							focus,
						});
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "command": {
						const id = asString(rawArgs.id);
						if (id === undefined || id.trim() === "") {
							return toolText({ ok: false, why: "failed", detail: "command requires a non-empty id." }, true);
						}
						const args = isRecord(rawArgs.args) ? rawArgs.args : {};
						const hostResult = yield* runHostCommand(id, args, caller);
						if (hostResult !== undefined) {
							return toolText(hostResult, isRecord(hostResult) && hostResult.ok === false);
						}
						const machinePin = checkMachinePin(caller.machineId, asString(args.machineId), `command '${id}'`);
						if (machinePin !== null) return toolText(machinePin, true);
						const denied = yield* checkMutationAllowed(caller, asString(args.sessionId), `command '${id}'`);
						if (denied !== null) return toolText(denied, true);
						const result = yield* callBridge("command.run", { id, args });
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "status": {
						const scope = rawArgs.scope;
						const id = asString(rawArgs.id);
						const state = asString(rawArgs.state);
						if (
							id === undefined ||
							state === undefined ||
							!(
								scope === "app" ||
								(isRecord(scope) && (typeof scope.sessionId === "string" || typeof scope.paneId === "string"))
							)
						) {
							return toolText(
								{ ok: false, why: "failed", detail: "status requires valid scope, id, and state." },
								true,
							);
						}
						const targetSession =
							isRecord(scope) && typeof scope.sessionId === "string" ? scope.sessionId : undefined;
						const denied = yield* checkMutationAllowed(caller, targetSession);
						if (denied !== null) return toolText(denied, true);
						const rawMsg = asString(rawArgs.msg);
						const msg = rawMsg === undefined ? undefined : rawMsg.replace(/\s+/g, " ").trim().slice(0, 240);
						const rawProgress = asNumber(rawArgs.progress);
						const progress =
							rawProgress === undefined ? undefined : Math.max(0, Math.min(100, Math.round(rawProgress)));
						const result = yield* callBridge("status", {
							scope,
							id,
							state,
							...(asString(rawArgs.kind) === undefined ? {} : { kind: rawArgs.kind }),
							...(msg === undefined ? {} : { msg }),
							...(progress === undefined ? {} : { progress }),
						});
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "snapshot": {
						const result = yield* callBridge("snapshot", {});
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "query": {
						const result = yield* callBridge("query", {
							...(asString(rawArgs.text) === undefined ? {} : { text: rawArgs.text }),
							...(asString(rawArgs.within) === undefined ? {} : { within: rawArgs.within }),
							...(asString(rawArgs.kind) === undefined ? {} : { kind: rawArgs.kind }),
							...(asBoolean(rawArgs.closed) === undefined ? {} : { closed: rawArgs.closed }),
							...(asNumber(rawArgs.from) === undefined ? {} : { from: rawArgs.from }),
						});
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "act": {
						if (!Array.isArray(rawArgs.steps) || rawArgs.steps.length === 0) {
							return toolText(
								{ ok: false, why: "failed", detail: "act requires a non-empty steps array." },
								true,
							);
						}
						const denied = yield* checkMutationAllowed(caller);
						if (denied !== null) return toolText(denied, true);
						const result = yield* callBridge("act", { steps: rawArgs.steps }, 60_000);
						return toolText(result, isRecord(result) && result.ok === false);
					}

					case "prefs": {
						if (rawArgs.patch === undefined) {
							const current = yield* readPrefs;
							return toolText({ ok: true, prefs: current });
						}
						if (!isRecord(rawArgs.patch)) {
							return toolText({ ok: false, why: "failed", detail: "prefs.patch must be an object." }, true);
						}
						const denied = yield* checkMutationAllowed(caller);
						if (denied !== null) return toolText(denied, true);
						const validated = validatePrefsPatch(rawArgs.patch);
						if (!validated.ok) {
							return toolText({ ok: false, why: "failed", detail: validated.error }, true);
						}
						const current = yield* readPrefs;
						const next: PrefsSchema = { ...current, ...validated.value };
						yield* writePrefs(next);
						if (clientCount > 0) {
							yield* callBridge("prefs.apply", { prefs: next });
						}
						return toolText({ ok: true, prefs: next });
					}

					default:
						return toolText({ ok: false, why: "failed", detail: `Unknown UI MCP tool: ${name}` }, true);
				}
			});

		const authenticate = (request: IncomingMessage): CallerIdentity | null => {
			const header = request.headers.authorization;
			if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
			const token = header.slice("Bearer ".length).trim();
			if (token === "") return null;

			// Check session-bound tokens first (strict identity binding, ignores spoofing headers).
			for (const [registered, bound] of sessionTokens.entries()) {
				if (Door.matches(token, registered)) {
					return { sessionId: bound.sessionId, threadId: bound.threadId, bound: true };
				}
			}

			// Check dedicated master desktop UI MCP token.
			if (masterToken !== null && Door.matches(token, masterToken)) {
				const rawSession = request.headers["x-codework-session-id"];
				const rawThread = request.headers["x-codework-thread-id"];
				return {
					sessionId: typeof rawSession === "string" && rawSession.trim() !== "" ? rawSession.trim() : undefined,
					threadId: typeof rawThread === "string" && rawThread.trim() !== "" ? rawThread.trim() : undefined,
					bound: false,
				};
			}

			return null;
		};

		const writeJson = (
			response: ServerResponse,
			status: number,
			body: unknown,
			extraHeaders?: Record<string, string>,
		) => {
			response.writeHead(status, {
				"content-type": "application/json",
				...extraHeaders,
			});
			response.end(JSON.stringify(body));
		};

		/**
		 * Shared JSON-RPC 2.0 handler used by both the Host RPC reverse MCP bridge (local + remote
		 * machines) and the optional local loopback HTTP endpoint. Returns `null` for notifications.
		 */
		const handleJsonRpc = (rpc: JsonRpcRequest, caller: CallerIdentity): Effect.Effect<JsonRpcResponse | null> =>
			Effect.gen(function* () {
				if (rpc.id === undefined) return null;
				const params = isRecord(rpc.params) ? rpc.params : {};
				switch (rpc.method) {
					case "initialize": {
						const requestedVersion = asString(params.protocolVersion);
						return {
							jsonrpc: "2.0",
							id: rpc.id,
							result: {
								protocolVersion: requestedVersion ?? MCP_PROTOCOL_VERSION,
								capabilities: {
									tools: {},
									resources: {},
								},
								serverInfo: { name: "codework-desktop", version: "1.0.0" },
								instructions:
									"CodeWork Desktop Control MCP server. Use desktop://* resources (desktop://self, desktop://commands, desktop://workspace, desktop://pane/focused, desktop://controls, desktop://prefs) to inspect workspace state and handoff identity, and single-word verbs (input, pick, confirm, notify, open, command, status, snapshot, query, act, prefs) to interact with the human and desktop shell.",
							},
						} satisfies JsonRpcResponse;
					}

					case "ping":
						return { jsonrpc: "2.0", id: rpc.id, result: {} } satisfies JsonRpcResponse;

					case "resources/list":
						return { jsonrpc: "2.0", id: rpc.id, result: { resources: MCP_RESOURCES } } satisfies JsonRpcResponse;

					case "resources/templates/list":
						return { jsonrpc: "2.0", id: rpc.id, result: { resourceTemplates: [] } } satisfies JsonRpcResponse;

					case "resources/read": {
						const uri = asString(params.uri);
						if (uri === undefined) {
							return {
								jsonrpc: "2.0",
								id: rpc.id,
								error: { code: -32602, message: "resources/read requires uri" },
							} satisfies JsonRpcResponse;
						}
						const data = yield* readResource(uri, caller);
						const normalizedUri = normalizeResourceUri(uri);
						if (
							isRecord(data) &&
							typeof data.error === "string" &&
							(uri.startsWith("ui://") || uri.startsWith("desktop://")) &&
							!MCP_RESOURCES.some((r) => r.uri === normalizedUri)
						) {
							return {
								jsonrpc: "2.0",
								id: rpc.id,
								error: { code: -32002, message: data.error },
							} satisfies JsonRpcResponse;
						}
						const text = yield* encodeUnknownJson(data).pipe(Effect.orDie);
						return {
							jsonrpc: "2.0",
							id: rpc.id,
							result: {
								contents: [{ uri, mimeType: "application/json", text }],
							},
						} satisfies JsonRpcResponse;
					}

					case "tools/list":
						return { jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } } satisfies JsonRpcResponse;

					case "tools/call": {
						const name = asString(params.name);
						const args = isRecord(params.arguments) ? params.arguments : {};
						if (name === undefined) {
							return {
								jsonrpc: "2.0",
								id: rpc.id,
								error: { code: -32602, message: "tools/call requires tool name" },
							} satisfies JsonRpcResponse;
						}
						const result = yield* callTool(name, args, caller);
						return { jsonrpc: "2.0", id: rpc.id, result } satisfies JsonRpcResponse;
					}

					default:
						return {
							jsonrpc: "2.0",
							id: rpc.id,
							error: { code: -32601, message: `Method not found: ${rpc.method ?? "(none)"}` },
						} satisfies JsonRpcResponse;
				}
			}).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.succeed<JsonRpcResponse>({
								jsonrpc: "2.0",
								id: rpc.id ?? null,
								error: { code: -32603, message: String(Cause.squash(cause)) },
							}),
				),
			);

		const runHttpEffect = Effect.runPromiseWith(yield* Effect.context<never>());

		const handleHttp = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
			const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
			if (pathname !== "/mcp") {
				response.writeHead(404).end();
				return;
			}

			const caller = authenticate(request);
			if (caller === null) {
				response.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' });
				response.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}

			if (request.method === "GET") {
				response.writeHead(405, { allow: "POST, DELETE" }).end();
				return;
			}

			if (request.method === "DELETE") {
				const sessionHeader = request.headers["mcp-session-id"];
				if (typeof sessionHeader === "string") mcpSessions.delete(sessionHeader);
				response.writeHead(200).end();
				return;
			}

			if (request.method !== "POST") {
				response.writeHead(405, { allow: "POST, DELETE" }).end();
				return;
			}

			let rpc: JsonRpcRequest;
			try {
				const raw = await readBody(request);
				const parsed: unknown = JSON.parse(raw);
				if (!isRecord(parsed)) throw new Error("Expected JSON-RPC object");
				rpc = parsed as JsonRpcRequest;
			} catch (error) {
				writeJson(response, 400, {
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: error instanceof Error ? error.message : "Parse error" },
				});
				return;
			}

			const carriedSession =
				typeof request.headers["mcp-session-id"] === "string" ? request.headers["mcp-session-id"] : undefined;
			const outcome = await runHttpEffect(
				Effect.gen(function* () {
					const reply = yield* handleJsonRpc(rpc, caller);
					if (reply === null) return null;
					const now = yield* Clock.currentTimeMillis;
					if (carriedSession !== undefined) {
						const existing = mcpSessions.get(carriedSession);
						if (existing !== undefined) {
							existing.lastSeen = now;
							mcpSessions.delete(carriedSession);
							mcpSessions.set(carriedSession, existing);
						}
					}
					let sessionHeader = carriedSession;
					if (rpc.method === "initialize" && reply.error === undefined) {
						pruneMcpSessions(now);
						sessionHeader = `uimcp_${yield* nextUuid}`;
						mcpSessions.set(sessionHeader, { id: sessionHeader, caller, lastSeen: now });
					}
					return { reply, sessionHeader };
				}),
			);
			// Notifications (no id) get 202 Accepted per MCP Streamable HTTP spec.
			if (outcome === null) {
				response.writeHead(202).end();
				return;
			}
			writeJson(
				response,
				200,
				outcome.reply,
				outcome.sessionHeader === undefined ? undefined : { "mcp-session-id": outcome.sessionHeader },
			);
		};

		const startListener = Effect.gen(function* () {
			if (httpServer !== null) return;
			masterToken = yield* Door.make;
			const started = yield* Effect.callback<ReturnType<typeof createServer>>((resume) => {
				const srv = createServer((req, res) => {
					handleHttp(req, res).catch((err: unknown) => {
						if (!res.headersSent) res.writeHead(500);
						res.end(String(err));
					});
				});
				srv.listen(0, "127.0.0.1", () => resume(Effect.succeed(srv)));
			});
			httpServer = started;
			port = (started.address() as AddressInfo).port;
		});

		const stopListener = Effect.gen(function* () {
			const current = httpServer;
			httpServer = null;
			port = null;
			masterToken = null;
			sessionTokens.clear();
			mcpSessions.clear();
			if (current === null) return;
			yield* Effect.callback<void>((resume) => {
				current.closeAllConnections();
				current.close(() => resume(Effect.void));
			});
		});

		const setBridgeState = (machineId: string, next: BridgeRuntimeState | undefined) =>
			Effect.gen(function* () {
				if (next === undefined) bridgeStates.delete(machineId);
				else bridgeStates.set(machineId, next);
				yield* publishStatus;
			});

		const isUnservedBridge = (cause: Cause.Cause<unknown>) =>
			cause.reasons.some(
				(reason) => Cause.isDieReason(reason) && reason.defect === "Unknown request tag: mcp.bridge.attach",
			);

		const isForbiddenBridge = (cause: Cause.Cause<unknown>) => {
			const err = Cause.squash(cause);
			return isRecord(err) && err._tag === "Server.Forbidden";
		};

		/** Maintains one reverse MCP bridge stream to `machineId`, reconnecting automatically on drops. */
		const runMachineBridge = (machineId: string) =>
			Effect.gen(function* () {
				const attachOnce = Effect.gen(function* () {
					const client = yield* clientForMachine(machineId);
					yield* setBridgeState(machineId, { state: "connecting" });
					const runRequest = yield* FiberSet.makeRuntime<never, void, never>();
					yield* client("mcp.bridge.attach", {
						name: BRIDGE_SERVER_NAME,
						exposure: "direct",
						timeout: MAX_PROMPT_TIMEOUT_SEC,
						description: BRIDGE_DESCRIPTION,
					}).pipe(
						Stream.runForEach((event) =>
							Effect.gen(function* () {
								if (event._tag === "Ready") {
									yield* setBridgeState(machineId, { state: "connected" });
									return;
								}
								if (event._tag === "Close") return;
								if (!isRecord(event.message)) return;
								const rpc = event.message as JsonRpcRequest;
								const caller: CallerIdentity = {
									machineId,
									sessionId: event.sessionId,
									...(event.threadId === undefined ? {} : { threadId: event.threadId }),
									bound: true,
								};
								// Fork each request so interactive human prompts never block other sessions or tools/list.
								runRequest(
									handleJsonRpc(rpc, caller).pipe(
										Effect.flatMap((reply) =>
											reply === null
												? Effect.void
												: client("mcp.bridge.send", {
														name: BRIDGE_SERVER_NAME,
														sessionId: event.sessionId,
														message: reply as unknown as Schema.Json,
													}).pipe(Effect.ignore),
										),
									),
								);
							}),
						),
					);
					return yield* Effect.fail("Bridge stream ended");
				}).pipe(Effect.scoped);

				return yield* attachOnce.pipe(
					Effect.catchCause((cause) => {
						if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
						if (isForbiddenBridge(cause)) {
							return setBridgeState(machineId, {
								state: "not_allowed",
								error: "Host refused reverse MCP bridge (read-only access).",
							}).pipe(Effect.andThen(Effect.never));
						}
						if (isUnservedBridge(cause)) {
							return setBridgeState(machineId, {
								state: "offline",
								error: "Host CLI does not support Desktop Control yet. Update codework on this machine.",
							}).pipe(Effect.andThen(Effect.sleep("1 minute")));
						}
						return setBridgeState(machineId, { state: "offline" }).pipe(Effect.andThen(Effect.sleep("1 second")));
					}),
					Effect.forever,
				);
			}).pipe(
				Effect.ensuring(
					Effect.gen(function* () {
						bridgeActive.delete(machineId);
						yield* setBridgeState(machineId, undefined);
					}),
				),
			);

		const reconcile = Effect.gen(function* () {
			if (shouldRunHttp(config)) {
				yield* startListener;
			} else {
				yield* stopListener;
			}
			const wanted = new Set<string>();
			for (const row of latestRows) {
				if (shouldAttachBridge(config, row)) {
					wanted.add(row.id);
					if (!bridgeActive.has(row.id)) {
						bridgeActive.add(row.id);
						yield* FiberMap.run(bridgeFibers, row.id, runMachineBridge(row.id));
					}
				}
			}
			for (const id of Array.from(bridgeActive)) {
				if (wanted.has(id)) continue;
				bridgeActive.delete(id);
				yield* FiberMap.remove(bridgeFibers, id);
				bridgeStates.delete(id);
			}
			yield* publishStatus;
		});

		// Start HTTP listener immediately if enabled; `servers.watch` immediately delivers the cached
		// machine list and reconciles reverse bridges without blocking layer construction on FS I/O.
		if (shouldRunHttp(config)) {
			yield* startListener;
		}
		yield* publishStatus;

		// Watch machine list changes: prune removed/unpaired/member rows from kv and reconcile bridges.
		const serversFiber = yield* servers.watch.pipe(
			Stream.runForEach((rows) =>
				Effect.gen(function* () {
					latestRows = rows;
					const pruned = pruneConfig(config, rows);
					if (pruned.changed) {
						yield* persistConfig(pruned.config);
					}
					yield* reconcile;
				}).pipe(configLock.withPermits(1)),
			),
			Effect.forkScoped,
		);

		yield* Effect.addFinalizer(() =>
			Effect.all(
				[
					stopListener,
					FiberMap.clear(bridgeFibers),
					Fiber.interrupt(serversFiber),
					Fiber.interrupt(watcherFiber),
					Fiber.interrupt(replyFiber),
				],
				{ discard: true },
			),
		);

		return Service.of({
			status: Effect.sync(currentStatus),
			watch: SubscriptionRef.changes(statusRef),

			setEnabled: (nextEnabled) =>
				Effect.gen(function* () {
					yield* persistConfig({ ...config, enabled: nextEnabled });
					yield* reconcile;
					return currentStatus();
				}).pipe(configLock.withPermits(1)),

			setHttpEnabled: (nextHttpEnabled) =>
				Effect.gen(function* () {
					yield* persistConfig({ ...config, httpEnabled: nextHttpEnabled });
					yield* reconcile;
					return currentStatus();
				}).pipe(configLock.withPermits(1)),

			setMachineEnabled: (machineId, nextEnabled) =>
				Effect.gen(function* () {
					const next = setMachineToggle(config, latestRows, machineId, nextEnabled);
					if (next !== config) {
						yield* persistConfig(next);
						yield* reconcile;
					}
					return currentStatus();
				}).pipe(configLock.withPermits(1)),

			rotateToken: Effect.gen(function* () {
				if (httpServer !== null) {
					masterToken = yield* Door.make;
					mcpSessions.clear();
					yield* publishStatus;
				}
				return currentStatus();
			}),

			mintSessionToken: ({ sessionId, threadId }) =>
				Effect.gen(function* () {
					if (!shouldRunHttp(config) || httpServer === null || port === null) return null;
					const token = yield* Door.make;
					registerSessionToken(token, { sessionId, threadId });
					return {
						url: `http://127.0.0.1:${port}/mcp`,
						token,
						sessionId,
						...(threadId === undefined ? {} : { threadId }),
					} satisfies UiMcpSessionToken;
				}),

			revokeSessionToken: (sessionId) =>
				Effect.sync(() => {
					for (const [token, info] of sessionTokens.entries()) {
						if (info.sessionId === sessionId) sessionTokens.delete(token);
					}
				}),
		});
	}),
);
