import { postJsonRequest } from "../llm/http.ts";
import * as Protocol from "../llm/protocol.ts";
import { resolveProviderConfig } from "../llm/provider.ts";
import type * as Message from "../message/message.ts";
import * as Model from "../model/model.ts";
import type { Answer, DecisionState, Options, Question, Request, Result } from "./types.ts";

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

function toSystemOneQuestion(question: Question): Record<string, unknown> {
	if (question.type === "choice") {
		return {
			type: "choice",
			...(question.instructions != null ? { instructions: question.instructions } : {}),
			criteria: question.criteria,
		};
	}
	if (question.type === "score") {
		return {
			type: "score",
			...(question.instructions != null ? { instructions: question.instructions } : {}),
			criteria: question.criteria,
		};
	}
	if (question.type === "boolean") {
		return {
			type: "noul",
			...(question.instructions != null ? { instructions: question.instructions } : {}),
			...(question.criteria != null ? { criteria: question.criteria } : {}),
		};
	}
	return {
		type: question.type,
		...(question.instructions != null ? { instructions: question.instructions } : {}),
	};
}

function encodeSystemOneState(
	state: DecisionState,
	imageInput: Model.DecisionImageInput | undefined,
): {
	readonly state: unknown;
	readonly assets?: Array<{ readonly id: string; readonly data: string }>;
	readonly hasImages: boolean;
} {
	if (typeof state === "string" || !Array.isArray(state)) {
		return { state, hasImages: false };
	}

	const assets: Array<{ readonly id: string; readonly data: string }> = [];
	const parts: unknown[] = [];
	let hasImages = false;

	for (const part of state) {
		if (part.type === "text") {
			parts.push({ type: "text", text: part.text });
		} else if (part.type === "json") {
			parts.push({ type: "json", value: part.value });
		} else if (part.type === "image") {
			hasImages = true;
			const dataUrl = part.data.startsWith("data:") ? part.data : `data:${part.mimeType};base64,${part.data}`;
			if (imageInput === "assets") {
				const id = `asset_${assets.length + 1}`;
				assets.push({ id, data: dataUrl });
				parts.push({ type: "asset", asset_id: id });
			} else {
				parts.push({ type: "image_url", image_url: { url: dataUrl } });
			}
		}
	}

	if (parts.length === 1 && !hasImages) {
		const single = state[0];
		if (single?.type === "text") return { state: single.text, hasImages: false };
		if (single?.type === "json") return { state: single.value, hasImages: false };
	}

	return {
		state: parts,
		...(assets.length > 0 ? { assets } : {}),
		hasImages,
	};
}

function parseAnswer(raw: unknown): Answer | undefined {
	const item = record(raw);
	if (!item || typeof item.type !== "string") return undefined;
	if (item.type === "refusal") return { type: "refusal" };
	if (item.type === "noul" || item.type === "boolean") {
		const probability = asNumber(item.noul) ?? asNumber(item.probability);
		if (probability === undefined) return undefined;
		return { type: "boolean", probability };
	}
	if (item.type === "choice" && typeof item.choice === "string") {
		const probs = record(item.probabilities) as Record<string, number> | undefined;
		return { type: "choice", choice: item.choice, ...(probs ? { probabilities: probs } : {}) };
	}
	if (item.type === "score") {
		const score = asNumber(item.score);
		if (score === undefined) return undefined;
		const probs = record(item.probabilities) as Record<string, number> | undefined;
		return { type: "score", score, ...(probs ? { probabilities: probs } : {}) };
	}
	if (item.type === "box") {
		const box = record(item.box);
		const top = asNumber(box?.top);
		const bottom = asNumber(box?.bottom);
		const left = asNumber(box?.left);
		const right = asNumber(box?.right);
		if (top === undefined || bottom === undefined || left === undefined || right === undefined) return undefined;
		return { type: "box", box: { top, bottom, left, right } };
	}
	return undefined;
}

function parseUsage(model: Model.Info, rawUsage: unknown): Message.Usage | undefined {
	const u = record(rawUsage);
	if (!u) return undefined;
	const rawInput = asNumber(u.input_tokens) ?? asNumber(u.prompt_tokens) ?? 0;
	const output = asNumber(u.output_tokens) ?? asNumber(u.completion_tokens) ?? 0;
	const cacheRead = asNumber(u.cache_read_tokens) ?? asNumber(record(u.input_tokens_details)?.cached_tokens) ?? 0;
	const cacheWrite = asNumber(u.cache_write_tokens) ?? 0;
	const input = Math.max(0, rawInput - cacheRead);
	const totalTokens = asNumber(u.total_tokens) ?? input + output + cacheRead + cacheWrite;
	const reportedCostUsd = asNumber(u.cost);

	const usage: Message.Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	Model.calculateCost(model, usage, reportedCostUsd !== undefined ? { reportedCostUsd } : undefined);
	return usage;
}

export async function runSystemOneDecision(
	model: Model.Info,
	request: Request,
	options: Options,
	created: number,
): Promise<Result> {
	const config = resolveProviderConfig(model, options, Model.CapabilityEnum.decision);
	if (!config.baseURL) {
		throw new Protocol.ProtocolAuthError({
			protocol: model.protocol,
			message:
				"System One decision transport requires model.baseUrl, capabilities.decision.api.url, or options.baseURL",
		});
	}
	const trimmedBase = config.baseURL.replace(/\/+$/, "");
	const url = trimmedBase.endsWith("/decisions") ? trimmedBase : `${trimmedBase}/decisions`;

	const cap = Model.capabilitiesOf(model).decision;
	const encoded = encodeSystemOneState(request.state, cap?.imageInput);

	const headers: Record<string, string> = { ...config.headers };
	if (config.apiKey && !hasAuthorizationHeader(headers)) {
		headers.authorization = `Bearer ${config.apiKey}`;
	}
	if (encoded.hasImages && cap?.sendImageOptInHeader) {
		headers["TypeSafe-Danger-Zone-Images"] = "true";
	}

	const modelId = Model.capabilityApi(model, Model.CapabilityEnum.decision)?.id ?? model.id;
	const questions: Record<string, unknown> = {};
	for (const [id, question] of Object.entries(request.questions)) {
		questions[id] = toSystemOneQuestion(question);
	}

	const body: Record<string, unknown> = {
		model: modelId,
		state: encoded.state,
		questions,
		...(encoded.assets ? { assets: encoded.assets } : {}),
	};

	const response = await postJsonRequest({
		url,
		headers,
		body,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
		...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
	});

	const payload = record(response.data);
	const parsedUsage = parseUsage(model, payload?.usage);
	const rawAnswers = record(payload?.answers);
	if (!rawAnswers) {
		return {
			ok: false,
			error: {
				_tag: "InvalidResponse",
				message: "decision response did not contain an answers object",
				retryable: false,
			},
			...(parsedUsage !== undefined ? { usage: parsedUsage } : {}),
			time: { created, completed: Date.now() },
		};
	}

	const answers: Record<string, Answer> = {};
	const refusedIds: string[] = [];
	for (const [id, raw] of Object.entries(rawAnswers)) {
		const parsed = parseAnswer(raw);
		if (!parsed) {
			return {
				ok: false,
				error: {
					_tag: "InvalidResponse",
					message: `invalid decision answer for question "${id}"`,
					retryable: false,
				},
				...(parsedUsage !== undefined ? { usage: parsedUsage } : {}),
				time: { created, completed: Date.now() },
			};
		}
		if (parsed.type === "refusal") refusedIds.push(id);
		answers[id] = parsed;
	}

	if (refusedIds.length > 0) {
		return {
			ok: false,
			error: {
				_tag: "ContentPolicy",
				message: `decision model refused to answer question(s): ${refusedIds.join(", ")}`,
				retryable: false,
			},
			...(parsedUsage !== undefined ? { usage: parsedUsage } : {}),
			time: { created, completed: Date.now() },
		};
	}

	const usage = parsedUsage ?? {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const responseId = typeof payload?.id === "string" ? payload.id : undefined;
	const responseModel = typeof payload?.model === "string" ? payload.model : undefined;

	return {
		ok: true,
		answers,
		usage,
		...(responseId !== undefined ? { responseId } : {}),
		...(responseModel !== undefined ? { responseModel } : {}),
		time: { created, completed: Date.now() },
	};
}
