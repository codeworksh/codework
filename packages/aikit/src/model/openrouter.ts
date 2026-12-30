/*
 * @file OpenRouter's own model listing, read two ways.
 *
 * The generator builds the `openrouter` catalog from the public `GET /models` (pi): it carries
 * the reasoning efforts each model accepts, which models.dev only covers for some. At runtime
 * `GET /models/user` narrows that catalog to what one key may use, with that key's limits and
 * prices. Both go through the same field readers.
 */
import * as Model from "./model.ts";

export const PROVIDER_ID = "openrouter";
export const BASE_URL = "https://openrouter.ai/api/v1";
const NPM = "@openrouter/ai-sdk-provider";
const USER_MODELS_TIMEOUT_MS = 15_000;

/** OpenRouter's per-token prices, as decimal strings. */
interface Pricing {
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
	image_input?: string;
	image_output?: string;
	image_token?: string;
	/** Conditional prices: `min_prompt_tokens` selects prompt-length pricing, `utc_*` time-of-day pricing. */
	overrides?: Array<{
		min_prompt_tokens?: number;
		utc_start?: number;
		utc_end?: number;
		utc_days?: string[];
		prompt?: string;
		completion?: string;
		input_cache_read?: string;
		input_cache_write?: string;
	}>;
}

/** The fields read from an entry of `GET /models` and `GET /models/user`. */
export interface Entry {
	id: string;
	name?: string;
	context_length?: number | null;
	top_provider?: { context_length?: number | null; max_completion_tokens?: number | null };
	pricing?: Pricing;
	supported_parameters?: string[];
	endpoints?: string[];
	architecture?: {
		input_modalities?: string[];
		output_modalities?: string[];
	};
	reasoning?: {
		mandatory?: boolean;
		supported_efforts?: string[];
	} | null;
}

export interface MultiModalityListing {
	readonly chat?: unknown;
	readonly image?: unknown;
	readonly decision?: unknown;
}

/**
 * $/token to $/1M tokens. Missing, invalid and negative prices use the fallback: OpenRouter
 * reports -1 for router models such as `openrouter/auto`, whose price depends on the model it picks.
 */
function perMillion(value: string | undefined, fallback: number): number {
	const perToken = Number.parseFloat(value ?? "");
	return perToken >= 0 ? Number((perToken * 1_000_000).toFixed(6)) : fallback;
}

/**
 * Prompt-length overrides become request-wide tiers; a rate a tier does not list keeps the base
 * price. Time-of-day overrides are skipped: the cost model cannot express them.
 */
function cost(pricing: Pricing | undefined): Model.Info["cost"] {
	const imageInput =
		pricing?.image_input !== undefined
			? perMillion(pricing.image_input, 0)
			: pricing?.image_token !== undefined && pricing.image_output === undefined
				? perMillion(pricing.image_token, 0)
				: undefined;
	const imageOutput = pricing?.image_output !== undefined ? perMillion(pricing.image_output, 0) : undefined;
	const base = {
		input: perMillion(pricing?.prompt, 0),
		output: perMillion(pricing?.completion, 0),
		cacheRead: perMillion(pricing?.input_cache_read, 0),
		cacheWrite: perMillion(pricing?.input_cache_write, 0),
		...(imageInput !== undefined && imageInput > 0 ? { imageInput } : {}),
		...(imageOutput !== undefined && imageOutput > 0 ? { imageOutput } : {}),
	};
	const tiers = (pricing?.overrides ?? []).flatMap((override) => {
		if (
			override.min_prompt_tokens === undefined ||
			override.utc_start !== undefined ||
			override.utc_end !== undefined ||
			override.utc_days !== undefined
		) {
			return [];
		}
		return [
			{
				inputTokensAbove: override.min_prompt_tokens,
				input: perMillion(override.prompt, base.input),
				output: perMillion(override.completion, base.output),
				cacheRead: perMillion(override.input_cache_read, base.cacheRead),
				cacheWrite: perMillion(override.input_cache_write, base.cacheWrite),
			},
		];
	});
	return tiers.length > 0 ? { ...base, tiers } : base;
}

/**
 * `supported_efforts` uses models.dev's effort vocabulary. Off maps to `none` unless reasoning is
 * mandatory (or `none` disables tool calling, as on Mercury 2); a model without listed efforts
 * that cannot disable reasoning only refuses off.
 */
function thinkingLevels(id: string, reasoning: Entry["reasoning"]): Model.ThinkingLevelMap | undefined {
	const cannotDisable = reasoning?.mandatory === true || id.startsWith("inception/mercury-2");
	if (!reasoning) return cannotDisable ? { off: null } : undefined;
	const map = Model.effortThinkingLevels(reasoning.supported_efforts ?? []);
	if (!map) return cannotDisable ? { off: null } : undefined;
	return { ...map, off: cannotDisable ? null : "none" };
}

/**
 * The catalog entry for one listed model, or undefined for one an agent cannot use: no tool
 * calling, or a `:batch` variant, whose asynchronous pricing an interactive turn never gets.
 */
function toModel(entry: Entry): Model.Info | undefined {
	if (!entry.supported_parameters?.includes("tools") || entry.id.endsWith(":batch")) return undefined;
	const thinkingLevelMap = thinkingLevels(entry.id, entry.reasoning);
	return {
		id: entry.id,
		name: entry.name ?? entry.id,
		provider: { id: PROVIDER_ID, name: "OpenRouter", source: "api", env: ["OPENROUTER_API_KEY"] },
		baseUrl: BASE_URL,
		reasoning: entry.supported_parameters.includes("reasoning"),
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		input: Model.normalizeInput(entry.architecture?.input_modalities),
		cost: cost(entry.pricing),
		// `||`: OpenRouter reports a missing limit as absent, null or 0.
		contextWindow: entry.top_provider?.context_length || entry.context_length || 4096,
		maxTokens: entry.top_provider?.max_completion_tokens || 4096,
		npm: NPM,
		api: { id: entry.id, url: BASE_URL, method: Model.APIMethodEnum.languageModel },
		providerOptionsKey: PROVIDER_ID,
		protocol: Model.KnownProviderEnum.openrouter,
	};
}

function providerInfo(): Model.ProviderInfo {
	return { id: PROVIDER_ID, name: "OpenRouter", source: "api", env: ["OPENROUTER_API_KEY"] };
}

function imageOutputModalities(entry: Entry): Array<"image" | "text"> {
	const modalities = entry.architecture?.output_modalities ?? ["image"];
	const out: Array<"image" | "text"> = [];
	if (modalities.includes("image")) out.push("image");
	if (modalities.includes("text")) out.push("text");
	return out.length > 0 ? out : ["image"];
}

function imageCapabilityForOpenRouter(entry: Entry): {
	readonly method: Model.APIMethodEnum;
	readonly capability: Model.ImageCapability;
} {
	const hasImagesEndpoint = entry.endpoints?.includes("/api/v1/images") ?? false;
	const method = hasImagesEndpoint ? Model.APIMethodEnum.imageModel : Model.APIMethodEnum.openrouterChatImages;
	const output = imageOutputModalities(entry);
	const capability: Model.ImageCapability = hasImagesEndpoint
		? {
				output,
				supportsAspectRatio: true,
				supportsSize: true,
				sizeFormat: "dimensions",
				supportsCount: true,
				supportsSeed: true,
			}
		: {
				output,
				supportsAspectRatio: true,
				supportsSize: true,
				sizeFormat: "resolution",
				supportsCount: false,
				supportsSeed: true,
			};
	return { method, capability };
}

function toImageModel(entry: Entry): Model.Info | undefined {
	if (entry.id.endsWith(":batch")) return undefined;
	const { method, capability } = imageCapabilityForOpenRouter(entry);
	return {
		id: entry.id,
		name: entry.name ?? entry.id,
		provider: providerInfo(),
		baseUrl: BASE_URL,
		reasoning: false,
		input: Model.normalizeInput(entry.architecture?.input_modalities),
		cost: cost(entry.pricing),
		contextWindow: entry.top_provider?.context_length || entry.context_length || 0,
		maxTokens: 0,
		npm: NPM,
		api: { id: entry.id, url: BASE_URL, method },
		providerOptionsKey: PROVIDER_ID,
		capabilities: { image: capability },
		protocol: Model.KnownProviderEnum.openrouter,
	};
}

function toDecisionModel(entry: Entry): Model.Info | undefined {
	if (entry.id.endsWith(":batch")) return undefined;
	const decisionUrl = entry.endpoints?.includes("/api/v1/decisions") ? BASE_URL : "https://openrouter.ai/api/alpha";
	return {
		id: entry.id,
		name: entry.name ?? entry.id,
		provider: providerInfo(),
		baseUrl: decisionUrl,
		reasoning: false,
		input: Model.normalizeInput(entry.architecture?.input_modalities),
		cost: cost(entry.pricing),
		contextWindow: entry.top_provider?.context_length || entry.context_length || 0,
		maxTokens: 0,
		npm: NPM,
		api: { id: entry.id, url: decisionUrl, method: Model.APIMethodEnum.evaluationModel },
		providerOptionsKey: PROVIDER_ID,
		capabilities: {
			decision: {
				questionTypes: ["choice", "score", "boolean"],
				imageInput: "file",
			},
		},
		protocol: Model.KnownProviderEnum.openrouter,
	};
}

function mergeImageIntoChat(chat: Model.Info, entry: Entry): Model.Info {
	const { method, capability } = imageCapabilityForOpenRouter(entry);
	const imageCost = cost(entry.pricing);
	return {
		...chat,
		input: Model.normalizeInput([...chat.input, ...(entry.architecture?.input_modalities ?? [])]),
		cost: {
			...chat.cost,
			...(imageCost.imageInput !== undefined ? { imageInput: imageCost.imageInput } : {}),
			...(imageCost.imageOutput !== undefined ? { imageOutput: imageCost.imageOutput } : {}),
		},
		capabilities: {
			...Model.capabilitiesOf(chat),
			chat: Model.capabilitiesOf(chat).chat ?? {},
			image: {
				...capability,
				// Dual chat+image entries keep chat's `api.method` at top level for backward compat with older clients.
				api: { id: entry.id, url: BASE_URL, method },
			},
		},
	};
}

function mergeDecisionIntoExisting(existing: Model.Info, entry: Entry): Model.Info {
	const decisionUrl = entry.endpoints?.includes("/api/v1/decisions") ? BASE_URL : "https://openrouter.ai/api/alpha";
	return {
		...existing,
		input: Model.normalizeInput([...existing.input, ...(entry.architecture?.input_modalities ?? [])]),
		capabilities: {
			...Model.capabilitiesOf(existing),
			decision: {
				api: { id: entry.id, url: decisionUrl, method: Model.APIMethodEnum.evaluationModel },
				questionTypes: ["choice", "score", "boolean"],
				imageInput: "file",
			},
		},
	};
}

function entries(body: unknown): Entry[] {
	if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
		throw new Error("invalid OpenRouter model list");
	}
	return body.data.filter(
		(entry: unknown): entry is Entry =>
			typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string",
	);
}

/**
 * Build OpenRouter catalog entries keyed by id. Accepts either a single `GET /models` response
 * (chat only, backward compatible) or `{ chat, image, decision }` responses where dual chat+image
 * models are merged into one capability-bearing entry.
 */
export function catalog(
	body: unknown,
	extra?: { readonly image?: unknown; readonly decision?: unknown },
): Record<string, Model.Info> {
	const models: Record<string, Model.Info> = {};
	if (body !== undefined) {
		for (const entry of entries(body)) {
			const model = toModel(entry);
			if (model) models[model.id] = model;
		}
	}
	if (extra?.image !== undefined) {
		for (const entry of entries(extra.image)) {
			if (entry.id.endsWith(":batch")) continue;
			const existing = models[entry.id];
			if (existing) {
				models[entry.id] = mergeImageIntoChat(existing, entry);
			} else {
				const imageModel = toImageModel(entry);
				if (imageModel) models[imageModel.id] = imageModel;
			}
		}
	}
	if (extra?.decision !== undefined) {
		for (const entry of entries(extra.decision)) {
			if (entry.id.endsWith(":batch")) continue;
			const existing = models[entry.id];
			if (existing) {
				models[entry.id] = mergeDecisionIntoExisting(existing, entry);
			} else {
				const decisionModel = toDecisionModel(entry);
				if (decisionModel) models[decisionModel.id] = decisionModel;
			}
		}
	}
	return models;
}

/**
 * Restrict OpenRouter models to those `key` may use, with the key's limits and prices from
 * `GET /models/user` (pi). A missing limit keeps the catalog value. When the endpoint rejects the
 * key (401/403) or does not exist (404), or allows nothing, the models come back unchanged.
 */
export async function personalize(
	models: Record<string, Model.Info>,
	key: string,
	options: { readonly baseUrl?: string; readonly signal?: AbortSignal } = {},
): Promise<Record<string, Model.Info>> {
	const signal = AbortSignal.timeout(USER_MODELS_TIMEOUT_MS);
	const response = await fetch(`${(options.baseUrl ?? BASE_URL).replace(/\/+$/, "")}/models/user`, {
		headers: { accept: "application/json", authorization: `Bearer ${key}` },
		signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
	});
	if (response.status === 401 || response.status === 403 || response.status === 404) return models;
	if (!response.ok) throw new Error(`OpenRouter model list request failed: ${response.status}`);
	const allowed = new Map(entries(await response.json()).map((entry) => [entry.id, entry]));
	// Track pure image vs pure decision modalities separately so `/models/user` returning one
	// modality never drops another modality that the endpoint omits.
	const allowedHasPureImage = Object.entries(models).some(
		([id, model]) => !Model.isChatModel(model) && Model.isImageModel(model) && allowed.has(id),
	);
	const allowedHasPureDecision = Object.entries(models).some(
		([id, model]) => !Model.isChatModel(model) && Model.isDecisionModel(model) && allowed.has(id),
	);

	const personal: Record<string, Model.Info> = {};
	for (const [id, model] of Object.entries(models)) {
		const entry = allowed.get(id);
		if (!entry) {
			if (!Model.isChatModel(model)) {
				const preserveImage = Model.isImageModel(model) && !allowedHasPureImage;
				const preserveDecision = Model.isDecisionModel(model) && !allowedHasPureDecision;
				if (preserveImage || preserveDecision) personal[id] = model;
			}
			continue;
		}
		const updatedCost = entry.pricing ? cost(entry.pricing) : model.cost;
		personal[id] = {
			...model,
			contextWindow: entry.top_provider?.context_length || entry.context_length || model.contextWindow,
			maxTokens: entry.top_provider?.max_completion_tokens || model.maxTokens,
			cost: {
				...updatedCost,
				...(updatedCost.imageInput === undefined && model.cost.imageInput !== undefined
					? { imageInput: model.cost.imageInput }
					: {}),
				...(updatedCost.imageOutput === undefined && model.cost.imageOutput !== undefined
					? { imageOutput: model.cost.imageOutput }
					: {}),
			},
		};
	}
	return Object.keys(personal).length > 0 ? personal : models;
}
