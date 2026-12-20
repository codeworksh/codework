import type { LanguageModelV4, LanguageModelV4StreamPart, SharedV4ProviderMetadata } from "@ai-sdk/provider";
import { type LanguageModel, wrapLanguageModel } from "ai";

const SYNTHETIC_REASONING_ID = "openrouter-reasoning";

type OpenRouterReasoningDetailBase = {
	id?: string | null;
	format?: string | null;
	index?: number;
};

type OpenRouterReasoningTextDetail = OpenRouterReasoningDetailBase & {
	type: "reasoning.text";
	text: string;
	signature?: string | null;
};

type OpenRouterReasoningSummaryDetail = OpenRouterReasoningDetailBase & {
	type: "reasoning.summary";
	summary: string;
};

type OpenRouterReasoningEncryptedDetail = OpenRouterReasoningDetailBase & {
	type: "reasoning.encrypted";
	data: string;
};

export type OpenRouterReasoningDetail =
	| OpenRouterReasoningTextDetail
	| OpenRouterReasoningSummaryDetail
	| OpenRouterReasoningEncryptedDetail;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasValidCommonFields(candidate: Record<string, unknown>): boolean {
	return (
		(candidate.id === undefined || candidate.id === null || typeof candidate.id === "string") &&
		(candidate.format === undefined || candidate.format === null || typeof candidate.format === "string") &&
		(candidate.index === undefined || candidate.index === null || typeof candidate.index === "number")
	);
}

function normalizeCommonFields(candidate: Record<string, unknown>): Record<string, unknown> {
	if (candidate.index !== null) return { ...candidate };
	const { index: _index, ...rest } = candidate;
	return rest;
}

/**
 * Validates a `reasoning_details` wire entry and normalizes signature-only `reasoning.text`
 * deltas (where `text` is omitted or `null`, emitted for Claude's final signature chunk) so
 * `text` is always a string.
 */
function parseOpenRouterReasoningDetail(detail: unknown): OpenRouterReasoningDetail | undefined {
	if (!isRecord(detail) || !hasValidCommonFields(detail)) return undefined;

	if (detail.type === "reasoning.text") {
		const validSignature =
			detail.signature === undefined || detail.signature === null || typeof detail.signature === "string";
		if (!validSignature) return undefined;
		if (typeof detail.text === "string") {
			return normalizeCommonFields(detail) as OpenRouterReasoningTextDetail;
		}
		if (
			(detail.text === undefined || detail.text === null) &&
			typeof detail.signature === "string" &&
			detail.signature.length > 0
		) {
			return { ...normalizeCommonFields(detail), text: "" } as OpenRouterReasoningTextDetail;
		}
		return undefined;
	}

	if (detail.type === "reasoning.summary") {
		if (typeof detail.summary !== "string") return undefined;
		return normalizeCommonFields(detail) as OpenRouterReasoningSummaryDetail;
	}

	if (detail.type === "reasoning.encrypted") {
		if (typeof detail.data !== "string") return undefined;
		return normalizeCommonFields(detail) as OpenRouterReasoningEncryptedDetail;
	}

	return undefined;
}

function sameReasoningDetailEntry(lastDetail: OpenRouterReasoningDetail, detail: OpenRouterReasoningDetail): boolean {
	return (
		lastDetail.type === detail.type &&
		(detail.index === undefined || lastDetail.index === undefined || detail.index === lastDetail.index)
	);
}

function fillMissingCommonFields(target: OpenRouterReasoningDetailBase, source: OpenRouterReasoningDetail): void {
	if (source.id !== undefined && source.id !== null && (target.id === undefined || target.id === null)) {
		target.id = source.id;
	}
	if (
		source.format !== undefined &&
		source.format !== null &&
		(target.format === undefined || target.format === null)
	) {
		target.format = source.format;
	}
	if (source.index !== undefined && target.index === undefined) {
		target.index = source.index;
	}
}

/**
 * Appends a streamed `reasoning_details` delta. Consecutive `reasoning.text` and
 * `reasoning.summary` deltas merge only when they belong to the same `index`, while
 * distinct indexes and encrypted entries stay separate.
 */
function appendOpenRouterReasoningDetail(
	details: OpenRouterReasoningDetail[],
	detail: OpenRouterReasoningDetail,
): void {
	const lastDetail = details.at(-1);
	if (lastDetail && sameReasoningDetailEntry(lastDetail, detail)) {
		if (detail.type === "reasoning.text" && lastDetail.type === "reasoning.text") {
			lastDetail.text += detail.text;
			if (detail.signature) lastDetail.signature ||= detail.signature;
			fillMissingCommonFields(lastDetail, detail);
			return;
		}
		if (detail.type === "reasoning.summary" && lastDetail.type === "reasoning.summary") {
			lastDetail.summary += detail.summary;
			fillMissingCommonFields(lastDetail, detail);
			return;
		}
	}
	details.push({ ...detail });
}

export function encodeOpenRouterReasoningSignature(providerMetadata: unknown): string | undefined {
	if (!isRecord(providerMetadata)) return undefined;
	const openrouter = providerMetadata.openrouter;
	if (!isRecord(openrouter) || !Array.isArray(openrouter.reasoning_details)) return undefined;
	const valid = openrouter.reasoning_details
		.map(parseOpenRouterReasoningDetail)
		.filter((detail): detail is OpenRouterReasoningDetail => detail !== undefined);
	return valid.length > 0 ? JSON.stringify(valid) : undefined;
}

export function decodeOpenRouterReasoningSignature(signature: string): OpenRouterReasoningDetail[] | undefined {
	if (!signature.startsWith("[")) return undefined;
	try {
		const parsed: unknown = JSON.parse(signature);
		if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
		const valid = parsed
			.map(parseOpenRouterReasoningDetail)
			.filter((detail): detail is OpenRouterReasoningDetail => detail !== undefined);
		return valid.length === parsed.length ? valid : undefined;
	} catch {
		return undefined;
	}
}

function rawReasoningDetails(chunk: unknown): unknown[] | undefined {
	if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return undefined;
	const first = chunk.choices[0];
	if (!isRecord(first)) return undefined;
	const details = isRecord(first.delta) ? first.delta.reasoning_details : first.reasoning_details;
	return Array.isArray(details) ? details : undefined;
}

function reasoningStream(keepRaw: boolean): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
	const details: OpenRouterReasoningDetail[] = [];
	let sawReasoningStart = false;

	const snapshot = () => details.map((detail) => ({ ...detail }));

	const withDetails = <T extends { providerMetadata?: SharedV4ProviderMetadata }>(part: T): T => {
		if (details.length === 0) return part;
		const openrouter = isRecord(part.providerMetadata?.openrouter) ? part.providerMetadata.openrouter : {};
		return {
			...part,
			providerMetadata: {
				...part.providerMetadata,
				openrouter: {
					...openrouter,
					reasoning_details: snapshot(),
				},
			},
		};
	};

	const emitSyntheticReasoning = (controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) => {
		if (sawReasoningStart || details.length === 0) return;
		sawReasoningStart = true;
		controller.enqueue({ type: "reasoning-start", id: SYNTHETIC_REASONING_ID });
		controller.enqueue({
			type: "reasoning-end",
			id: SYNTHETIC_REASONING_ID,
			providerMetadata: { openrouter: { reasoning_details: snapshot() } },
		});
	};

	return new TransformStream({
		transform(part, controller) {
			if (part.type === "raw") {
				const rawDetails = rawReasoningDetails(part.rawValue);
				if (rawDetails) {
					for (const rawDetail of rawDetails) {
						const parsed = parseOpenRouterReasoningDetail(rawDetail);
						if (parsed) appendOpenRouterReasoningDetail(details, parsed);
					}
				}
				if (keepRaw) controller.enqueue(part);
				return;
			}

			if (part.type === "reasoning-start") {
				sawReasoningStart = true;
				controller.enqueue(part);
				return;
			}

			if (part.type === "reasoning-end") {
				controller.enqueue(withDetails(part));
				return;
			}

			if (part.type === "text-start" || part.type === "tool-input-start") {
				emitSyntheticReasoning(controller);
				controller.enqueue(part);
				return;
			}

			if (part.type === "tool-call") {
				emitSyntheticReasoning(controller);
				if (
					isRecord(part.providerMetadata?.openrouter) &&
					"reasoning_details" in part.providerMetadata.openrouter
				) {
					controller.enqueue(withDetails(part));
				} else {
					controller.enqueue(part);
				}
				return;
			}

			if (part.type === "finish") {
				emitSyntheticReasoning(controller);
				controller.enqueue(withDetails(part));
				return;
			}

			controller.enqueue(part);
		},
		flush(controller) {
			emitSyntheticReasoning(controller);
		},
	});
}

function isV4Model(model: LanguageModel): model is LanguageModelV4 {
	return typeof model === "object" && model !== null && model.specificationVersion === "v4";
}

/**
 * Re-accumulates OpenRouter's `reasoning_details` from raw stream chunks so signature-only
 * `reasoning.text` deltas normalize `text: ""` and consecutive entries with distinct `index`
 * values stay separate instead of collapsing into one.
 */
export function withOpenRouterReasoning(model: LanguageModel): LanguageModel {
	if (!isV4Model(model)) return model;
	return wrapLanguageModel({
		model,
		middleware: {
			specificationVersion: "v4",
			wrapStream: async ({ model: inner, params }) => {
				const result = await inner.doStream({ ...params, includeRawChunks: true });
				return {
					...result,
					stream: result.stream.pipeThrough(reasoningStream(params.includeRawChunks === true)),
				};
			},
		},
	});
}
