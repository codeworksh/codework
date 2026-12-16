import { Schema } from "effect";
import { NonNegativeInt, optional } from "./common.ts";
import { SessionID, ThreadID } from "./ids.ts";

/** Every state an MCP server can be in. */
export const McpState = Schema.Literals([
	"connecting",
	"connected",
	"failed",
	"authenticate",
	"disconnected",
	"disabled",
]);

/**
 * The tools a server listed that were left out because the MCP SDK rejects them: their names, and how
 * many had no usable name.
 */
export const McpSkipped = Schema.Struct({ names: Schema.Array(Schema.String), unnamed: NonNegativeInt });
export type McpSkipped = typeof McpSkipped.Type;

/**
 * A soft layer over the `mcp.json` files: Project Settings (per project) or This Session. Saved on the
 * session's host, never in a file. A slot is a connector id for a connector entry, else a server name.
 */
export const McpLayer = Schema.Struct({
	/** Slots switched off at this layer. Only slots the layer below has on. */
	off: Schema.Array(Schema.String),
	/** Connectors added at this layer; ones the layer below names are ignored. */
	added: Schema.Array(Schema.String),
	/** Connector id → stored connection uid picked at this layer. */
	account: Schema.Record(Schema.String, Schema.String),
});
export type McpLayer = typeof McpLayer.Type;

export const emptyLayer: McpLayer = { off: [], added: [], account: {} };

/** A stored connection a connector row can use: enabled ones only, a turned-off one does not exist. */
export const McpAccount = Schema.Struct({
	uid: Schema.String,
	account: optional(Schema.String),
	isDefault: Schema.Boolean,
	expired: Schema.Boolean,
});
export type McpAccount = typeof McpAccount.Type;

/** Why a row cannot be switched on at this layer: a file says `"enabled": false`, or Project Settings switched it off. */
export const McpLock = Schema.Literals(["file", "project"]);

/** The account in effect for a connector row: usable, or why the server does not start. */
export const McpConnectionState = Schema.Literals([
	"connected",
	"expired",
	"not_connected",
	"turned_off",
	"no_default",
]);
export type McpConnectionState = typeof McpConnectionState.Type;

/** One server as a layer shows it. */
export const McpRow = Schema.Struct({
	slot: Schema.String,
	/** The server name: the entry's key, or the connector's short name when added in a soft layer. */
	name: Schema.String,
	/** The connector's catalog name, else the server name. */
	title: Schema.String,
	/** Where the entry is defined: a file, or a soft layer at or below this one. */
	from: Schema.Literals(["user", "project", "added"]),
	connector: optional(Schema.String),
	/** A url or command server's url, or its command line. */
	detail: optional(Schema.String),
	on: Schema.Boolean,
	locked: optional(McpLock),
	/** This layer switched it off or picked its account: the reset applies. */
	changed: Schema.Boolean,
	/** Added at this layer: removable, no switch. */
	own: Schema.Boolean,
	/** The connection uid in effect, for a connector row. */
	connection: optional(Schema.String),
	state: optional(McpConnectionState),
	accounts: Schema.Array(McpAccount),
});
export type McpRow = typeof McpRow.Type;

/** A connector the Add Connector menu offers at a layer. */
export const McpAddable = Schema.Struct({
	connector: Schema.String,
	title: Schema.String,
	accounts: Schema.Array(McpAccount),
	/** Present: an `mcp.json` names it, or a soft layer at or below adds it. */
	taken: optional(Schema.Literals(["file", "added"])),
});
export type McpAddable = typeof McpAddable.Type;

export const McpLayerView = Schema.Struct({
	layer: McpLayer,
	rows: Schema.Array(McpRow),
	addable: Schema.Array(McpAddable),
});
export type McpLayerView = typeof McpLayerView.Type;

/** Project Settings and, for a session, This Session over it. */
export const McpView = Schema.Struct({
	/** The project Project Settings belongs to. */
	projectId: Schema.String,
	project: McpLayerView,
	session: optional(McpLayerView),
	/** Problems in the `mcp.json` files; their entries are left out. */
	errors: Schema.Array(Schema.String),
});
export type McpView = typeof McpView.Type;

/** One change to a soft layer, checked against the three rules where it lands. */
export const McpEdit = Schema.Union([
	/** Switch a server off, or back on: on only undoes this layer's own off. */
	Schema.TaggedStruct("switch", { slot: Schema.String, on: Schema.Boolean }),
	/** Add a connector no layer below names, on this connection or the account it would get. */
	Schema.TaggedStruct("add", { connector: Schema.String, connection: optional(Schema.String) }),
	/** Remove a connector this layer added. */
	Schema.TaggedStruct("remove", { connector: Schema.String }),
	/** Run a connector on this connection; the account the layer would get anyway clears the pick. */
	Schema.TaggedStruct("account", { connector: Schema.String, connection: Schema.String }),
	/** Drop this layer's off and account pick for a slot. */
	Schema.TaggedStruct("reset", { slot: Schema.String }),
]);
export type McpEdit = typeof McpEdit.Type;

/** An edit the layer cannot take: a locked server, an unknown connector or connection. */
export class McpEditError extends Schema.TaggedError<McpEditError>()("Mcp.EditError", {
	message: Schema.String,
}) {}

/** The thread has no MCP server of this name, a turn replaced it meanwhile, or no turn started its servers yet. */
export class UnknownServerError extends Schema.TaggedError<UnknownServerError>()("Mcp.UnknownServerError", {
	server: Schema.String,
	message: Schema.String,
}) {}

export const McpBridgeExposure = Schema.Literals(["direct", "codemode", "deferred", "hidden"]);
export type McpBridgeExposure = typeof McpBridgeExposure.Type;

/**
 * Events pushed from a CodeWork host to an attached Desktop reverse MCP bridge.
 *
 * `Ready` confirms ownership immediately on attach. Each `Request` carries a JSON-RPC message
 * originated by a session's MCP client on this host; Desktop answers requests via `mcp.bridge.send`.
 * `Close` signals that a session's bridge transport ended.
 */
export const McpBridgeEvent = Schema.Union([
	Schema.TaggedStruct("Ready", {
		name: Schema.String,
		connectionKey: Schema.String,
	}),
	Schema.TaggedStruct("Request", {
		sessionId: SessionID,
		threadId: optional(ThreadID),
		message: Schema.Json,
	}),
	Schema.TaggedStruct("Close", {
		sessionId: SessionID,
	}),
]);
export type McpBridgeEvent = typeof McpBridgeEvent.Type;

/** A reverse MCP bridge operation failed (invalid name, detached bridge, or closed transport). */
export class McpBridgeError extends Schema.TaggedError<McpBridgeError>()("Mcp.BridgeError", {
	name: Schema.String,
	message: Schema.String,
}) {}

export * as McpSchema from "./mcp.ts";
