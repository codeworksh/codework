import { Schema } from "effect";
import { NonNegativeInt } from "./common.ts";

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

/** The thread has no MCP server of this name, a turn replaced it meanwhile, or no turn started its servers yet. */
export class UnknownServerError extends Schema.TaggedError<UnknownServerError>()("Mcp.UnknownServerError", {
	server: Schema.String,
	message: Schema.String,
}) {}

export * as McpSchema from "./mcp.ts";
