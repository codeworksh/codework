import {
	APICallError,
	NoSuchModelError,
	type JSONObject,
	type LanguageModelV3,
	type LanguageModelV3CallOptions,
	type LanguageModelV3Content,
	type LanguageModelV3FinishReason,
	type LanguageModelV3FunctionTool,
	type LanguageModelV3GenerateResult,
	type LanguageModelV3Prompt,
	type LanguageModelV3StreamPart,
	type LanguageModelV3StreamResult,
	type LanguageModelV3Usage,
	type SharedV3Warning,
} from "@ai-sdk/provider";
import { StreamProviderError } from "ai";
import { EMULATE_PROVIDER } from "./model.ts";
import { createEmulateScript, resolveBuiltInTurn, resolveRegisteredScenario } from "./script.ts";
import type {
	EmulateError,
	EmulateLanguageModelOptions,
	EmulateProvider,
	EmulateProviderSettings,
	EmulateRequest,
	EmulateScript,
	EmulateToolCall,
	EmulateToolResult,
	EmulateTurn,
	EmulateUsage,
} from "./types.ts";

function isEmulateScript(value: unknown): value is EmulateScript {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as EmulateScript).next === "function" &&
		typeof (value as EmulateScript).reset === "function" &&
		Array.isArray((value as EmulateScript).requests)
	);
}

function abortError(signal?: AbortSignal): Error {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	return new DOMException(typeof reason === "string" ? reason : "The operation was aborted.", "AbortError");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError(signal));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function waitForAbort(signal?: AbortSignal): Promise<never> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	return new Promise<never>((_resolve, reject) => {
		signal?.addEventListener("abort", () => reject(abortError(signal)), { once: true });
	});
}

function extractLastUserText(prompt: LanguageModelV3Prompt): string {
	for (let i = prompt.length - 1; i >= 0; i--) {
		const message = prompt[i];
		if (!message || message.role !== "user") continue;
		const parts: string[] = [];
		for (const part of message.content) {
			if (part.type === "text") parts.push(part.text);
		}
		return parts.join("");
	}
	return "";
}

function formatToolOutput(output: unknown): { text: string; isError: boolean } {
	if (typeof output === "string") {
		return { text: output, isError: false };
	}
	if (typeof output !== "object" || output === null) {
		return { text: output === undefined || output === null ? "" : JSON.stringify(output), isError: false };
	}
	const record = output as Record<string, unknown>;
	const type = typeof record.type === "string" ? record.type : undefined;
	if (type === "text" || type === "error-text") {
		return {
			text: typeof record.value === "string" ? record.value : "",
			isError: type === "error-text",
		};
	}
	if (type === "json" || type === "error-json") {
		return {
			text: JSON.stringify(record.value),
			isError: type === "error-json",
		};
	}
	if (type === "content" && Array.isArray(record.value)) {
		const text = record.value
			.flatMap((item) => {
				if (typeof item !== "object" || item === null) return [];
				const entry = item as Record<string, unknown>;
				return entry.type === "text" && typeof entry.text === "string" ? [entry.text] : [];
			})
			.join("\n");
		return { text, isError: false };
	}
	return { text: JSON.stringify(output), isError: false };
}

function extractTrailingToolResults(prompt: LanguageModelV3Prompt): EmulateToolResult[] {
	let lastUserIndex = -1;
	for (let i = prompt.length - 1; i >= 0; i--) {
		if (prompt[i]?.role === "user") {
			lastUserIndex = i;
			break;
		}
	}
	const results: EmulateToolResult[] = [];
	for (let i = lastUserIndex + 1; i < prompt.length; i++) {
		const message = prompt[i];
		if (!message || message.role !== "tool") continue;
		for (const part of message.content) {
			if (part.type !== "tool-result") continue;
			const formatted = formatToolOutput(part.output);
			results.push({
				toolCallId: part.toolCallId,
				toolName: part.toolName,
				text: formatted.text,
				isError: formatted.isError,
			});
		}
	}
	return results;
}

function toChunks(value: string | readonly string[] | undefined): string[] {
	if (value === undefined) return [];
	return typeof value === "string" ? (value.length > 0 ? [value] : []) : [...value];
}

function buildUsage(
	usage: EmulateUsage | undefined,
	promptTextLength: number,
	outputTextLength: number,
	thinkingTextLength: number,
): LanguageModelV3Usage {
	const cacheRead = usage?.cacheRead ?? 0;
	const cacheWrite = usage?.cacheWrite ?? 0;
	const noCache = usage?.input ?? Math.max(1, Math.ceil(promptTextLength / 4));
	const reasoning =
		usage?.reasoning ?? (thinkingTextLength > 0 ? Math.max(1, Math.ceil(thinkingTextLength / 4)) : undefined);
	const outputTotal = usage?.output ?? Math.max(1, Math.ceil((outputTextLength + thinkingTextLength) / 4));
	const textTokens = Math.max(0, outputTotal - (reasoning ?? 0));

	return {
		inputTokens: {
			total: noCache + cacheRead + cacheWrite,
			noCache,
			cacheRead,
			cacheWrite,
		},
		outputTokens: {
			total: outputTotal,
			text: textTokens,
			reasoning,
		},
	};
}

function buildError(spec: EmulateError, url: string): Error {
	const responseHeaders: Record<string, string> = {
		...(spec.retryAfterMs !== undefined ? { "retry-after-ms": String(spec.retryAfterMs) } : {}),
		...(spec.requestId !== undefined ? { "x-request-id": spec.requestId } : {}),
	};

	if (spec.kind === "stream") {
		return new StreamProviderError({
			message: spec.message ?? "Emulated stream provider error",
			statusCode: spec.statusCode ?? 503,
			code: spec.code ?? "server_error",
			type: spec.code ?? "server_error",
			isRetryable: spec.isRetryable ?? true,
		});
	}

	const defaults: Record<
		Exclude<EmulateError["kind"], "stream">,
		{ statusCode: number; code: string; message: string; isRetryable: boolean }
	> = {
		transient: {
			statusCode: 503,
			code: "server_unavailable",
			message: "Service temporarily unavailable",
			isRetryable: true,
		},
		"rate-limit": {
			statusCode: 429,
			code: "rate_limit_exceeded",
			message: "Rate limit exceeded",
			isRetryable: true,
		},
		overflow: {
			statusCode: 400,
			code: "context_length_exceeded",
			message: "Your input exceeds the context window of this model",
			isRetryable: false,
		},
		quota: {
			statusCode: 429,
			code: "insufficient_quota",
			message: "Insufficient quota",
			isRetryable: false,
		},
		auth: {
			statusCode: 401,
			code: "invalid_api_key",
			message: "Invalid API key",
			isRetryable: false,
		},
	};

	const base = defaults[spec.kind];
	const statusCode = spec.statusCode ?? base.statusCode;
	const code = spec.code ?? base.code;
	const message = spec.message ?? base.message;
	const isRetryable = spec.isRetryable ?? base.isRetryable;

	return new APICallError({
		message,
		url,
		requestBodyValues: {},
		statusCode,
		responseHeaders,
		responseBody: JSON.stringify({ error: { code, message } }),
		data: { error: { code, message } },
		isRetryable,
	});
}

function hasPartialContent(turn: EmulateTurn): boolean {
	return (
		toChunks(turn.thinking).length > 0 ||
		toChunks(turn.text).length > 0 ||
		(turn.toolCalls !== undefined && turn.toolCalls.length > 0)
	);
}

function serializeToolCall(call: EmulateToolCall): { input: string; deltas: string[] } {
	const input = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
	const deltas = call.deltas ? [...call.deltas] : [input];
	return { input, deltas };
}

class EmulateLanguageModel implements LanguageModelV3 {
	readonly specificationVersion = "v3" as const;
	readonly modelId: string;

	private readonly providerId: string;
	private readonly settings: EmulateProviderSettings;
	private readonly localScript: EmulateScript | undefined;
	private turnCounter = 0;

	constructor(modelId: string, settings: EmulateProviderSettings) {
		this.modelId = modelId;
		this.settings = settings;
		this.providerId = settings.providerId ?? EMULATE_PROVIDER;
		if (settings.script !== undefined) {
			this.localScript = isEmulateScript(settings.script) ? settings.script : createEmulateScript(settings.script);
		} else if (settings.turns !== undefined) {
			this.localScript = createEmulateScript(settings.turns);
		} else if (settings.turn !== undefined) {
			this.localScript = createEmulateScript(settings.turn);
		}
	}

	get provider(): string {
		return this.providerId;
	}

	get supportedUrls(): Record<string, RegExp[]> {
		return {};
	}

	private buildRequest(options: LanguageModelV3CallOptions, callOptions: EmulateLanguageModelOptions): EmulateRequest {
		const tools: LanguageModelV3FunctionTool[] = (options.tools ?? []).filter(
			(tool): tool is LanguageModelV3FunctionTool => tool.type === "function",
		);
		const lastUserText = extractLastUserText(options.prompt);
		const lastToolResults = extractTrailingToolResults(options.prompt);
		const lastToolResultText = lastToolResults.map((result) => result.text).join(" | ");

		return {
			providerId: this.providerId,
			modelId: this.modelId,
			...(this.settings.sessionId !== undefined && { sessionId: this.settings.sessionId }),
			turnIndex: this.turnCounter,
			prompt: options.prompt,
			tools,
			...(options.toolChoice !== undefined && { toolChoice: options.toolChoice }),
			...(options.maxOutputTokens !== undefined && { maxOutputTokens: options.maxOutputTokens }),
			...(options.temperature !== undefined && { temperature: options.temperature }),
			...(callOptions.reasoningEffort !== undefined && { reasoningEffort: callOptions.reasoningEffort }),
			...(options.headers !== undefined && { headers: options.headers }),
			...(options.providerOptions !== undefined && { providerOptions: options.providerOptions }),
			lastUserText,
			lastToolResults,
			lastToolResultText,
			...(options.abortSignal !== undefined && { signal: options.abortSignal }),
		};
	}

	private async resolveTurn(
		request: EmulateRequest,
		callOptions: EmulateLanguageModelOptions,
	): Promise<{ turn: EmulateTurn; turnIndex: number }> {
		if (callOptions.turn !== undefined) {
			const turnIndex = this.turnCounter++;
			return { turn: callOptions.turn, turnIndex };
		}
		if (callOptions.turns !== undefined) {
			const turnIndex = this.turnCounter++;
			const turn = callOptions.turns[turnIndex];
			if (turn === undefined) {
				throw new Error(`emulate turns exhausted after ${callOptions.turns.length} turn(s)`);
			}
			return { turn, turnIndex };
		}
		if (this.localScript !== undefined) {
			const turnIndex = this.localScript.requests.length;
			const turn = await this.localScript.next(request);
			this.turnCounter += 1;
			return { turn, turnIndex };
		}

		const explicitScenario = callOptions.scenario ?? this.settings.scenario;
		const registered = resolveRegisteredScenario(this.providerId, this.modelId, explicitScenario);
		if (registered !== undefined) {
			const turnIndex = registered.requests.length;
			const turn = await registered.next(request);
			this.turnCounter += 1;
			return { turn, turnIndex };
		}

		const turnIndex = this.turnCounter++;
		const turn = resolveBuiltInTurn(this.providerId, this.modelId, { ...request, turnIndex }, explicitScenario);
		return { turn, turnIndex };
	}

	async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
		const signal = options.abortSignal;
		if (signal?.aborted) {
			throw abortError(signal);
		}

		const callOptions = (options.providerOptions?.[EMULATE_PROVIDER] ?? {}) as EmulateLanguageModelOptions;
		const request = this.buildRequest(options, callOptions);
		const url = `emulate://${this.providerId}/${this.modelId}`;
		const { turn, turnIndex } = await this.resolveTurn(request, callOptions);

		if (signal?.aborted) {
			throw abortError(signal);
		}

		const requestBody: Record<string, unknown> = {
			model: this.modelId,
			...(callOptions.reasoningEffort && callOptions.reasoningEffort !== "off"
				? { reasoning: { effort: callOptions.reasoningEffort } }
				: {}),
		};

		// A turn with an error and no partial content fails immediately, as an HTTP 4xx/5xx does.
		if (turn.error !== undefined && !hasPartialContent(turn)) {
			throw buildError(turn.error, url);
		}

		const thinkingChunks = toChunks(turn.thinking);
		const textChunks = toChunks(turn.text);
		const toolCalls = turn.toolCalls ?? [];
		const delayMs = turn.delayMs ?? 0;
		const responseId = turn.responseId ?? `resp_emulate_${turnIndex}`;
		const responseModel = turn.responseModel ?? this.modelId;
		const warnings: SharedV3Warning[] = [];

		const promptLength = JSON.stringify(options.prompt).length;
		const thinkingLength = thinkingChunks.reduce((sum, chunk) => sum + chunk.length, 0);
		const outputLength =
			textChunks.reduce((sum, chunk) => sum + chunk.length, 0) +
			toolCalls.reduce((sum, call) => sum + serializeToolCall(call).input.length, 0);
		const usage = buildUsage(turn.usage, promptLength, outputLength, thinkingLength);
		const unifiedReason = turn.finishReason ?? (toolCalls.length > 0 ? "tool-calls" : "stop");
		const finishReason: LanguageModelV3FinishReason = {
			unified: unifiedReason,
			raw: turn.rawFinishReason ?? unifiedReason,
		};

		const stream = new ReadableStream<LanguageModelV3StreamPart>({
			async start(controller) {
				try {
					controller.enqueue({ type: "stream-start", warnings });
					controller.enqueue({
						type: "response-metadata",
						id: responseId,
						modelId: responseModel,
					});

					if (thinkingChunks.length > 0) {
						const reasoningId = `reasoning_${turnIndex}`;
						controller.enqueue({ type: "reasoning-start", id: reasoningId });
						for (const delta of thinkingChunks) {
							await sleep(delayMs, signal);
							controller.enqueue({ type: "reasoning-delta", id: reasoningId, delta });
						}
						controller.enqueue({
							type: "reasoning-end",
							id: reasoningId,
							...(turn.thinkingSignature !== undefined
								? {
										providerMetadata: {
											[EMULATE_PROVIDER]: { reasoningItem: turn.thinkingSignature } as JSONObject,
										},
									}
								: {}),
						});
					}

					if (textChunks.length > 0) {
						const textId = `text_${turnIndex}`;
						controller.enqueue({ type: "text-start", id: textId });
						for (const delta of textChunks) {
							await sleep(delayMs, signal);
							controller.enqueue({ type: "text-delta", id: textId, delta });
						}
						controller.enqueue({ type: "text-end", id: textId });
					}

					for (const [index, call] of toolCalls.entries()) {
						const toolCallId = call.id ?? `call_emulate_${turnIndex}_${index}`;
						const { input, deltas } = serializeToolCall(call);
						controller.enqueue({ type: "tool-input-start", id: toolCallId, toolName: call.name });
						for (const delta of deltas) {
							await sleep(delayMs, signal);
							controller.enqueue({ type: "tool-input-delta", id: toolCallId, delta });
						}
						controller.enqueue({ type: "tool-input-end", id: toolCallId });
						controller.enqueue({
							type: "tool-call",
							toolCallId,
							toolName: call.name,
							input,
						});
					}

					if (turn.hang) {
						await waitForAbort(signal);
					}

					if (turn.error !== undefined) {
						await sleep(delayMs, signal);
						controller.enqueue({ type: "error", error: buildError(turn.error, url) });
						controller.close();
						return;
					}

					controller.enqueue({
						type: "finish",
						finishReason,
						usage,
					});
					controller.close();
				} catch (error) {
					controller.error(error);
				}
			},
		});

		return {
			stream,
			request: { body: requestBody },
			response: { headers: {} },
		};
	}

	async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
		const { stream, request, response } = await this.doStream(options);
		const content: LanguageModelV3Content[] = [];
		const textBlocks = new Map<string, Extract<LanguageModelV3Content, { type: "text" }>>();
		const reasoningBlocks = new Map<string, Extract<LanguageModelV3Content, { type: "reasoning" }>>();
		const warnings: SharedV3Warning[] = [];
		let finishReason: LanguageModelV3FinishReason = { unified: "other", raw: undefined };
		let usage: LanguageModelV3Usage = buildUsage(undefined, 0, 0, 0);
		let responseId: string | undefined;
		let responseModelId: string | undefined;

		const reader = stream.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				switch (value.type) {
					case "stream-start":
						warnings.push(...value.warnings);
						break;
					case "response-metadata":
						responseId = value.id ?? responseId;
						responseModelId = value.modelId ?? responseModelId;
						break;
					case "text-start": {
						const block: Extract<LanguageModelV3Content, { type: "text" }> = { type: "text", text: "" };
						textBlocks.set(value.id, block);
						content.push(block);
						break;
					}
					case "text-delta": {
						const block = textBlocks.get(value.id);
						if (block) block.text += value.delta;
						break;
					}
					case "reasoning-start": {
						const block: Extract<LanguageModelV3Content, { type: "reasoning" }> = {
							type: "reasoning",
							text: "",
						};
						reasoningBlocks.set(value.id, block);
						content.push(block);
						break;
					}
					case "reasoning-delta": {
						const block = reasoningBlocks.get(value.id);
						if (block) block.text += value.delta;
						break;
					}
					case "reasoning-end": {
						const block = reasoningBlocks.get(value.id);
						if (block && value.providerMetadata) block.providerMetadata = value.providerMetadata;
						break;
					}
					case "tool-call":
						content.push(value);
						break;
					case "finish":
						finishReason = value.finishReason;
						usage = value.usage;
						break;
					case "error":
						throw value.error;
					default:
						break;
				}
			}
		} finally {
			reader.releaseLock();
		}

		return {
			content,
			finishReason,
			usage,
			warnings,
			...(request !== undefined && { request }),
			response: {
				...(responseId !== undefined && { id: responseId }),
				...(responseModelId !== undefined && { modelId: responseModelId }),
				...(response?.headers !== undefined && { headers: response.headers }),
			},
		};
	}
}

export function createEmulate(options: EmulateProviderSettings = {}): EmulateProvider {
	const createLanguageModel = (modelId: string) => new EmulateLanguageModel(modelId, options);

	const provider = function (modelId: string) {
		if (new.target) {
			throw new Error("emulate model function cannot be called with the new keyword.");
		}
		return createLanguageModel(modelId);
	};

	provider.specificationVersion = "v3" as const;
	provider.languageModel = createLanguageModel;
	provider.embeddingModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
	};
	provider.textEmbeddingModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
	};
	provider.imageModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "imageModel" });
	};

	return provider as EmulateProvider;
}

/** Default emulate provider instance. */
export const emulate = createEmulate();
