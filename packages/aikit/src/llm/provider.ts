import type { ImageModelV4 } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import * as Model from "../model/model.ts";
import { withOpenRouterReasoning } from "../providers/openrouter/reasoning.ts";
import type { Options } from "./options.ts";
import { matchesModelExpectedOrigin, matchesProtocolDefaultOrigin } from "./origin.ts";
import * as Protocol from "./protocol.ts";
import {
	type AISDKDecisionModel,
	type AISDKPackage,
	loadProviderFactory,
	packageForModel,
	resolveDecisionModel,
	resolveImageModel,
	resolveLanguageModel,
} from "./registry.ts";
import { getEnvApiKeyMatch, mergeHeaders } from "./runtime.ts";

const BUILTIN_PROTOCOL_ENV_VARS: ReadonlySet<string> = new Set([
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GOOGLE_GENERATIVE_AI_API_KEY",
	"OPENROUTER_API_KEY",
	"XAI_API_KEY",
	"OPENAI_CODEX_API_KEY",
	"COPILOT_GITHUB_TOKEN",
]);

const BUILTIN_PROTOCOL_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"anthropic",
	"openai",
	"google",
	"google-vertex",
	"google-vertex-anthropic",
	"openrouter",
	"xai",
	"openai-codex",
	"github-copilot",
]);

function cleanHeaders(headers: Record<string, string | null>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value !== null) result[key] = value;
	}
	return result;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export interface ProviderAuthOptions {
	readonly apiKey?: string;
	readonly baseURL?: string;
	readonly headers?: Record<string, string>;
	readonly factoryOptions?: Record<string, unknown>;
}

function hasExplicitCredentials(options: ProviderAuthOptions, npm: AISDKPackage): boolean {
	return (
		nonEmptyString(options.apiKey) !== undefined ||
		nonEmptyString(options.factoryOptions?.apiKey) !== undefined ||
		typeof options.factoryOptions?.apiKey === "function" ||
		(npm === "@ai-sdk/anthropic" &&
			(nonEmptyString(options.factoryOptions?.authToken) !== undefined ||
				typeof options.factoryOptions?.authToken === "function"))
	);
}

export interface ResolvedProviderConfig {
	readonly npm: AISDKPackage;
	readonly apiKey: string | undefined;
	readonly baseURL: string | undefined;
	readonly headers: Record<string, string>;
	readonly factoryOptions: Record<string, unknown>;
}

/**
 * Shared credential, baseURL, header, and origin-guard resolution used by chat, image,
 * decision, and direct-HTTP transports so every capability enforces the exact same
 * ambient-credential protections.
 */
export function resolveProviderConfig(
	model: Model.Info,
	options: ProviderAuthOptions,
	capability: Model.Capability = Model.CapabilityEnum.chat,
): ResolvedProviderConfig {
	const npm = packageForModel(model);
	const capApi = Model.capabilityApi(model, capability);
	const modelBaseURL =
		nonEmptyString(capApi?.url) ??
		nonEmptyString(model.api?.url) ??
		nonEmptyString(model.baseUrl) ??
		nonEmptyString(model.options?.baseURL);
	const overrideBaseURL = nonEmptyString(options.baseURL) ?? nonEmptyString(options.factoryOptions?.baseURL);
	const baseURL = overrideBaseURL ?? modelBaseURL;
	const overrideDecisionsBaseURL =
		capability === Model.CapabilityEnum.decision
			? nonEmptyString(options.factoryOptions?.decisionsBaseURL)
			: undefined;
	const modelDecisionsBaseURL =
		capability === Model.CapabilityEnum.decision ? nonEmptyString(model.options?.decisionsBaseURL) : undefined;
	const explicit = hasExplicitCredentials(options, npm);
	const envMatch = explicit ? undefined : getEnvApiKeyMatch(model.provider);
	const allowedCustomEnv =
		model.provider.source === "custom" &&
		!BUILTIN_PROTOCOL_PROVIDER_IDS.has(model.provider.id) &&
		envMatch !== undefined &&
		!BUILTIN_PROTOCOL_ENV_VARS.has(envMatch.name);

	const checkOrigin = (targetOverride: string | undefined, targetModel: string | undefined) => {
		if (targetOverride !== undefined) {
			const originMatches = matchesModelExpectedOrigin(model, targetModel ?? modelBaseURL, targetOverride);
			if (!originMatches && (npm !== "@ai-sdk/openai-compatible" || envMatch !== undefined)) {
				throw new Protocol.ProtocolAuthError({
					protocol: model.protocol,
					message: `Refusing to use ambient ${model.provider.id} credentials with custom baseURL "${targetOverride}". Pass an explicit apiKey or configure a custom provider connection for this host.`,
				});
			}
		}
		const effectiveTarget = targetOverride ?? targetModel;
		if (effectiveTarget !== undefined && !matchesProtocolDefaultOrigin(model.protocol, effectiveTarget)) {
			// A genuinely custom model with its own non-builtin env key may target a custom host;
			// anything else risks leaking a built-in provider's ambient env key (either via getEnvApiKey
			// or via the AI SDK provider's own process.env fallback).
			if (!allowedCustomEnv) {
				throw new Protocol.ProtocolAuthError({
					protocol: model.protocol,
					message: `Refusing to use ambient ${model.provider.id} credentials with custom baseURL "${effectiveTarget}". Pass an explicit apiKey or configure a custom provider connection for this host.`,
				});
			}
		}
	};

	if (!explicit) {
		checkOrigin(overrideBaseURL, modelBaseURL);
		if (overrideDecisionsBaseURL !== undefined || modelDecisionsBaseURL !== undefined) {
			checkOrigin(overrideDecisionsBaseURL, modelDecisionsBaseURL);
		}
	}

	const apiKey = options.apiKey ?? nonEmptyString(options.factoryOptions?.apiKey) ?? envMatch?.value;
	const headers = cleanHeaders(mergeHeaders(model.headers, options.headers));

	const factoryOptions: Record<string, unknown> = {
		...model.options,
		...options.factoryOptions,
	};

	if (apiKey) factoryOptions.apiKey = apiKey;
	if (Object.keys(headers).length > 0) factoryOptions.headers = headers;
	if (baseURL) factoryOptions.baseURL = baseURL;

	return { npm, apiKey, baseURL, headers, factoryOptions };
}

type RequestBodyTransform = (body: Record<string, unknown>) => Record<string, unknown>;

function chainRequestBodyTransform(existing: unknown, next: RequestBodyTransform): RequestBodyTransform {
	const prior = typeof existing === "function" ? (existing as RequestBodyTransform) : undefined;
	return (body) => next(prior ? prior(body) : body);
}

/**
 * Inject a thinking-token budget the AI SDK has no field for.
 *
 * `@ai-sdk/openai-compatible` validates provider options against a closed schema,
 * so an endpoint-specific budget field cannot travel that way. `transformRequestBody`
 * is the SDK's own hook for exactly this: the last edit before the body is sent.
 */
function thinkingTokenBudgetTransform(field: string, budget: number, existing: unknown): RequestBodyTransform {
	return chainRequestBodyTransform(existing, (body) => ({ ...body, [field]: budget }));
}

/**
 * Keep tools declared in place by Kimi-style tool-bearing system messages out of top-level
 * `tools`, while leaving them registered in `streamText` so calls to them still parse.
 */
function stripInPlaceTools(body: Record<string, unknown>): Record<string, unknown> {
	const { messages, tools } = body;
	if (!Array.isArray(messages) || !Array.isArray(tools) || tools.length === 0) return body;

	const inPlace = new Set<string>();
	for (const message of messages) {
		if (typeof message !== "object" || message === null) continue;
		const { role, tools: declared } = message as { role?: unknown; tools?: unknown };
		if (role !== "system" || !Array.isArray(declared)) continue;
		for (const tool of declared) {
			const name = (tool as { function?: { name?: unknown } } | null)?.function?.name;
			if (typeof name === "string") inPlace.add(name);
		}
	}
	if (inPlace.size === 0) return body;

	const filtered = tools.filter((tool) => {
		const name = (tool as { function?: { name?: unknown } } | null)?.function?.name;
		return typeof name !== "string" || !inPlace.has(name);
	});
	if (filtered.length === tools.length) return body;
	if (filtered.length > 0) return { ...body, tools: filtered };
	const { tools: _tools, tool_choice: _toolChoice, ...rest } = body;
	return rest;
}

export async function resolveAISDKLanguageModel(
	model: Model.Info,
	options: Options,
	thinkingTokenBudget?: number,
): Promise<LanguageModel> {
	const { npm, baseURL, factoryOptions } = resolveProviderConfig(model, options, Model.CapabilityEnum.chat);
	const createProvider = await loadProviderFactory(npm);

	if (npm === "@ai-sdk/openai-compatible") {
		if (!baseURL) {
			throw new Protocol.ProtocolAuthError({
				protocol: model.protocol,
				message: "AI SDK openai-compatible transport requires model.baseUrl, model.api.url, or options.baseURL",
			});
		}
		factoryOptions.name ??= model.provider.id;
		factoryOptions.includeUsage ??= true;

		const budgetField = Model.thinkingTokenBudgetField(model);
		if (budgetField && thinkingTokenBudget !== undefined && thinkingTokenBudget > 0) {
			factoryOptions.transformRequestBody = thinkingTokenBudgetTransform(
				budgetField,
				thinkingTokenBudget,
				factoryOptions.transformRequestBody,
			);
		}
		if (
			model.compat?.supportsMidConvoSystemMessages === true &&
			model.compat?.supportsMidConvoToolAdditions === true
		) {
			factoryOptions.transformRequestBody = chainRequestBodyTransform(
				factoryOptions.transformRequestBody,
				stripInPlaceTools,
			);
		}
	}

	const cacheDisabled =
		options.cacheRetention === "none" ||
		(typeof process !== "undefined" && process.env.CODEWORK_CACHE_RETENTION === "none");
	// Our own Responses model (Codex, Copilot `/responses`) reads image support from compat.
	const responsesCompat = () => ({
		...model.compat,
		supportsImages: model.input.includes("image"),
		...(typeof factoryOptions.compat === "object" && factoryOptions.compat !== null ? factoryOptions.compat : {}),
	});

	if (npm === "@codeworksh/ai-sdk-openai-codex") {
		// Codex uses the session id for the session-id header and prompt cache key.
		if (options.sessionId && !cacheDisabled) factoryOptions.sessionId ??= options.sessionId;
		factoryOptions.compat = responsesCompat();
	}

	if (npm === "@codeworksh/ai-sdk-github-copilot") {
		// Copilot uses the session id for X-Interaction-Id request grouping, and as the
		// Responses prompt cache key.
		if (options.sessionId) factoryOptions.sessionId ??= options.sessionId;
		if (options.sessionId && !cacheDisabled) factoryOptions.promptCacheKey ??= options.sessionId;
		factoryOptions.compat = responsesCompat();

		const budgetField = Model.thinkingTokenBudgetField(model);
		if (budgetField && thinkingTokenBudget !== undefined && thinkingTokenBudget > 0) {
			factoryOptions.transformRequestBody = thinkingTokenBudgetTransform(
				budgetField,
				thinkingTokenBudget,
				factoryOptions.transformRequestBody,
			);
		}
		if (
			model.compat?.supportsMidConvoSystemMessages === true &&
			model.compat?.supportsMidConvoToolAdditions === true
		) {
			factoryOptions.transformRequestBody = chainRequestBodyTransform(
				factoryOptions.transformRequestBody,
				stripInPlaceTools,
			);
		}
	}

	const provider = createProvider(factoryOptions);
	const languageModel = resolveLanguageModel(provider, model, options.method);
	return npm === "@openrouter/ai-sdk-provider" ? withOpenRouterReasoning(languageModel) : languageModel;
}

export async function resolveAISDKImageModel(
	model: Model.Info,
	options: ProviderAuthOptions,
): Promise<ImageModelV4 | undefined> {
	const { npm, baseURL, factoryOptions } = resolveProviderConfig(model, options, Model.CapabilityEnum.image);
	if (npm === "@ai-sdk/openai-compatible") {
		if (!baseURL) {
			throw new Protocol.ProtocolAuthError({
				protocol: model.protocol,
				message: "AI SDK openai-compatible transport requires model.baseUrl, model.api.url, or options.baseURL",
			});
		}
		factoryOptions.name ??= model.provider.id;
	}
	const createProvider = await loadProviderFactory(npm);
	const provider = createProvider(factoryOptions);
	return resolveImageModel(provider, model);
}

export async function resolveAISDKDecisionModel(
	model: Model.Info,
	options: ProviderAuthOptions,
	method?: Model.APIMethodEnum,
): Promise<AISDKDecisionModel | undefined> {
	const { npm, baseURL, factoryOptions } = resolveProviderConfig(model, options, Model.CapabilityEnum.decision);
	if (
		npm === "@openrouter/ai-sdk-provider" &&
		factoryOptions.decisionsBaseURL === undefined &&
		baseURL !== undefined
	) {
		factoryOptions.decisionsBaseURL = baseURL;
	}
	const createProvider = await loadProviderFactory(npm);
	const provider = createProvider(factoryOptions);
	return resolveDecisionModel(provider, model, method);
}
