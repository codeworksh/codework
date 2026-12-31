import { resolve } from "node:path";
import { mapValues, pick, pickBy, pipe } from "remeda";
import type { CommandModule } from "yargs";
import { isAISDKPackage, protocolForPackage } from "../llm/registry.ts";
import * as ModelCatalog from "../model/catalog.ts";
import * as Model from "../model/model.ts";
import * as OpenRouter from "../model/openrouter.ts";
import { GITHUB_COPILOT_STATIC_HEADERS } from "../providers/github-copilot/copilot-headers.ts";
import * as Filesystem from "../utils/filesystem.ts";

const DEFAULT_PROVIDER_BASE_URLS: Partial<Record<Model.KnownProviderEnum, string>> = {
	[Model.KnownProviderEnum.anthropic]: "https://api.anthropic.com/v1",
	[Model.KnownProviderEnum.openai]: "https://api.openai.com/v1",
	[Model.KnownProviderEnum.openrouter]: OpenRouter.BASE_URL,
	[Model.KnownProviderEnum.xai]: "https://api.x.ai/v1",
};

interface ModelsDevCachePrices {
	read?: number;
	/** One price, or one per cache TTL. */
	write?: number | Record<string, number>;
	explicit?: { read?: number; write?: number | Record<string, number> };
}

interface ModelsDevPrice {
	/** Per million tokens when absent or `token`. */
	unit?: string;
	price: number;
	cache?: ModelsDevCachePrices;
	overrides?: Array<{ when: Record<string, unknown>; price?: number; cache?: ModelsDevCachePrices }>;
}

interface ModelsDevApi {
	base_url: string;
	sdk?: { aisdk?: string };
}

interface ModelsDevCacheCapability {
	implicit?: { ttl?: string[]; min_tokens?: number };
	explicit?: { ttl?: string[]; max_breakpoints?: number; targets?: string[]; min_tokens?: number };
}

/** A models.dev v2 model; the schema is published as experimental. */
interface ModelsDevModel {
	id: string;
	/** The lab's own `<provider>/<id>`, such as `anthropic/claude-sonnet-5-5`; the lab's own entries often omit it. */
	canonical_id?: string;
	/** `chat`, `image`, `realtime`, `embedding`, ... */
	type: string;
	name: string;
	status?: string;
	modalities: {
		/** MIME types for media, such as `image/png`. */
		input: string[];
		output: string[];
	};
	capabilities: {
		tools: { supported: boolean };
		temperature?: boolean;
		reasoning: {
			supported: boolean;
			toggle?: boolean;
			effort?: Array<string | null>;
		};
		cache?: false | ModelsDevCacheCapability;
	};
	limit?: {
		context?: number;
		output?: number;
	};
	cost?: {
		text?: { input?: ModelsDevPrice; output?: ModelsDevPrice };
		image?: { input?: ModelsDevPrice; output?: ModelsDevPrice };
		/** Price factors per request variant, such as OpenAI's `service_tier: "priority"`. */
		multipliers?: Array<{ when: Record<string, unknown>; factor: { text?: number; image?: number } }>;
	};
	/** Each API the model is served on, keyed by protocol (`chat-completions`, `responses`, `messages`, ...). */
	api: Record<string, ModelsDevApi>;
	recommended_api: string;
}

interface ModelsDevProvider {
	id: string;
	env: string[];
	name: string;
	doc?: string; // reference documentation link
	models: Record<string, ModelsDevModel>;
}

export type BuiltInModels = Model.BuiltInModels;

// Doesn't represent the full spec from models.dev.
// Represents the provider entries on a best-effort basis.
type ModelsDevCatalog = Record<string, ModelsDevProvider>;

/** The catalog's sources, fetched: models.dev, and OpenRouter's own listings when they answered. */
export interface Sources {
	readonly modelsDev: ModelsDevCatalog;
	readonly openRouter?: unknown;
	readonly openRouterImages?: unknown;
	readonly openRouterDecisions?: unknown;
	/** Optional subset of capabilities to include (defaults to all: chat, decision, image). */
	readonly capabilities?: ReadonlyArray<Model.Capability>;
}

/** Providers bundled with aikit as the baseline catalog, read until a generated one exists. */
const BASELINE_PROVIDERS = ["anthropic", "openai", OpenRouter.PROVIDER_ID] as const;

function modelsDevURL(): string {
	return process.env.CODEWORK_MODELS_DEV_URL || "https://models.dev";
}

function modelsDevPath(): string | undefined {
	return process.env.CODEWORK_MODELS_DEV_FILE;
}

async function pullModelsDevData(): Promise<ModelsDevCatalog> {
	const path = modelsDevPath();
	if (path) {
		const result = await Filesystem.readJson<ModelsDevCatalog>(path).catch(() => undefined);
		if (result) return result;
	}

	const response = await fetch(`${modelsDevURL()}/experimental/v2.0/api.json`);
	if (!response.ok) throw new Error(`models.dev responded ${response.status} ${response.statusText}`);
	return (await response.json()) as ModelsDevCatalog;
}

async function fetchOpenRouterEndpoint(query = ""): Promise<unknown> {
	try {
		const response = await fetch(`${OpenRouter.BASE_URL}/models${query}`, { signal: AbortSignal.timeout(30_000) });
		return response.ok ? await response.json() : undefined;
	} catch {
		return undefined;
	}
}

/** OpenRouter's public listings (chat, image, decision), or undefined when unreachable. */
async function pullOpenRouterData(): Promise<{
	readonly chat?: unknown;
	readonly image?: unknown;
	readonly decision?: unknown;
}> {
	const [chat, image, decision] = await Promise.all([
		fetchOpenRouterEndpoint(),
		fetchOpenRouterEndpoint("?output_modalities=image"),
		fetchOpenRouterEndpoint("?output_modalities=decisions"),
	]);
	return { chat, image, decision };
}

const MODELS_DEV_UNSUPPORTED_MODEL_IDS = new Set([
	// models.dev lists this OpenAI alias, but the API does not accept it.
	"openai/gpt-5.6",
	// Copilot answers 400 model_deprecated; drop once models.dev marks it deprecated (2026-12-04).
	"github-copilot/claude-sonnet-4.6",
]);

// Google routes a deprecated Gemini model to its successor and then shuts it down within months;
// Anthropic retires a deprecated Claude model about two months after announcing it;
// OpenAI deprecates models ahead of their API shutdown.
const DROPS_DEPRECATED_MODELS = new Set(["anthropic", "google", "google-vertex", "openai"]);

const SUPPORTED_IMAGE_SDKS = new Set<string>([
	"@ai-sdk/openai",
	"@ai-sdk/google",
	"@ai-sdk/google-vertex",
	"@ai-sdk/xai",
	"@openrouter/ai-sdk-provider",
	"@ai-sdk/openai-compatible",
]);

const SYSTEM_ONE_ASSET_IMAGE_PROVIDERS = new Set<string>(["typesafe", "decisionmodels"]);

function resolveDecisionSpec(
	providerId: string,
	model: ModelsDevModel,
):
	| {
			readonly npm: string;
			readonly api: ModelsDevApi;
			readonly method: Model.APIMethodEnum;
			readonly capability: Model.DecisionCapability;
	  }
	| undefined {
	const rec = model.recommended_api;
	const recApi = recommendedApi(model);
	if (!recApi) return undefined;

	if (rec === "gemini-decisions" && (providerId === "google" || providerId === "google-vertex")) {
		const npm = providerId === "google" ? "@ai-sdk/google" : "@ai-sdk/google-vertex";
		return {
			npm,
			api: recApi,
			method: Model.APIMethodEnum.decisionModel,
			capability: {
				questionTypes: ["choice", "score", "boolean"],
				imageInput: "file",
			},
		};
	}

	if (rec === "decisions" && recApi.sdk?.aisdk !== undefined && isAISDKPackage(recApi.sdk.aisdk)) {
		return {
			npm: recApi.sdk.aisdk,
			api: recApi,
			method: Model.APIMethodEnum.decisionModel,
			capability: {
				questionTypes: ["choice", "score", "boolean"],
				imageInput: "file",
			},
		};
	}

	if (rec === "systemone") {
		const usesAssets = SYSTEM_ONE_ASSET_IMAGE_PROVIDERS.has(providerId);
		return {
			npm: "@ai-sdk/openai-compatible",
			api: recApi,
			method: Model.APIMethodEnum.systemOne,
			capability: {
				questionTypes: ["choice", "score", "boolean"],
				imageInput: usesAssets ? "assets" : "state-image-urls",
				...(usesAssets ? { sendImageOptInHeader: true } : {}),
			},
		};
	}

	return undefined;
}

function imageCapabilityForProtocol(
	protocol: Model.KnownProviderEnum,
	outputModalities: string[] | undefined,
): Model.ImageCapability {
	const out: Array<"image" | "text"> = ["image"];
	if ((outputModalities ?? []).includes("text")) out.push("text");

	if (protocol === Model.KnownProviderEnum.openai) {
		return {
			output: out,
			supportsAspectRatio: false,
			supportsSize: true,
			sizeFormat: "dimensions",
			supportsCount: true,
			supportsSeed: false,
		};
	}
	if (protocol === Model.KnownProviderEnum.google || protocol === Model.KnownProviderEnum.googleVertex) {
		return {
			output: out,
			supportsAspectRatio: true,
			supportsSize: true,
			sizeFormat: "resolution",
			supportsCount: true,
			supportsSeed: true,
		};
	}
	if (protocol === Model.KnownProviderEnum.xai) {
		return {
			output: out,
			supportsAspectRatio: true,
			supportsSize: false,
			supportsCount: true,
			supportsSeed: false,
		};
	}
	if (protocol === Model.KnownProviderEnum.openaiCompatible) {
		// `@ai-sdk/openai-compatible` OpenAICompatibleImageModel ignores `aspectRatio` and `seed`.
		return {
			output: out,
			supportsAspectRatio: false,
			supportsSize: true,
			sizeFormat: "dimensions",
			supportsCount: true,
			supportsSeed: false,
		};
	}
	return {
		output: out,
		supportsAspectRatio: true,
		supportsSize: true,
		sizeFormat: "dimensions",
		supportsCount: true,
		supportsSeed: true,
	};
}

/**
 * Determine whether a models.dev entry can be called by aikit (chat, image, or decision).
 */
function usable(providerId: string, model: ModelsDevModel): boolean {
	if (MODELS_DEV_UNSUPPORTED_MODEL_IDS.has(`${providerId}/${model.id}`)) return false;
	if (DROPS_DEPRECATED_MODELS.has(providerId) && model.status === "deprecated") return false;

	const npm = recommendedApi(model)?.sdk?.aisdk;
	if (model.type === "chat") {
		return (
			(providerId !== Model.KnownProviderEnum.openai || model.api?.responses !== undefined) &&
			model.capabilities?.tools?.supported === true &&
			npm !== undefined &&
			isAISDKPackage(npm)
		);
	}
	if (model.type === "image") {
		// `@ai-sdk/google` and `@ai-sdk/google-vertex` image models only support Gemini image models (not Imagen).
		if ((npm === "@ai-sdk/google" || npm === "@ai-sdk/google-vertex") && !model.id.startsWith("gemini-")) {
			return false;
		}
		return npm !== undefined && SUPPORTED_IMAGE_SDKS.has(npm) && isAISDKPackage(npm);
	}
	if (model.type === "decision") {
		return resolveDecisionSpec(providerId, model) !== undefined;
	}
	return false;
}

function loadBuiltInFromModelsDev(catalog: ModelsDevCatalog) {
	return pipe(
		catalog,
		pickBy((provider, providerId) => Object.values(provider.models).some((model) => usable(providerId, model))),
		mapValues((provider, providerId) =>
			pipe(
				provider.models,
				pickBy((model) => usable(providerId, model)),
				mapValues((model) => applyModification(providerId, provider, model)),
				pickBy((model): model is Model.Info => model !== undefined),
			),
		),
	) as BuiltInModels;
}

type ThinkingLevelMap = NonNullable<Model.Info["thinkingLevelMap"]>;

/** The API models.dev recommends for the model; its AI SDK package decides the protocol. */
function recommendedApi(model: ModelsDevModel): ModelsDevApi | undefined {
	return model.api?.[model.recommended_api];
}

// The Vertex SDKs build their URL from the GOOGLE_VERTEX_* settings; models.dev lists it as a template.
const SDK_BUILT_URL_PROTOCOLS = new Set<Model.KnownProviderEnum>([
	Model.KnownProviderEnum.googleVertex,
	Model.KnownProviderEnum.googleVertexAnthropic,
]);

function resolveModelBaseUrl(api: ModelsDevApi, protocol: Model.KnownProviderEnum): string {
	if (SDK_BUILT_URL_PROTOCOLS.has(protocol)) return "";
	return api.base_url || DEFAULT_PROVIDER_BASE_URLS[protocol] || "";
}

function resolveModelAPIMethod(npm: string): Model.APIMethodEnum {
	const protocol = protocolForPackage(npm);
	// `By default, xai(modelId) uses the Chat API.
	// To use the Responses API with server-side agentic tools, explicitly use xai.responses(modelId).`
	// References: https://ai-sdk.dev/providers/ai-sdk-providers/xai
	if (protocol === Model.KnownProviderEnum.openai || protocol === Model.KnownProviderEnum.xai) {
		return Model.APIMethodEnum.responses;
	}
	return Model.APIMethodEnum.languageModel;
}

function resolveProviderOptionsKey(protocol: Model.KnownProviderEnum): string {
	if (protocol === Model.KnownProviderEnum.openaiCompatible) return "openai-compatible";
	if (protocol === Model.KnownProviderEnum.googleVertex) return "google-vertex";
	if (protocol === Model.KnownProviderEnum.googleVertexAnthropic) return "google-vertex-anthropic";
	return protocol;
}

function roundCost(value: number): number {
	return Number(value.toFixed(6));
}

function firstPrice(write: ModelsDevCachePrices["write"]): number | undefined {
	return typeof write === "object" ? Object.values(write)[0] : write;
}

// models.dev lists one cache write price per TTL; the first is the host's default.
function cacheWritePrice(cache: ModelsDevCachePrices | undefined): number | undefined {
	return firstPrice(cache?.write) ?? firstPrice(cache?.explicit?.write);
}

function contextThreshold(when: Record<string, unknown>): number | undefined {
	const keys = Object.keys(when);
	if (keys.length !== 1 || keys[0] !== "context") return undefined;
	const context = when.context as { gt?: unknown; gte?: unknown };
	const size = context.gt ?? context.gte;
	return typeof size === "number" ? size : undefined;
}

/**
 * models.dev text prices per million tokens, with its context tiers; a rate a tier does not list keeps
 * the base price. Prices in other units, and other overrides (region, service tier, time), are left out.
 */
function modelsDevCost(cost: ModelsDevModel["cost"]): Model.Info["cost"] {
	const input = cost?.text?.input;
	const output = cost?.text?.output;
	const imageInputPrice = cost?.image?.input;
	const imageOutputPrice = cost?.image?.output;
	const perToken = (unit: string | undefined) => unit === undefined || unit === "token";

	const validTextInput = input && perToken(input.unit) ? input : undefined;
	const validTextOutput = output && perToken(output.unit) ? output : undefined;
	const validImageInput = imageInputPrice && perToken(imageInputPrice.unit) ? imageInputPrice : undefined;
	const validImageOutput = imageOutputPrice && perToken(imageOutputPrice.unit) ? imageOutputPrice : undefined;

	if (!validTextInput && !validTextOutput && !validImageInput && !validImageOutput) {
		return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	}
	const base = {
		input: validTextInput?.price || 0,
		output: validTextOutput?.price || 0,
		cacheRead: validTextInput?.cache?.read || 0,
		cacheWrite: cacheWritePrice(validTextInput?.cache) || 0,
		...(validImageInput && validImageInput.price > 0 ? { imageInput: validImageInput.price } : {}),
		...(validImageOutput && validImageOutput.price > 0 ? { imageOutput: validImageOutput.price } : {}),
	};
	const tiers = new Map<number, NonNullable<Model.Info["cost"]["tiers"]>[number]>();
	const tier = (above: number) => {
		let entry = tiers.get(above);
		if (!entry) {
			entry = {
				input: base.input,
				output: base.output,
				cacheRead: base.cacheRead,
				cacheWrite: base.cacheWrite,
				inputTokensAbove: above,
			};
			tiers.set(above, entry);
		}
		return entry;
	};
	for (const override of validTextInput?.overrides ?? []) {
		const above = contextThreshold(override.when);
		if (above === undefined) continue;
		const entry = tier(above);
		if (override.price !== undefined) entry.input = override.price;
		if (override.cache?.read !== undefined) entry.cacheRead = override.cache.read;
		const cacheWrite = cacheWritePrice(override.cache);
		if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
	}
	for (const override of validTextOutput?.overrides ?? []) {
		const above = contextThreshold(override.when);
		if (above !== undefined && override.price !== undefined) tier(above).output = override.price;
	}
	return tiers.size > 0 ? { ...base, tiers: [...tiers.values()] } : base;
}

/** The efforts models.dev verified for a model, or undefined when it lists none. */
function modelsDevEfforts(model: ModelsDevModel | undefined): Array<string | null> | undefined {
	const reasoning = model?.capabilities?.reasoning;
	const efforts = reasoning?.supported ? reasoning.effort : undefined;
	return efforts && efforts.length > 0 ? efforts : undefined;
}

function mergeThinkingLevelMap(model: Model.Info, map: ThinkingLevelMap): void {
	model.thinkingLevelMap = { ...model.thinkingLevelMap, ...map };
}

function mergeCompat(model: Model.Info, compat: Model.Compatibility): void {
	model.compat = { ...model.compat, ...compat };
}

/** Merge the level map models.dev's verified efforts give, when it lists any. */
function applyEffortThinkingLevels(model: Model.Info, source: ModelsDevModel | undefined): void {
	const efforts = modelsDevEfforts(source);
	const map = efforts ? Model.effortThinkingLevels(efforts) : undefined;
	if (map) mergeThinkingLevelMap(model, map);
}

//
// OpenAI.
const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272_000;
const OPENAI_MAX_TOKENS = 128_000;

const OPENAI_RESPONSES_NONE_REASONING_MODELS = new Set([
	"gpt-5.1",
	"gpt-5.2",
	"gpt-5.3-codex",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.4-nano",
	"gpt-5.5",
	"gpt-5.6-cyber",
	"gpt-5.6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-6-luna",
	"gpt-6-sol",
]);

// Every GPT-6 model takes low through max and rejects "minimal"; Astra, 6.1 Sol and 6.2 also reject "none".
const OPENAI_GPT6_MODELS = new Set([
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]);
const OPENAI_GPT6_NO_NONE_MODELS = new Set([
	"gpt-6-astra",
	"gpt-6.1-sol",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]);

// Checked live against the Responses and Codex APIs: these families reject
// reasoning.effort "minimal".
const OPENAI_NO_MINIMAL_REASONING = /gpt-5\.[456]|gpt-6/;

// Direct requests stay in the short-context price tier by default; the long-context price stays in
// `cost.tiers` for a settings entry that opts into the full window.
const OPENAI_SHORT_CONTEXT_CAPPED_MODELS = new Set([
	"gpt-5.4",
	"gpt-5.5",
	"gpt-5.6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]);

// Models billed at 2x input / 1.5x output above the threshold, when models.dev has no tier for them.
const OPENAI_LONG_CONTEXT_PRICING_MODELS = new Set([
	...OPENAI_SHORT_CONTEXT_CAPPED_MODELS,
	"gpt-5.4-pro",
	"gpt-5.5-pro",
]);

function isOpenAiResponses(model: Model.Info): boolean {
	return model.protocol === Model.KnownProviderEnum.openai || model.protocol === Model.KnownProviderEnum.openaiCodex;
}

function isOpenAiDirect(model: Model.Info): boolean {
	return model.protocol === Model.KnownProviderEnum.openai && model.provider.id === "openai";
}

function supportsOpenAiXhigh(model: Model.Info): boolean {
	return /gpt-5\.[2-6]|gpt-6/.test(model.id);
}

function supportsOpenAiMax(model: Model.Info): boolean {
	return isOpenAiResponses(model) && /gpt-5\.6|gpt-6/.test(model.id);
}

function withOpenAiLongContextPricing(cost: Model.Info["cost"]): Model.Info["cost"] {
	return {
		...cost,
		tiers: [
			{
				inputTokensAbove: OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
				input: roundCost(cost.input * 2),
				output: roundCost(cost.output * 1.5),
				cacheRead: roundCost(cost.cacheRead * 2),
				cacheWrite: roundCost(cost.cacheWrite * 2),
			},
		],
	};
}

/**
 * Price multipliers per service tier: models.dev's text factors for a `service_tier` alone, over
 * OpenAI's flex 0.5x / priority 2x list defaults.
 */
function serviceTierMultipliers(source: ModelsDevModel | undefined): Record<string, number> {
	const multipliers: Record<string, number> = { flex: 0.5, priority: 2 };
	for (const { when, factor } of source?.cost?.multipliers ?? []) {
		const tier = (when.service_tier as { equals?: unknown } | undefined)?.equals;
		if (Object.keys(when).length !== 1 || typeof tier !== "string" || factor.text === undefined) continue;
		multipliers[tier] = roundCost(factor.text);
	}
	return multipliers;
}

function applyOpenAiMetadata(model: Model.Info, source: ModelsDevModel | undefined): void {
	const id = model.id;
	if (isOpenAiDirect(model)) {
		if (OPENAI_SHORT_CONTEXT_CAPPED_MODELS.has(id)) {
			model.contextWindow = OPENAI_LONG_CONTEXT_INPUT_THRESHOLD;
			model.maxTokens = OPENAI_MAX_TOKENS;
		}
		if (OPENAI_LONG_CONTEXT_PRICING_MODELS.has(id) && !model.cost.tiers) {
			model.cost = withOpenAiLongContextPricing(model.cost);
		}
		if (model.api?.method === Model.APIMethodEnum.responses && OPENAI_MID_CONVO_SYSTEM_MESSAGE_MODEL_IDS.has(id)) {
			mergeCompat(model, { supportsMidConvoSystemMessages: true });
		}
		// GPT-6 takes thinking level changes as `configuration_update` items.
		if (model.api?.method === Model.APIMethodEnum.responses && OPENAI_GPT6_MODELS.has(id)) {
			mergeCompat(model, { supportsMidConvoEffort: true });
		}
	}
	model.cost.serviceTierMultipliers = serviceTierMultipliers(source);

	// models.dev's verified efforts first, then the corrections checked against the API.
	applyEffortThinkingLevels(model, source);
	if (model.protocol === Model.KnownProviderEnum.openai && id.startsWith("gpt-5")) {
		mergeThinkingLevelMap(model, { off: null });
	}
	if (OPENAI_GPT6_MODELS.has(id)) {
		mergeThinkingLevelMap(model, {
			off: OPENAI_GPT6_NO_NONE_MODELS.has(id) ? null : "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
	}
	if (isOpenAiDirect(model) && OPENAI_RESPONSES_NONE_REASONING_MODELS.has(id)) {
		mergeThinkingLevelMap(model, { off: "none" });
	}
	if (supportsOpenAiMax(model)) mergeThinkingLevelMap(model, { max: "max" });
	if (OPENAI_NO_MINIMAL_REASONING.test(id)) mergeThinkingLevelMap(model, { minimal: null });
	if (id.endsWith("gpt-5.5-pro")) mergeThinkingLevelMap(model, { off: null, minimal: null, low: null });
}

function modelsDevSupportsPromptCacheOptions(source: ModelsDevModel | undefined): boolean | undefined {
	const cache = source?.capabilities?.cache;
	if (cache === undefined) return undefined;
	if (cache === false) return false;
	return (cache.explicit?.ttl?.length ?? 0) > 0;
}

function openAiSupportsPromptCacheOptions(
	model: Model.Info,
	source: ModelsDevModel | undefined,
	openai: ModelsDevProvider | undefined,
): boolean {
	const direct = modelsDevSupportsPromptCacheOptions(source);
	if (direct !== undefined) return direct;
	const canonical = source?.canonical_id;
	if (canonical?.startsWith("openai/")) {
		const fromCanonical = modelsDevSupportsPromptCacheOptions(openai?.models[canonical.slice("openai/".length)]);
		if (fromCanonical !== undefined) return fromCanonical;
		if (Model.usesOpenAIPromptCacheOptionsById(canonical)) return true;
	}
	return Model.usesOpenAIPromptCacheOptionsById(model.id);
}

function applyOpenAiPromptCacheOptions(catalog: BuiltInModels, modelsDev: ModelsDevCatalog): void {
	for (const [providerId, models] of Object.entries(catalog)) {
		for (const model of Object.values(models ?? {})) {
			if (model.protocol !== Model.KnownProviderEnum.openai || !Model.isChatModel(model)) continue;
			const source = modelsDev[providerId]?.models[model.id];
			mergeCompat(model, {
				supportsPromptCacheOptions: openAiSupportsPromptCacheOptions(model, source, modelsDev.openai),
			});
		}
	}
}

//
// Anthropic.
function isAnthropicMessages(model: Model.Info): boolean {
	return (
		model.protocol === Model.KnownProviderEnum.anthropic ||
		model.protocol === Model.KnownProviderEnum.googleVertexAnthropic
	);
}

// The Messages API rejects `temperature` on these.
const ANTHROPIC_NO_TEMPERATURE = /opus-4[-.][78]|(opus|sonnet|fable|mythos)[-.]5|haiku[-.]5[-.](?:[5-9]|\d{2,})/;
// These take system messages inside the conversation, verified live against the Messages API.
const ANTHROPIC_MID_CONVO_SYSTEM_MESSAGES =
	/^claude-(?:opus-(?:4[.-]8|5(?:[.-](?:[5-9]|\d{2,}))?)|(?:sonnet|haiku)-5[.-](?:[5-9]|\d{2,})|(?:fable|mythos)-5(?:[.-][12])?)(?:-\d{8})?$/;
// These take effort-only system messages and drop a thinking block bound to another prefix.
const ANTHROPIC_MID_CONVO_EFFORT =
	/^claude-(?:opus-5(?:[.-](?:[5-9]|\d{2,}))?|(?:sonnet|haiku)-5[.-](?:[5-9]|\d{2,})|(?:fable|mythos)-5[.-][12])(?:-\d{8})?$/;

// Checked live against the Messages API: effort levels each adaptive family
// accepts, and Sonnet 4.5's window, which is 1M only behind a beta header.
function applyAnthropicMetadata(model: Model.Info, source: ModelsDevModel | undefined): void {
	const id = model.id;
	if (/sonnet-4[-.]5/.test(id)) model.contextWindow = 200_000;
	// Not models.dev's efforts: Anthropic disables thinking by a toggle, not an effort of "none".
	if (Model.isAnthropicAdaptiveThinkingModel(id)) mergeCompat(model, { forceAdaptiveThinking: true });
	if (/(opus|sonnet)-4[-.]6/.test(id)) {
		mergeThinkingLevelMap(model, { max: "max" });
	}
	if (/opus-4[-.][78]|(opus|sonnet|fable|haiku)-5/.test(id)) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh", max: "max" });
	}
	if (/(opus|sonnet|haiku)-5[-.](?:[5-9]|\d{2,})/.test(id)) {
		mergeThinkingLevelMap(model, {
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
	}
	if (source?.capabilities?.temperature === false || ANTHROPIC_NO_TEMPERATURE.test(id)) {
		mergeCompat(model, { supportsTemperature: false });
	}
	// Other hosts are unverified; Copilot sets these in its own section.
	if (model.provider.id === "anthropic" && ANTHROPIC_MID_CONVO_SYSTEM_MESSAGES.test(id)) {
		mergeCompat(model, { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true });
	}
	// With effort markers the request leaves temperature out, as it does with thinking on.
	if (model.provider.id === "anthropic" && ANTHROPIC_MID_CONVO_EFFORT.test(id)) {
		mergeCompat(model, { supportsMidConvoEffort: true, supportsTemperature: false });
	}
}

/** Anthropic's id for a host's spelling of it: `anthropic/`-prefixed, dotted, or a `-batch`/`-fast` variant. */
function anthropicModelId(id: string): string {
	return id
		.toLowerCase()
		.replace(/^~?anthropic\//, "")
		.replace(/[-:](?:batch|fast)$/, "")
		.replace(/(\d)\.(\d)/g, "$1-$2");
}

/**
 * Whether Anthropic's own models.dev entry for a Claude model lists no thinking toggle. Such
 * models reject `thinking: {type: "disabled"}` on every host, but hosts list no toggle on any
 * Claude model, so the host's entry cannot decide it. A host names Anthropic's entry in
 * `canonical_id`; OpenRouter's listing has none, so its spelling of Anthropic's id stands in.
 */
function claudeCannotTurnThinkingOff(
	id: string,
	source: ModelsDevModel | undefined,
	anthropic: ModelsDevProvider | undefined,
): boolean {
	const canonical = source?.canonical_id ?? `anthropic/${anthropicModelId(id)}`;
	if (!canonical.startsWith("anthropic/")) return false;
	const reasoning = anthropic?.models[canonical.slice("anthropic/".length)]?.capabilities?.reasoning;
	return reasoning?.supported === true && !reasoning.toggle;
}

/** Anthropic Messages, Copilot's Messages route and OpenRouter; OpenAI-compatible hosts send nothing for off. */
function offersClaudeThinkingOff(model: Model.Info): boolean {
	return (
		isAnthropicMessages(model) ||
		model.protocol === Model.KnownProviderEnum.openrouter ||
		(model.protocol === Model.KnownProviderEnum.githubCopilot && model.api?.method === Model.APIMethodEnum.messages)
	);
}

function applyClaudeThinkingOff(catalog: BuiltInModels, modelsDev: ModelsDevCatalog): void {
	for (const [providerId, models] of Object.entries(catalog)) {
		for (const model of Object.values(models ?? {})) {
			const source = modelsDev[providerId]?.models[model.id];
			if (offersClaudeThinkingOff(model) && claudeCannotTurnThinkingOff(model.id, source, modelsDev.anthropic)) {
				mergeThinkingLevelMap(model, { off: null });
			}
		}
	}
}

//
// Google.
// Checked live on the Gemini API: Gemma 4 rejects thinking levels low and medium, and budgets.
const GEMMA_4_THINKING_LEVELS: ThinkingLevelMap = {
	off: null,
	minimal: "minimal",
	low: null,
	medium: null,
	high: "high",
};

/**
 * Gemini and Vertex API flags derived from models.dev thinking levels (catching versionless IDs
 * and rolling aliases such as `gemini-helium`, `gemini-pro-latest`, `gemini-flash-latest`) and
 * the model ID (catching versioned models models.dev lists without levels).
 */
function applyGoogleMetadata(model: Model.Info, source: ModelsDevModel | undefined): void {
	const id = model.id.toLowerCase();
	if (modelsDevEfforts(source)) {
		applyEffortThinkingLevels(model, source);
	} else if (/gemma-?4/.test(id)) {
		mergeThinkingLevelMap(model, GEMMA_4_THINKING_LEVELS);
	} else if (/gemini-3(?:\.\d+)?-pro|gemini-3\.[78]-flash/.test(id)) {
		// Fallback when models.dev lists no efforts: these models cannot disable thinking or accept
		// minimal. Expose supported levels to callers and let the shared clamp promote minimal to low.
		mergeThinkingLevelMap(model, { off: "low", minimal: null });
	}

	const hasLevels = model.thinkingLevelMap !== undefined;
	const supportsThinkingLevel = hasLevels || Model.usesGoogleThinkingLevelById(model.id);
	const gemini3OrLater = Model.isGemini3OrLaterById(model.id) || (hasLevels && id.includes("gemini"));
	mergeCompat(model, {
		supportsThinkingLevel,
		supportsStrictMode: gemini3OrLater,
		supportsMultimodalToolResults: gemini3OrLater,
		requiresThoughtSignatures: gemini3OrLater,
	});
	if (supportsThinkingLevel) return;

	// Unknown budget-based families ask the provider to size thinking dynamically.
	const defaults: Array<[string, Model.ThinkingBudgets]> = [
		["2.5-pro", { minimal: 128, low: 2048, medium: 8192, high: 32768 }],
		["2.5-flash-lite", { minimal: 512, low: 2048, medium: 8192, high: 24576 }],
		["2.5-flash", { minimal: 128, low: 2048, medium: 8192, high: 24576 }],
	];
	model.thinkingBudgets = defaults.find(([family]) => id.includes(family))?.[1] ?? {
		minimal: -1,
		low: -1,
		medium: -1,
		high: -1,
	};
}

//
// Kimi (Moonshot, Kimi Code Plan, OpenCode, Fireworks).
// Kimi K3 and its point releases accept tool-bearing system messages on Chat Completions;
// Kimi K2.6/K2.7 and kimi-for-coding-highspeed accept mid-conversation system text only.
const KIMI_K3_FAMILY = /^kimi-k3(?:\.\d+)?(?:-|$)/;
const MOONSHOT_PROVIDERS = new Set(["moonshotai", "moonshotai-cn"]);
const MOONSHOT_MID_CONVO_TEXT_MODELS = new Set(["kimi-k2.6", "kimi-k2.7-code", "kimi-k2.7-code-highspeed"]);
const KIMI_CODE_PLAN_PROVIDERS = new Set(["kimi-code-plan-global", "kimi-code-plan-cn", "kimi-coding"]);
const OPENCODE_PROVIDERS = new Set(["opencode", "opencode-go"]);

function applyKimiMetadata(model: Model.Info, source: ModelsDevModel | undefined): void {
	const providerId = model.provider.id;
	const id = model.id;
	if (MOONSHOT_PROVIDERS.has(providerId)) {
		if (KIMI_K3_FAMILY.test(id)) {
			mergeCompat(model, { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true });
		} else if (MOONSHOT_MID_CONVO_TEXT_MODELS.has(id)) {
			mergeCompat(model, { supportsMidConvoSystemMessages: true });
		}
		return;
	}
	if (KIMI_CODE_PLAN_PROVIDERS.has(providerId)) {
		// K3-style Kimi Code models list effort levels and accept tool-bearing system messages;
		// kimi-for-coding-highspeed lists no efforts and rejects them with 400.
		const supportsToolAdditions = id !== "kimi-for-coding-highspeed" && modelsDevEfforts(source) !== undefined;
		mergeCompat(model, {
			supportsMidConvoSystemMessages: true,
			...(supportsToolAdditions ? { supportsMidConvoToolAdditions: true } : {}),
		});
		return;
	}
	if (OPENCODE_PROVIDERS.has(providerId) && KIMI_K3_FAMILY.test(id)) {
		mergeCompat(model, { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true });
		return;
	}
	// Checked live on Fireworks: Kimi K3 follows mid-conversation system text, but Fireworks
	// rejects omitted system `content` (400) and silently strips `tools` when `content` is set.
	if (providerId === "fireworks-ai" && id.includes("kimi-k3")) {
		mergeCompat(model, { supportsMidConvoSystemMessages: true });
	}
}

function applyModelMetadata(model: Model.Info, source: ModelsDevModel | undefined): void {
	const isGoogle =
		model.protocol === Model.KnownProviderEnum.google || model.protocol === Model.KnownProviderEnum.googleVertex;
	if (isGoogle) applyGoogleMetadata(model, source);
	// Proxied Claude ids (Copilot) keep the effort aliases the Messages API takes.
	if (model.id.includes("opus-4-7") || model.id.includes("opus-4.7")) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh" });
	}
	if (isOpenAiResponses(model)) applyOpenAiMetadata(model, source);
	// By id, for every provider serving these GPT models.
	if (supportsOpenAiXhigh(model)) mergeThinkingLevelMap(model, { xhigh: "xhigh" });
	if (isAnthropicMessages(model)) applyAnthropicMetadata(model, source);
	if (model.protocol === Model.KnownProviderEnum.openaiCompatible) applyKimiMetadata(model, source);
}

//
// OpenAI Codex (ChatGPT OAuth) models.
// Built from the OpenAI entries: Codex serves the same models at the same list prices, so only
// which models it offers, its window and its tool support are its own. Context windows are the
// defaults /backend-api/codex/models returns, not marketing numbers. Only models the backend accepts
// for ChatGPT accounts are listed: GPT-5.3 Codex Spark answers model_not_found there.
const OPENAI_CODEX_PROVIDER_ID = "openai-codex";
const OPENAI_CODEX_NPM = "@codeworksh/ai-sdk-openai-codex";
const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const OPENAI_CODEX_CONTEXT = 272_000;
const OPENAI_CODEX_MODELS: ReadonlyArray<{ readonly id: string; readonly contextWindow?: number }> = [
	{ id: "gpt-5.6-luna" },
	{ id: "gpt-5.6-sol" },
	{ id: "gpt-5.6-terra" },
	{ id: "gpt-6-astra" },
	{ id: "gpt-6-luna" },
	{ id: "gpt-6-sol" },
	{ id: "gpt-6.1-sol", contextWindow: 500_000 },
	{ id: "gpt-6.1-terra", contextWindow: 500_000 },
	{ id: "gpt-6.2-astra" },
	{ id: "gpt-6.2-sol", contextWindow: 500_000 },
	{ id: "gpt-6.3-astra" },
];
// These Responses models take tools added mid-conversation as `additional_tools` items, on Codex
// and through Copilot. GPT-5.5 and older put tools loaded that way in a namespace and reject
// replayed calls without it, so history from another model fails there with 400; their tools
// stay top-level.
const OPENAI_ADDITIONAL_TOOLS_MODEL_IDS = new Set([
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]);
// These Responses models accept developer messages after the conversation has started.
const OPENAI_MID_CONVO_SYSTEM_MESSAGE_MODEL_IDS = new Set([
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.4-pro",
	"gpt-5.5",
	...OPENAI_ADDITIONAL_TOOLS_MODEL_IDS,
]);
// Copilot-served Responses models outside OpenAI's list that follow a developer message sent
// mid-conversation. Following it is checked live; keeping the prompt cache with it is not.
const GITHUB_COPILOT_MID_CONVO_SYSTEM_MESSAGE_MODEL_IDS = new Set(["gpt-5.3-codex", "mai-code-2", "mai-code-2-flash"]);
// Checked live: the Codex backend accepts reasoning.effort "none" for these.
const OPENAI_CODEX_NONE_REASONING_MODEL_IDS = new Set(["gpt-5.6-luna", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-terra"]);

/** The Codex models, from the generated `openai` entries; one models.dev does not list is skipped. */
function openAICodexBuiltInModels(openai: Record<string, Model.Info>): Record<string, Model.Info> {
	const models: Record<string, Model.Info> = {};
	for (const seed of OPENAI_CODEX_MODELS) {
		const base = openai[seed.id];
		if (!base) continue;
		const { capabilities: _capabilities, ...chatBase } = base;
		const info: Model.Info = {
			...chatBase,
			provider: {
				id: OPENAI_CODEX_PROVIDER_ID,
				name: "OpenAI Codex (ChatGPT)",
				source: "custom",
				env: ["OPENAI_CODEX_API_KEY"],
			},
			baseUrl: OPENAI_CODEX_BASE_URL,
			reasoning: true,
			thinkingLevelMap: {
				...base.thinkingLevelMap,
				// Codex models reason unless verified to accept "none".
				off: OPENAI_CODEX_NONE_REASONING_MODEL_IDS.has(seed.id) ? "none" : null,
				// The backend takes "low" where the API would reject "minimal".
				...(supportsOpenAiXhigh(base) ? { minimal: "low" } : {}),
			},
			contextWindow: seed.contextWindow ?? OPENAI_CODEX_CONTEXT,
			maxTokens: OPENAI_MAX_TOKENS,
			npm: OPENAI_CODEX_NPM,
			api: {
				id: seed.id,
				url: OPENAI_CODEX_BASE_URL,
				method: Model.APIMethodEnum.responses,
			},
			providerOptionsKey: OPENAI_CODEX_PROVIDER_ID,
			compat: {
				supportsOpenAIGrammarTools: true,
				...(OPENAI_MID_CONVO_SYSTEM_MESSAGE_MODEL_IDS.has(seed.id) ? { supportsMidConvoSystemMessages: true } : {}),
				...(OPENAI_ADDITIONAL_TOOLS_MODEL_IDS.has(seed.id)
					? { supportsToolSearch: true, supportsAdditionalTools: true }
					: {}),
				...(OPENAI_GPT6_MODELS.has(seed.id) ? { supportsMidConvoEffort: true } : {}),
			},
			protocol: Model.KnownProviderEnum.openaiCodex,
		};
		models[seed.id] = info;
	}
	return models;
}

//
// GitHub Copilot models.
// Sourced from models.dev, then rewritten onto the bundled provider: one
// `github-copilot` protocol whose `api.method` selects between Chat
// Completions, Responses, and Anthropic Messages.
const GITHUB_COPILOT_PROVIDER_ID = "github-copilot";
const GITHUB_COPILOT_NPM = "@codeworksh/ai-sdk-github-copilot";
const GITHUB_COPILOT_BASE_URL = "https://api.githubcopilot.com";
const GITHUB_COPILOT_EXTENDED_CONTEXT = 1_000_000;

// GitHub's "Models with extended capabilities" table lists these Copilot
// models as supporting the extended 1 million token context window.
const GITHUB_COPILOT_EXTENDED_CONTEXT_MODELS = new Set([
	"claude-opus-4.8",
	"claude-opus-5.5",
	"claude-opus-5.6",
	"claude-sonnet-5",
	"claude-sonnet-5.6",
	"gpt-5.3-codex",
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
]);

// Checked manually against the authenticated GitHub Copilot /models endpoint.
// Narrow corrections over models.dev metadata, not a catalog snapshot.
const GITHUB_COPILOT_THINKING_LEVEL_OVERRIDES: Record<string, ThinkingLevelMap> = {
	"claude-opus-4.8": { minimal: "low" },
};

/**
 * The offline routing approximation. The live `/models` response's
 * `supported_endpoints` is authoritative at runtime.
 *
 * - `claude-(haiku|sonnet|opus|fable)-[45]` → Anthropic Messages
 * - `gpt-*`, `grok-*`, `oswe*`, `mai-*` → OpenAI Responses
 * - everything else → OpenAI Chat Completions
 */
export function githubCopilotApiMethod(modelId: string): Model.APIMethodEnum {
	if (/^claude-(haiku|sonnet|opus|fable)-[45]([.-]|$)/.test(modelId)) {
		return Model.APIMethodEnum.messages;
	}
	const gpt = /^gpt-(\d+)/.exec(modelId);
	if (
		(gpt !== null && Number(gpt[1]) >= 5) ||
		modelId.startsWith("grok-") ||
		modelId.startsWith("oswe") ||
		modelId.startsWith("mai-")
	) {
		return Model.APIMethodEnum.responses;
	}
	return Model.APIMethodEnum.chat;
}

/**
 * Derive the level map from models.dev's listed efforts: a level maps to
 * itself only when the endpoint actually advertises it. On Responses and Chat,
 * `off` maps to `"none"` only when listed; on Messages, Anthropic's own toggle
 * decides `off`.
 */
function githubCopilotThinkingLevels(model: ModelsDevModel, method: Model.APIMethodEnum): ThinkingLevelMap | undefined {
	const listed = modelsDevEfforts(model);
	const efforts = listed ? new Set(listed) : undefined;
	const map: ThinkingLevelMap = {};
	if (method === Model.APIMethodEnum.responses || method === Model.APIMethodEnum.chat) {
		map.off = efforts?.has("none") ? "none" : null;
	}
	if (!efforts) return Object.keys(map).length > 0 ? map : undefined;

	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		map[level] = efforts.has(level) ? level : null;
	}
	return map;
}

export function githubCopilotBuiltInModels(provider: ModelsDevProvider | undefined): Record<string, Model.Info> {
	const models: Record<string, Model.Info> = {};
	if (!provider) return models;
	for (const [id, source] of Object.entries(provider.models)) {
		if (source.type !== "chat" || source.capabilities?.tools?.supported !== true) continue;
		if (source.status === "deprecated") continue;
		if (MODELS_DEV_UNSUPPORTED_MODEL_IDS.has(`${GITHUB_COPILOT_PROVIDER_ID}/${id}`)) continue;

		const base = applyModification(GITHUB_COPILOT_PROVIDER_ID, provider, source);
		if (!base) continue;

		const method = githubCopilotApiMethod(id);
		const info: Model.Info = {
			...base,
			provider: {
				id: GITHUB_COPILOT_PROVIDER_ID,
				name: "GitHub Copilot",
				source: "custom",
				env: ["COPILOT_GITHUB_TOKEN"],
			},
			baseUrl: GITHUB_COPILOT_BASE_URL,
			headers: { ...GITHUB_COPILOT_STATIC_HEADERS },
			npm: GITHUB_COPILOT_NPM,
			api: { id, url: GITHUB_COPILOT_BASE_URL, method },
			providerOptionsKey: GITHUB_COPILOT_PROVIDER_ID,
			protocol: Model.KnownProviderEnum.githubCopilot,
			// Copilot's /responses runs a function tool without `strict` as strict, and the model fills omitted
			// optional arguments with ""; with this set, every tool there carries an explicit flag (checked live).
			// Its /v1/messages accepts strict tools on Claude and passes Claude's limit errors through.
			compat: { ...base.compat, supportsStrictMode: true },
		};

		if (GITHUB_COPILOT_EXTENDED_CONTEXT_MODELS.has(id)) info.contextWindow = GITHUB_COPILOT_EXTENDED_CONTEXT;
		if (method === Model.APIMethodEnum.messages && Model.isAnthropicAdaptiveThinkingModel(id)) {
			mergeCompat(info, { forceAdaptiveThinking: true });
		}
		// Copilot's Responses endpoint passes OpenAI custom grammar tools through
		// for GPT-5+ (verified by pi).
		const gpt = /^gpt-(\d+)/.exec(id);
		if (method === Model.APIMethodEnum.responses && gpt !== null && Number(gpt[1]) >= 5) {
			mergeCompat(info, { supportsOpenAIGrammarTools: true });
		}
		if (
			method === Model.APIMethodEnum.responses &&
			(OPENAI_MID_CONVO_SYSTEM_MESSAGE_MODEL_IDS.has(id) ||
				GITHUB_COPILOT_MID_CONVO_SYSTEM_MESSAGE_MODEL_IDS.has(id))
		) {
			mergeCompat(info, { supportsMidConvoSystemMessages: true });
		}
		// Copilot forwards mid-conversation system messages and their `tool_addition`/`tool_removal`
		// blocks with their betas (checked live on Haiku and Sonnet 5.5).
		if (method === Model.APIMethodEnum.messages && ANTHROPIC_MID_CONVO_SYSTEM_MESSAGES.test(id)) {
			mergeCompat(info, { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true });
		}
		// Copilot forwards effort-only system messages and `thinking.block_binding` with their betas.
		if (method === Model.APIMethodEnum.messages && ANTHROPIC_MID_CONVO_EFFORT.test(id)) {
			mergeCompat(info, { supportsMidConvoEffort: true, supportsTemperature: false });
		}
		// Copilot applies `configuration_update` items and keeps the cache across effort changes.
		if (method === Model.APIMethodEnum.responses && OPENAI_GPT6_MODELS.has(id)) {
			mergeCompat(info, { supportsMidConvoEffort: true });
		}
		if (method === Model.APIMethodEnum.responses && OPENAI_ADDITIONAL_TOOLS_MODEL_IDS.has(id)) {
			mergeCompat(info, { supportsAdditionalTools: true });
		}
		if (id.includes("fable-5")) mergeThinkingLevelMap(info, { xhigh: "xhigh", max: "max" });

		const levels = githubCopilotThinkingLevels(source, method);
		if (levels) mergeThinkingLevelMap(info, levels);
		if (method === Model.APIMethodEnum.chat && modelsDevEfforts(source)) {
			mergeCompat(info, { supportsReasoningEffort: true });
		}
		if (id.startsWith("gpt-5")) mergeThinkingLevelMap(info, { minimal: "low" });
		const override = GITHUB_COPILOT_THINKING_LEVEL_OVERRIDES[id];
		if (override) mergeThinkingLevelMap(info, override);

		models[id] = info;
	}
	return models;
}

/** OpenRouter's listings as catalog entries, or undefined when missing or unreadable. */
function openRouterModels(
	sources: Pick<Sources, "openRouter" | "openRouterImages" | "openRouterDecisions">,
): Record<string, Model.Info> | undefined {
	if (
		sources.openRouter === undefined &&
		sources.openRouterImages === undefined &&
		sources.openRouterDecisions === undefined
	) {
		return undefined;
	}
	try {
		const models = OpenRouter.catalog(sources.openRouter, {
			image: sources.openRouterImages,
			decision: sources.openRouterDecisions,
		});
		return Object.keys(models).length > 0 ? models : undefined;
	} catch {
		return undefined;
	}
}

function filterCatalogByCapabilities(
	catalog: BuiltInModels,
	capabilities: ReadonlyArray<Model.Capability> | undefined,
): BuiltInModels {
	if (!capabilities || capabilities.length === 0) return catalog;
	const allowed = new Set(capabilities);
	const out: BuiltInModels = {};
	for (const [providerId, models] of Object.entries(catalog)) {
		const kept: Record<string, Model.Info> = {};
		for (const [id, model] of Object.entries(models ?? {})) {
			if (Model.supportedCapabilities(model).some((cap) => allowed.has(cap))) {
				kept[id] = model;
			}
		}
		if (Object.keys(kept).length > 0) out[providerId] = kept;
	}
	return out;
}

/** Object keys in order at every level, so identical content serializes to identical bytes. */
function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, entry]) => [key, sortKeys(entry)]),
	);
}

/**
 * The catalog from fetched sources, keys sorted so identical content serializes to identical
 * bytes. OpenRouter's own listing replaces models.dev's copy of it.
 */
export function buildCatalog(sources: Sources): BuiltInModels {
	const modelsDev = loadBuiltInFromModelsDev(sources.modelsDev);
	const openrouter = openRouterModels(sources);
	const copilotProvider = sources.modelsDev[GITHUB_COPILOT_PROVIDER_ID];
	const catalog: BuiltInModels = {
		...modelsDev,
		...(openrouter ? { [OpenRouter.PROVIDER_ID]: openrouter } : {}),
		[OPENAI_CODEX_PROVIDER_ID]: openAICodexBuiltInModels(modelsDev.openai ?? {}),
		...(copilotProvider ? { [GITHUB_COPILOT_PROVIDER_ID]: githubCopilotBuiltInModels(copilotProvider) } : {}),
	};
	applyClaudeThinkingOff(catalog, sources.modelsDev);
	applyOpenAiPromptCacheOptions(catalog, sources.modelsDev);
	const filtered = filterCatalogByCapabilities(catalog, sources.capabilities);
	return sortKeys(
		Object.fromEntries(Object.entries(filtered).filter(([, models]) => Object.keys(models ?? {}).length > 0)),
	) as BuiltInModels;
}

export interface GenerateOptions {
	/** Output file; defaults to `CODEWORK_MODELS_FILE` or `./models.gen.json`. */
	readonly path?: string | undefined;
	/** Keep only {@link BASELINE_PROVIDERS}, for the catalog bundled with aikit. */
	readonly baseline?: boolean | undefined;
	/** Optional subset of capabilities to emit (defaults to all: chat, decision, image). */
	readonly capabilities?: ReadonlyArray<Model.Capability> | undefined;
}

export async function generateModels(args: GenerateOptions = {}): Promise<string> {
	const path = resolve(args.path ?? ModelCatalog.path());
	const [modelsDev, openRouter] = await Promise.all([pullModelsDevData(), pullOpenRouterData()]);
	const catalog = buildCatalog({
		modelsDev,
		openRouter: openRouter.chat,
		openRouterImages: openRouter.image,
		openRouterDecisions: openRouter.decision,
		...(args.capabilities !== undefined ? { capabilities: args.capabilities } : {}),
	});
	await Filesystem.writeJsonAtomic(path, args.baseline ? pick(catalog, BASELINE_PROVIDERS) : catalog);
	return path;
}

//
// CLI entry
export const ModelgenCommand: CommandModule<
	object,
	{ path?: string | undefined; baseline?: boolean | undefined; capabilities?: string[] | undefined }
> = {
	command: "modelgen [path]",
	describe: "generate models.gen.json",
	builder: (yargs) =>
		yargs
			.positional("path", {
				type: "string",
				describe: "output path (defaults to CODEWORK_MODELS_FILE or ./models.gen.json)",
			})
			.option("baseline", {
				type: "boolean",
				describe: `keep only the bundled baseline providers (${BASELINE_PROVIDERS.join(", ")})`,
			})
			.option("capabilities", {
				type: "array",
				string: true,
				choices: Object.values(Model.CapabilityEnum),
				describe: "limit generated models to specific capabilities (default: all)",
			}),
	handler: async (args) => {
		const path = await generateModels({
			path: args.path,
			baseline: args.baseline,
			capabilities: args.capabilities as Model.Capability[] | undefined,
		});
		console.log(`Generated model catalog at ${path}`);
	},
};

export function applyModification(
	providerId: string,
	provider: ModelsDevProvider,
	model: ModelsDevModel,
): Model.Info | undefined {
	const providerInfo: Model.ProviderInfo = {
		id: providerId,
		name: provider.name,
		source: "api",
		env: provider.env,
	};
	const input = Model.normalizeInput(
		model.modalities?.input.map((modality) => (modality.startsWith("image/") ? "image" : modality)),
	);

	if (model.type === "image") {
		const modelApi = recommendedApi(model);
		const npm = modelApi?.sdk?.aisdk;
		if (!modelApi || !npm || !isAISDKPackage(npm)) return;
		const protocol = protocolForPackage(npm);
		const baseUrl = resolveModelBaseUrl(modelApi, protocol);
		const api: Model.APIMetadata = {
			id: model.id,
			method: Model.APIMethodEnum.imageModel,
		};
		if (baseUrl) api.url = baseUrl;
		return {
			id: model.id,
			name: model.name,
			provider: providerInfo,
			baseUrl,
			reasoning: false,
			input,
			cost: modelsDevCost(model.cost),
			contextWindow: model.limit?.context ?? 0,
			maxTokens: 0,
			npm,
			api,
			providerOptionsKey: resolveProviderOptionsKey(protocol),
			capabilities: {
				image: imageCapabilityForProtocol(protocol, model.modalities?.output),
			},
			protocol,
		};
	}

	if (model.type === "decision") {
		const spec = resolveDecisionSpec(providerId, model);
		if (!spec) return;
		const protocol = protocolForPackage(spec.npm);
		const baseUrl = resolveModelBaseUrl(spec.api, protocol);
		const api: Model.APIMetadata = {
			id: model.id,
			method: spec.method,
		};
		if (baseUrl) api.url = baseUrl;
		return {
			id: model.id,
			name: model.name,
			provider: providerInfo,
			baseUrl,
			reasoning: false,
			input,
			cost: modelsDevCost(model.cost),
			contextWindow: model.limit?.context ?? 0,
			maxTokens: 0,
			npm: spec.npm,
			api,
			providerOptionsKey: resolveProviderOptionsKey(protocol),
			capabilities: {
				decision: spec.capability,
			},
			protocol,
		};
	}

	const modelApi = recommendedApi(model);
	const npm = modelApi?.sdk?.aisdk;
	if (!modelApi || !npm || !isAISDKPackage(npm)) return;

	const protocol = protocolForPackage(npm);
	const baseUrl = resolveModelBaseUrl(modelApi, protocol);
	const api: Model.APIMetadata = {
		id: model.id,
		method: resolveModelAPIMethod(npm),
	};
	if (baseUrl) api.url = baseUrl;

	// Chat models that also advertise an OpenAI/Google Decisions endpoint become dual chat+decision entries
	// while keeping their chat `api.method` at top level for backward compat with older clients.
	const decisionsApi = model.api?.decisions;
	const hasDecisionsCapability =
		decisionsApi !== undefined &&
		decisionsApi.sdk?.aisdk !== undefined &&
		isAISDKPackage(decisionsApi.sdk.aisdk) &&
		protocolForPackage(decisionsApi.sdk.aisdk) === protocol;

	const decisionBaseUrl =
		hasDecisionsCapability && decisionsApi !== undefined ? resolveModelBaseUrl(decisionsApi, protocol) : undefined;
	const info: Model.Info = {
		id: model.id,
		name: model.name,
		provider: providerInfo,
		baseUrl,
		reasoning: model.capabilities?.reasoning?.supported === true,
		input,
		cost: modelsDevCost(model.cost),
		contextWindow: model.limit?.context ?? 4096,
		maxTokens: model.limit?.output ?? 4096,
		npm,
		api,
		providerOptionsKey: resolveProviderOptionsKey(protocol),
		...(hasDecisionsCapability
			? {
					capabilities: {
						chat: {},
						decision: {
							api: {
								method: Model.APIMethodEnum.decisionModel,
								...(decisionBaseUrl && decisionBaseUrl !== baseUrl ? { url: decisionBaseUrl } : {}),
							},
							questionTypes: ["choice", "score", "boolean"],
							imageInput: "file",
						},
					},
				}
			: {}),
		protocol,
	};
	applyModelMetadata(info, model);
	return info;
}
