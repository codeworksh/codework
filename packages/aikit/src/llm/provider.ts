import type { LanguageModel } from "ai";
import * as Model from "../model/model.ts";
import { withOpenRouterReasoning } from "../providers/openrouter/reasoning.ts";
import type { Options } from "./options.ts";
import * as Protocol from "./protocol.ts";
import { loadProviderFactory, packageForModel, resolveLanguageModel } from "./registry.ts";
import { getEnvApiKeyMatch, isGitHubCopilotHost, isGoogleApisHost, mergeHeaders, parseHttpOrigin } from "./runtime.ts";

const PROTOCOL_DEFAULT_BASE_URLS: Partial<Record<Model.KnownProviderEnum, string>> = {
	[Model.KnownProviderEnum.anthropic]: "https://api.anthropic.com/v1",
	[Model.KnownProviderEnum.openai]: "https://api.openai.com/v1",
	[Model.KnownProviderEnum.google]: "https://generativelanguage.googleapis.com/v1beta",
	[Model.KnownProviderEnum.openrouter]: "https://openrouter.ai/api/v1",
	[Model.KnownProviderEnum.xai]: "https://api.x.ai/v1",
	[Model.KnownProviderEnum.openaiCodex]: "https://chatgpt.com/backend-api",
	[Model.KnownProviderEnum.githubCopilot]: "https://api.githubcopilot.com",
};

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

function hasExplicitCredentials(options: Options): boolean {
	return (
		nonEmptyString(options.apiKey) !== undefined ||
		nonEmptyString(options.factoryOptions?.apiKey) !== undefined ||
		typeof options.factoryOptions?.apiKey === "function" ||
		nonEmptyString(options.factoryOptions?.authToken) !== undefined
	);
}

function matchesProtocolDefaultOrigin(protocol: Model.KnownProviderEnum, targetURL: string): boolean {
	if (
		protocol === Model.KnownProviderEnum.googleVertex ||
		protocol === Model.KnownProviderEnum.googleVertexAnthropic
	) {
		return isGoogleApisHost(targetURL);
	}
	if (protocol === Model.KnownProviderEnum.githubCopilot) {
		return isGitHubCopilotHost(targetURL);
	}
	const defaultURL = PROTOCOL_DEFAULT_BASE_URLS[protocol];
	if (defaultURL === undefined) return true;
	const targetOrigin = parseHttpOrigin(targetURL);
	const defaultOrigin = parseHttpOrigin(defaultURL);
	return targetOrigin !== undefined && targetOrigin === defaultOrigin;
}

function matchesModelExpectedOrigin(model: Model.Info, modelBaseURL: string | undefined, targetURL: string): boolean {
	if (
		model.protocol === Model.KnownProviderEnum.googleVertex ||
		model.protocol === Model.KnownProviderEnum.googleVertexAnthropic
	) {
		return isGoogleApisHost(targetURL);
	}
	const targetOrigin = parseHttpOrigin(targetURL);
	if (targetOrigin === undefined) return false;
	const expectedURL = modelBaseURL ?? PROTOCOL_DEFAULT_BASE_URLS[model.protocol];
	const expectedOrigin = parseHttpOrigin(expectedURL);
	if (model.protocol === Model.KnownProviderEnum.githubCopilot) {
		return (expectedOrigin !== undefined && targetOrigin === expectedOrigin) || isGitHubCopilotHost(targetURL);
	}
	return expectedOrigin !== undefined && targetOrigin === expectedOrigin;
}

/**
 * Inject a thinking-token budget the AI SDK has no field for.
 *
 * `@ai-sdk/openai-compatible` validates provider options against a closed schema,
 * so an endpoint-specific budget field cannot travel that way. `transformRequestBody`
 * is the SDK's own hook for exactly this: the last edit before the body is sent.
 */
export function thinkingTokenBudgetTransform(
	field: string,
	budget: number,
	existing: unknown,
): (body: Record<string, unknown>) => Record<string, unknown> {
	const chain =
		typeof existing === "function"
			? (existing as (body: Record<string, unknown>) => Record<string, unknown>)
			: undefined;
	return (body) => {
		const transformed = chain ? chain(body) : body;
		return { ...transformed, [field]: budget };
	};
}

export async function resolveAISDKLanguageModel(
	model: Model.Info,
	options: Options,
	thinkingTokenBudget?: number,
): Promise<LanguageModel> {
	const npm = packageForModel(model);
	const modelBaseURL =
		nonEmptyString(model.api?.url) ?? nonEmptyString(model.baseUrl) ?? nonEmptyString(model.options?.baseURL);
	const overrideBaseURL = nonEmptyString(options.baseURL) ?? nonEmptyString(options.factoryOptions?.baseURL);
	const baseURL = overrideBaseURL ?? modelBaseURL;
	const explicit = hasExplicitCredentials(options);
	const envMatch = explicit ? undefined : getEnvApiKeyMatch(model.provider);

	if (!explicit) {
		if (overrideBaseURL !== undefined) {
			const originMatches = matchesModelExpectedOrigin(model, modelBaseURL, overrideBaseURL);
			if (!originMatches && (npm !== "@ai-sdk/openai-compatible" || envMatch !== undefined)) {
				throw new Protocol.ProtocolAuthError({
					protocol: model.protocol,
					message: `Refusing to use ambient ${model.provider.id} credentials with custom baseURL "${overrideBaseURL}". Pass an explicit apiKey or configure a custom provider connection for this host.`,
				});
			}
		} else if (modelBaseURL !== undefined && !matchesProtocolDefaultOrigin(model.protocol, modelBaseURL)) {
			// A genuinely custom model with its own non-builtin env key may target a custom host;
			// anything else risks leaking a built-in provider's ambient env key (either via getEnvApiKey
			// or via the AI SDK provider's own process.env fallback).
			const allowedCustomEnv =
				model.provider.source === "custom" &&
				!BUILTIN_PROTOCOL_PROVIDER_IDS.has(model.provider.id) &&
				envMatch !== undefined &&
				!BUILTIN_PROTOCOL_ENV_VARS.has(envMatch.name);
			if (!allowedCustomEnv) {
				throw new Protocol.ProtocolAuthError({
					protocol: model.protocol,
					message: `Refusing to use ambient ${model.provider.id} credentials with custom baseURL "${modelBaseURL}". Pass an explicit apiKey or configure a custom provider connection for this host.`,
				});
			}
		}
	}

	const createProvider = await loadProviderFactory(npm);
	const apiKey = options.apiKey ?? envMatch?.value;
	const headers = cleanHeaders(mergeHeaders(model.headers, options.headers));

	const factoryOptions: Record<string, unknown> = {
		...model.options,
		...options.factoryOptions,
	};

	if (apiKey) factoryOptions.apiKey = apiKey;
	if (Object.keys(headers).length > 0) factoryOptions.headers = headers;
	if (baseURL) factoryOptions.baseURL = baseURL;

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
	}

	const provider = createProvider(factoryOptions);
	const languageModel = resolveLanguageModel(provider, model, options.method);
	return npm === "@openrouter/ai-sdk-provider" ? withOpenRouterReasoning(languageModel) : languageModel;
}
