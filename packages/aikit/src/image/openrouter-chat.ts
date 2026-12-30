import { postJsonRequest } from "../llm/http.ts";
import * as Protocol from "../llm/protocol.ts";
import { resolveProviderConfig } from "../llm/provider.ts";
import type * as Message from "../message/message.ts";
import * as Model from "../model/model.ts";
import type { Options, Request, Result } from "./types.ts";

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
	return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

function parseDataUrl(url: string): Message.ImageContent | undefined {
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
	if (!match) return undefined;
	return { type: "image", mimeType: match[1]!, data: match[2]! };
}

function extractImagesFromMessage(message: Record<string, unknown>): Message.ImageContent[] {
	const images: Message.ImageContent[] = [];

	// OpenRouter returns generated images in `message.images` as `{ type: "image_url", image_url: { url: "data:..." } }`.
	if (Array.isArray(message.images)) {
		for (const item of message.images) {
			const entry = record(item);
			const url =
				typeof record(entry?.image_url)?.url === "string" ? (record(entry?.image_url)?.url as string) : undefined;
			if (url) {
				const parsed = parseDataUrl(url);
				if (parsed) images.push(parsed);
				continue;
			}
			if (typeof entry?.b64_json === "string") {
				images.push({
					type: "image",
					data: entry.b64_json,
					mimeType: typeof entry.mime_type === "string" ? entry.mime_type : "image/png",
				});
			}
		}
	}

	// Some OpenRouter routes return image parts inside `message.content` array.
	if (Array.isArray(message.content)) {
		for (const item of message.content) {
			const entry = record(item);
			const url =
				typeof record(entry?.image_url)?.url === "string" ? (record(entry?.image_url)?.url as string) : undefined;
			if (url) {
				const parsed = parseDataUrl(url);
				if (parsed) images.push(parsed);
			}
		}
	}

	return images;
}

function extractTextFromMessage(message: Record<string, unknown>): string | undefined {
	if (typeof message.content === "string" && message.content.trim().length > 0) {
		return message.content.trim();
	}
	if (Array.isArray(message.content)) {
		const texts: string[] = [];
		for (const item of message.content) {
			const entry = record(item);
			if (entry?.type === "text" && typeof entry.text === "string" && entry.text.trim().length > 0) {
				texts.push(entry.text.trim());
			}
		}
		if (texts.length > 0) return texts.join("\n");
	}
	return undefined;
}

function extractUsage(model: Model.Info, rawUsage: unknown, imageCount: number): Message.Usage | undefined {
	const u = record(rawUsage);
	if (!u) return undefined;
	const promptDetails = record(u.prompt_tokens_details);
	const completionDetails = record(u.completion_tokens_details);

	const rawInput = asNumber(u.prompt_tokens) ?? 0;
	const output = asNumber(u.completion_tokens) ?? 0;
	const cacheRead = asNumber(promptDetails?.cached_tokens) ?? 0;
	const cacheWrite = asNumber(promptDetails?.cache_write_tokens) ?? 0;
	// `usage.input` excludes cached tokens so `calculateCost` never double-counts them.
	const input = Math.max(0, rawInput - cacheRead);
	const reasoning = asNumber(completionDetails?.reasoning_tokens);
	const imageInput = asNumber(promptDetails?.image_tokens);
	let imageOutput = asNumber(completionDetails?.image_tokens);
	if (imageOutput === undefined && imageCount > 0 && output > 0 && model.cost.imageOutput !== undefined) {
		imageOutput = Math.max(0, output - (reasoning ?? 0));
	}
	const totalTokens = asNumber(u.total_tokens) ?? input + output + cacheRead + cacheWrite;
	const reportedCostUsd = asNumber(u.cost);

	const usage: Message.Usage = {
		input,
		output,
		...(imageInput !== undefined ? { imageInput } : {}),
		...(imageOutput !== undefined ? { imageOutput } : {}),
		cacheRead,
		cacheWrite,
		...(reasoning !== undefined ? { reasoning } : {}),
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	Model.calculateCost(model, usage, reportedCostUsd !== undefined ? { reportedCostUsd } : undefined);
	return usage;
}

export async function runOpenRouterChatImages(
	model: Model.Info,
	request: Request,
	options: Options,
	created: number,
): Promise<Result> {
	const config = resolveProviderConfig(model, options, Model.CapabilityEnum.image);
	if (!config.baseURL) {
		throw new Protocol.ProtocolAuthError({
			protocol: model.protocol,
			message: "OpenRouter chat-image transport requires baseURL",
		});
	}
	const url = `${config.baseURL.replace(/\/+$/, "")}/chat/completions`;
	const headers: Record<string, string> = { ...config.headers };
	if (config.apiKey && !hasAuthorizationHeader(headers)) {
		headers.authorization = `Bearer ${config.apiKey}`;
	}

	const content: unknown[] = [];
	if (request.prompt) content.push({ type: "text", text: request.prompt });
	for (const image of request.images ?? []) {
		const dataUrl = image.data.startsWith("data:") ? image.data : `data:${image.mimeType};base64,${image.data}`;
		content.push({ type: "image_url", image_url: { url: dataUrl } });
	}

	const cap = Model.capabilitiesOf(model).image;
	const modelId = Model.capabilityApi(model, Model.CapabilityEnum.image)?.id ?? model.id;
	const imageConfig: Record<string, unknown> = {
		...(request.aspectRatio !== undefined ? { aspect_ratio: request.aspectRatio } : {}),
		...(request.size !== undefined ? { image_size: request.size } : {}),
	};

	const body: Record<string, unknown> = {
		model: modelId,
		messages: [{ role: "user", content: content.length === 1 && request.prompt ? request.prompt : content }],
		modalities: cap?.output ?? ["image", "text"],
		...(Object.keys(imageConfig).length > 0 ? { image_config: imageConfig } : {}),
		...(request.seed !== undefined ? { seed: request.seed } : {}),
	};

	const response = await postJsonRequest({
		url,
		headers,
		body,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
		...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
	});

	const payload = record(response.data);
	const choices = Array.isArray(payload?.choices) ? payload.choices : [];
	const firstChoice = record(choices[0]);
	const message = record(firstChoice?.message);
	const finishReason = typeof firstChoice?.finish_reason === "string" ? firstChoice.finish_reason : undefined;
	const images = message ? extractImagesFromMessage(message) : [];
	const text = message ? extractTextFromMessage(message) : undefined;
	const usage = extractUsage(model, payload?.usage, images.length);

	if (images.length === 0) {
		const isPolicy = finishReason === "content_filter" || (text !== undefined && text.length > 0);
		return {
			ok: false,
			error: isPolicy
				? {
						_tag: "ContentPolicy",
						message: text
							? `model returned text instead of an image: ${text}`
							: "image generation was blocked by content policy",
						retryable: false,
					}
				: {
						_tag: "InvalidResponse",
						message: "provider response contained no images",
						retryable: false,
					},
			...(usage !== undefined ? { usage } : {}),
			time: { created, completed: Date.now() },
		};
	}

	const responseId = typeof payload?.id === "string" ? payload.id : undefined;
	const responseModel = typeof payload?.model === "string" ? payload.model : undefined;

	return {
		ok: true,
		images,
		...(text !== undefined ? { text } : {}),
		usage: usage ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...(responseId !== undefined ? { responseId } : {}),
		...(responseModel !== undefined ? { responseModel } : {}),
		time: { created, completed: Date.now() },
	};
}
