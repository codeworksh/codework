import {
	jsonSchema,
	type AssistantModelMessage,
	type FinishReason,
	type LanguageModelUsage,
	type ModelMessage,
	type TextStreamPart,
	type ToolModelMessage,
	type ToolSet,
	type UserModelMessage,
} from "ai";
import type { LanguageModelV3FunctionTool, SharedV3ProviderOptions } from "@ai-sdk/provider";
import * as Message from "../message/message.ts";
import * as Transcript from "../message/transcript.ts";
import type * as Failure from "./failure.ts";
import * as Pricing from "./pricing.ts";
import * as Model from "../model/model.ts";
import { COPILOT_REASONING_FIELD } from "../providers/github-copilot/copilot-reasoning.ts";
import {
	decodeOpenRouterReasoningSignature,
	type OpenRouterReasoningDetail,
} from "../providers/openrouter/reasoning.ts";
import { parseResponsesTextSignature } from "../providers/responses/prompt.ts";
import { resolveToolGrammar, type ResponsesToolChange } from "../providers/responses/tools.ts";
import { shortHash } from "../utils/hash.ts";
import { sanitizeSurrogates } from "../utils/sanitize.ts";
import { packageForModel, resolveMethod } from "./registry.ts";
import { resolveStrictParameters } from "./strict.ts";
import { isAnthropicMessagesModel, type EffortMarkers } from "./thinking.ts";

type ToolCallPart = Extract<Message.AssistantMessage["parts"][number], { type: "toolCall" }>;
type TerminalToolCall = Exclude<ToolCallPart, Message.ToolCallPendingPart | Message.ToolCallRunningPart>;

export function createAssistantMessage(
	model: Model.Info,
	thinkingLevel: Model.ThinkingLevel,
): Message.AssistantMessage {
	return Message.createAssistantMessage({
		role: "assistant",
		parts: [],
		protocol: model.protocol,
		provider: model.provider,
		model: model.id,
		thinkingLevel,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		time: {
			created: Date.now(),
			completed: Date.now(),
		},
	});
}

function userContent(parts: Message.UserMessage["parts"]): ModelMessage[] {
	const content: Exclude<UserModelMessage["content"], string> = [];
	for (const part of parts) {
		if (part.type === "text") {
			const text = sanitizeSurrogates(part.text);
			if (text.trim().length > 0) {
				content.push({ type: "text", text });
			}
			continue;
		}
		content.push({ type: "file", data: part.data, mediaType: part.mimeType });
	}

	if (content.length === 0) return [];
	return [{ role: "user", content }];
}

function sanitizeValue(value: unknown): unknown {
	if (typeof value === "string") return sanitizeSurrogates(value);
	if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
	if (typeof value === "object" && value !== null) {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			result[key] = sanitizeValue(item);
		}
		return result;
	}
	return value;
}

function sanitizeRecord(value: Record<string, unknown>): Record<string, unknown> {
	return sanitizeValue(value) as Record<string, unknown>;
}

const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";
const MOVED_TOOL_IMAGE_PLACEHOLDER = "(see attached image)";
const CHAT_TOOL_IMAGES_CAPTION = "Attached image(s) from tool result:";
const GEMINI_TOOL_IMAGES_CAPTION = "Tool result image:";

/**
 * Where a tool result's images go when the wire cannot carry them inside the result. Each case
 * sends them in a user message after the turn's tool results:
 * - `anthropicError`: Anthropic rejects images in error tool results.
 * - `chat`: Chat Completions adapters serialize tool result images as JSON text.
 * - `gemini`: before Gemini 3 (and for non-Gemini models), an image-only result loses its function response.
 */
type MovedImages = "anthropicError" | "chat" | "gemini";

const COPILOT = "@codeworksh/ai-sdk-github-copilot";

export function isAnthropicWire(model: Model.Info, method: Model.APIMethodEnum): boolean {
	if (packageForModel(model) === COPILOT) return method === Model.APIMethodEnum.messages;
	return isAnthropicMessagesModel(model);
}

/** Whether the model runs on our own Responses transport: Codex, and Copilot's `/responses`. */
export function isOwnResponses(model: Model.Info, methodOverride?: Model.APIMethodEnum): boolean {
	if (model.protocol === Model.KnownProviderEnum.openaiCodex) return true;
	return (
		model.protocol === Model.KnownProviderEnum.githubCopilot &&
		resolveMethod(model, methodOverride) === Model.APIMethodEnum.responses
	);
}

function isChatCompletions(model: Model.Info, method: Model.APIMethodEnum): boolean {
	const npm = packageForModel(model);
	// The compatible adapter falls back to its chat model for every other method.
	if (npm === "@ai-sdk/openai-compatible") return true;
	if (npm === COPILOT) return method !== Model.APIMethodEnum.responses && method !== Model.APIMethodEnum.messages;
	return npm === "@ai-sdk/openai" && method === Model.APIMethodEnum.chat;
}

function isGoogleProtocol(model: Model.Info): boolean {
	return model.protocol === Model.KnownProviderEnum.google || model.protocol === Model.KnownProviderEnum.googleVertex;
}

function googleModelId(model: Model.Info): string {
	return model.api?.id ?? model.id;
}

/** Whether a Google model uses legacy function responses (images move to a user message). */
function isLegacyGoogleToolResults(model: Model.Info): boolean {
	if (!isGoogleProtocol(model)) return false;
	return !(model.compat?.supportsMultimodalToolResults ?? Model.isGemini3OrLaterById(googleModelId(model)));
}

function supportsGoogleStrictMode(model: Model.Info): boolean {
	return model.compat?.supportsStrictMode ?? Model.isGemini3OrLaterById(googleModelId(model));
}

function requiresGoogleThoughtSignatures(model: Model.Info): boolean {
	if (!isGoogleProtocol(model)) return false;
	return model.compat?.requiresThoughtSignatures ?? Model.isGemini3OrLaterById(googleModelId(model));
}

function movedImages(
	toolCall: TerminalToolCall,
	model: Model.Info,
	method: Model.APIMethodEnum,
): MovedImages | undefined {
	if (!toolCall.result.content.some((content) => content.type === "image")) return;
	if (isAnthropicWire(model, method)) return toolCall.result.isError ? "anthropicError" : undefined;
	if (isChatCompletions(model, method)) return "chat";
	if (isLegacyGoogleToolResults(model)) return "gemini";
}

function toolResultOutput(toolCall: TerminalToolCall, moved: MovedImages | undefined) {
	const content =
		moved === "anthropicError"
			? Message.omitImages(toolCall.result.content, ERROR_TOOL_IMAGE_PLACEHOLDER)
			: moved
				? toolCall.result.content.filter((content) => content.type === "text")
				: toolCall.result.content;
	const joined = content
		.filter((content) => content.type === "text")
		.map((content) => sanitizeSurrogates(content.text))
		.join("\n");
	const text =
		moved && moved !== "anthropicError" && joined.trim().length === 0 ? MOVED_TOOL_IMAGE_PLACEHOLDER : joined;
	const images = content.filter((content) => content.type === "image");

	// The AI SDK's content output has no error flag, so other providers keep the images and lose
	// the flag: Google drops its `error` key, OpenAI-family wires have no flag to lose.
	if (toolCall.result.isError && images.length === 0) {
		return {
			type: "error-text" as const,
			value: text || "tool returned an error",
		};
	}

	if (images.length === 0) {
		return {
			type: "text" as const,
			value: text,
		};
	}

	return {
		type: "content" as const,
		value: [
			...(text.length > 0 ? [{ type: "text" as const, text }] : []),
			...images.map((image) => ({
				type: "file" as const,
				data: { type: "data" as const, data: image.data },
				mediaType: image.mimeType,
			})),
		],
	};
}

function normalizeOpenAICodexIdPart(value: string): string {
	return value
		.replace(/[^a-zA-Z0-9_-]/g, "_")
		.slice(0, 64)
		.replace(/_+$/, "");
}

export function normalizeOpenAICodexToolCallId(
	id: string,
	model: Model.Info,
	source: Message.AssistantMessage,
): string {
	if (!id.includes("|")) return normalizeOpenAICodexIdPart(id);
	const [callId, itemId = ""] = id.split("|");
	const normalizedCallId = normalizeOpenAICodexIdPart(callId ?? "");
	const isForeignToolCall = source.provider.id !== model.provider.id || source.protocol !== model.protocol;
	let normalizedItemId = isForeignToolCall ? `fc_${shortHash(itemId)}` : normalizeOpenAICodexIdPart(itemId);
	if (!normalizedItemId.startsWith("fc_") && !normalizedItemId.startsWith("ctc_")) {
		normalizedItemId = normalizeOpenAICodexIdPart(`fc_${normalizedItemId}`);
	}
	return `${normalizedCallId}|${normalizedItemId}`;
}

/**
 * OpenAI (`call_id`, at most 64 characters), Anthropic (`^[a-zA-Z0-9_-]+$`) and
 * OpenRouter upstreams take a foreign tool call ID verbatim, so a Codex
 * `call|item` ID keeps only its unique call half.
 */
function normalizeForeignToolCallId(id: string): string {
	if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return id;
	return normalizeOpenAICodexIdPart(id.split("|")[0] ?? id);
}

function toolCallIdNormalizer(model: Model.Info, method: Model.APIMethodEnum) {
	if (isOwnResponses(model, method)) return normalizeOpenAICodexToolCallId;
	switch (model.protocol) {
		case Model.KnownProviderEnum.openaiCodex:
			return normalizeOpenAICodexToolCallId;
		case Model.KnownProviderEnum.openai:
		case Model.KnownProviderEnum.anthropic:
		case Model.KnownProviderEnum.google:
		case Model.KnownProviderEnum.googleVertex:
		case Model.KnownProviderEnum.googleVertexAnthropic:
		case Model.KnownProviderEnum.openrouter:
			return normalizeForeignToolCallId;
		default:
			return undefined;
	}
}

type OpenAIReasoningMetadata = {
	itemId: string;
	reasoningEncryptedContent?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function encodeOpenAIReasoningSignature(providerMetadata: unknown): string | undefined {
	if (!isRecord(providerMetadata)) return;
	const metadata = providerMetadata.openai;
	if (!isRecord(metadata) || typeof metadata.itemId !== "string") return;

	const signature: OpenAIReasoningMetadata = { itemId: metadata.itemId };
	if (typeof metadata.reasoningEncryptedContent === "string" || metadata.reasoningEncryptedContent === null) {
		signature.reasoningEncryptedContent = metadata.reasoningEncryptedContent;
	}
	return JSON.stringify(signature);
}

function decodeOpenAIReasoningSignature(signature: string): OpenAIReasoningMetadata | undefined {
	try {
		const parsed: unknown = JSON.parse(signature);
		if (isRecord(parsed) && typeof parsed.itemId === "string") {
			return {
				itemId: parsed.itemId,
				...(typeof parsed.reasoningEncryptedContent === "string" || parsed.reasoningEncryptedContent === null
					? { reasoningEncryptedContent: parsed.reasoningEncryptedContent }
					: {}),
			};
		}
	} catch {
		return;
	}
}

/**
 * The reasoning item our Responses transport replays from a thinking signature. Copilot
 * messages from before it ran on that transport carry `{ itemId, reasoningEncryptedContent }`
 * instead of the item; those replay when they hold encrypted content.
 */
function responsesReasoningItem(signature: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(signature);
		if (!isRecord(parsed)) return;
		if (parsed.type === "reasoning" && typeof parsed.id === "string") return signature;
		const legacy = decodeOpenAIReasoningSignature(signature);
		if (!legacy || typeof legacy.reasoningEncryptedContent !== "string") return;
		return JSON.stringify({
			type: "reasoning",
			id: legacy.itemId,
			encrypted_content: legacy.reasoningEncryptedContent,
			summary: [],
		});
	} catch {
		return;
	}
}

/**
 * Copilot's chat reasoning as a thinking signature: the bare field name when only text came,
 * else `{ field?, reasoning_opaque }`, without `field` when the opaque state came alone.
 */
export function encodeCopilotChatReasoningSignature(metadata: Record<string, unknown> | undefined): string | undefined {
	const field = metadata?.reasoningField === COPILOT_REASONING_FIELD ? COPILOT_REASONING_FIELD : undefined;
	const opaque = metadata?.reasoningOpaque;
	if (typeof opaque === "string" && opaque.length > 0) return JSON.stringify({ field, reasoning_opaque: opaque });
	return field;
}

function decodeCopilotChatReasoningSignature(
	signature: string | undefined,
): { field?: typeof COPILOT_REASONING_FIELD; opaque?: string } | undefined {
	if (signature === COPILOT_REASONING_FIELD) return { field: signature };
	if (!signature?.startsWith("{")) return;
	try {
		const parsed: unknown = JSON.parse(signature);
		if (!isRecord(parsed) || typeof parsed.reasoning_opaque !== "string" || parsed.reasoning_opaque.length === 0)
			return;
		if (parsed.field === undefined) return { opaque: parsed.reasoning_opaque };
		return parsed.field === COPILOT_REASONING_FIELD
			? { field: parsed.field, opaque: parsed.reasoning_opaque }
			: undefined;
	} catch {
		return;
	}
}

/**
 * The reasoning a Copilot chat message replays beside its content: the latest opaque state with
 * the text in its field, else the text in the field of the first thinking with text.
 */
function copilotChatReasoning(parts: Message.AssistantMessage["parts"]): Record<string, string> | undefined {
	const thinking = parts.filter((part) => part.type === "thinking");
	const signatures = thinking.map((part) => decodeCopilotChatReasoningSignature(part.thinkingSignature));
	const latest = signatures.findLast((signature) => signature?.opaque !== undefined);
	const opaque = latest?.opaque;
	const withText = thinking.filter((part) => part.thinking.trim().length > 0);
	const field = latest
		? latest.field
		: signatures[thinking.findIndex((part) => part.thinking.trim().length > 0)]?.field;
	if (opaque === undefined && field === undefined) return;
	return {
		...(field && withText.length > 0
			? { [field]: withText.map((part) => sanitizeSurrogates(part.thinking)).join("\n") }
			: {}),
		...(opaque !== undefined ? { reasoning_opaque: opaque } : {}),
	};
}

/** The keys Google's packages file response metadata under: Gemini's, then Vertex's current and legacy ones. */
const GOOGLE_METADATA_KEYS = ["google", "googleVertex", "vertex"] as const;

/**
 * Documented Google sentinel for replaying foreign-model functionCall parts that never had a
 * Gemini thoughtSignature. Applied only on cross-model handoffs so missing same-model signatures
 * still surface adapter warnings instead of being masked.
 */
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";

export function googleThoughtSignature(metadata: unknown): string | undefined {
	if (!isRecord(metadata)) return;
	for (const key of GOOGLE_METADATA_KEYS) {
		const provider = metadata[key];
		if (isRecord(provider) && typeof provider.thoughtSignature === "string") return provider.thoughtSignature;
	}
}

/** The prompt block Google reported in a finish's `promptFeedback`, under the Gemini or Vertex key. */
export function googlePromptBlock(metadata: unknown): Failure.PromptBlock | undefined {
	if (!isRecord(metadata)) return;
	for (const key of GOOGLE_METADATA_KEYS) {
		const feedback = isRecord(metadata[key]) ? metadata[key].promptFeedback : undefined;
		if (!isRecord(feedback)) continue;
		const reason = feedback.blockReason;
		if (typeof reason !== "string" || reason === "" || reason.endsWith("_UNSPECIFIED")) continue;
		return {
			reason,
			message: typeof feedback.blockReasonMessage === "string" ? feedback.blockReasonMessage : undefined,
			safetyRatings: Array.isArray(feedback.safetyRatings) ? feedback.safetyRatings.filter(isRecord) : undefined,
		};
	}
}

function assistantMessages(
	message: Message.AssistantMessage,
	model: Model.Info,
	method: Model.APIMethodEnum,
): ModelMessage[] {
	if (message.stopReason === "error" || message.stopReason === "aborted") return [];

	const assistantContent: Exclude<AssistantModelMessage["content"], string> = [];
	const toolResults: ToolModelMessage["content"] = [];
	const movedImageContent: Exclude<UserModelMessage["content"], string> = [];
	const openrouterReasoningDetails: OpenRouterReasoningDetail[] = [];
	// Replay metadata for our own Responses transport, only from a message it produced.
	const responsesKey =
		isOwnResponses(model, method) && message.protocol === model.protocol && message.provider.id === model.provider.id
			? Model.optionsKey(model)
			: undefined;
	// Replay message itemId + phase for direct OpenAI Responses (@ai-sdk/openai), same model only.
	const openAIResponsesReplay =
		!responsesKey &&
		model.protocol === Model.KnownProviderEnum.openai &&
		method !== Model.APIMethodEnum.chat &&
		message.protocol === model.protocol &&
		message.provider.id === model.provider.id &&
		message.model === model.id;
	const googleReplay =
		isGoogleProtocol(model) &&
		message.protocol === model.protocol &&
		message.provider.id === model.provider.id &&
		message.model === model.id;
	const googleOptions = (signature: string | undefined) =>
		googleReplay && signature ? { [Model.sdkOptionsKey(model)]: { thoughtSignature: signature } } : undefined;
	const skipForeignGoogleThoughtSignature = !googleReplay && requiresGoogleThoughtSignatures(model);
	let signedForeignGoogleToolCall = false;
	// Copilot's chat endpoint takes reasoning as fields of the assistant message, which the adapter
	// copies from its `openaiCompatible` options.
	const chatReasoning =
		message.protocol === Model.KnownProviderEnum.githubCopilot && method === Model.APIMethodEnum.chat
			? copilotChatReasoning(message.parts)
			: undefined;

	for (const part of message.parts) {
		const google = googleOptions(
			part.type === "text"
				? part.textSignature
				: part.type === "thinking"
					? part.thinkingSignature
					: part.type === "toolCall"
						? part.thoughtSignature
						: undefined,
		);
		if (part.type === "text") {
			const text = sanitizeSurrogates(part.text);
			if (text.trim().length === 0) continue;
			const parsedResponsesText =
				part.textSignature && (responsesKey || openAIResponsesReplay)
					? parseResponsesTextSignature(part.textSignature)
					: undefined;
			const textProviderOptions = google
				? google
				: parsedResponsesText && responsesKey
					? {
							[responsesKey]: {
								messageId: parsedResponsesText.id,
								...(parsedResponsesText.phase !== undefined ? { phase: parsedResponsesText.phase } : {}),
							},
						}
					: parsedResponsesText && openAIResponsesReplay
						? {
								openai: {
									itemId: parsedResponsesText.id,
									...(parsedResponsesText.phase !== undefined ? { phase: parsedResponsesText.phase } : {}),
								},
							}
						: undefined;
			assistantContent.push({
				type: "text",
				text,
				...(textProviderOptions ? { providerOptions: textProviderOptions } : {}),
			});
			continue;
		}
		if (part.type === "thinking") {
			const thinking = sanitizeSurrogates(part.thinking);
			if (thinking.trim().length === 0 && !part.thinkingSignature) continue;

			if (responsesKey) {
				// Only a signed reasoning item replays; unsigned thinking is dropped.
				const reasoningItem = part.thinkingSignature ? responsesReasoningItem(part.thinkingSignature) : undefined;
				if (!reasoningItem) continue;
				assistantContent.push({
					type: "reasoning",
					text: thinking,
					providerOptions: { [responsesKey]: { reasoningItem } },
				} as (typeof assistantContent)[number]);
				continue;
			}

			if (chatReasoning) continue;
			if (message.protocol === Model.KnownProviderEnum.githubCopilot) {
				/*
				 * Copilot Messages models carry Anthropic signatures. Thinking that cannot be
				 * replayed natively survives as plain text instead of going out unsigned.
				 */
				const openai = part.thinkingSignature ? decodeOpenAIReasoningSignature(part.thinkingSignature) : undefined;
				if (method === Model.APIMethodEnum.messages && part.thinkingSignature && !openai) {
					assistantContent.push({
						type: "reasoning",
						text: thinking,
						providerOptions: { anthropic: { signature: part.thinkingSignature } },
					} as (typeof assistantContent)[number]);
				} else if (thinking.trim().length > 0) {
					assistantContent.push({ type: "text", text: thinking });
				}
				continue;
			}

			const reasoning: Record<string, unknown> = { type: "reasoning", text: thinking };
			// OpenAI Responses only accepts native reasoning items with encoded metadata.
			if (message.protocol === Model.KnownProviderEnum.openai) {
				if (!part.thinkingSignature) continue;
				const openai = decodeOpenAIReasoningSignature(part.thinkingSignature);
				if (!openai) continue;
				reasoning.providerOptions = { openai };
			} else if (message.protocol === Model.KnownProviderEnum.openrouter) {
				if (model.protocol === Model.KnownProviderEnum.openrouter && part.thinkingSignature) {
					const details = decodeOpenRouterReasoningSignature(part.thinkingSignature);
					if (details) {
						openrouterReasoningDetails.push(...details);
						reasoning.providerOptions = { openrouter: { reasoning_details: details } };
					}
				}
			} else if (google) {
				reasoning.providerOptions = google;
			} else if (part.thinkingSignature && message.protocol !== "google" && message.protocol !== "google-vertex") {
				reasoning.providerOptions = { anthropic: { signature: part.thinkingSignature } };
			}
			assistantContent.push(reasoning as (typeof assistantContent)[number]);
			continue;
		}
		if (part.type !== "toolCall") continue;

		const responsesToolMetadata: { namespace?: string; omitItemId?: boolean } = {};
		if (responsesKey && part.namespace) responsesToolMetadata.namespace = part.namespace;
		if (responsesKey && message.model !== model.id) responsesToolMetadata.omitItemId = true;
		let toolGoogle = google;
		if (!toolGoogle && skipForeignGoogleThoughtSignature && !signedForeignGoogleToolCall) {
			toolGoogle = { [Model.sdkOptionsKey(model)]: { thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR } };
			signedForeignGoogleToolCall = true;
		}
		assistantContent.push({
			type: "tool-call",
			toolCallId: part.callID,
			toolName: part.name,
			input: sanitizeRecord(part.arguments ?? {}),
			...(toolGoogle ? { providerOptions: toolGoogle } : {}),
			...(responsesKey && Object.keys(responsesToolMetadata).length > 0
				? { providerOptions: { [responsesKey]: responsesToolMetadata } }
				: {}),
		});

		const terminal = part.status === "pending" || part.status === "running" ? undefined : part;
		const moved = terminal ? movedImages(terminal, model, method) : undefined;
		toolResults.push({
			type: "tool-result",
			toolCallId: part.callID,
			toolName: part.name,
			output: terminal
				? toolResultOutput(terminal, moved)
				: {
						type: "error-text",
						value: "no result provided",
					},
		});
		if (terminal && moved) {
			const caption =
				moved === "anthropicError"
					? `Images from the error result of tool call ${part.callID} (${part.name}):`
					: moved === "gemini"
						? GEMINI_TOOL_IMAGES_CAPTION
						: movedImageContent.length === 0
							? CHAT_TOOL_IMAGES_CAPTION
							: undefined;
			movedImageContent.push(
				...(caption === undefined ? [] : [{ type: "text" as const, text: caption }]),
				...terminal.result.content.flatMap((content) =>
					content.type === "image"
						? [{ type: "file" as const, data: content.data, mediaType: content.mimeType }]
						: [],
				),
			);
		}
	}

	const result: ModelMessage[] = [];
	if (assistantContent.length > 0 || chatReasoning) {
		const assistantProviderOptions = chatReasoning
			? { openaiCompatible: chatReasoning }
			: openrouterReasoningDetails.length > 0
				? ({ openrouter: { reasoning_details: openrouterReasoningDetails } } as unknown as SharedV3ProviderOptions)
				: undefined;
		result.push({
			role: "assistant",
			content: assistantContent,
			...(assistantProviderOptions ? { providerOptions: assistantProviderOptions } : {}),
		});
	}
	if (toolResults.length > 0) {
		result.push({ role: "tool", content: toolResults });
	}
	// @ai-sdk/anthropic merges this into the tool results' user message, after the tool_result blocks.
	if (movedImageContent.length > 0) {
		result.push({ role: "user", content: movedImageContent });
	}
	return result;
}

/**
 * How the model's transport expresses tool changes after the first request. Our own Responses
 * transport supports `changes` / `additions`, and `@ai-sdk/openai-compatible` supports Kimi-style
 * `additions`; other AI SDK adapters take the current tool set top-level. A request limited to
 * some tools (`activeTools`) takes them top-level too, since only that list is filtered.
 */
function transcriptToolSupport(
	model: Model.Info,
	method: Model.APIMethodEnum | undefined,
	restricted = false,
): Transcript.TranscriptToolSupport {
	if (restricted) return "none";
	if (kimiToolAdditions(model, method, restricted)) return "additions";
	if (!isOwnResponses(model, method)) return "none";
	if (supportsMidConvoSystemMessages(model, method) && model.compat?.supportsAdditionalTools) return "changes";
	return model.compat?.supportsToolSearch ? "additions" : "none";
}

/**
 * Whether prompt changes go in place as system messages. Our own Responses transport, the
 * AI SDK's OpenAI Responses, Anthropic Messages, and OpenAI-compatible adapters keep them
 * where they stand; other Chat Completions transports fold them into the leading system prompt.
 */
function supportsMidConvoSystemMessages(model: Model.Info, method: Model.APIMethodEnum | undefined): boolean {
	if (model.compat?.supportsMidConvoSystemMessages !== true) return false;
	return (
		isOwnResponses(model, method) ||
		packageForModel(model) === "@ai-sdk/openai-compatible" ||
		!isChatCompletions(model, resolveMethod(model, method))
	);
}

/**
 * Kimi K3 on `@ai-sdk/openai-compatible`: tools added after the last removal/redeclaration go
 * in place in a tool-bearing system message (`{ role: "system", content: "", tools }`), and
 * `transformRequestBody` strips those names from top-level `tools` so the cached prefix holds.
 */
function kimiToolAdditions(model: Model.Info, method: Model.APIMethodEnum | undefined, restricted: boolean): boolean {
	return (
		!restricted &&
		packageForModel(model) === "@ai-sdk/openai-compatible" &&
		supportsMidConvoSystemMessages(model, method) &&
		model.compat?.supportsMidConvoToolAdditions === true
	);
}

/**
 * Anthropic with tool changes in place: every tool the thread can reach is declared up front, the
 * ones beyond its initial set deferred, and later changes name them by reference. Adding a tool
 * to the top-level list costs the cached prefix; referencing a deferred one does not.
 */
function anthropicToolReferences(model: Model.Info, method: Model.APIMethodEnum, restricted: boolean): boolean {
	return (
		!restricted &&
		isAnthropicWire(model, method) &&
		supportsMidConvoSystemMessages(model, method) &&
		model.compat?.supportsAdditionalTools === true
	);
}

/** Messages before the first reply: on Anthropic their system messages join the leading prompt and tools. */
function beforeFirstReply(messages: readonly Message.Message[]): Message.Message[] {
	const reply = messages.findIndex((message) => message.role === "assistant");
	return reply === -1 ? [...messages] : messages.slice(0, reply);
}

/**
 * The tools the request declares top-level, and which of them are deferred. Usually every tool
 * callable now. With Anthropic tool references, the initial set, then the deferred catalog and
 * every other tool the transcript declared, deferred, in an order that holds across requests.
 */
export function requestTools(
	context: Message.Context,
	model: Model.Info,
	methodOverride?: Model.APIMethodEnum,
	activeTools?: readonly string[],
): { tools: Message.Tool[]; deferred: ReadonlySet<string> } {
	if (!anthropicToolReferences(model, resolveMethod(model, methodOverride), activeTools !== undefined)) {
		return { tools: Transcript.getCurrentTools(context), deferred: new Set() };
	}
	const initial = Transcript.getCurrentTools({ ...context, messages: beforeFirstReply(context.messages) });
	const latest = new Map(Transcript.getDeclaredTools(context).map((tool) => [tool.name, tool]));
	const tools = new Map(initial.map((tool) => [tool.name, tool]));
	const deferred = new Set<string>();
	for (const tool of [...(context.deferredTools ?? []), ...latest.values()]) {
		if (tools.has(tool.name)) continue;
		tools.set(tool.name, latest.get(tool.name) ?? tool);
		deferred.add(tool.name);
	}
	return { tools: [...tools.values()], deferred };
}

/** A later system message's tool changes as Anthropic tool references; a redefinition needs no removal. */
function toolReferences(message: Message.SystemMessage) {
	const added = new Set((message.toolsAdded ?? []).map((tool) => tool.name));
	return [
		...(message.toolsRemoved ?? [])
			.filter((tool) => !added.has(tool.name))
			.map((tool) => ({ type: "tool_removal" as const, toolName: tool.name })),
		...[...added].map((name) => ({ type: "tool_addition" as const, toolName: name })),
	];
}

/**
 * The prompt the AI SDK adapters take as `system`: the leading one when changes go in place,
 * else the current one, every change folded in.
 */
export function leadingSystemPrompt(
	context: Message.Context,
	model: Model.Info,
	method: Model.APIMethodEnum | undefined,
): string | undefined {
	return (
		Transcript.resolveTranscriptPrompt(context, supportsMidConvoSystemMessages(model, method)).systemPrompt ||
		undefined
	);
}

/** A tool as the language model receives it, for declaring it inside the prompt. */
function functionTool(tool: Message.Tool, model: Model.Info, method: Model.APIMethodEnum): LanguageModelV3FunctionTool {
	const { inputSchema, strict, providerOptions } = toolWire(tool, model, method);
	return {
		type: "function",
		name: tool.name,
		description: tool.description,
		inputSchema: JSON.parse(JSON.stringify(inputSchema)) as LanguageModelV3FunctionTool["inputSchema"],
		...(strict ? { strict } : {}),
		...(providerOptions ? { providerOptions } : {}),
	};
}

/** A tool in OpenAI Chat Completions wire shape, for declaring it in a Kimi system message. */
function openAICompatibleTool(tool: Message.Tool, model: Model.Info, method: Model.APIMethodEnum) {
	const { inputSchema, strict } = toolWire(tool, model, method);
	return {
		type: "function" as const,
		function: {
			name: tool.name,
			description: tool.description,
			parameters: JSON.parse(JSON.stringify(inputSchema)) as Record<string, unknown>,
			...(strict ? { strict } : {}),
		},
	};
}

/** A system message sent in place: the prompt update `content`, then the tool change, if any. */
function systemChangeMessage(
	content: string,
	toolsAdded: readonly Message.Tool[],
	toolsRemoved: readonly Message.ToolReference[],
	support: Transcript.TranscriptToolSupport,
	model: Model.Info,
	method: Model.APIMethodEnum,
): ModelMessage | undefined {
	if (toolsAdded.length === 0 && toolsRemoved.length === 0) {
		return content.length > 0 ? { role: "system", content: sanitizeSurrogates(content) } : undefined;
	}
	const toolChange: ResponsesToolChange = {
		mode: support === "changes" ? "changes" : "additions",
		tools: toolsAdded.map((tool) => functionTool(tool, model, method)),
		removed: toolsRemoved.map((tool) => tool.name),
	};
	return {
		role: "system",
		content: sanitizeSurrogates(content),
		// Function tools are plain JSON once their schema went through `functionTool`.
		providerOptions: { [Model.optionsKey(model)]: { toolChange } } as unknown as SharedV3ProviderOptions,
	};
}

const ANTHROPIC_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * The level an earlier reply ran at, to replay before it. Anthropic takes any reply from this
 * provider; Responses only this model's replies that carried an update, so with thinking on unless
 * off is a level too.
 */
function recordedEffort(
	message: Message.AssistantMessage,
	model: Model.Info,
	markers: EffortMarkers,
): string | undefined {
	const level = message.providerThinkingLevel;
	if (level === undefined || message.protocol !== model.protocol || message.provider.id !== model.provider.id) return;
	if (markers.wire === "anthropic") return ANTHROPIC_EFFORTS.has(level) ? level : undefined;
	return message.model === model.id && (markers.off || message.thinkingLevel !== "off") ? level : undefined;
}

/** An empty system message the adapter sends as an effort marker. */
function effortMessage(effort: string, model: Model.Info, markers: EffortMarkers): ModelMessage {
	return {
		role: "system",
		content: "",
		// @ai-sdk/anthropic reads a system message's options only under `anthropic` (Copilot too).
		providerOptions:
			markers.wire === "anthropic"
				? { anthropic: { effort } }
				: { [Model.sdkOptionsKey(model)]: { reasoningEffortUpdate: effort } },
	};
}

export function convertMessages(
	context: Message.Context,
	model: Model.Info,
	methodOverride?: Model.APIMethodEnum,
	activeTools?: readonly string[],
	markers?: EffortMarkers,
): ModelMessage[] {
	const method = resolveMethod(model, methodOverride);
	const messages: ModelMessage[] = [];
	const transformedMessages = Message.transformMessages(context.messages, model, toolCallIdNormalizer(model, method));
	const support = transcriptToolSupport(model, method, activeTools !== undefined);
	const transcript = Transcript.resolveTranscriptTools(context, support);
	const prompt = Transcript.resolveTranscriptPrompt(context, supportsMidConvoSystemMessages(model, method));

	if (transcript.initialToolsInPlace) {
		const head = systemChangeMessage("", context.tools ?? [], [], support, model, method);
		if (head) messages.push(head);
	}
	// Our Responses transport takes the leading prompt in place, after the initial tool declaration.
	if (isOwnResponses(model, method) && prompt.systemPrompt) {
		messages.push({ role: "system", content: sanitizeSurrogates(prompt.systemPrompt) });
	}

	// Every system message goes as an update, the first declaration too: a section a model read
	// whole does not yield to a later update of it, one it read as an update does. On Anthropic,
	// one before the first reply joins the leading prompt, where it caches: a trailing system
	// message's cache entry is never read once a reply follows it. Anthropic takes a later one
	// only after a user message, and never between a tool call and its result: each is held for
	// the next assistant message, or the end.
	const anthropic = isAnthropicWire(model, method);
	const references = anthropicToolReferences(model, method, activeTools !== undefined);
	const kimiTools = kimiToolAdditions(model, method, activeTools !== undefined);
	const leading: ModelMessage[] = [];
	const held: ModelMessage[] = [];
	let replied = false;
	let systemIndex = 0;
	for (const msg of transformedMessages) {
		if (msg.role === "system") {
			const index = systemIndex++;
			const update = index < prompt.foldedSystemMessages ? "" : Transcript.renderSystemPromptUpdate(msg);
			// The tools of one before the first reply belong to the initial set.
			const toolChanges = references && replied ? toolReferences(msg) : [];
			if (toolChanges.length > 0) {
				held.push({
					role: "system",
					content: sanitizeSurrogates(update),
					// @ai-sdk/anthropic reads a system message's options only under `anthropic`,
					// whatever the provider is named (Copilot).
					providerOptions: { anthropic: { toolChanges } },
				});
				continue;
			}
			const folded = index < transcript.foldedSystemMessages;
			if (kimiTools) {
				const added = folded ? [] : (msg.toolsAdded ?? []);
				if (added.length > 0) {
					messages.push({
						role: "system",
						content: "",
						providerOptions: {
							openaiCompatible: {
								tools: added.map((tool) => openAICompatibleTool(tool, model, method)),
							},
						} as unknown as SharedV3ProviderOptions,
					});
				}
				if (update.length > 0) {
					messages.push({ role: "system", content: sanitizeSurrogates(update) });
				}
				continue;
			}
			const change = systemChangeMessage(
				update,
				folded ? [] : (msg.toolsAdded ?? []),
				folded ? [] : (msg.toolsRemoved ?? []),
				support,
				model,
				method,
			);
			if (change) (!anthropic ? messages : replied ? held : leading).push(change);
			continue;
		}
		if (msg.role === "user") {
			messages.push(...userContent(msg.parts));
			continue;
		}
		const converted = assistantMessages(msg, model, method);
		if (converted.length > 0) {
			replied = true;
			messages.push(...held.splice(0));
		}
		const effort = markers && converted[0]?.role === "assistant" ? recordedEffort(msg, model, markers) : undefined;
		if (markers && effort) messages.push(effortMessage(effort, model, markers));
		messages.push(...converted);
	}

	const final = markers ? [effortMessage(markers.effort, model, markers)] : [];
	return [...leading, ...messages, ...held, ...final];
}

/**
 * The string input property of every grammar tool the transcript declared, for our Responses
 * transport: earlier calls to a tool since removed or redefined still replay as grammar calls.
 */
export function grammarToolInputProperties(
	context: Message.Context,
	model: Model.Info,
	method: Model.APIMethodEnum | undefined,
): Record<string, string> | undefined {
	if (!isOwnResponses(model, method)) return;
	const properties: Record<string, string> = {};
	for (const tool of Transcript.getDeclaredTools(context)) {
		const grammar = resolveToolGrammar(tool, model.compat);
		if (grammar) properties[tool.name] = grammar.inputProperty;
	}
	return Object.keys(properties).length > 0 ? properties : undefined;
}

/** The parameter schema, strict flag and grammar a tool goes out with on this model. */
function toolWire(tool: Message.Tool, model?: Model.Info, method?: Model.APIMethodEnum, preferNonStrict = false) {
	const strictParameters = resolveStrictParameters(tool, {
		supportsStrictMode:
			model !== undefined && isGoogleProtocol(model)
				? supportsGoogleStrictMode(model)
				: (model?.compat?.supportsStrictMode ?? true),
		anthropicWire: model !== undefined && isAnthropicWire(model, resolveMethod(model, method)),
		preferNonStrict,
	});
	const grammarConstraint =
		model && isOwnResponses(model, method) ? resolveToolGrammar(tool, model.compat) : undefined;
	return {
		inputSchema: strictParameters ?? tool.parameters,
		strict: strictParameters ? true : undefined,
		providerOptions:
			model && grammarConstraint ? { [Model.optionsKey(model)]: { grammar: grammarConstraint } } : undefined,
	};
}

export function convertTools(
	tools?: Message.Tool[],
	model?: Model.Info,
	method?: Model.APIMethodEnum,
	deferred: ReadonlySet<string> = new Set(),
	preferNonStrict = false,
): ToolSet | undefined {
	if (!tools || tools.length === 0) return;

	const result: ToolSet = {};
	for (const tool of tools) {
		const { inputSchema, strict, providerOptions } = toolWire(tool, model, method, preferNonStrict);
		// Only Anthropic defers tools, and @ai-sdk/anthropic reads a tool's options only under `anthropic`.
		const key = deferred.has(tool.name) ? "anthropic" : undefined;
		const options =
			key === undefined
				? providerOptions
				: { ...providerOptions, [key]: { ...providerOptions?.[key], deferLoading: true } };
		result[tool.name] = {
			description: tool.description,
			inputSchema: jsonSchema(inputSchema as any),
			...(strict ? { strict } : {}),
			...(options ? { providerOptions: options } : {}),
		};
	}
	return result;
}

export function mapFinishReason(reason: FinishReason | undefined): Message.StopReason {
	switch (reason) {
		case "length":
			return "length";
		case "tool-calls":
			return "toolUse";
		case "content-filter":
		case "error":
		// The stream ended before the provider's completion signal; partial output is not a finished turn.
		case "interrupted":
		case "other":
			return "error";
		case "stop":
		default:
			return "stop";
	}
}

export function mapUsage(
	usage: LanguageModelUsage | undefined,
	model: Model.Info,
	costMultiplier = 1,
	providerMetadata?: unknown,
): Message.AssistantMessage["usage"] {
	const cacheRead = usage?.inputTokenDetails.cacheReadTokens ?? 0;
	const cacheWrite = usage?.inputTokenDetails?.cacheWriteTokens ?? 0;
	const cacheWrite1h = Pricing.cacheWrite1hTokens(providerMetadata);
	const input =
		usage?.inputTokenDetails?.noCacheTokens ?? Math.max((usage?.inputTokens ?? 0) - cacheRead - cacheWrite, 0);
	const output = usage?.outputTokens ?? 0;
	const totalTokens = usage?.totalTokens ?? input + cacheRead + cacheWrite + output;
	const result: Message.AssistantMessage["usage"] = {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
		...(usage?.outputTokenDetails?.reasoningTokens !== undefined
			? { reasoning: usage.outputTokenDetails.reasoningTokens }
			: {}),
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	Model.calculateCost(model, result);
	if (costMultiplier !== 1) {
		result.cost.input *= costMultiplier;
		result.cost.output *= costMultiplier;
		result.cost.cacheRead *= costMultiplier;
		result.cost.cacheWrite *= costMultiplier;
		result.cost.total = result.cost.input + result.cost.output + result.cost.cacheRead + result.cost.cacheWrite;
	}
	return result;
}

export function toolCallFromPart(
	part: Extract<TextStreamPart<ToolSet>, { type: "tool-call" }>,
): Message.ToolCallPendingPart {
	return {
		type: "toolCall",
		callID: part.toolCallId,
		name: part.toolName,
		arguments: typeof part.input === "object" && part.input !== null ? (part.input as Record<string, unknown>) : {},
		status: "pending",
		time: {
			start: Date.now(),
			end: Date.now(),
		},
	};
}
