import type {
	LanguageModelV3,
	LanguageModelV3CallOptions,
	LanguageModelV3FunctionTool,
	LanguageModelV3Prompt,
	ProviderV3,
} from "@ai-sdk/provider";

/** Token usage counts for an emulated turn. */
export interface EmulateUsage {
	/** Non-cached input tokens (maps to aikit `usage.input`). */
	readonly input?: number;
	/** Output tokens (maps to aikit `usage.output`). */
	readonly output?: number;
	/** Cache read input tokens (maps to aikit `usage.cacheRead`). */
	readonly cacheRead?: number;
	/** Cache write input tokens (maps to aikit `usage.cacheWrite`). */
	readonly cacheWrite?: number;
	/** Reasoning output tokens (maps to aikit `usage.reasoning`). */
	readonly reasoning?: number;
}

/** A tool call emitted by an emulated turn. */
export interface EmulateToolCall {
	/** Optional deterministic call ID; defaults to `call_emulate_<turn>_<index>`. */
	readonly id?: string;
	/** Name of the tool to invoke. */
	readonly name: string;
	/** Tool arguments object or raw JSON string. */
	readonly arguments: Record<string, unknown> | string;
	/** Explicit JSON delta chunks to stream before finalizing the tool call. */
	readonly deltas?: readonly string[];
}

export type EmulateErrorKind = "transient" | "rate-limit" | "overflow" | "auth" | "quota" | "stream";

/** Error specification for an emulated failure. */
export interface EmulateError {
	readonly kind: EmulateErrorKind;
	readonly message?: string;
	readonly statusCode?: number;
	readonly code?: string;
	readonly retryAfterMs?: number;
	readonly requestId?: string;
	readonly isRetryable?: boolean;
}

export type EmulateFinishReason = "stop" | "length" | "tool-calls" | "content-filter" | "error" | "other";

/** One scripted turn of an emulated model response. */
export interface EmulateTurn {
	/** Streamed assistant text: a single string or explicit delta chunks. */
	readonly text?: string | readonly string[];
	/** Streamed thinking/reasoning text: a single string or explicit delta chunks. */
	readonly thinking?: string | readonly string[];
	/** Optional signature attached to the completed thinking block. */
	readonly thinkingSignature?: string;
	/** Tool calls to emit; sets default finishReason to `"tool-calls"`. */
	readonly toolCalls?: readonly EmulateToolCall[];
	/** Finish reason; defaults to `"tool-calls"` when toolCalls is non-empty, else `"stop"`. */
	readonly finishReason?: EmulateFinishReason;
	/** Optional provider-native raw finish reason string. */
	readonly rawFinishReason?: string;
	/** Token usage for the turn; deterministic counts are computed when omitted. */
	readonly usage?: EmulateUsage;
	/** Response metadata ID; defaults to `resp_emulate_<turn>`. */
	readonly responseId?: string;
	/** Optional response model ID metadata. */
	readonly responseModel?: string;
	/** Optional delay in milliseconds before each streamed delta (respects AbortSignal). */
	readonly delayMs?: number;
	/** Keep the stream open after any initial deltas until AbortSignal fires. */
	readonly hang?: boolean;
	/** Fail the turn with a normalized provider error (pre-stream or mid-stream if deltas precede it). */
	readonly error?: EmulateError;
}

/** Tool result extracted from the incoming prompt for dynamic scripts. */
export interface EmulateToolResult {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly text: string;
	readonly isError: boolean;
}

/** Captured request context passed to dynamic emulate scripts and recorded for assertions. */
export interface EmulateRequest {
	readonly providerId: string;
	readonly modelId: string;
	readonly sessionId?: string;
	readonly turnIndex: number;
	readonly prompt: LanguageModelV3Prompt;
	readonly tools: readonly LanguageModelV3FunctionTool[];
	readonly toolChoice?: LanguageModelV3CallOptions["toolChoice"];
	readonly maxOutputTokens?: number;
	readonly temperature?: number;
	readonly reasoningEffort?: string;
	readonly headers?: Record<string, string | undefined>;
	readonly providerOptions?: LanguageModelV3CallOptions["providerOptions"];
	readonly lastUserText: string;
	readonly lastToolResults: readonly EmulateToolResult[];
	readonly lastToolResultText: string;
	readonly signal?: AbortSignal;
}

export type EmulateTurnResolver = (request: EmulateRequest) => EmulateTurn | Promise<EmulateTurn>;

export type EmulateScriptStep = EmulateTurn | EmulateTurnResolver;

export type EmulateScriptInput = EmulateScriptStep | readonly EmulateScriptStep[];

/** Stateful scripted driver that produces turns and records every incoming request. */
export interface EmulateScript {
	readonly requests: readonly EmulateRequest[];
	next(request: EmulateRequest): Promise<EmulateTurn>;
	reset(): void;
}

/** Disposable handle returned when registering a named emulate scenario. */
export type EmulateScenarioHandle = (() => void) & {
	readonly [Symbol.dispose]: () => void;
};

/** JSON-serializable per-call options passed under `providerOptions.emulate`. */
export type EmulateLanguageModelOptions = {
	readonly reasoningEffort?: string;
	readonly scenario?: string;
	readonly turn?: EmulateTurn;
	readonly turns?: readonly EmulateTurn[];
};

/** Provider factory settings passed via `createEmulate` or `options.factoryOptions`. */
export interface EmulateProviderSettings {
	readonly providerId?: string;
	readonly sessionId?: string;
	readonly scenario?: string;
	readonly script?: EmulateScript | EmulateScriptInput;
	readonly turn?: EmulateTurn;
	readonly turns?: readonly EmulateTurn[];
}

export interface EmulateProvider extends ProviderV3 {
	(modelId: string): LanguageModelV3;
	languageModel(modelId: string): LanguageModelV3;
}
