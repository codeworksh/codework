import type { SharedV4ProviderOptions } from "@ai-sdk/provider";
import { generateImage, NoImageGeneratedError } from "ai";
import * as CallError from "../llm/call-error.ts";
import { resolveAISDKImageModel } from "../llm/provider.ts";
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

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
	if (timeoutMs === undefined) return signal;
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function stripDataUrlPrefix(data: string): string {
	const comma = data.indexOf(",");
	return data.startsWith("data:") && comma !== -1 ? data.slice(comma + 1) : data;
}

function toGenerateImagePrompt(request: Request): Parameters<typeof generateImage>[0]["prompt"] {
	if (request.images && request.images.length > 0) {
		return {
			...(request.prompt !== undefined ? { text: request.prompt } : {}),
			images: request.images.map((img) => Buffer.from(stripDataUrlPrefix(img.data), "base64")),
			...(request.mask !== undefined ? { mask: Buffer.from(stripDataUrlPrefix(request.mask.data), "base64") } : {}),
		};
	}
	return request.prompt ?? "";
}

interface CapturedRawUsage {
	input: number;
	output: number;
	imageInput: number;
	hasImageInput: boolean;
	imageOutput: number;
	hasImageOutput: boolean;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	hasReasoning: boolean;
	reportedCostUsd: number;
	hasReportedCostUsd: boolean;
	observed: boolean;
	blockReason?: string;
}

function createRawUsageCapture(): CapturedRawUsage {
	return {
		input: 0,
		output: 0,
		imageInput: 0,
		hasImageInput: false,
		imageOutput: 0,
		hasImageOutput: false,
		cacheRead: 0,
		cacheWrite: 0,
		reasoning: 0,
		hasReasoning: false,
		reportedCostUsd: 0,
		hasReportedCostUsd: false,
		observed: false,
	};
}

const SAFETY_FINISH_REASONS = new Set([
	"SAFETY",
	"RECITATION",
	"PROHIBITED_CONTENT",
	"SPII",
	"IMAGE_SAFETY",
	"IMAGE_PROHIBITED_CONTENT",
	"BLOCKLIST",
	"CONTENT_FILTER",
]);

function accumulateRawUsage(target: CapturedRawUsage, body: unknown): void {
	const json = record(body);
	if (!json) return;

	// Capture safety/refusal reasons so `NoImageGeneratedError` classifies as `ContentPolicy` with billed usage.
	const promptFeedback = record(json.promptFeedback);
	if (typeof promptFeedback?.blockReason === "string" && promptFeedback.blockReason.length > 0) {
		target.blockReason = promptFeedback.blockReason;
	}
	if (Array.isArray(json.candidates)) {
		for (const candidate of json.candidates) {
			const c = record(candidate);
			if (typeof c?.finishReason === "string" && SAFETY_FINISH_REASONS.has(c.finishReason.toUpperCase())) {
				target.blockReason = c.finishReason;
			}
		}
	}

	// Google / Vertex Gemini `:generateContent` response shape (`usageMetadata`).
	const googleUsage = record(json.usageMetadata);
	if (googleUsage) {
		target.observed = true;
		const promptTokens = asNumber(googleUsage.promptTokenCount) ?? 0;
		const cachedTokens = asNumber(googleUsage.cachedContentTokenCount) ?? 0;
		const candidateTokens = asNumber(googleUsage.candidatesTokenCount) ?? 0;
		const thoughtTokens = asNumber(googleUsage.thoughtsTokenCount);
		target.input += Math.max(0, promptTokens - cachedTokens);
		target.cacheRead += cachedTokens;
		target.output += candidateTokens + (thoughtTokens ?? 0);
		if (thoughtTokens !== undefined) {
			target.reasoning += thoughtTokens;
			target.hasReasoning = true;
		}
		const promptDetails = Array.isArray(googleUsage.promptTokensDetails) ? googleUsage.promptTokensDetails : [];
		for (const detail of promptDetails) {
			const item = record(detail);
			if (item?.modality === "IMAGE") {
				const count = asNumber(item.tokenCount);
				if (count !== undefined) {
					target.imageInput += count;
					target.hasImageInput = true;
				}
			}
		}
		const candidateDetails = Array.isArray(googleUsage.candidatesTokensDetails)
			? googleUsage.candidatesTokensDetails
			: [];
		for (const detail of candidateDetails) {
			const item = record(detail);
			if (item?.modality === "IMAGE") {
				const count = asNumber(item.tokenCount);
				if (count !== undefined) {
					target.imageOutput += count;
					target.hasImageOutput = true;
				}
			}
		}
		return;
	}

	// OpenAI `/v1/images/*` and OpenRouter `/api/v1/images` response shape (`usage`).
	const usage = record(json.usage);
	if (!usage) return;
	target.observed = true;

	const inputDetails = record(usage.input_tokens_details) ?? record(usage.prompt_tokens_details);
	const outputDetails = record(usage.output_tokens_details) ?? record(usage.completion_tokens_details);

	const rawInput = asNumber(usage.input_tokens) ?? asNumber(usage.prompt_tokens) ?? 0;
	const cached = asNumber(inputDetails?.cached_tokens) ?? 0;
	const cacheWrite = asNumber(inputDetails?.cache_write_tokens) ?? 0;
	const rawOutput = asNumber(usage.output_tokens) ?? asNumber(usage.completion_tokens) ?? 0;

	target.input += Math.max(0, rawInput - cached);
	target.cacheRead += cached;
	target.cacheWrite += cacheWrite;
	target.output += rawOutput;

	const imgIn = asNumber(inputDetails?.image_tokens);
	if (imgIn !== undefined) {
		target.imageInput += imgIn;
		target.hasImageInput = true;
	}
	const imgOut = asNumber(outputDetails?.image_tokens);
	if (imgOut !== undefined) {
		target.imageOutput += imgOut;
		target.hasImageOutput = true;
	}
	const reasoning = asNumber(outputDetails?.reasoning_tokens);
	if (reasoning !== undefined) {
		target.reasoning += reasoning;
		target.hasReasoning = true;
	}
	const cost = asNumber(usage.cost);
	if (cost !== undefined) {
		target.reportedCostUsd += cost;
		target.hasReportedCostUsd = true;
	}
}

function wrapFetchForUsage(baseFetch: typeof globalThis.fetch, capture: CapturedRawUsage): typeof globalThis.fetch {
	return async (input, init) => {
		const response = await baseFetch(input, init);
		if (response.ok) {
			const contentType = response.headers.get("content-type") ?? "";
			if (contentType.includes("json")) {
				try {
					accumulateRawUsage(capture, await response.clone().json());
				} catch {
					// Ignore non-JSON or unreadable clones; AI SDK usage remains fallback.
				}
			}
		}
		return response;
	};
}

function extractUsage(
	model: Model.Info,
	usage:
		| {
				readonly inputTokens?: number | undefined;
				readonly outputTokens?: number | undefined;
				readonly totalTokens?: number | undefined;
		  }
		| undefined,
	providerMetadata: unknown,
	imageCount: number,
	captured: CapturedRawUsage,
): Message.Usage {
	const meta = record(providerMetadata);
	const googleMeta = record(meta?.google);
	const googleUsage = record(googleMeta?.usageMetadata);
	const openaiMeta = record(meta?.openai);
	const openaiUsage = record(openaiMeta?.usage);
	const openrouterUsage = record(record(meta?.openrouter)?.usage);

	const cacheRead = captured.observed ? captured.cacheRead : (asNumber(googleUsage?.cachedContentTokenCount) ?? 0);
	const cacheWrite = captured.observed ? captured.cacheWrite : 0;
	const reasoning = captured.hasReasoning ? captured.reasoning : asNumber(googleUsage?.thoughtsTokenCount);
	const fallbackRawInput =
		usage?.inputTokens ?? asNumber(googleUsage?.promptTokenCount) ?? asNumber(openaiUsage?.input_tokens) ?? 0;
	const input = captured.observed ? captured.input : Math.max(0, fallbackRawInput - cacheRead);
	const fallbackGoogleOut =
		googleUsage !== undefined
			? (asNumber(googleUsage.candidatesTokenCount) ?? 0) + (asNumber(googleUsage.thoughtsTokenCount) ?? 0)
			: undefined;
	const output = captured.observed
		? captured.output
		: (usage?.outputTokens ?? fallbackGoogleOut ?? asNumber(openaiUsage?.output_tokens) ?? 0);

	let imageInput = captured.hasImageInput
		? captured.imageInput
		: asNumber(record(openaiUsage?.input_tokens_details)?.image_tokens);
	let imageOutput: number | undefined = captured.hasImageOutput ? captured.imageOutput : undefined;

	if (!captured.observed) {
		const promptDetails = Array.isArray(googleUsage?.promptTokensDetails) ? googleUsage.promptTokensDetails : [];
		for (const detail of promptDetails) {
			const item = record(detail);
			if (item?.modality === "IMAGE") {
				const count = asNumber(item.tokenCount);
				if (count !== undefined) imageInput = (imageInput ?? 0) + count;
			}
		}
		const candidateDetails = Array.isArray(googleUsage?.candidatesTokensDetails)
			? googleUsage.candidatesTokensDetails
			: [];
		for (const detail of candidateDetails) {
			const item = record(detail);
			if (item?.modality === "IMAGE") {
				const count = asNumber(item.tokenCount);
				if (count !== undefined) imageOutput = (imageOutput ?? 0) + count;
			}
		}
	}

	// When the provider does not split image vs text output tokens on an image-generation call,
	// attribute non-reasoning output tokens to imageOutput if the model defines an imageOutput rate.
	if (imageOutput === undefined && imageCount > 0 && output > 0 && model.cost.imageOutput !== undefined) {
		imageOutput = Math.max(0, output - (reasoning ?? 0));
	}

	const totalTokens =
		(captured.observed ? input + output + cacheRead + cacheWrite : usage?.totalTokens) ??
		input + output + cacheRead + cacheWrite;
	const reportedCostUsd = captured.hasReportedCostUsd ? captured.reportedCostUsd : asNumber(openrouterUsage?.cost);

	const result: Message.Usage = {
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
	Model.calculateCost(model, result, reportedCostUsd !== undefined ? { reportedCostUsd } : undefined);
	return result;
}

function formatWarnings(warnings: ReadonlyArray<unknown> | undefined): string[] | undefined {
	if (!warnings || warnings.length === 0) return undefined;
	return warnings.map((warning) => {
		const w = record(warning);
		if (w?.type === "unsupported") {
			const feature = typeof w.feature === "string" ? w.feature : "unknown";
			const details = typeof w.details === "string" ? `: ${w.details}` : "";
			return `unsupported feature "${feature}"${details}`;
		}
		if (w?.type === "other" && typeof w.message === "string") return w.message;
		return JSON.stringify(warning);
	});
}

export async function runAISDKImage(
	model: Model.Info,
	request: Request,
	options: Options,
	created: number,
): Promise<Result> {
	// Observe raw provider JSON usage so modality splits (e.g. Google `thoughtsTokenCount` +
	// `candidatesTokensDetails`, OpenRouter `usage.cost` + `completion_tokens_details`, OpenAI
	// `input_tokens_details`) survive AI SDK's flattened `ImageModelV4Usage`.
	const rawUsage = createRawUsageCapture();
	const existingFetch =
		typeof options.factoryOptions?.fetch === "function"
			? (options.factoryOptions.fetch as typeof globalThis.fetch)
			: typeof model.options?.fetch === "function"
				? (model.options.fetch as typeof globalThis.fetch)
				: globalThis.fetch;
	const wrappedOptions: Options = {
		...options,
		factoryOptions: {
			...options.factoryOptions,
			fetch: wrapFetchForUsage(existingFetch, rawUsage),
		},
	};
	const imageModel = await resolveAISDKImageModel(model, wrappedOptions);
	if (!imageModel) {
		const method = Model.capabilityApi(model, Model.CapabilityEnum.image)?.method ?? "imageModel";
		return {
			ok: false,
			error: CallError.unsupportedMethod(model, method),
			time: { created, completed: Date.now() },
		};
	}

	const cap = Model.capabilitiesOf(model).image;
	const mergedProviderOptions: Record<string, Record<string, unknown>> = {};
	if (model.providerOptions) {
		for (const [k, v] of Object.entries(model.providerOptions)) {
			if (record(v)) mergedProviderOptions[k] = { ...(v as Record<string, unknown>) };
		}
	}
	if (options.providerOptions) {
		for (const [k, v] of Object.entries(options.providerOptions)) {
			mergedProviderOptions[k] = { ...mergedProviderOptions[k], ...v };
		}
	}

	// Google/Vertex Gemini image models express resolution ("1K" | "2K" | "4K") inside `imageConfig.imageSize`.
	let sdkSize: `${number}x${number}` | undefined;
	if (request.size !== undefined) {
		if (cap?.sizeFormat === "resolution") {
			const key = Model.sdkOptionsKey(model);
			const existingBag = mergedProviderOptions[key] ?? {};
			const existingImageConfig = record(existingBag.imageConfig) ?? {};
			mergedProviderOptions[key] = {
				...existingBag,
				imageConfig: { ...existingImageConfig, imageSize: request.size },
			};
		} else {
			sdkSize = request.size as `${number}x${number}`;
		}
	}

	const abortSignal = combineSignal(options.signal, options.timeoutMs);
	let result: Awaited<ReturnType<typeof generateImage>>;
	try {
		result = await generateImage({
			model: imageModel,
			prompt: toGenerateImagePrompt(request),
			...(request.count !== undefined ? { n: request.count } : {}),
			...(sdkSize !== undefined ? { size: sdkSize } : {}),
			...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio as `${number}:${number}` } : {}),
			...(request.seed !== undefined ? { seed: request.seed } : {}),
			maxRetries: options.maxRetries ?? 0,
			...(abortSignal !== undefined ? { abortSignal } : {}),
			...(options.headers ? { headers: options.headers } : {}),
			...(Object.keys(mergedProviderOptions).length > 0
				? { providerOptions: mergedProviderOptions as SharedV4ProviderOptions }
				: {}),
		});
	} catch (error) {
		if (NoImageGeneratedError.isInstance(error) && (rawUsage.observed || rawUsage.blockReason !== undefined)) {
			const billedUsage = rawUsage.observed ? extractUsage(model, undefined, undefined, 0, rawUsage) : undefined;
			return {
				ok: false,
				error:
					rawUsage.blockReason !== undefined
						? {
								_tag: "ContentPolicy",
								message: `image generation blocked by provider (${rawUsage.blockReason})`,
								retryable: false,
							}
						: CallError.normalizeCallError(model, error, options.signal),
				...(billedUsage !== undefined ? { usage: billedUsage } : {}),
				time: { created, completed: Date.now() },
			};
		}
		throw error;
	}

	const images: Message.ImageContent[] = result.images.map((file) => ({
		type: "image",
		data: file.base64,
		mimeType: file.mediaType,
	}));

	const usage = extractUsage(model, result.usage, result.providerMetadata, images.length, rawUsage);
	const warnings = formatWarnings(result.warnings);
	const lastResponse = result.responses.at(-1);
	const responseModel = lastResponse?.modelId;

	return {
		ok: true,
		images,
		usage,
		...(responseModel !== undefined ? { responseModel } : {}),
		...(warnings !== undefined ? { warnings } : {}),
		time: { created, completed: Date.now() },
	};
}
