import {
	DEFAULT_PREFS,
	type LayoutNode,
	type PaneNode,
	Prefs as PrefsSchema,
	type UiMcpSessionToken,
	type UiMcpStatus,
	uiMcpTopics,
} from "@codeworksh/contract";
import { AbsolutePath } from "@codeworksh/schema/common";
import { Door } from "@codeworksh/schema/door";
import { MessageID, SessionID, ThreadID } from "@codeworksh/schema/ids";
import { Codework as Client } from "@codeworksh/widget/backend";
import { Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
/* @effect-diagnostics nodeBuiltinImport:off -- the loopback UI MCP server binds a raw Node HTTP listener. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Event } from "./event.ts";
import { Kv } from "./kv.ts";
import { Sync } from "./sync.ts";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_BRIDGE_TIMEOUT_MS = 15_000;
const DEFAULT_PROMPT_TIMEOUT_SEC = 300;
const MAX_PROMPT_TIMEOUT_SEC = 3600;
const MAX_HANDOFF_HOPS = 5;

const PrefsText = Schema.fromJsonString(PrefsSchema);
const decodePrefs = Schema.decodeUnknownEffect(PrefsText);
const encodePrefs = Schema.encodeEffect(PrefsText);
const decodePath = Schema.decodeUnknownEffect(AbsolutePath);

interface CallerIdentity {
	readonly sessionId?: string | undefined;
	readonly threadId?: string | undefined;
	readonly bound: boolean;
}

interface McpSessionRecord {
	readonly id: string;
	readonly caller: CallerIdentity;
}

interface JsonRpcRequest {
	readonly jsonrpc?: string;
	readonly id?: string | number | null;
	readonly method?: string;
	readonly params?: Record<string, unknown>;
}

interface BridgeError {
	readonly ok: false;
	readonly why: "disconnected" | "timeout" | "unsupported" | "failed" | "busy" | "cancelled";
	readonly detail?: string;
}

export interface Interface {
	readonly status: Effect.Effect<UiMcpStatus>;
	readonly setEnabled: (enabled: boolean) => Effect.Effect<UiMcpStatus>;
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
const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const asNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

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
			directory: "string (optional absolute host path)",
			projectId: "string (optional project id)",
			machineId: "string (optional machine id)",
			model: "{ provider: string, id: string } (optional)",
			thinkingLevel: "string (optional)",
			prompt: "string (optional initial prompt)",
			title: "string (optional title)",
			where: '"background" | "tab" | "split-right" | "split-down" (default "background")',
			focus: "boolean (default false)",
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
			delivery: '"steer" | "followUp" (optional)',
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
			where: '"background" | "tab" | "split-right" | "split-down" (default "background")',
			focus: "boolean (default false)",
		},
	},
] as const;

const MCP_RESOURCES = [
	{
		uri: "ui://self",
		name: "Caller Self Identity",
		description:
			"Caller's own { sessionId, threadId, paneId, tabId, machineId, readOnly } even when running in a background tab.",
		mimeType: "application/json",
	},
	{
		uri: "ui://workspace",
		name: "Workspace Layout",
		description: "Open MP tabs, split tree, focused pane, open RP/BP tabs, and sidebar state.",
		mimeType: "application/json",
	},
	{
		uri: "ui://pane/focused",
		name: "Focused Pane Context",
		description: "Focused MP pane title, address, session context, and attached RP/BP dock tabs.",
		mimeType: "application/json",
	},
	{
		uri: "ui://controls",
		name: "Visible UI Controls",
		description: "Bounded @ui-sdk snapshot of up to 100 live mounted controls.",
		mimeType: "application/json",
	},
	{
		uri: "ui://commands",
		name: "Registered Commands",
		description: "Registered shell Command Palette commands and host-client session commands.",
		mimeType: "application/json",
	},
	{
		uri: "ui://prefs",
		name: "Tier 1 Skin & Layout Prefs",
		description: "Current desktop visual, framing, tab style, geometry, shortcut, and dock preferences.",
		mimeType: "application/json",
	},
] as const;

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
		description:
			"Run any registered shell command or host-client command (session.create, session.prompt, session.draft, session.stop, thread.fork) by id.",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "Command id from ui://commands." },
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
			"Read or update Tier 1 visual and layout preferences (theme, framing, tabStyle, geometry, shortcuts, dockOverrides).",
		inputSchema: {
			type: "object",
			properties: {
				patch: {
					type: "object",
					description: "Optional partial Tier 1 preferences to update; omit to read current preferences.",
					properties: {
						theme: { type: "string", enum: ["dark", "light"] },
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
				if (value !== "dark" && value !== "light") return { ok: false, error: "theme must be 'dark' or 'light'" };
				out.theme = value;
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
		const defaultClient = yield* Client;

		let httpServer: ReturnType<typeof createServer> | null = null;
		let port: number | null = null;
		let masterToken: string | null = null;
		let enabled = false;
		let clientCount = 0;

		const sessionTokens = new Map<string, { readonly sessionId: string; readonly threadId?: string | undefined }>();
		const mcpSessions = new Map<string, McpSessionRecord>();
		const pending = new Map<string, Deferred.Deferred<unknown>>();
		const handoffHops = new Map<string, number>();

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
				readonly mainThreadId: string | null;
				readonly title: string | null;
				readonly kind: string;
				readonly accessMode: string;
			}>`
				SELECT
					session.id AS session_id,
					session.machine_id,
					(SELECT thread.id FROM thread WHERE thread.session_id = session.id AND thread.origin_kind = 'main' AND thread.deleted_at IS NULL LIMIT 1) AS main_thread_id,
					(SELECT thread.title FROM thread WHERE thread.session_id = session.id AND thread.origin_kind = 'main' AND thread.deleted_at IS NULL LIMIT 1) AS title,
					machine.kind,
					machine.access_mode
				FROM session
				JOIN machine ON machine.id = session.machine_id
				WHERE session.id = ${sessionId} AND session.deleted_at IS NULL
				LIMIT 1
			`.pipe(
				Effect.map((rows) => rows[0]),
				Effect.orDie,
			);

		const isSessionReadOnly = (sessionId: string) =>
			sessionMeta(sessionId).pipe(
				Effect.map((row) => row !== undefined && row.kind === "remote" && row.accessMode === "member"),
			);

		const clientForSession = (sessionId: string) =>
			Effect.gen(function* () {
				const machine = yield* sync.machineOf(sessionId);
				if (Option.isNone(machine)) {
					return defaultClient;
				}
				return yield* sync.client(machine.value).pipe(Effect.orElseSucceed(() => defaultClient));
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
				const id = `uimcp_${crypto.randomUUID()}`;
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

		const checkMutationAllowed = (caller: CallerIdentity, targetSessionId?: string) =>
			Effect.gen(function* () {
				const checkId = targetSessionId ?? caller.sessionId;
				if (checkId !== undefined && (yield* isSessionReadOnly(checkId))) {
					return {
						ok: false,
						why: "unsupported",
						detail: "Read-only member sessions cannot mutate the desktop UI.",
					} satisfies BridgeError;
				}
				return null;
			});

		const readResource = (uri: string, caller: CallerIdentity): Effect.Effect<unknown> =>
			Effect.gen(function* () {
				switch (uri) {
					case "ui://self": {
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
						return {
							sessionId,
							threadId,
							paneId,
							tabId,
							machineId: meta?.machineId ?? null,
							readOnly: meta !== undefined && meta.kind === "remote" && meta.accessMode === "member",
						};
					}
					case "ui://workspace": {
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
					case "ui://pane/focused": {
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
					case "ui://controls": {
						const reply = yield* callBridge("snapshot", {});
						if (isRecord(reply) && reply.ok === true && "value" in reply) return reply.value;
						return reply;
					}
					case "ui://commands": {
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
					case "ui://prefs":
						return yield* readPrefs;
					default:
						return { error: `Unknown resource URI: ${uri}` };
				}
			});

		const runHostCommand = (
			id: string,
			args: Record<string, unknown>,
			caller: CallerIdentity,
		): Effect.Effect<unknown> =>
			Effect.gen(function* () {
				switch (id) {
					case "models.list": {
						const machineId = asString(args.machineId);
						const hostDirRaw = asString(args.hostDir);
						const hostDir =
							hostDirRaw === undefined
								? undefined
								: yield* decodePath(hostDirRaw).pipe(Effect.mapError((e) => String(e)));
						const client =
							machineId === undefined
								? defaultClient
								: yield* sync.client(machineId).pipe(Effect.mapError((e) => e.message));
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
						const denied = yield* checkMutationAllowed(caller, sessionId);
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
						const client = yield* clientForSession(sessionId);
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
						const denied = yield* checkMutationAllowed(caller);
						if (denied !== null) return denied;
						const machineId = asString(args.machineId);
						const title = asString(args.title);
						const promptText = asString(args.prompt);
						const where = asString(args.where) ?? "background";
						const focus = asBoolean(args.focus) ?? false;
						const directoryArg = asString(args.directory);
						const projectIdArg = asString(args.projectId);
						const thinkingLevel = asString(args.thinkingLevel);
						const modelArg = isRecord(args.model)
							? { provider: asString(args.model.provider), id: asString(args.model.id) }
							: undefined;
						const model =
							modelArg !== undefined && modelArg.provider !== undefined && modelArg.id !== undefined
								? { provider: modelArg.provider, id: modelArg.id }
								: undefined;

						let directory = directoryArg;
						if (directory === undefined && projectIdArg !== undefined) {
							const rows = yield* sql<{ readonly location: string }>`
								SELECT location FROM space
								WHERE project_id = ${projectIdArg} AND env IS NULL
								ORDER BY kind = 'primary' DESC, created_at ASC
								LIMIT 1
							`.pipe(Effect.orDie);
							directory = rows[0]?.location;
						}

						const place =
							directory === undefined
								? { sandbox: { driver: "memory" as const }, project: { name: "Memory" } }
								: {
										directory: yield* decodePath(directory).pipe(Effect.mapError((e) => String(e))),
										hostDir: yield* decodePath(directory).pipe(Effect.mapError((e) => String(e))),
									};

						const client =
							machineId === undefined
								? defaultClient
								: yield* sync.client(machineId).pipe(Effect.mapError((e) => e.message));

						const created = yield* client("session.create", {
							...place,
							...(title === undefined ? {} : { title }),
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
												| "xhigh",
										}),
							},
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);

						const sessionId = created.session.id;
						const threadId = created.id;
						yield* sync.claim(sessionId, machineId);
						yield* sync.settle(sessionId);

						if (promptText !== undefined && promptText.trim() !== "") {
							const messageId = MessageID.make(crypto.randomUUID());
							const nextHop = caller.sessionId === undefined ? 0 : (handoffHops.get(caller.sessionId) ?? 0) + 1;
							if (nextHop > MAX_HANDOFF_HOPS) {
								return {
									ok: false,
									why: "failed",
									detail: `Agent handoff hop cap (${MAX_HANDOFF_HOPS}) exceeded.`,
								};
							}
							if (caller.sessionId !== undefined) {
								const fromMeta = yield* sessionMeta(caller.sessionId);
								handoffHops.set(sessionId, nextHop);
								const provenance = {
									fromSessionId: caller.sessionId,
									fromTitle: fromMeta?.title ?? caller.sessionId,
									hop: nextHop,
								};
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

						return {
							ok: true,
							sessionId,
							threadId,
							address: `codework://session/${sessionId}`,
							where,
						};
					}

					case "session.prompt": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const text = asString(args.text);
						const delivery = asString(args.delivery);
						if (sessionId === undefined || text === undefined || text.trim() === "") {
							return {
								ok: false,
								why: "failed",
								detail: "session.prompt requires non-empty sessionId and text.",
							};
						}
						const denied = yield* checkMutationAllowed(caller, sessionId);
						if (denied !== null) return denied;

						const nextHop = caller.sessionId === undefined ? 0 : (handoffHops.get(caller.sessionId) ?? 0) + 1;
						if (nextHop > MAX_HANDOFF_HOPS) {
							return {
								ok: false,
								why: "failed",
								detail: `Agent handoff hop cap (${MAX_HANDOFF_HOPS}) exceeded.`,
							};
						}

						const messageId = MessageID.make(crypto.randomUUID());
						let provenance:
							| { readonly fromSessionId: string; readonly fromTitle: string; readonly hop: number }
							| undefined;
						if (caller.sessionId !== undefined) {
							const fromMeta = yield* sessionMeta(caller.sessionId);
							handoffHops.set(sessionId, nextHop);
							provenance = {
								fromSessionId: caller.sessionId,
								fromTitle: fromMeta?.title ?? caller.sessionId,
								hop: nextHop,
							};
							yield* kv.set("codework", `handoff/${messageId}`, provenance);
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

						const client = yield* clientForSession(sessionId);
						yield* client("thread.prompt", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
							id: messageId,
							text,
							...(delivery === "steer" || delivery === "followUp" ? { delivery } : {}),
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);

						return {
							ok: true,
							sessionId,
							...(threadId === undefined ? {} : { threadId }),
							messageId,
							...(provenance === undefined ? {} : { provenance }),
						};
					}

					case "session.draft": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const text = asString(args.text);
						if (sessionId === undefined || text === undefined) {
							return { ok: false, why: "failed", detail: "session.draft requires sessionId and text." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId);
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
						const denied = yield* checkMutationAllowed(caller, sessionId);
						if (denied !== null) return denied;
						const client = yield* clientForSession(sessionId);
						yield* client("thread.interrupt", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);
						return { ok: true, sessionId, ...(threadId === undefined ? {} : { threadId }) };
					}

					case "thread.fork": {
						const sessionId = asString(args.sessionId);
						const threadId = asString(args.threadId);
						const where = asString(args.where) ?? "background";
						const focus = asBoolean(args.focus) ?? false;
						if (sessionId === undefined) {
							return { ok: false, why: "failed", detail: "thread.fork requires sessionId." };
						}
						const denied = yield* checkMutationAllowed(caller, sessionId);
						if (denied !== null) return denied;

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
						}
						if (entryId === undefined) {
							return { ok: false, why: "failed", detail: "No committed history entry found to fork from." };
						}

						const client = yield* clientForSession(sessionId);
						const forked = yield* client("thread.fork", {
							sessionId: SessionID.make(sessionId),
							...(threadId === undefined ? {} : { threadId: ThreadID.make(threadId) }),
							entryId,
						}).pipe(
							Effect.mapError((e) => ("message" in e && typeof e.message === "string" ? e.message : String(e))),
						);
						yield* sync.settle(sessionId);

						const address = `codework://session/${sessionId}/${forked.thread.id}`;
						if (where !== "background" && clientCount > 0) {
							yield* callBridge("open", { address, where, focus });
						}
						return { ok: true, sessionId, threadId: forked.thread.id, address, where };
					}

					default:
						return undefined;
				}
			}).pipe(Effect.catch((error) => Effect.succeed({ ok: false, why: "failed", detail: String(error) })));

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
						const denied = yield* checkMutationAllowed(caller);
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
						const denied = yield* checkMutationAllowed(caller);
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

			// Notifications (no id) get 202 Accepted per MCP Streamable HTTP spec.
			if (rpc.id === undefined) {
				response.writeHead(202).end();
				return;
			}

			const carriedSession =
				typeof request.headers["mcp-session-id"] === "string" ? request.headers["mcp-session-id"] : undefined;
			const params = isRecord(rpc.params) ? rpc.params : {};

			try {
				switch (rpc.method) {
					case "initialize": {
						const sessionId = `uimcp_${crypto.randomUUID()}`;
						mcpSessions.set(sessionId, { id: sessionId, caller });
						const requestedVersion = asString(params.protocolVersion);
						writeJson(
							response,
							200,
							{
								jsonrpc: "2.0",
								id: rpc.id,
								result: {
									protocolVersion: requestedVersion ?? MCP_PROTOCOL_VERSION,
									capabilities: {
										tools: {},
										resources: {},
									},
									serverInfo: { name: "codework-ui", version: "1.0.0" },
									instructions:
										"CodeWork Desktop UI MCP server. Use ui://* resources to inspect workspace state and controls, and single-word verbs (input, pick, confirm, notify, open, command, status, snapshot, query, act, prefs) to interact with the human and desktop shell.",
								},
							},
							{ "mcp-session-id": sessionId },
						);
						return;
					}

					case "ping": {
						writeJson(
							response,
							200,
							{ jsonrpc: "2.0", id: rpc.id, result: {} },
							carriedSession === undefined ? undefined : { "mcp-session-id": carriedSession },
						);
						return;
					}

					case "resources/list": {
						writeJson(
							response,
							200,
							{ jsonrpc: "2.0", id: rpc.id, result: { resources: MCP_RESOURCES } },
							carriedSession === undefined ? undefined : { "mcp-session-id": carriedSession },
						);
						return;
					}

					case "resources/templates/list": {
						writeJson(
							response,
							200,
							{ jsonrpc: "2.0", id: rpc.id, result: { resourceTemplates: [] } },
							carriedSession === undefined ? undefined : { "mcp-session-id": carriedSession },
						);
						return;
					}

					case "resources/read": {
						const uri = asString(params.uri);
						if (uri === undefined) {
							writeJson(response, 200, {
								jsonrpc: "2.0",
								id: rpc.id,
								error: { code: -32602, message: "resources/read requires uri" },
							});
							return;
						}
						const data = await Effect.runPromise(readResource(uri, caller));
						if (
							isRecord(data) &&
							typeof data.error === "string" &&
							uri.startsWith("ui://") &&
							!MCP_RESOURCES.some((r) => r.uri === uri)
						) {
							writeJson(response, 200, {
								jsonrpc: "2.0",
								id: rpc.id,
								error: { code: -32002, message: data.error },
							});
							return;
						}
						writeJson(
							response,
							200,
							{
								jsonrpc: "2.0",
								id: rpc.id,
								result: {
									contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data) }],
								},
							},
							carriedSession === undefined ? undefined : { "mcp-session-id": carriedSession },
						);
						return;
					}

					case "tools/list": {
						writeJson(
							response,
							200,
							{ jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } },
							carriedSession === undefined ? undefined : { "mcp-session-id": carriedSession },
						);
						return;
					}

					case "tools/call": {
						const name = asString(params.name);
						const args = isRecord(params.arguments) ? params.arguments : {};
						if (name === undefined) {
							writeJson(response, 200, {
								jsonrpc: "2.0",
								id: rpc.id,
								error: { code: -32602, message: "tools/call requires tool name" },
							});
							return;
						}
						const result = await Effect.runPromise(callTool(name, args, caller));
						writeJson(
							response,
							200,
							{ jsonrpc: "2.0", id: rpc.id, result },
							carriedSession === undefined ? undefined : { "mcp-session-id": carriedSession },
						);
						return;
					}

					default: {
						writeJson(response, 200, {
							jsonrpc: "2.0",
							id: rpc.id,
							error: { code: -32601, message: `Method not found: ${rpc.method ?? "(none)"}` },
						});
						return;
					}
				}
			} catch (error) {
				writeJson(response, 200, {
					jsonrpc: "2.0",
					id: rpc.id,
					error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
				});
			}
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

		const currentStatus = (): UiMcpStatus => ({
			enabled,
			running: httpServer !== null && port !== null,
			url: httpServer !== null && port !== null ? `http://127.0.0.1:${port}/mcp` : null,
			token: masterToken,
			clientConnected: clientCount > 0,
		});

		// Boot listener ONLY when explicitly enabled in persisted prefs (opt-in, disabled by default).
		const initialPrefs = yield* readPrefs;
		if (initialPrefs.uiMcpEnabled === true) {
			enabled = true;
			yield* startListener;
		}

		yield* Effect.addFinalizer(() =>
			Effect.all([stopListener, Fiber.interrupt(watcherFiber), Fiber.interrupt(replyFiber)], { discard: true }),
		);

		return Service.of({
			status: Effect.sync(currentStatus),

			setEnabled: (nextEnabled) =>
				Effect.gen(function* () {
					enabled = nextEnabled;
					const prefs = yield* readPrefs;
					if (prefs.uiMcpEnabled !== nextEnabled) {
						yield* writePrefs({ ...prefs, uiMcpEnabled: nextEnabled });
					}
					if (nextEnabled) {
						yield* startListener;
					} else {
						yield* stopListener;
					}
					return currentStatus();
				}),

			rotateToken: Effect.gen(function* () {
				if (httpServer !== null) {
					masterToken = yield* Door.make;
					mcpSessions.clear();
				}
				return currentStatus();
			}),

			mintSessionToken: ({ sessionId, threadId }) =>
				Effect.gen(function* () {
					if (!enabled || httpServer === null || port === null) return null;
					const token = yield* Door.make;
					sessionTokens.set(token, { sessionId, threadId });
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

export * as UiMcp from "./uimcp.ts";
