import Type, { type Static } from "typebox";
import { lazy } from "../utils/lazy.ts";
import * as ModelCatalog from "./catalog.ts";

// re-export
export const KnownProviderEnum = ModelCatalog.KnownProviderEnum;
export const KnownProviderEnumSchema = ModelCatalog.KnownProviderEnumSchema;
export type KnownProviderEnum = ModelCatalog.KnownProviderEnum;

export const ModelCatalogLoadError = ModelCatalog.ModelCatalogLoadError;
export type ModelCatalogLoadError = ModelCatalog.ModelCatalogLoadError;

// Common reasoning-effort levels used by adapters that expose model reasoning,
// thinking, or deliberation controls. Protocol-specific layers can map these
// values to native fields like OpenAI `reasoning_effort`, Anthropic `thinking`,
// or Gemini `thinkingConfig`.
export const ThinkingLevelEnum = {
	// Disable explicit reasoning controls when the provider supports turning them off.
	off: "off",
	// Smallest reasoning budget/effort above off; useful for fastest low-cost responses.
	minimal: "minimal",
	// Light reasoning for simple tasks that still benefit from some deliberation.
	low: "low",
	// Balanced default for general tasks.
	medium: "medium",
	// Higher reasoning effort for complex coding, analysis, or planning.
	high: "high",
	// Extra-high reasoning effort for difficult tasks when supported by the model.
	xhigh: "xhigh",
	// Maximum provider-defined effort above xhigh when explicitly supported by the model.
	max: "max",
} as const;

export const ThinkingLevel = Type.Union([
	Type.Literal(ThinkingLevelEnum.off),
	Type.Literal(ThinkingLevelEnum.minimal),
	Type.Literal(ThinkingLevelEnum.low),
	Type.Literal(ThinkingLevelEnum.medium),
	Type.Literal(ThinkingLevelEnum.high),
	Type.Literal(ThinkingLevelEnum.xhigh),
	Type.Literal(ThinkingLevelEnum.max),
]);
export type ThinkingLevel = Static<typeof ThinkingLevel>;

export const ActiveThinkingLevel = Type.Union([
	Type.Literal(ThinkingLevelEnum.minimal),
	Type.Literal(ThinkingLevelEnum.low),
	Type.Literal(ThinkingLevelEnum.medium),
	Type.Literal(ThinkingLevelEnum.high),
	Type.Literal(ThinkingLevelEnum.xhigh),
	Type.Literal(ThinkingLevelEnum.max),
]);
export type ActiveThinkingLevel = Static<typeof ActiveThinkingLevel>;

export const ThinkingBudgets = Type.Partial(Type.Record(ActiveThinkingLevel, Type.Number()));
export type ThinkingBudgets = Static<typeof ThinkingBudgets>;

// Note: order of entries matters!
const ACTIVE_THINKING_LEVELS = [
	ThinkingLevelEnum.minimal,
	ThinkingLevelEnum.low,
	ThinkingLevelEnum.medium,
	ThinkingLevelEnum.high,
	ThinkingLevelEnum.xhigh,
	ThinkingLevelEnum.max,
] as const satisfies readonly ActiveThinkingLevel[];
const MODEL_THINKING_LEVELS = [
	ThinkingLevelEnum.off,
	...ACTIVE_THINKING_LEVELS,
] as const satisfies readonly ThinkingLevel[];

export const ProviderInfo = Type.Object({
	id: Type.String(),
	name: Type.String(),
	source: Type.Enum(["env", "config", "custom", "api", "unknown"]),
	env: Type.Array(Type.String()),
	key: Type.Optional(Type.String()), // runtime api/oauth key
	options: Type.Optional(Type.Record(Type.String(), Type.Any())),
});
export type ProviderInfo = Static<typeof ProviderInfo>;

const InputSchema = Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]));
const CostRatesSchema = Type.Object({
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
	imageInput: Type.Optional(Type.Number()),
	imageOutput: Type.Optional(Type.Number()),
});
const CostTierSchema = Type.Object({
	...CostRatesSchema.properties,
	inputTokensAbove: Type.Number(),
});
const CostSchema = Type.Object({
	...CostRatesSchema.properties,
	tiers: Type.Optional(Type.Array(CostTierSchema)),
	serviceTierMultipliers: Type.Optional(Type.Record(Type.String(), Type.Number())),
});
const SupportedProtocolsSchema = Type.Partial(
	Type.Object({
		anthropic: KnownProviderEnumSchema,
		google: KnownProviderEnumSchema,
		googleVertex: KnownProviderEnumSchema,
		googleVertexAnthropic: KnownProviderEnumSchema,
		githubCopilot: KnownProviderEnumSchema,
		openai: KnownProviderEnumSchema,
		openaiCompatible: KnownProviderEnumSchema,
		openaiCodex: KnownProviderEnumSchema,
		openrouter: KnownProviderEnumSchema,
		xai: KnownProviderEnumSchema,
	}),
);

export const APIMethodEnum = {
	languageModel: "languageModel",
	chat: "chat",
	completion: "completion",
	completionModel: "completionModel",
	messages: "messages",
	responses: "responses",
	decisionModel: "decisionModel",
	evaluationModel: "evaluationModel",
	systemOne: "systemOne",
	imageModel: "imageModel",
	openrouterChatImages: "openrouterChatImages",
} as const;
export const APIMethodEnumSchema = Type.Union([
	Type.Literal(APIMethodEnum.languageModel),
	Type.Literal(APIMethodEnum.chat),
	Type.Literal(APIMethodEnum.completion),
	Type.Literal(APIMethodEnum.completionModel),
	Type.Literal(APIMethodEnum.messages),
	Type.Literal(APIMethodEnum.responses),
	Type.Literal(APIMethodEnum.decisionModel),
	Type.Literal(APIMethodEnum.evaluationModel),
	Type.Literal(APIMethodEnum.systemOne),
	Type.Literal(APIMethodEnum.imageModel),
	Type.Literal(APIMethodEnum.openrouterChatImages),
]);
export type APIMethodEnum = Static<typeof APIMethodEnumSchema>;

export const APIMetadataSchema = Type.Object({
	id: Type.Optional(Type.String()),
	url: Type.Optional(Type.String()),
	method: Type.Optional(APIMethodEnumSchema),
});
export type APIMetadata = Static<typeof APIMetadataSchema>;

export const CapabilityEnum = {
	chat: "chat",
	decision: "decision",
	image: "image",
} as const;
export const CapabilitySchema = Type.Union([
	Type.Literal(CapabilityEnum.chat),
	Type.Literal(CapabilityEnum.decision),
	Type.Literal(CapabilityEnum.image),
]);
export type Capability = Static<typeof CapabilitySchema>;

export const ChatCapabilitySchema = Type.Object({
	api: Type.Optional(APIMetadataSchema),
});
export type ChatCapability = Static<typeof ChatCapabilitySchema>;

export const DecisionQuestionTypeSchema = Type.Union([
	Type.Literal("choice"),
	Type.Literal("score"),
	Type.Literal("box"),
	Type.Literal("boolean"),
]);
export type DecisionQuestionType = Static<typeof DecisionQuestionTypeSchema>;

export const DecisionImageInputSchema = Type.Union([
	Type.Literal("file"),
	Type.Literal("assets"),
	Type.Literal("state-image-urls"),
]);
export type DecisionImageInput = Static<typeof DecisionImageInputSchema>;

export const DecisionCapabilitySchema = Type.Object({
	api: Type.Optional(APIMetadataSchema),
	/** Question types supported by this model/adapter; omitted means ["choice", "score", "boolean"]. */
	questionTypes: Type.Optional(Type.Array(DecisionQuestionTypeSchema)),
	/** How image state is carried on the wire for this endpoint. */
	imageInput: Type.Optional(DecisionImageInputSchema),
	/** System One endpoints that require the `TypeSafe-Danger-Zone-Images: true` opt-in header. */
	sendImageOptInHeader: Type.Optional(Type.Boolean()),
});
export type DecisionCapability = Static<typeof DecisionCapabilitySchema>;

export const ImageSizeFormatSchema = Type.Union([Type.Literal("dimensions"), Type.Literal("resolution")]);
export type ImageSizeFormat = Static<typeof ImageSizeFormatSchema>;

export const ImageCapabilitySchema = Type.Object({
	api: Type.Optional(APIMetadataSchema),
	/** Output modalities returned by this image route (e.g. ["image"] or ["image", "text"]). */
	output: Type.Optional(Type.Array(Type.Union([Type.Literal("image"), Type.Literal("text")]))),
	/** Explicit per-model/adapter option support flags populated by modelgen so callers fail fast pre-flight. */
	supportsAspectRatio: Type.Optional(Type.Boolean()),
	supportsSize: Type.Optional(Type.Boolean()),
	sizeFormat: Type.Optional(ImageSizeFormatSchema),
	supportsCount: Type.Optional(Type.Boolean()),
	supportsSeed: Type.Optional(Type.Boolean()),
});
export type ImageCapability = Static<typeof ImageCapabilitySchema>;

export const CapabilitiesSchema = Type.Object({
	chat: Type.Optional(ChatCapabilitySchema),
	decision: Type.Optional(DecisionCapabilitySchema),
	image: Type.Optional(ImageCapabilitySchema),
});
export type Capabilities = Static<typeof CapabilitiesSchema>;

export const ThinkingLevelMapSchema = Type.Partial(
	Type.Record(
		ThinkingLevel, // Safe key validation
		Type.Union([Type.String(), Type.Null()]), // Allowed values
	),
);
export type ThinkingLevelMap = Static<typeof ThinkingLevelMapSchema>;

/**
 * The level map for a model that lists the reasoning efforts it accepts (models.dev
 * `reasoning_options`, OpenRouter `supported_efforts`): a level maps to itself only when listed,
 * and off maps to `none` only when `none` is listed (pi). Undefined when nothing usable is listed.
 */
export function effortThinkingLevels(efforts: ReadonlyArray<string | null>): ThinkingLevelMap | undefined {
	const supported = new Set(efforts);
	if (!ACTIVE_THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) return undefined;
	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of ACTIVE_THINKING_LEVELS) map[level] = supported.has(level) ? level : null;
	return map;
}

export const CompatibilitySchema = Type.Object({
	/** The Google protocol accepts thinking levels rather than a token budget. */
	supportsThinkingLevel: Type.Optional(Type.Boolean()),
	/** The Google protocol accepts tool result images inside `functionResponse.parts`. */
	supportsMultimodalToolResults: Type.Optional(Type.Boolean()),
	/** The Google protocol requires `thoughtSignature` on replayed `functionCall` parts (Gemini 3+). */
	requiresThoughtSignatures: Type.Optional(Type.Boolean()),
	supportsToolSearch: Type.Optional(Type.Boolean()),
	/**
	 * Tool changes go in place: Responses `additional_tools` items, Anthropic tool references.
	 * Requires `supportsMidConvoSystemMessages`.
	 */
	supportsAdditionalTools: Type.Optional(Type.Boolean()),
	/**
	 * Tools added mid-conversation go in place via Kimi-style tool-bearing system messages on
	 * Chat Completions (`@ai-sdk/openai-compatible`). Requires `supportsMidConvoSystemMessages`.
	 */
	supportsMidConvoToolAdditions: Type.Optional(Type.Boolean()),
	/** The model accepts developer messages after the conversation has started. */
	supportsMidConvoSystemMessages: Type.Optional(Type.Boolean()),
	supportsStrictMode: Type.Optional(Type.Boolean()),
	supportsOpenAIGrammarTools: Type.Optional(Type.Boolean()),
	/** The model takes a thinking-token budget as a top-level request field. */
	supportsThinkingTokenBudget: Type.Optional(Type.Boolean()),
	/** A Copilot Chat Completions model that takes `reasoning_effort`. */
	supportsReasoningEffort: Type.Optional(Type.Boolean()),
	/** Claude model that sizes its own thinking, driven by `effort` instead of a token budget. */
	forceAdaptiveThinking: Type.Optional(Type.Boolean()),
	/**
	 * A thinking level change keeps the prompt cache: the top-level effort stays fixed and the level
	 * travels in the conversation, as Anthropic effort-only system messages or Responses
	 * `configuration_update` items.
	 */
	supportsMidConvoEffort: Type.Optional(Type.Boolean()),
	/** False for a model that rejects a `temperature` field; the request then leaves it out. */
	supportsTemperature: Type.Optional(Type.Boolean()),
	/** Name of that field, when it is not the conventional `thinking_token_budget`. */
	thinkingTokenBudgetField: Type.Optional(Type.String()),
	/** OpenAI model takes `prompt_cache_options` (`{ ttl }`) instead of `prompt_cache_retention`. */
	supportsPromptCacheOptions: Type.Optional(Type.Boolean()),
	/** False when a Responses model rejects `max_output_tokens`; the request then leaves it out. */
	supportsMaxOutputTokens: Type.Optional(Type.Boolean()),
});
export type Compatibility = Static<typeof CompatibilitySchema>;

/**
 * Claude models that decide their own thinking depth.
 *
 * These take an `effort` level and let the model size each turn's reasoning; the
 * older models take a fixed `budget_tokens` instead. Sending a budget to an
 * adaptive model pins it to one depth for every turn, which is the thing adaptive
 * thinking exists to avoid.
 */
export function isAnthropicAdaptiveThinkingModel(modelId: string): boolean {
	return [
		"opus-4-6",
		"opus-4.6",
		"opus-4-7",
		"opus-4.7",
		"opus-4-8",
		"opus-4.8",
		"opus-5",
		"opus.5",
		"sonnet-4-6",
		"sonnet-4.6",
		"sonnet-5",
		"sonnet.5",
		"fable-5",
		"mythos-5",
		"haiku-5",
		"haiku.5",
	].some((needle) => modelId.includes(needle));
}

/**
 * Fallback for custom uncataloged OpenAI models lacking `compat.supportsPromptCacheOptions`.
 * GPT-5.6 and later take `prompt_cache_options` (and GPT-6+ reject `prompt_cache_retention`).
 */
export function usesOpenAIPromptCacheOptionsById(modelId: string): boolean {
	const match = /(?:^|\/)gpt-(\d+)(?:[.-](\d{1,2})(?=[.-]|$))?(?:[.-]|$)/i.exec(modelId);
	if (match === null) return false;
	const major = Number(match[1]);
	const minor = match[2] === undefined ? 0 : Number(match[2]);
	return major > 5 || (major === 5 && minor >= 6);
}

/** The major version in a Gemini model ID, such as 4 for `google/gemini-4-hydrogen`; undefined without one. */
export function geminiMajorVersion(modelId: string): number | undefined {
	const match = modelId.toLowerCase().match(/gemini(?:-live)?-(\d+)/);
	return match ? Number.parseInt(match[1]!, 10) : undefined;
}

/** Whether a model ID names Gemini 3 or later by its version, used only when catalog compat flags are absent. */
export function isGemini3OrLaterById(modelId: string): boolean {
	return (geminiMajorVersion(modelId) ?? 0) >= 3;
}

/** Whether a model ID names a Google model that takes `thinkingLevel` rather than `thinkingBudget`. */
export function usesGoogleThinkingLevelById(modelId: string): boolean {
	const id = modelId.toLowerCase();
	return /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) || (geminiMajorVersion(id) ?? 0) >= 4 || /gemma-?4/.test(id);
}

export const Schema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	provider: ProviderInfo,
	baseUrl: Type.String(),
	reasoning: Type.Boolean(),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	/** Default budgets; request-level thinkingBudgets take precedence. */
	thinkingBudgets: Type.Optional(ThinkingBudgets),
	input: InputSchema,
	cost: CostSchema,
	contextWindow: Type.Number(),
	maxTokens: Type.Number(),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	npm: Type.Optional(Type.String()),
	api: Type.Optional(APIMetadataSchema),
	providerOptionsKey: Type.Optional(Type.String()),
	options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	providerOptions: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	compat: Type.Optional(CompatibilitySchema),
	/** Model capabilities; omitted defaults to `{ chat: {} }` for backward compatibility. */
	capabilities: Type.Optional(CapabilitiesSchema),
	protocol: KnownProviderEnumSchema, // provider as the underlying protocol
	supportedProtocols: Type.Optional(SupportedProtocolsSchema), // provider as the underlying supported protocols
});

const DEFAULT_CAPABILITIES: Capabilities = { chat: {} };

/** Capabilities declared on a model; entries omitting `capabilities` default to chat-only. */
export function capabilitiesOf(model: Pick<Info, "capabilities">): Capabilities {
	return model.capabilities ?? DEFAULT_CAPABILITIES;
}

export function hasCapability(model: Pick<Info, "capabilities">, capability: Capability): boolean {
	return capabilitiesOf(model)[capability] !== undefined;
}

export function supportedCapabilities(model: Pick<Info, "capabilities">): Capability[] {
	const caps = capabilitiesOf(model);
	const result: Capability[] = [];
	if (caps.chat !== undefined) result.push(CapabilityEnum.chat);
	if (caps.decision !== undefined) result.push(CapabilityEnum.decision);
	if (caps.image !== undefined) result.push(CapabilityEnum.image);
	return result;
}

/** Resolved API metadata for a specific capability, layering `capabilities[cap].api` over top-level `model.api`. */
export function capabilityApi(
	model: Pick<Info, "api" | "capabilities">,
	capability: Capability,
): APIMetadata | undefined {
	const capApi = capabilitiesOf(model)[capability]?.api;
	if (!model.api && !capApi) return undefined;
	return { ...model.api, ...capApi };
}

export function isChatModel(model: Pick<Info, "capabilities">): boolean {
	return hasCapability(model, CapabilityEnum.chat);
}

export function isDecisionModel(model: Pick<Info, "capabilities">): boolean {
	return hasCapability(model, CapabilityEnum.decision);
}

export function isImageModel(model: Pick<Info, "capabilities">): boolean {
	return hasCapability(model, CapabilityEnum.image);
}

export const ExtrasSchema = Type.Object({});

export const Info = Type.Evaluate(Type.Intersect([Schema, ExtrasSchema]));
export type Info = Static<typeof Info>;
export type TModel<TProtocol extends KnownProviderEnum> = Omit<Info, "protocol"> & { protocol: TProtocol };

export function calculateCost(
	model: Info,
	usage: {
		input: number;
		output: number;
		imageInput?: number;
		imageOutput?: number;
		cacheRead: number;
		cacheWrite: number;
		cacheWrite1h?: number;
		cost: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			total: number;
		};
	},
	options?: { readonly reportedCostUsd?: number },
): void {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates: Static<typeof CostRatesSchema> = model.cost;
	let matchedThreshold = -1;
	for (const tier of model.cost.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}

	// Anthropic charges 2x base input for 1h cache writes; `cost.cacheWrite` is the 5m rate.
	const longWrite = usage.cacheWrite1h ?? 0;
	const shortWrite = usage.cacheWrite - longWrite;

	const imageInputRate = rates.imageInput ?? model.cost.imageInput;
	const imageOutputRate = rates.imageOutput ?? model.cost.imageOutput;

	if (usage.imageInput !== undefined && usage.imageInput > 0 && imageInputRate !== undefined) {
		const textInput = Math.max(0, usage.input - usage.imageInput);
		usage.cost.input = (textInput / 1_000_000) * rates.input + (usage.imageInput / 1_000_000) * imageInputRate;
	} else {
		usage.cost.input = (usage.input / 1_000_000) * rates.input;
	}

	if (usage.imageOutput !== undefined && usage.imageOutput > 0 && imageOutputRate !== undefined) {
		const textOutput = Math.max(0, usage.output - usage.imageOutput);
		usage.cost.output = (textOutput / 1_000_000) * rates.output + (usage.imageOutput / 1_000_000) * imageOutputRate;
	} else if (imageOutputRate !== undefined && rates.output === 0 && usage.output > 0) {
		usage.cost.output = (usage.output / 1_000_000) * imageOutputRate;
	} else {
		usage.cost.output = (usage.output / 1_000_000) * rates.output;
	}

	usage.cost.cacheRead = (usage.cacheRead / 1_000_000) * rates.cacheRead;
	usage.cost.cacheWrite = (rates.cacheWrite * shortWrite + rates.input * 2 * longWrite) / 1_000_000;
	usage.cost.total =
		options?.reportedCostUsd !== undefined && Number.isFinite(options.reportedCostUsd)
			? options.reportedCostUsd
			: usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

export type BuiltInModels = Partial<Record<string, Record<string, Info>>>;

export function normalizeInput(input?: string[]): Array<"text" | "image"> {
	const normalized = new Set<"text" | "image">();
	for (const modality of input ?? ["text"]) {
		if (modality === "text" || modality === "image") {
			normalized.add(modality);
		}
	}
	return [...normalized];
}

/** Where the catalog is read from: `CODEWORK_MODELS_FILE`, the configured path, or `./models.gen.json`. */
export const catalogPath = ModelCatalog.path;

/** Read the catalog from `path` from now on, dropping whatever was already loaded. */
export function configureCatalog(path: string): void {
	ModelCatalog.configure(path);
	registry.reset();
}

/** Drop the loaded catalog, so the next lookup re-reads the file -- after it was regenerated. */
export function reloadCatalog(): void {
	ModelCatalog.data.reset();
	registry.reset();
}

export async function getBuiltInModels(): Promise<BuiltInModels> {
	return (await ModelCatalog.get()) as BuiltInModels;
}

export const registry = lazy(async () => {
	const registry: Map<string, Map<string, Info>> = new Map();
	const models = await getBuiltInModels();
	for (const [provider, value] of Object.entries(models) as Array<[string, Record<string, Info>]>) {
		const providerModels = new Map<string, Info>();
		for (const [id, model] of Object.entries(value)) {
			providerModels.set(id, model);
		}
		registry.set(provider, providerModels);
	}
	return registry;
});

/**
 * The request-body field a model takes its thinking-token budget in, if any.
 *
 * OpenAI-compatible endpoints have no standard place for this, so each one names
 * its own field; a bare `supportsThinkingTokenBudget` means the conventional name.
 */
export function thinkingTokenBudgetField(model: Info): string | undefined {
	if (model.compat?.thinkingTokenBudgetField) return model.compat.thinkingTokenBudgetField;
	return model.compat?.supportsThinkingTokenBudget ? "thinking_token_budget" : undefined;
}

/**
 * The key a provider's own option bag is filed under.
 *
 * Providers that speak another provider's protocol still carry their own option
 * namespace, so this is not always the protocol.
 */
export function optionsKey(model: Info): string {
	return model.providerOptionsKey ?? model.protocol;
}

/**
 * The key the AI SDK package reads this model's options under, on the request and on
 * replayed parts. Vertex's packages ignore the protocol name: Gemini reads `googleVertex`
 * and Claude reads `anthropic`.
 */
export function sdkOptionsKey(model: Info): string {
	if (model.protocol === KnownProviderEnum.googleVertex) return "googleVertex";
	if (model.protocol === KnownProviderEnum.googleVertexAnthropic) return "anthropic";
	return optionsKey(model);
}

export function supportsProtocol(model: Info, protocol: KnownProviderEnum): boolean {
	if (model.protocol === protocol) return true;
	return Object.values(model.supportedProtocols ?? {}).includes(protocol);
}

export type ProviderToProtocol<TProvider extends string> = TProvider extends KnownProviderEnum
	? TProvider
	: KnownProviderEnum;

export async function getModel<
	TProvider extends string,
	TProtocol extends KnownProviderEnum = ProviderToProtocol<TProvider>,
>(
	provider: TProvider,
	model: string,
	overrides?: Partial<Info> & { protocol?: TProtocol },
): Promise<TModel<TProtocol> | undefined> {
	const data = await registry();
	const providerModels = data.get(provider);
	const result = providerModels?.get(model);
	if (result && overrides) {
		if (overrides.protocol && !supportsProtocol(result, overrides.protocol)) {
			return undefined;
		}
		return {
			...result,
			...overrides,
		} as TModel<TProtocol>;
	}
	return result as TModel<TProtocol> | undefined;
}

export async function getProviders(): Promise<string[]> {
	const data = await registry();
	return Array.from(data.keys());
}

export async function getModels<TProvider extends string>(
	provider: TProvider,
	options?: { readonly capability?: Capability },
): Promise<Info[]> {
	const data = await registry();
	const models = data.get(provider);
	if (!models) return [];
	const all = Array.from(models.values());
	return options?.capability ? all.filter((model) => hasCapability(model, options.capability!)) : all;
}

/**
 * Check if two models are equal by comparing both their id and provider id.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual(a: Info | null | undefined, b: Info | null | undefined): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider.id === b.provider.id;
}

export function getSupportedThinkingLevels<TProtocol extends KnownProviderEnum>(
	model: TModel<TProtocol>,
): ThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	return MODEL_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function clampThinkingLevel<TProtocol extends KnownProviderEnum>(
	model: TModel<TProtocol>,
	level: ThinkingLevel,
): ThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	const requestedIndex = MODEL_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return availableLevels[0] ?? "off";

	// walk up the ladder from the point and pick first supported
	// biased to avail more thinking, then less not round to nearest.
	for (let i = requestedIndex; i < MODEL_THINKING_LEVELS.length; i++) {
		const candidate = MODEL_THINKING_LEVELS[i]!;
		if (availableLevels.includes(candidate)) return candidate;
	}
	// otherwise walk down from the point
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = MODEL_THINKING_LEVELS[i]!;
		if (availableLevels.includes(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}
