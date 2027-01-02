import Type, { type Static, type TSchema } from "typebox";
import { uuidv7 } from "uuidv7";
import * as Failure from "../llm/failure/schema.ts";
import * as Model from "../model/model.ts";

export const TextContentSchema = Type.Object({
	type: Type.Literal("text"),
	text: Type.String(),
	textSignature: Type.Optional(Type.String()), // e.g., for OpenAI responses, the message ID
});
export type TextContent = Static<typeof TextContentSchema>;

export const ImageContentSchema = Type.Object({
	type: Type.Literal("image"),
	data: Type.String(), // base64 encoded image data
	mimeType: Type.String(), // e.g., "image/jpeg", "image/png"
});
export type ImageContent = Static<typeof ImageContentSchema>;

export const ThinkingContentSchema = Type.Object({
	type: Type.Literal("thinking"),
	thinking: Type.String(),
	// Provider-native replay data: an Anthropic signature, serialized OpenAI
	// reasoning metadata, or a serialized OpenAI Codex reasoning item.
	thinkingSignature: Type.Optional(Type.String()),
	/** When true, the thinking content was redacted by safety filters. The opaque
	 *  encrypted payload is stored in `thinkingSignature` so it can be passed back
	 *  to the API for multi-turn continuity. */
	redacted: Type.Optional(Type.Boolean()),
});
export type ThinkingContent = Static<typeof ThinkingContentSchema>;

export const ToolCallBaseSchema = Type.Object({
	type: Type.Literal("toolCall"),
	callID: Type.String(),
	name: Type.String(),
	arguments: Type.Record(Type.String(), Type.Any()),
	thoughtSignature: Type.Optional(Type.String()), // Google-specific: opaque signature for reusing thought context
	namespace: Type.Optional(Type.String()), // OpenAI Responses namespace for dynamically loaded tools
	/**
	 * Set when the model's complete arguments text was not a valid JSON object. `arguments` is then `{}`.
	 * Describes the problem and includes the text the model sent; tool argument validation fails with it.
	 */
	argumentsError: Type.Optional(Type.String()),
	time: Type.Object({
		start: Type.Number(), // Unix timestamp in milliseconds
		end: Type.Number(), // Unix timestamp in milliseconds, last known lifecycle update
	}),
});

export const NestedToolCallRecordSchema = Type.Object({
	callID: Type.String(),
	parentCallId: Type.String(),
	name: Type.String(),
	/** Omitted when over per-call or total byte caps; `argumentsBytes` gives size. */
	arguments: Type.Optional(Type.Record(Type.String(), Type.Any())),
	/** UTF-8 byte size of JSON-serialized arguments when `arguments` is omitted. */
	argumentsBytes: Type.Optional(Type.Number()),
	/** Compact subject returned by `ToolDef.subject(params)` (strict JSON, <= 1,024 chars). */
	subject: Type.Optional(Type.Record(Type.String(), Type.Any())),
	status: Type.Union([
		Type.Literal("completed"),
		Type.Literal("error"),
		Type.Literal("aborted"),
		Type.Literal("unfinished"),
	]),
	durationMs: Type.Optional(Type.Number()),
	/** Truncated error text when `status === "error"`. */
	error: Type.Optional(Type.String()),
});
export type NestedToolCallRecord = Static<typeof NestedToolCallRecordSchema>;

export const NestedToolCallsSchema = Type.Object({
	calls: Type.Array(NestedToolCallRecordSchema),
	/** False when recorded entries were dropped, arguments omitted, or any call remained unfinished. */
	complete: Type.Boolean(),
});
export type NestedToolCalls = Static<typeof NestedToolCallsSchema>;

export const ToolSuccessResult = Type.Object({
	content: Type.Array(Type.Union([TextContentSchema, ImageContentSchema])),
	details: Type.Optional(Type.Any()),
	isError: Type.Literal(false),
	nestedCalls: Type.Optional(NestedToolCallsSchema),
});
export const ToolErrorResult = Type.Object({
	content: Type.Array(Type.Union([TextContentSchema, ImageContentSchema])),
	details: Type.Optional(Type.Any()),
	isError: Type.Literal(true),
	nestedCalls: Type.Optional(NestedToolCallsSchema),
});
export const ToolRunningPartial = Type.Object({
	content: Type.Optional(Type.Array(Type.Union([TextContentSchema, ImageContentSchema]))),
	details: Type.Optional(Type.Any()),
});

export const ToolStatusEnum = {
	pending: "pending",
	running: "running",
	completed: "completed",
	error: "error",
	skipped: "skipped",
	aborted: "aborted",
} as const;

export const ToolRunningSchema = Type.Object({
	status: Type.Literal(ToolStatusEnum.running),
	partial: Type.Optional(ToolRunningPartial),
});
export const ToolCompletedSchema = Type.Object({
	status: Type.Literal(ToolStatusEnum.completed),
	result: ToolSuccessResult,
});
export const ToolErrorSchema = Type.Object({
	status: Type.Literal(ToolStatusEnum.error),
	result: ToolErrorResult,
});
export const ToolSkippedSchema = Type.Object({
	status: Type.Literal(ToolStatusEnum.skipped),
	result: ToolErrorResult,
});
export const ToolAbortedSchema = Type.Object({
	status: Type.Literal(ToolStatusEnum.aborted),
	result: ToolErrorResult,
});

export const ToolCallPendingPartSchema = Type.Intersect([
	ToolCallBaseSchema,
	Type.Object({
		status: Type.Literal(ToolStatusEnum.pending),
	}),
]);
export const ToolCallRunningPartSchema = Type.Evaluate(Type.Intersect([ToolCallBaseSchema, ToolRunningSchema]));
export const ToolCallCompletedPartSchema = Type.Evaluate(Type.Intersect([ToolCallBaseSchema, ToolCompletedSchema]));
export const ToolCallErrorPartSchema = Type.Evaluate(Type.Intersect([ToolCallBaseSchema, ToolErrorSchema]));
export const ToolCallSkippedPartSchema = Type.Evaluate(Type.Intersect([ToolCallBaseSchema, ToolSkippedSchema]));
export const ToolCallAbortedPartSchema = Type.Evaluate(Type.Intersect([ToolCallBaseSchema, ToolAbortedSchema]));
export const ToolCallTerminalPartSchema = Type.Union([
	ToolCallCompletedPartSchema,
	ToolCallErrorPartSchema,
	ToolCallSkippedPartSchema,
	ToolCallAbortedPartSchema,
]);

export const ToolCallInFlightSchema = Type.Object({
	callID: Type.String(),
	name: Type.String(),
	rawArgs: Type.Record(Type.String(), Type.Unknown()),
	argumentsError: Type.Optional(Type.String()),
	args: Type.Optional(Type.Unknown()),
});
export type ToolCallInFlight = Static<typeof ToolCallInFlightSchema>;

export const ToolCallSchema = Type.Union([
	ToolCallPendingPartSchema,
	ToolCallRunningPartSchema,
	ToolCallTerminalPartSchema,
]);

export type ToolCall = Static<typeof ToolCallSchema>;
export type ToolCallPendingPart = Static<typeof ToolCallPendingPartSchema>;
export type ToolCallRunningPart = Static<typeof ToolCallRunningPartSchema>;
export type ToolCallCompletedPart = Static<typeof ToolCallCompletedPartSchema>;
export type ToolCallErrorPart = Static<typeof ToolCallErrorPartSchema>;
export type ToolCallSkippedPart = Static<typeof ToolCallSkippedPartSchema>;
export type ToolCallAbortedPart = Static<typeof ToolCallAbortedPartSchema>;
export type ToolCallTerminalPart = Static<typeof ToolCallTerminalPartSchema>;

export const UsageSchema = Type.Object({
	input: Type.Number(),
	output: Type.Number(),
	/** Subset of `input` tokens attributable to image inputs, when reported separately. */
	imageInput: Type.Optional(Type.Number()),
	/** Subset of `output` tokens attributable to generated images, when reported separately. */
	imageOutput: Type.Optional(Type.Number()),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
	/** Subset of `cacheWrite` written with 1h retention. Only Anthropic reports this split. */
	cacheWrite1h: Type.Optional(Type.Number()),
	reasoning: Type.Optional(Type.Number()),
	totalTokens: Type.Number(),
	cost: Type.Object({
		input: Type.Number(),
		output: Type.Number(),
		cacheRead: Type.Number(),
		cacheWrite: Type.Number(),
		total: Type.Number(),
	}),
});
export type Usage = Static<typeof UsageSchema>;

export const StopReasonSchema = Type.Union([
	Type.Literal("stop"),
	Type.Literal("length"),
	Type.Literal("toolUse"),
	Type.Literal("error"),
	Type.Literal("aborted"),
]);
export type StopReason = Static<typeof StopReasonSchema>;

export const UserMessageSchema = Type.Object({
	messageId: Type.String(),
	role: Type.Literal("user"),
	time: Type.Object({
		created: Type.Number(),
	}),
	parts: Type.Array(Type.Union([TextContentSchema, ImageContentSchema])),
});
export type UserMessage = Static<typeof UserMessageSchema>;

/** Something aikit did on the caller's behalf while producing a message, such as a request retried in another shape. */
export const AssistantMessageDiagnosticSchema = Type.Object({
	type: Type.String(),
	timestamp: Type.Number(),
	error: Type.Optional(
		Type.Object({
			name: Type.Optional(Type.String()),
			message: Type.String(),
			stack: Type.Optional(Type.String()),
			code: Type.Optional(Type.Union([Type.String(), Type.Number()])),
		}),
	),
	details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
export type AssistantMessageDiagnostic = Static<typeof AssistantMessageDiagnosticSchema>;

export const AssistantMessageSchema = Type.Object({
	role: Type.Literal("assistant"),
	protocol: Model.KnownProviderEnumSchema,
	provider: Model.ProviderInfo,
	model: Type.String(),
	/** Thinking level the caller requested, before aikit fits it to the model. */
	thinkingLevel: Model.ThinkingLevel,
	/** Provider-native thinking value the request carried. Absent for budget-only or unmanaged reasoning. */
	providerThinkingLevel: Type.Optional(Type.String()),
	usage: UsageSchema,
	stopReason: StopReasonSchema,
	errorMessage: Type.Optional(Type.String()),
	/**
	 * Structured, provider-independent failure details for a failed request.
	 * The schema is based on ai-sdk as the underlying provider wire protocol.
	 * Depends on ai-sdk
	 */
	failure: Type.Optional(Failure.FailureSchema),
	diagnostics: Type.Optional(Type.Array(AssistantMessageDiagnosticSchema)),
	time: Type.Object({
		created: Type.Number(),
		completed: Type.Number(),
	}),
	parts: Type.Array(Type.Union([TextContentSchema, ImageContentSchema, ThinkingContentSchema, ToolCallSchema])),
	responseId: Type.Optional(Type.String()), // Provider-specific response/message identifier when the upstream API exposes one
	responseModel: Type.Optional(Type.String()), // Concrete routed model identifier when it differs from the requested model
	messageId: Type.String(),
});
export type AssistantMessage = Static<typeof AssistantMessageSchema>;

type UserMessageInit = Omit<UserMessage, "messageId"> & {
	messageId?: string;
};

type AssistantMessageInit = Omit<AssistantMessage, "messageId"> & {
	messageId?: string;
};

export function createMessageId(): string {
	return uuidv7();
}

export function createUserMessage(message: UserMessageInit): UserMessage {
	const { messageId = createMessageId(), ...rest } = message;
	return {
		messageId,
		...rest,
	};
}

export function createAssistantMessage(message: AssistantMessageInit): AssistantMessage {
	const { messageId = createMessageId(), ...rest } = message;
	return {
		messageId,
		...rest,
	};
}

export const GrammarVariantsSchema = Type.Partial(
	Type.Object({
		openai_lark: Type.String(),
		openai_regex: Type.String(),
	}),
);
export type GrammarVariants = Static<typeof GrammarVariantsSchema>;

export const ConstrainedSamplingSchema = Type.Union([
	Type.Object({
		type: Type.Literal("json_schema"),
		strict: Type.Union([Type.Literal("prefer"), Type.Literal("require")]),
	}),
	Type.Object({
		type: Type.Literal("grammar"),
		variants: GrammarVariantsSchema,
	}),
]);
export type ConstrainedSampling = Static<typeof ConstrainedSamplingSchema>;

/**
 * Generic tool definition with typed parameter schema.
 * Usage:
 *
 * const search = Message.defineTool({
 *   name: "search",
 *   description: "Search documents",
 *   parameters: Type.Object({
 *     query: Type.String(),
 *     limit: Type.Optional(Type.Number()),
 *   }),
 * });
 *
 * type SearchParams = Static<typeof search.parameters>;
 */
export const ToolSchema = Type.Object({
	name: Type.String(),
	description: Type.String(),
	parameters: Type.Unsafe<TSchema>({}),
	constrainedSampling: Type.Optional(Type.Union([Type.Literal(false), ConstrainedSamplingSchema])),
});
export interface Tool<TParameters extends TSchema = TSchema> {
	name: string;
	description: string;
	parameters: TParameters;
	/** How the provider constrains generated tool-call arguments (strict JSON schema or grammar).
	 * used by convert tool.
	 * */
	constrainedSampling?: false | ConstrainedSampling;
}
export type ToolArguments<T extends Tool> = Static<T["parameters"]>;

export function defineTool<TParameters extends TSchema>(tool: Tool<TParameters>): Tool<TParameters> {
	return tool;
}

export const ToolReferenceSchema = Type.Object({
	name: Type.String(),
});
export type ToolReference = Static<typeof ToolReferenceSchema>;

/**
 * A change to the system prompt and tool set at one point in the transcript.
 *
 * `Context.systemPrompt` and `Context.tools` hold the prompt and tools at the start of the
 * conversation; each system message changes them from its position on. Replaying them in
 * order yields the current prompt and tools. A redefinition is a removal plus an addition of
 * the same name.
 */
export const SystemMessageSchema = Type.Object({
	messageId: Type.String(),
	role: Type.Literal("system"),
	time: Type.Object({
		created: Type.Number(),
	}),
	/** Instructions that apply from this point on, after the earlier ones. */
	content: Type.Optional(Type.String()),
	/**
	 * Named prompt sections rendered after the content. A later message replaces a section by
	 * name, and `null` removes it. Keep each section self-delimiting (a tag) so the model can
	 * relate an update to the original, and avoid integer-like names, which JSON reorders.
	 */
	sections: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
	/** Complete definitions of tools that become available at this point. */
	toolsAdded: Type.Optional(Type.Array(ToolSchema)),
	/** Tools that stop being available at this point. */
	toolsRemoved: Type.Optional(Type.Array(ToolReferenceSchema)),
	/** Caller data kept with the message; never sent to a provider. */
	metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
export type SystemMessage = Static<typeof SystemMessageSchema>;

export const MessageSchema = Type.Union([SystemMessageSchema, UserMessageSchema, AssistantMessageSchema]);
export type Message = Static<typeof MessageSchema>;

type SystemMessageInit = Omit<SystemMessage, "messageId" | "role" | "time"> & {
	messageId?: string;
	time?: SystemMessage["time"];
};

export function createSystemMessage(message: SystemMessageInit): SystemMessage {
	const { messageId = createMessageId(), time = { created: Date.now() }, ...rest } = message;
	return { messageId, role: "system", time, ...rest };
}

export const ContextSchema = Type.Object({
	systemPrompt: Type.Optional(Type.String()),
	messages: Type.Array(MessageSchema),
	tools: Type.Optional(Type.Array(ToolSchema)),
	/** Tools a later system message may add, for transports that must declare every tool up front. */
	deferredTools: Type.Optional(Type.Array(ToolSchema)),
});
export type Context = Static<typeof ContextSchema>;

function isUnresolvedToolCall(toolCall: ToolCall): toolCall is ToolCallPendingPart | ToolCallRunningPart {
	return toolCall.status === ToolStatusEnum.pending || toolCall.status === ToolStatusEnum.running;
}

function syntheticSkippedToolCall(toolCall: ToolCallPendingPart | ToolCallRunningPart): ToolCall {
	const {
		status: _status,
		partial: _partial,
		...base
	} = toolCall as (ToolCallPendingPart | ToolCallRunningPart) & {
		partial?: unknown;
	};

	return {
		...base,
		status: ToolStatusEnum.skipped,
		result: {
			content: [{ type: "text", text: "no result provided" }],
			isError: true,
		},
		time: {
			...toolCall.time,
			end: Math.max(toolCall.time.end, Date.now()),
		},
	};
}

const USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
const TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";

// Consecutive images collapse into a single placeholder.
export function omitImages(content: (TextContent | ImageContent)[], placeholder: string): TextContent[] {
	const result: TextContent[] = [];
	for (const [index, block] of content.entries()) {
		if (block.type === "text") result.push(block);
		else if (content[index - 1]?.type !== "image") result.push({ type: "text", text: placeholder });
	}
	return result;
}

function omitToolImages(toolCall: ToolCall): ToolCall {
	if (!("result" in toolCall) || !toolCall.result.content.some((content) => content.type === "image")) return toolCall;
	return {
		...toolCall,
		result: { ...toolCall.result, content: omitImages(toolCall.result.content, TOOL_IMAGE_PLACEHOLDER) },
	} as ToolCall;
}

export function transformMessages<TProtocol extends Model.KnownProviderEnum>(
	messages: Message[],
	model: Model.TModel<TProtocol>,
	normalizeToolCallId?: (id: string, model: Model.TModel<TProtocol>, source: AssistantMessage) => string,
): Message[] {
	const toolCallIDMap = new Map<string, string>();
	const supportsImages = model.input.includes("image");

	const transformed: Message[] = [];
	for (const msg of messages) {
		if (msg.role === "system") {
			transformed.push(msg);
			continue;
		}
		if (msg.role === "user") {
			transformed.push(supportsImages ? msg : { ...msg, parts: omitImages(msg.parts, USER_IMAGE_PLACEHOLDER) });
			continue;
		}

		const assistantMsg = msg as AssistantMessage;
		const isSameModel =
			assistantMsg.provider.id === model.provider.id &&
			assistantMsg.protocol === model.protocol &&
			assistantMsg.model === model.id;

		const transformedParts = assistantMsg.parts.flatMap((block) => {
			if (block.type === "thinking") {
				// Signatures only verify on the model that made them, and readable thinking sent as
				// text makes the new model treat it as part of its visible reply.
				if (!isSameModel) return [];
				// Signed or redacted blocks replay even when empty (OpenAI encrypted reasoning).
				if (block.redacted || block.thinkingSignature) return block;
				if (!block.thinking || block.thinking.trim() === "") return [];
				return block;
			}

			if (block.type === "text") {
				if (isSameModel) return block;
				return {
					type: "text" as const,
					text: block.text,
				};
			}

			if (block.type === "toolCall") {
				const toolCall = block as ToolCall;
				let normalizedToolCall: ToolCall = toolCall;

				if (!isSameModel && toolCall.thoughtSignature) {
					normalizedToolCall = { ...toolCall };
					delete (normalizedToolCall as { thoughtSignature?: string }).thoughtSignature;
				}

				const normalizedID = toolCallIDMap.get(block.callID);
				if (normalizedID && normalizedID !== block.callID) {
					normalizedToolCall = { ...normalizedToolCall, callID: normalizedID };
				} else if (!isSameModel && normalizeToolCallId) {
					const nextID = normalizeToolCallId(toolCall.callID, model, assistantMsg);
					if (nextID !== toolCall.callID) {
						toolCallIDMap.set(toolCall.callID, nextID);
						normalizedToolCall = { ...normalizedToolCall, callID: nextID };
					}
				}

				return normalizedToolCall;
			}

			return block;
		});
		const parts = transformedParts.map((block) => {
			if (block.type !== "toolCall") return block;
			const toolCall = isUnresolvedToolCall(block) ? syntheticSkippedToolCall(block) : block;
			return supportsImages ? toolCall : omitToolImages(toolCall);
		});

		transformed.push({
			...assistantMsg,
			parts,
		});
	}

	return transformed;
}
