import type * as Model from "../../model/model.ts";

export const EMULATE_PROVIDER = "emulate";
export const EMULATE_PREFIX = "emulate.";
export const EMULATE_NPM_PACKAGE = "@codeworksh/ai-sdk-emulate";

const EMULATE_THINKING_LEVELS: Model.ThinkingLevelMap = {
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

/** Whether `provider` selects the local emulate transport (`"emulate"` or `"emulate.*"`). */
export function isEmulateProvider(provider: string): boolean {
	return provider === EMULATE_PROVIDER || provider.startsWith(EMULATE_PREFIX);
}

/** Whether `modelId` carries the `"emulate.*"` prefix. */
export function isEmulateModelId(modelId: string): boolean {
	return modelId.startsWith(EMULATE_PREFIX);
}

/**
 * Create a deterministic `Model.TModel<"emulate">` synchronously with no catalog lookup or API key.
 * Useful in tests and local scripts alongside `stream()` / `stream.complete()`.
 */
export function emulateModel(id = "emulate.echo", overrides: Partial<Model.Info> = {}): Model.TModel<"emulate"> {
	const providerId = overrides.provider?.id ?? EMULATE_PROVIDER;
	const provider: Model.ProviderInfo = {
		id: providerId,
		name: providerId === EMULATE_PROVIDER ? "Emulate" : providerId,
		source: "custom",
		env: [],
		...overrides.provider,
	};

	return {
		id,
		name: overrides.name ?? id,
		baseUrl: `emulate://${provider.id}`,
		reasoning: true,
		thinkingLevelMap: { ...EMULATE_THINKING_LEVELS },
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
		...overrides,
		provider,
		npm: overrides.npm ?? EMULATE_NPM_PACKAGE,
		protocol: "emulate",
	};
}

/**
 * Materialize an emulated model for `Model.getModel`, optionally inheriting limits, pricing, and
 * thinking capabilities from a real catalog entry (e.g. `llm("emulate.anthropic", "claude-sonnet-4-6")`).
 */
export function emulateCatalogModel(
	providerId: string,
	modelId: string,
	template?: Model.Info,
): Model.TModel<"emulate"> {
	if (!template) {
		return emulateModel(modelId, {
			provider: {
				id: providerId,
				name: providerId === EMULATE_PROVIDER ? "Emulate" : providerId,
				source: "custom",
				env: [],
			},
		});
	}

	return {
		id: modelId,
		name: template.name,
		provider: {
			id: providerId,
			name: `Emulate (${template.provider.name})`,
			source: "custom",
			env: [],
		},
		baseUrl: `emulate://${providerId}`,
		reasoning: template.reasoning,
		...(template.thinkingLevelMap !== undefined && { thinkingLevelMap: { ...template.thinkingLevelMap } }),
		...(template.thinkingBudgets !== undefined && { thinkingBudgets: { ...template.thinkingBudgets } }),
		input: [...template.input],
		cost: {
			...template.cost,
			...(template.cost.tiers !== undefined && { tiers: template.cost.tiers.map((tier) => ({ ...tier })) }),
			...(template.cost.serviceTierMultipliers !== undefined && {
				serviceTierMultipliers: { ...template.cost.serviceTierMultipliers },
			}),
		},
		contextWindow: template.contextWindow,
		maxTokens: template.maxTokens,
		...(template.compat !== undefined && { compat: { ...template.compat } }),
		npm: EMULATE_NPM_PACKAGE,
		protocol: "emulate",
	};
}
