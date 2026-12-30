import type {
	Experimental_DecisionModelV4Question,
	JSONObject,
	JSONValue,
	SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import { experimental_decide } from "ai";
import * as CallError from "../llm/call-error.ts";
import { resolveAISDKDecisionModel } from "../llm/provider.ts";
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

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
	if (timeoutMs === undefined) return signal;
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function toAISDKState(state: DecisionState) {
	if (typeof state === "string") return state;
	if (!Array.isArray(state)) return state as Readonly<JSONObject>;
	return state.map((part) => {
		if (part.type === "text") return { type: "text" as const, text: part.text };
		if (part.type === "json") return { type: "json" as const, value: part.value as JSONValue };
		return {
			type: "file" as const,
			data: part.data,
			mediaType: part.mimeType,
		};
	});
}

function toAISDKQuestions(
	questions: Readonly<Record<string, Question>>,
): Record<string, Experimental_DecisionModelV4Question> {
	const out: Record<string, Experimental_DecisionModelV4Question> = {};
	for (const [id, q] of Object.entries(questions)) {
		out[id] = q as Experimental_DecisionModelV4Question;
	}
	return out;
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
): Message.Usage {
	const meta = record(providerMetadata);
	const openaiUsage = record(record(meta?.openai)?.usage);
	const openaiInputDetails = record(openaiUsage?.input_tokens_details);
	const openaiOutputDetails = record(openaiUsage?.output_tokens_details);
	const openrouterUsage = record(record(meta?.openrouter)?.usage);

	const rawInput = usage?.inputTokens ?? asNumber(openaiUsage?.input_tokens) ?? 0;
	const output = usage?.outputTokens ?? asNumber(openaiUsage?.output_tokens) ?? 0;
	const cacheRead = asNumber(openaiInputDetails?.cached_tokens) ?? 0;
	const cacheWrite = asNumber(openaiInputDetails?.cache_write_tokens) ?? 0;
	// `usage.input` excludes cached tokens so `calculateCost` never double-counts them.
	const input = Math.max(0, rawInput - cacheRead);
	const reasoning = asNumber(openaiOutputDetails?.reasoning_tokens);
	const totalTokens = usage?.totalTokens ?? input + output + cacheRead + cacheWrite;
	const reportedCostUsd = asNumber(openrouterUsage?.cost);

	const result: Message.Usage = {
		input,
		output,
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

export async function runAISDKDecision(
	model: Model.Info,
	request: Request,
	options: Options,
	created: number,
): Promise<Result> {
	const method = Model.capabilityApi(model, Model.CapabilityEnum.decision)?.method;
	const decisionModel = await resolveAISDKDecisionModel(model, options, method);
	if (!decisionModel) {
		return {
			ok: false,
			error: CallError.unsupportedMethod(model, method ?? "decisionModel"),
			time: { created, completed: Date.now() },
		};
	}

	const mergedProviderOptions = {
		...(model.providerOptions as Record<string, Record<string, unknown>> | undefined),
		...options.providerOptions,
	};

	const abortSignal = combineSignal(options.signal, options.timeoutMs);
	const result = await experimental_decide({
		model: decisionModel,
		state: toAISDKState(request.state),
		questions: toAISDKQuestions(request.questions),
		...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
		...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
		maxRetries: options.maxRetries ?? 0,
		...(abortSignal !== undefined ? { abortSignal } : {}),
		...(options.headers ? { headers: options.headers } : {}),
		...(Object.keys(mergedProviderOptions).length > 0
			? { providerOptions: mergedProviderOptions as SharedV4ProviderOptions }
			: {}),
	});

	const usage = extractUsage(model, result.usage, result.providerMetadata);
	const warnings = formatWarnings(result.warnings);
	const responseRecord = record(result.response);
	const responseId = typeof responseRecord?.id === "string" ? responseRecord.id : undefined;
	const responseModel = typeof responseRecord?.modelId === "string" ? responseRecord.modelId : undefined;

	return {
		ok: true,
		answers: result.answers as Record<string, Answer>,
		usage,
		...(responseId !== undefined ? { responseId } : {}),
		...(responseModel !== undefined ? { responseModel } : {}),
		...(warnings !== undefined ? { warnings } : {}),
		time: { created, completed: Date.now() },
	};
}
