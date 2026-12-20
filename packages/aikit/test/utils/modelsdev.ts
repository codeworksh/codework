import type { applyModification } from "../../src/cli/modelgen.ts";

type Provider = Parameters<typeof applyModification>[1];
type Source = Parameters<typeof applyModification>[2];

const PROTOCOLS: Record<string, string> = {
	"@ai-sdk/anthropic": "messages",
	"@ai-sdk/google": "generate-content",
	"@ai-sdk/google-vertex": "generate-content",
	"@ai-sdk/google-vertex/anthropic": "messages",
	"@ai-sdk/openai": "responses",
};

const MIME: Record<string, string[]> = { image: ["image/jpeg", "image/png"], audio: ["audio/wav"] };

export interface ModelsDevSpec {
	/** The recommended API's AI SDK package. */
	sdk: string;
	/** The API the model is served on; defaults to the SDK package's own. */
	protocol?: string;
	baseUrl?: string;
	name?: string;
	type?: string;
	status?: string;
	canonical?: string;
	tools?: boolean;
	temperature?: boolean;
	reasoning?: boolean;
	toggle?: boolean;
	effort?: string[];
	cache?: Source["capabilities"]["cache"];
	/** `text`, `image` or `audio`, written as models.dev's MIME types. */
	input?: string[];
	/** Per million tokens. */
	cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	limit?: { context: number; output: number };
}

/** A models.dev v2 model entry served on one API. */
export function modelsDevModel(id: string, spec: ModelsDevSpec): Source {
	const protocol = spec.protocol ?? PROTOCOLS[spec.sdk] ?? "chat-completions";
	const cache = {
		...(spec.cost?.cacheRead === undefined ? {} : { read: spec.cost.cacheRead }),
		...(spec.cost?.cacheWrite === undefined ? {} : { write: spec.cost.cacheWrite }),
	};
	return {
		id,
		...(spec.canonical ? { canonical_id: spec.canonical } : {}),
		type: spec.type ?? "chat",
		name: spec.name ?? id,
		...(spec.status ? { status: spec.status } : {}),
		modalities: {
			input: (spec.input ?? ["text", "image"]).flatMap((modality) => MIME[modality] ?? [modality]),
			output: ["text"],
		},
		capabilities: {
			tools: { supported: spec.tools ?? true },
			...(spec.temperature === undefined ? {} : { temperature: spec.temperature }),
			reasoning: {
				supported: spec.reasoning ?? true,
				...(spec.toggle ? { toggle: true } : {}),
				...(spec.effort ? { effort: spec.effort } : {}),
			},
			...(spec.cache !== undefined ? { cache: spec.cache } : {}),
		},
		...(spec.limit ? { limit: spec.limit } : {}),
		...(spec.cost
			? {
					cost: {
						text: {
							input: { price: spec.cost.input, ...(Object.keys(cache).length > 0 ? { cache } : {}) },
							output: { price: spec.cost.output },
						},
					},
				}
			: {}),
		api: { [protocol]: { base_url: spec.baseUrl ?? "", sdk: { aisdk: spec.sdk } } },
		recommended_api: protocol,
	};
}

/** A models.dev v2 provider entry. */
export function modelsDevProvider(
	id: string,
	models: Source[],
	options: { name?: string; env?: string[] } = {},
): Provider {
	return {
		id,
		name: options.name ?? id,
		env: options.env ?? [],
		models: Object.fromEntries(models.map((model) => [model.id, model])),
	};
}
