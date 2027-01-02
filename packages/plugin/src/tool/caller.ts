import { Context, Effect } from "effect";
import type { ModelContent } from "../tool.ts";
import type { ToolProgressPartial } from "./progress.ts";

export interface NestedCallOptions {
	/** Receives live progress reported by the nested tool. */
	readonly onProgress?: (partial: ToolProgressPartial) => Effect.Effect<void>;
}

/** Result returned to a tool that invoked another tool via {@link ToolCaller}. */
export interface NestedToolResult {
	readonly callID: string;
	readonly name: string;
	readonly status: "completed" | "error" | "aborted";
	readonly content: ModelContent;
	readonly details?: unknown;
	readonly isError: boolean;
	readonly durationMs: number;
}

export interface IToolCaller {
	/**
	 * Invoke another tool in the current turn through the full executor pipeline.
	 * Tool-level failures (unknown, unavailable, model-only, invalid arguments, blocked,
	 * handler error, child self-abort, or post-settle call) return a `NestedToolResult`
	 * with `isError: true`. External interruption of the caller interrupts the child and
	 * propagates interruption cleanly.
	 */
	readonly execute: (
		name: string,
		args?: Record<string, unknown>,
		options?: NestedCallOptions,
	) => Effect.Effect<NestedToolResult>;
}

/**
 * Capability for invoking nested tool calls from inside a tool handler.
 * A `Context.Reference` so reading it keeps `RegisteredTool`'s residual requirement
 * at `ToolProgress` with zero breaking changes to existing plugins.
 */
export const ToolCaller = Context.Reference<IToolCaller>("@codeworksh/plugin/tool/caller/ToolCaller", {
	defaultValue: () => ({
		execute: () => Effect.die("ToolCaller is only available while executing a tool"),
	}),
});
