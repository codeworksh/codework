import { type Effect, Schema } from "effect";
import { AikitToolCallTerminalPart } from "../event.ts";
import { MessageID, SessionID, ThreadID } from "@codeworksh/schema/ids";
import { type AnyToolDef, type ModelContent, type RegisteredTool, ToolCallContext } from "../tool.ts";

export const ToolBefore = Schema.Struct({
	...ToolCallContext.fields,
	sessionId: SessionID,
	threadId: ThreadID,
	messageId: MessageID,
	params: Schema.Unknown,
});
export type ToolBefore = typeof ToolBefore.Type;
export const ToolAfter = Schema.Struct({ ...ToolBefore.fields, terminal: AikitToolCallTerminalPart });
export type ToolAfter = typeof ToolAfter.Type;
export const ToolBeforeResult = Schema.Struct({ block: Schema.Boolean, reason: Schema.optional(Schema.String) });
export type ToolBeforeResult = typeof ToolBeforeResult.Type;
export type ToolResultContent = ModelContent;
export interface ToolAfterResult {
	readonly content?: ToolResultContent;
	readonly details?: unknown;
	readonly isError?: boolean;
}
export type HookReturn<A> = A | void | Promise<A | void> | Effect.Effect<A | void, unknown>;
export type ToolBeforeFn = (call: ToolBefore) => HookReturn<ToolBeforeResult>;
export type ToolAfterFn = (call: ToolAfter) => HookReturn<ToolAfterResult>;
export interface ToolAddOptions {
	readonly beforeToolCall?: ToolBeforeFn;
	readonly afterToolCall?: ToolAfterFn;
}
export interface ToolDefPatch {
	readonly description?: string;
	readonly label?: string;
	readonly promptSnippet?: string;
	readonly promptGuidelines?: ReadonlyArray<string>;
}
/**
 * One frozen bucket entry: the winning tool for a name together with the hooks that
 * `add` declared alongside it. Kept here rather than in the bucket implementation so
 * the executor shares the contract without importing plugin assembly.
 */
export interface ToolRegistration {
	readonly tool: RegisteredTool;
	readonly hooks: ToolAddOptions;
}
export interface ToolRegistry {
	readonly add: (tool: RegisteredTool, options?: ToolAddOptions) => void;
	readonly update: (name: string, patch: ToolDefPatch) => void;
	readonly list: () => ReadonlyArray<AnyToolDef>;
	readonly get: (name: string) => AnyToolDef | undefined;
	readonly has: (name: string) => boolean;
}
