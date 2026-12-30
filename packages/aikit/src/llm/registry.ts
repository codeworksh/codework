import type { Experimental_DecisionModelV4, Experimental_EvaluationModelV4, ImageModelV4 } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import * as Model from "../model/model.ts";

const DEFAULT_AI_SDK_FALLBACK = "@ai-sdk/openai-compatible";

const AI_SDK_PACKAGE_TO_PROTOCOL = {
	"@ai-sdk/anthropic": Model.KnownProviderEnum.anthropic,
	"@ai-sdk/google": Model.KnownProviderEnum.google,
	"@ai-sdk/google-vertex": Model.KnownProviderEnum.googleVertex,
	"@ai-sdk/google-vertex/anthropic": Model.KnownProviderEnum.googleVertexAnthropic,
	"@ai-sdk/openai": Model.KnownProviderEnum.openai,
	"@ai-sdk/openai-compatible": Model.KnownProviderEnum.openaiCompatible,
	"@codeworksh/ai-sdk-openai-codex": Model.KnownProviderEnum.openaiCodex, // custom provider npm ID
	"@codeworksh/ai-sdk-github-copilot": Model.KnownProviderEnum.githubCopilot, // custom provider npm ID
	"@openrouter/ai-sdk-provider": Model.KnownProviderEnum.openrouter,
	"@ai-sdk/xai": Model.KnownProviderEnum.xai,
} as const;

export type AISDKPackage = keyof typeof AI_SDK_PACKAGE_TO_PROTOCOL;
export type AISDKProtocol = (typeof AI_SDK_PACKAGE_TO_PROTOCOL)[AISDKPackage];

type ProviderFactory = (options?: Record<string, unknown>) => unknown;

const PROVIDER_LOADERS: Record<AISDKPackage, () => Promise<ProviderFactory>> = {
	"@ai-sdk/anthropic": () => import("@ai-sdk/anthropic").then((m) => m.createAnthropic as ProviderFactory),
	"@ai-sdk/google": () => import("@ai-sdk/google").then((m) => m.createGoogleGenerativeAI as ProviderFactory),
	"@ai-sdk/google-vertex": () => import("@ai-sdk/google-vertex").then((m) => m.createVertex as ProviderFactory),
	"@ai-sdk/google-vertex/anthropic": () =>
		import("@ai-sdk/google-vertex/anthropic").then((m) => m.createVertexAnthropic as ProviderFactory),
	"@ai-sdk/openai": () => import("@ai-sdk/openai").then((m) => m.createOpenAI as ProviderFactory),
	"@ai-sdk/openai-compatible": () =>
		import("@ai-sdk/openai-compatible").then((m) => m.createOpenAICompatible as unknown as ProviderFactory),
	"@openrouter/ai-sdk-provider": () =>
		import("@openrouter/ai-sdk-provider").then((m) => m.createOpenRouter as ProviderFactory),
	"@ai-sdk/xai": () => import("@ai-sdk/xai").then((m) => m.createXai as ProviderFactory),
	// Local provider for OpenAI Codex subscriptions (ChatGPT OAuth); the package
	// name is virtual and resolves to src/providers/openai-codex.
	"@codeworksh/ai-sdk-openai-codex": () =>
		import("../providers/openai-codex/index.ts").then((m) => m.createOpenAICodex as ProviderFactory),
	// Local provider for GitHub Copilot; the package name is virtual and resolves
	// to src/providers/github-copilot.
	"@codeworksh/ai-sdk-github-copilot": () =>
		import("../providers/github-copilot/index.ts").then((m) => m.createGitHubCopilot as ProviderFactory),
};

const PROTOCOL_TO_AI_SDK_PACKAGE = Object.fromEntries(
	Object.entries(AI_SDK_PACKAGE_TO_PROTOCOL).map(([pkg, protocol]) => [protocol, pkg]),
) as Record<AISDKProtocol, AISDKPackage>;

export function isAISDKPackage(value: string): value is AISDKPackage {
	return value in AI_SDK_PACKAGE_TO_PROTOCOL;
}

export function packageForModel(model: Model.Info): AISDKPackage {
	if (model.npm !== undefined && isAISDKPackage(model.npm)) return model.npm;
	return PROTOCOL_TO_AI_SDK_PACKAGE[model.protocol] ?? DEFAULT_AI_SDK_FALLBACK;
}

export function protocolForPackage(npm: string | undefined): AISDKProtocol {
	const resolved = npm && isAISDKPackage(npm) ? npm : DEFAULT_AI_SDK_FALLBACK;
	return AI_SDK_PACKAGE_TO_PROTOCOL[resolved];
}

export async function loadProviderFactory(npm: AISDKPackage): Promise<ProviderFactory> {
	return PROVIDER_LOADERS[npm]();
}

type ProviderWithMethods = {
	(modelId: string): LanguageModel;
	languageModel?: (modelId: string) => LanguageModel;
	chat?: (modelId: string) => LanguageModel;
	chatModel?: (modelId: string) => LanguageModel;
	completion?: (modelId: string) => LanguageModel;
	completionModel?: (modelId: string) => LanguageModel;
	messages?: (modelId: string) => LanguageModel;
	responses?: (modelId: string) => LanguageModel;
	imageModel?: (modelId: string) => ImageModelV4;
	image?: (modelId: string) => ImageModelV4;
	decisionModel?: (modelId: string) => Experimental_DecisionModelV4;
	evaluationModel?: (modelId: string) => Experimental_DecisionModelV4 | Experimental_EvaluationModelV4;
};

export type AISDKDecisionModel = Experimental_DecisionModelV4 | Experimental_EvaluationModelV4;

function defaultMethodForModel(model: Model.Info): Model.APIMethodEnum {
	if (
		model.protocol === Model.KnownProviderEnum.openai ||
		model.protocol === Model.KnownProviderEnum.openaiCodex ||
		model.protocol === Model.KnownProviderEnum.xai
	) {
		return Model.APIMethodEnum.responses;
	}
	return Model.APIMethodEnum.languageModel;
}

/** The endpoint method a model is called through: the request's override, the catalog's, or the default. */
export function resolveMethod(model: Model.Info, methodOverride?: Model.APIMethodEnum): Model.APIMethodEnum {
	return (
		methodOverride ?? Model.capabilityApi(model, Model.CapabilityEnum.chat)?.method ?? defaultMethodForModel(model)
	);
}

export function resolveLanguageModel(
	provider: unknown,
	model: Model.Info,
	methodOverride?: Model.APIMethodEnum,
): LanguageModel {
	const modelId = Model.capabilityApi(model, Model.CapabilityEnum.chat)?.id ?? model.id;
	const method = resolveMethod(model, methodOverride);
	const callable = provider as ProviderWithMethods;

	if (method === Model.APIMethodEnum.responses && callable.responses) return callable.responses(modelId);
	if (method === Model.APIMethodEnum.messages && callable.messages) return callable.messages(modelId);
	if (method === Model.APIMethodEnum.chat) {
		if (callable.chat) return callable.chat(modelId);
		if (callable.chatModel) return callable.chatModel(modelId);
	}
	if (method === Model.APIMethodEnum.completion) {
		if (callable.completion) return callable.completion(modelId);
		if (callable.completionModel) return callable.completionModel(modelId);
	}
	if (method === Model.APIMethodEnum.completionModel && callable.completionModel) {
		return callable.completionModel(modelId);
	}
	if (callable.languageModel) return callable.languageModel(modelId);
	return callable(modelId);
}

export function resolveImageModel(provider: unknown, model: Model.Info): ImageModelV4 | undefined {
	const modelId = Model.capabilityApi(model, Model.CapabilityEnum.image)?.id ?? model.id;
	const callable = provider as ProviderWithMethods;
	if (callable.imageModel) return callable.imageModel(modelId);
	if (callable.image) return callable.image(modelId);
	return undefined;
}

export function resolveDecisionModel(
	provider: unknown,
	model: Model.Info,
	method?: Model.APIMethodEnum,
): AISDKDecisionModel | undefined {
	const capApi = Model.capabilityApi(model, Model.CapabilityEnum.decision);
	const modelId = capApi?.id ?? model.id;
	const resolvedMethod = method ?? capApi?.method;
	const callable = provider as ProviderWithMethods;
	if (resolvedMethod === Model.APIMethodEnum.evaluationModel) {
		if (callable.evaluationModel) return callable.evaluationModel(modelId);
		if (callable.decisionModel) return callable.decisionModel(modelId);
		return undefined;
	}
	if (callable.decisionModel) return callable.decisionModel(modelId);
	if (callable.evaluationModel) return callable.evaluationModel(modelId);
	return undefined;
}
