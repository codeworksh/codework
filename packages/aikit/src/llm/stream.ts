import { APICallError } from "@ai-sdk/provider";
import {
	type FinishReason,
	InvalidToolInputError,
	RetryError,
	streamText,
	type TextStreamPart,
	type ToolSet,
} from "ai";
import * as Message from "../message/message.ts";
import * as Model from "../model/model.ts";
import { encodeOpenRouterReasoningSignature } from "../providers/openrouter/reasoning.ts";
import {
	encodeResponsesTextSignature,
	isResponsesMessagePhase,
	type ResponsesMessagePhase,
} from "../providers/responses/prompt.ts";
import { AssistantMessageEventStream } from "../utils/eventstream.ts";
import { compact } from "../utils/helpers.ts";
import { parseToolCallArguments } from "../utils/jsonparse.ts";
import { ToolCallArgumentsStream } from "../utils/streamjson.ts";
import * as Failure from "./failure.ts";
import { Options, type ProviderOptionBag, type RuntimeOptions } from "./options.ts";
import * as Pricing from "./pricing.ts";
import * as Protocol from "./protocol.ts";
import { resolveAISDKLanguageModel } from "./provider.ts";
import { resolveMethod } from "./registry.ts";
import { formatThrownError } from "./runtime.ts";
import { applyDefaultMaxTokens } from "./shared.ts";
import { hasExceededStrictToolLimits, markStrictToolLimitsExceeded } from "./strict.ts";
import * as Thinking from "./thinking.ts";
import {
	googlePromptBlock,
	googleThoughtSignature,
	convertMessages,
	isAnthropicWire,
	isOwnResponses,
	convertTools,
	requestTools,
	createAssistantMessage,
	encodeCopilotChatReasoningSignature,
	encodeOpenAIReasoningSignature,
	grammarToolInputProperties,
	leadingSystemPrompt,
	mapFinishReason,
	mapUsage,
	toolCallFromPart,
} from "./transform.ts";

type TextBlock = Message.TextContent & { streamId?: string; phase?: ResponsesMessagePhase };
type ThinkingBlock = Message.ThinkingContent & { streamId?: string };

type StreamBlock = TextBlock | ThinkingBlock | Message.ToolCallPendingPart;

function mergeProviderOptions(...sources: Array<ProviderOptionBag | undefined>): ProviderOptionBag {
	const result: ProviderOptionBag = {};
	for (const source of sources) {
		if (!source) continue;
		for (const [key, value] of Object.entries(source)) {
			if (!value) continue;
			result[key] = {
				...result[key],
				...value,
			};
		}
	}
	return result;
}

function configuredCacheRetention(options: RuntimeOptions): "none" | "short" | "long" | undefined {
	if (options.cacheRetention) return options.cacheRetention;
	const env = process.env.CODEWORK_CACHE_RETENTION;
	if (env === "none" || env === "short" || env === "long") return env;
}

function cacheProviderOptions(model: Model.Info, options: RuntimeOptions): ProviderOptionBag {
	const retention = configuredCacheRetention(options);
	const key = Model.optionsKey(model);

	if (retention === "none") return {};

	if (key === "openai") {
		const openai: Record<string, unknown> = {};
		if (options.sessionId) openai.promptCacheKey = options.sessionId;
		if (retention) {
			const usesPromptCacheOptions =
				model.compat?.supportsPromptCacheOptions ??
				Model.usesOpenAIPromptCacheOptionsById(model.api?.id ?? model.id);
			if (usesPromptCacheOptions) {
				const method = resolveMethod(model, options.method);
				// Chat Completions only accepts a 30m TTL in promptCacheOptions.
				const ttl = retention === "long" && method !== Model.APIMethodEnum.chat ? "12h" : "30m";
				openai.promptCacheOptions = { ttl };
			} else {
				openai.promptCacheRetention = retention === "long" ? "24h" : "in_memory";
			}
		}
		return Object.keys(openai).length > 0 ? { [key]: openai } : {};
	}

	if (Thinking.isAnthropicMessagesModel(model) && retention) {
		return {
			[key]: {
				cacheControl: {
					type: "ephemeral",
					...(retention === "long" ? { ttl: "1h" } : {}),
				},
			},
		};
	}

	return {};
}

function resolveProviderOptions(
	model: Model.Info,
	context: Message.Context,
	options: RuntimeOptions,
	plan: Thinking.Plan,
	markers: Thinking.EffortMarkers | undefined,
): ProviderOptionBag {
	const grammars = grammarToolInputProperties(context, model, options.method);
	const key = Model.optionsKey(model);
	const sdkKey = Model.sdkOptionsKey(model);
	const sources = [
		model.providerOptions as ProviderOptionBag | undefined,
		cacheProviderOptions(model, options),
		Thinking.reasoningProviderOptions(model, plan, markers),
		grammars === undefined ? undefined : { [key]: { grammarToolInputProperties: grammars } },
		options.providerOptions as ProviderOptionBag | undefined,
	];
	return mergeProviderOptions(
		...sources.map((source) =>
			key === sdkKey || !source?.[key]
				? source
				: { ...source, [key]: undefined, [sdkKey]: { ...source[sdkKey], ...source[key] } },
		),
	);
}

function partIndex(output: Message.AssistantMessage, block: StreamBlock): number {
	return output.parts.indexOf(block as Message.AssistantMessage["parts"][number]);
}

/** Metadata our own transports (Responses, Copilot's chat reasoning) attach under the model's provider key. */
function responsesMetadata(value: unknown, model: Model.Info): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const metadata = (value as Record<string, unknown>)[Model.optionsKey(model)];
	return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
		? (metadata as Record<string, unknown>)
		: undefined;
}

function ensureTextBlock(output: Message.AssistantMessage, id: string, stream: AssistantMessageEventStream): TextBlock {
	const existing = output.parts.find((part) => part.type === "text" && (part as TextBlock).streamId === id) as
		| TextBlock
		| undefined;
	if (existing) return existing;

	const block: TextBlock = { type: "text", text: "", streamId: id };
	output.parts.push(block);
	stream.push({ type: "text.start", partIndex: partIndex(output, block), partial: output });
	return block;
}

function ensureThinkingBlock(
	output: Message.AssistantMessage,
	id: string,
	stream: AssistantMessageEventStream,
): ThinkingBlock {
	const existing = output.parts.find((part) => part.type === "thinking" && (part as ThinkingBlock).streamId === id) as
		| ThinkingBlock
		| undefined;
	if (existing) return existing;

	const block: ThinkingBlock = { type: "thinking", thinking: "", streamId: id };
	output.parts.push(block);
	stream.push({ type: "thinking.start", partIndex: partIndex(output, block), partial: output });
	return block;
}

function ensureToolCallBlock(
	output: Message.AssistantMessage,
	id: string,
	name: string,
	stream: AssistantMessageEventStream,
	emitStart: boolean,
): Message.ToolCallPendingPart {
	const existing = output.parts.find((part) => part.type === "toolCall" && part.callID === id) as
		| Message.ToolCallPendingPart
		| undefined;
	if (existing) {
		if (!existing.name && name) existing.name = name;
		return existing;
	}

	const block: Message.ToolCallPendingPart = {
		type: "toolCall",
		callID: id,
		name,
		arguments: {},
		status: "pending",
		time: {
			start: Date.now(),
			end: Date.now(),
		},
	};
	output.parts.push(block);
	if (emitStart) {
		stream.push({ type: "toolcall.start", partIndex: partIndex(output, block), partial: output });
	}
	return block;
}

function finishTextBlock(
	output: Message.AssistantMessage,
	id: string,
	stream: AssistantMessageEventStream,
	textSignature?: string,
): void {
	const block = output.parts.find((part) => part.type === "text" && (part as TextBlock).streamId === id) as
		| TextBlock
		| undefined;
	if (!block) return;
	if (textSignature) block.textSignature = textSignature;
	const index = partIndex(output, block);
	delete (block as { streamId?: string }).streamId;
	delete (block as { phase?: ResponsesMessagePhase }).phase;
	stream.push({ type: "text.end", partIndex: index, content: block.text, partial: output });
}

function finishThinkingBlock(
	output: Message.AssistantMessage,
	id: string,
	stream: AssistantMessageEventStream,
	thinkingSignature?: string,
): void {
	const block = output.parts.find((part) => part.type === "thinking" && (part as ThinkingBlock).streamId === id) as
		| ThinkingBlock
		| undefined;
	if (!block) return;
	if (thinkingSignature) block.thinkingSignature = thinkingSignature;
	const index = partIndex(output, block);
	delete (block as { streamId?: string }).streamId;
	stream.push({ type: "thinking.end", partIndex: index, content: block.thinking, partial: output });
}

function finishToolInput(output: Message.AssistantMessage, id: string, stream: AssistantMessageEventStream): void {
	const block = output.parts.find((part) => part.type === "toolCall" && part.callID === id) as
		| Message.ToolCallPendingPart
		| undefined;
	if (!block) return;
	const index = partIndex(output, block);
	stream.push({ type: "toolcall.end", partIndex: index, toolCall: block, partial: output });
}

type ToolCallPart = Extract<TextStreamPart<ToolSet>, { type: "tool-call" }>;

/**
 * The SDK parses the finished text strictly. When that fails it marks the call invalid and keeps the
 * text on the error, so it is parsed again here with string repair, and reported if that fails too.
 */
function finalArguments(part: ToolCallPart): Pick<Message.ToolCallPendingPart, "arguments" | "argumentsError"> {
	if (part.invalid && InvalidToolInputError.isInstance(part.error)) {
		return parseToolCallArguments(part.error.toolInput);
	}
	const input: unknown = part.input;
	if (typeof input === "object" && input !== null && !Array.isArray(input)) {
		return { arguments: input as Record<string, unknown> };
	}
	// A call to an unknown tool is reported by the tool lookup.
	if (part.invalid) return { arguments: {} };
	return parseToolCallArguments(JSON.stringify(input));
}

function finalizeToolCall(
	output: Message.AssistantMessage,
	part: ToolCallPart,
	model: Model.Info,
	stream: AssistantMessageEventStream,
): void {
	const existing = output.parts.find((item) => item.type === "toolCall" && item.callID === part.toolCallId) as
		| Message.ToolCallPendingPart
		| undefined;
	const block = existing ?? toolCallFromPart(part);
	block.callID = part.toolCallId;
	block.name = part.toolName;
	Object.assign(block, finalArguments(part));
	const namespace = responsesMetadata(part.providerMetadata, model)?.namespace;
	const thoughtSignature = googleThoughtSignature(part.providerMetadata);
	if (thoughtSignature) block.thoughtSignature = thoughtSignature;
	if (typeof namespace === "string") block.namespace = namespace;
	block.time.end = Date.now();

	if (!existing) {
		output.parts.push(block);
	}

	const index = partIndex(output, block);
	stream.push({ type: "toolcall.final", partIndex: index, toolCall: block, partial: output });
}

/**
 * Pricing inputs that are only complete once the provider answers.
 *
 * The requested tier is known upfront; the tier actually served and the cache-write
 * breakdown arrive with the terminal usage, and both change what the turn costs.
 */
interface Pricing {
	readonly requestedServiceTier: string | undefined;
	providerMetadata?: unknown;
}

/** The provider's last finish reason: an error stop is classified by it. */
interface Finish {
	reason?: FinishReason;
	raw?: string | undefined;
	promptBlock?: Failure.PromptBlock | undefined;
}

function handlePart(
	part: TextStreamPart<ToolSet>,
	output: Message.AssistantMessage,
	model: Model.Info,
	stream: AssistantMessageEventStream,
	pricing: Pricing,
	finish: Finish,
	toolArgs: Map<string, ToolCallArgumentsStream>,
): void {
	switch (part.type) {
		case "text-start": {
			const block = ensureTextBlock(output, part.id, stream);
			const phase = responsesMetadata(part.providerMetadata, model)?.phase;
			if (isResponsesMessagePhase(phase)) block.phase = phase;
			break;
		}
		case "text-delta": {
			const block = ensureTextBlock(output, part.id, stream);
			const signature = googleThoughtSignature(part.providerMetadata);
			if (signature) block.textSignature = signature;
			block.text += part.text;
			stream.push({ type: "text.delta", partIndex: partIndex(output, block), delta: part.text, partial: output });
			break;
		}
		case "text-end": {
			const metadata = responsesMetadata(part.providerMetadata, model);
			const id =
				typeof metadata?.messageId === "string"
					? metadata.messageId
					: typeof metadata?.itemId === "string"
						? metadata.itemId
						: undefined;
			const existing = output.parts.find(
				(item) => item.type === "text" && (item as TextBlock).streamId === part.id,
			) as TextBlock | undefined;
			const phase = isResponsesMessagePhase(metadata?.phase) ? metadata.phase : existing?.phase;
			finishTextBlock(output, part.id, stream, id ? encodeResponsesTextSignature(id, phase) : undefined);
			break;
		}
		case "reasoning-start":
			ensureThinkingBlock(output, part.id, stream);
			break;
		case "reasoning-delta": {
			const block = ensureThinkingBlock(output, part.id, stream);
			block.thinking += part.text;
			// Capture the provider thinking signature for faithful multi-turn replay.
			// @ai-sdk/anthropic emits it as a reasoning-delta with empty text and providerMetadata.
			const sig =
				(part.providerMetadata?.anthropic as Record<string, unknown> | undefined)?.signature ??
				googleThoughtSignature(part.providerMetadata);
			if (typeof sig === "string") block.thinkingSignature = sig;
			stream.push({
				type: "thinking.delta",
				partIndex: partIndex(output, block),
				delta: part.text,
				partial: output,
			});
			break;
		}
		case "reasoning-end": {
			const metadata = responsesMetadata(part.providerMetadata, model);
			const reasoningItem = metadata?.reasoningItem;
			finishThinkingBlock(
				output,
				part.id,
				stream,
				typeof reasoningItem === "string"
					? reasoningItem
					: (encodeOpenAIReasoningSignature(part.providerMetadata) ??
							encodeCopilotChatReasoningSignature(metadata) ??
							encodeOpenRouterReasoningSignature(part.providerMetadata)),
			);
			break;
		}
		case "tool-input-start":
			ensureToolCallBlock(output, part.id, part.toolName, stream, true);
			toolArgs.set(part.id, new ToolCallArgumentsStream());
			break;
		case "tool-input-delta": {
			const block = ensureToolCallBlock(output, part.id, "", stream, true);
			let args = toolArgs.get(part.id);
			if (!args) toolArgs.set(part.id, (args = new ToolCallArgumentsStream()));
			block.arguments = args.append(part.delta);
			block.time.end = Date.now();
			stream.push({
				type: "toolcall.delta",
				partIndex: partIndex(output, block),
				delta: part.delta,
				partial: output,
			});
			break;
		}
		case "tool-input-end":
			toolArgs.delete(part.id);
			finishToolInput(output, part.id, stream);
			break;
		case "tool-call":
			toolArgs.delete(part.toolCallId);
			finalizeToolCall(output, part, model, stream);
			break;
		case "start-step":
			stampProviderThinkingLevel(output, part.request.body);
			break;
		case "finish-step":
			output.responseId ||= part.response.id;
			if (part.response.modelId && part.response.modelId !== model.id)
				output.responseModel ||= part.response.modelId;
			pricing.providerMetadata = part.providerMetadata ?? pricing.providerMetadata;
			if (model.protocol === Model.KnownProviderEnum.openrouter) {
				const openRouterSignature = encodeOpenRouterReasoningSignature(part.providerMetadata);
				if (openRouterSignature) {
					const thinking = output.parts.findLast((item) => item.type === "thinking");
					if (thinking) {
						thinking.thinkingSignature = openRouterSignature;
					} else {
						output.parts.push({ type: "thinking", thinking: "", thinkingSignature: openRouterSignature });
					}
				}
			}
			const stepMetadata = responsesMetadata(part.providerMetadata, model);
			backfillReasoningSignatures(output, stepMetadata?.backfilledReasoningItems);
			appendReasoningRemovals(output, stepMetadata?.inputTransformations);
			output.usage = mapUsage(part.usage, model, resolvePricing(model, pricing), pricing.providerMetadata);
			output.stopReason = mapFinishReason(part.finishReason);
			finish.reason = part.finishReason;
			finish.raw = part.rawFinishReason;
			finish.promptBlock = googlePromptBlock(part.providerMetadata);
			break;
		case "finish":
			output.usage = mapUsage(part.totalUsage, model, resolvePricing(model, pricing), pricing.providerMetadata);
			output.stopReason = mapFinishReason(part.finishReason);
			finish.reason = part.finishReason;
			finish.raw = part.rawFinishReason;
			break;
		case "abort":
			output.stopReason = "aborted";
			if (part.reason !== undefined) output.errorMessage = part.reason;
			break;
		case "error":
			throw part.error instanceof Error ? part.error : new Error(formatThrownError(part.error));
	}
}

function backfillReasoningSignatures(output: Message.AssistantMessage, backfilled: unknown): void {
	if (typeof backfilled !== "object" || backfilled === null || Array.isArray(backfilled)) return;
	const items = backfilled as Record<string, unknown>;
	for (const part of output.parts) {
		if (part.type !== "thinking" || !part.thinkingSignature) continue;
		try {
			const parsed = JSON.parse(part.thinkingSignature) as {
				type?: unknown;
				id?: unknown;
				encrypted_content?: unknown;
			};
			if (parsed.type !== "reasoning" || typeof parsed.id !== "string" || parsed.encrypted_content) continue;
			const replacement = items[parsed.id];
			if (typeof replacement === "string") part.thinkingSignature = replacement;
		} catch {
			// Non-JSON signature (e.g. Anthropic / Google).
		}
	}
}

/**
 * Records the replayed reasoning items a Responses API withheld from the model, with the reason for each.
 * A removal is reported again on every later request that replays the item.
 *
 * `turn_boundary` removals are left out: models that use only current-turn reasoning (all models
 * before GPT-5.6) report every earlier turn's reasoning item on every request. That is their normal
 * behavior, and storing it would grow the session quadratically with the conversation.
 */
function appendReasoningRemovals(output: Message.AssistantMessage, transformations: unknown): void {
	if (!Array.isArray(transformations)) return;
	const removals = transformations.filter(
		(transformation): transformation is Record<string, unknown> =>
			typeof transformation === "object" &&
			transformation !== null &&
			transformation.type === "reasoning" &&
			transformation.action === "removed" &&
			transformation.reason !== "turn_boundary",
	);
	if (removals.length === 0) return;
	(output.diagnostics ??= []).push({
		type: "openai_input_transformations",
		timestamp: Date.now(),
		details: { transformations: removals.map(({ type, id, action, reason }) => ({ type, id, action, reason })) },
	});
}

function stampProviderThinkingLevel(output: Message.AssistantMessage, body: unknown): void {
	const level = Thinking.providerThinkingLevel(body);
	if (level !== undefined) output.providerThinkingLevel = level;
}

/** A request the provider refused never streams a `start-step`; its body travels on the error. */
function rejectedRequestBody(error: unknown): unknown {
	if (RetryError.isInstance(error)) return rejectedRequestBody(error.lastError);
	return APICallError.isInstance(error) ? error.requestBodyValues : undefined;
}

function resolvePricing(model: Model.Info, pricing: Pricing): number {
	return Pricing.serviceTierCostMultiplier(
		model,
		Pricing.servedServiceTier(model, pricing.requestedServiceTier, pricing.providerMetadata),
	);
}

/**
 * The response ceiling to send, already fitted around the thinking budget by
 * {@link Thinking.resolvePlan}.
 *
 * `plan.maxTokens` is the whole response -- thinking and answer together, which is
 * what Anthropic's own `max_tokens` means. But `@ai-sdk/anthropic` treats
 * `maxOutputTokens` as the answer alone and adds the budget back on before sending
 * (`baseArgs.max_tokens = maxTokens + thinkingBudget`). Handing it the total there
 * would ask for the budget twice, so it gets the answer room and reconstructs the
 * total itself.
 *
 * That only applies when a budget is actually sent. An adaptive model is given an
 * effort level and no budget, so the SDK adds nothing and the total goes through
 * unchanged -- subtracting there would quietly under-ask by the whole budget.
 */
export function resolveMaxOutputTokens(model: Model.Info, plan: Thinking.Plan): number | undefined {
	if (model.compat?.supportsMaxOutputTokens === false) return undefined;
	if (plan.maxTokens === undefined) return undefined;

	const sendsBudget = Thinking.isAnthropicMessagesModel(model) && !model.compat?.forceAdaptiveThinking;
	return sendsBudget ? plan.maxTokens - plan.budget : plan.maxTokens;
}

/** A bare number is a total ceiling only; the idle timeout has to be spelled per chunk. */
function resolveTimeout(options: RuntimeOptions): Parameters<typeof streamText<ToolSet>>[0]["timeout"] {
	const { timeoutMs, idleTimeoutMs } = options;
	if (timeoutMs === undefined && idleTimeoutMs === undefined) return undefined;
	return compact({ totalMs: timeoutMs, firstChunkMs: idleTimeoutMs, chunkMs: idleTimeoutMs });
}

export const stream: Protocol.StreamFunction<Model.KnownProviderEnum, typeof Options> = (model, context, options) => {
	const stream = new AssistantMessageEventStream();
	const runtimeOptions = applyDefaultMaxTokens(model, (options ?? {}) as RuntimeOptions);

	void (async () => {
		const output = createAssistantMessage(model, runtimeOptions.reasoning ?? "off");
		try {
			const plan = Thinking.resolvePlan(model, context, runtimeOptions);
			const markers = Thinking.effortMarkers(model, plan, resolveMethod(model, runtimeOptions.method));
			const languageModel = await resolveAISDKLanguageModel(model, runtimeOptions, plan.budget);
			// Every tool callable now, so calls to tools declared in place still parse.
			const declared = requestTools(context, model, runtimeOptions.method, runtimeOptions.activeTools);
			const messages = convertMessages(context, model, runtimeOptions.method, runtimeOptions.activeTools, markers);
			const providerOptions = resolveProviderOptions(model, context, runtimeOptions, plan, markers) as Parameters<
				typeof streamText<ToolSet>
			>[0]["providerOptions"];
			const pricing: Pricing = {
				requestedServiceTier: Pricing.requestedServiceTier(
					model,
					runtimeOptions,
					providerOptions as ProviderOptionBag,
				),
			};

			const buildParams = async (preferNonStrict: boolean) => {
				const tools = convertTools(
					declared.tools,
					model,
					runtimeOptions.method,
					declared.deferred,
					preferNonStrict,
				);
				const sentPreferStrict =
					declared.tools?.some(
						(tool) =>
							tool.constrainedSampling &&
							tool.constrainedSampling.type === "json_schema" &&
							tool.constrainedSampling.strict === "prefer" &&
							tools?.[tool.name]?.strict === true,
					) ?? false;
				const activeTools = runtimeOptions.activeTools?.filter((name) => !tools || name in tools);

				let params: Parameters<typeof streamText<ToolSet>>[0] = compact({
					model: languageModel,
					// Our own Responses transport receives the system prompt among the messages.
					system: isOwnResponses(model, runtimeOptions.method)
						? undefined
						: leadingSystemPrompt(context, model, runtimeOptions.method),
					messages,
					// Prompt and tool changes sent in place travel as system messages.
					allowSystemInMessages: messages.some((message) => message.role === "system") || undefined,
					tools,
					toolChoice: runtimeOptions.toolChoice as Parameters<typeof streamText<ToolSet>>[0]["toolChoice"],
					activeTools,
					maxOutputTokens: resolveMaxOutputTokens(model, plan),
					temperature: model.compat?.supportsTemperature === false ? undefined : runtimeOptions.temperature,
					providerOptions,
					// The exact body is where `providerThinkingLevel` is read from.
					include: { requestBody: true },
					abortSignal: runtimeOptions.signal,
					timeout: resolveTimeout(runtimeOptions),
					maxRetries: runtimeOptions.maxRetries,
					headers: runtimeOptions.headers,
					// Aikit owns error normalization and emits one terminal error event.
					// AI SDK's default callback logs the raw exception (including request
					// payloads) before that event can reach an SDK or CLI consumer.
					onError: () => {},
				});

				const payload = await runtimeOptions.onPayload?.(params, model);
				if (payload !== undefined) {
					params = payload as Parameters<typeof streamText<ToolSet>>[0];
				}
				return { params, sentPreferStrict };
			};

			const finish: Finish = {};
			const anthropicWire = isAnthropicWire(model, resolveMethod(model, runtimeOptions.method));
			let preferNonStrict = anthropicWire && hasExceededStrictToolLimits(runtimeOptions.sessionId);
			let built = await buildParams(preferNonStrict);
			const toolArgs = new Map<string, ToolCallArgumentsStream>();
			stream.push({ type: "start", partial: output });
			for (;;) {
				try {
					for await (const part of streamText(built.params).fullStream) {
						handlePart(part, output, model, stream, pricing, finish, toolArgs);
					}
					if (
						!preferNonStrict &&
						!runtimeOptions.signal?.aborted &&
						output.parts.length === 0 &&
						built.sentPreferStrict &&
						anthropicWire &&
						finish.raw?.toLowerCase() === "schema_enforcement_failed"
					) {
						(output.diagnostics ??= []).push({
							type: "strictToolsFallback",
							timestamp: Date.now(),
							details: { reason: "schemaEnforcementFailed" },
						});
						preferNonStrict = true;
						markStrictToolLimitsExceeded(runtimeOptions.sessionId);
						delete finish.reason;
						delete finish.raw;
						delete finish.promptBlock;
						delete pricing.providerMetadata;
						output.usage = {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
						output.stopReason = "stop";
						delete output.responseId;
						delete output.responseModel;
						delete output.providerThinkingLevel;
						toolArgs.clear();
						built = await buildParams(preferNonStrict);
						continue;
					}
					break;
				} catch (error) {
					// Claude refuses the whole request when strict tools exceed its limits or use unsupported
					// schema keywords, and `prefer` tools can go non-strict instead. Only a request refused
					// before anything streamed is retried, once.
					const limitMessage = Failure.strictToolLimitMessage(error);
					if (
						preferNonStrict ||
						runtimeOptions.signal?.aborted ||
						output.parts.length > 0 ||
						!built.sentPreferStrict ||
						!anthropicWire ||
						limitMessage === undefined
					) {
						throw error;
					}
					(output.diagnostics ??= []).push({
						type: "strictToolsFallback",
						timestamp: Date.now(),
						error: { message: limitMessage },
						details: { reason: "strictToolLimits" },
					});
					preferNonStrict = true;
					markStrictToolLimitsExceeded(runtimeOptions.sessionId);
					built = await buildParams(preferNonStrict);
				}
			}

			if (runtimeOptions.signal?.aborted || output.stopReason === "aborted") {
				throw new Error(output.errorMessage || "request was aborted");
			}
			if (output.stopReason === "error") {
				if (anthropicWire && built.sentPreferStrict && finish.raw?.toLowerCase() === "schema_enforcement_failed") {
					markStrictToolLimitsExceeded(runtimeOptions.sessionId);
				}
				output.failure = Failure.fromFinishReason(finish.reason, finish.raw, finish.promptBlock);
				throw new Error(output.failure.message);
			}

			output.time.completed = Date.now();
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.parts) {
				delete (block as TextBlock).streamId;
				delete (block as ThinkingBlock).streamId;
			}
			output.time.completed = Date.now();
			// Only the caller's signal means "stop". An abort from inside the SDK, such as its
			// `timeoutMs` timer, is a failure the caller did not ask for.
			stampProviderThinkingLevel(output, rejectedRequestBody(error));
			output.stopReason = runtimeOptions.signal?.aborted ? "aborted" : "error";
			if (output.stopReason === "aborted") {
				output.errorMessage = formatThrownError(error);
			} else {
				output.failure ??= Failure.normalize(error);
				output.errorMessage = output.failure.message;
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};
