import type {
	ConnectionSummary,
	CustomProviderInput,
	CustomProviderProtocol,
	HeaderInjection,
	ProviderModelSpec,
} from "@codeworksh/schema/connector";
import { Effect, Schema } from "effect";
import { ConnectCliError } from "./shared.ts";

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const AdvancedJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

export const parseAdvanced = (raw: string): Effect.Effect<Record<string, unknown>, ConnectCliError> =>
	Schema.decodeEffect(AdvancedJson)(raw).pipe(
		Effect.mapError(
			(cause) =>
				new ConnectCliError({
					message: `Invalid --advanced JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
				}),
		),
		Effect.flatMap((parsed) => {
			if (!isPlainObject(parsed)) {
				return Effect.fail(new ConnectCliError({ message: "--advanced must be a JSON object" }));
			}
			if ("apiKey" in parsed || "key" in parsed) {
				return Effect.fail(
					new ConnectCliError({
						message:
							"Pass API keys via --api-key instead of --advanced so secrets stay in the host credential store",
					}),
				);
			}
			return Effect.succeed(parsed);
		}),
	);

export const buildModelSpec = (id: string, extra: Record<string, unknown>): ProviderModelSpec => ({
	id: id.trim(),
	...(typeof extra["name"] === "string" && extra["name"].trim().length > 0 ? { name: extra["name"].trim() } : {}),
	...(typeof extra["contextWindow"] === "number" ? { contextWindow: extra["contextWindow"] } : {}),
	...(typeof extra["maxTokens"] === "number" ? { maxTokens: extra["maxTokens"] } : {}),
	...(typeof extra["reasoning"] === "boolean" ? { reasoning: extra["reasoning"] } : {}),
	...(Array.isArray(extra["input"]) ? { input: extra["input"] as ReadonlyArray<"text" | "image"> } : {}),
	...(isPlainObject(extra["cost"]) ? { cost: extra["cost"] as ProviderModelSpec["cost"] } : {}),
	...(isPlainObject(extra["headers"]) ? { headers: extra["headers"] as Record<string, string> } : {}),
	...(isPlainObject(extra["compat"]) ? { compat: extra["compat"] } : {}),
	...(isPlainObject(extra["thinkingLevelMap"])
		? { thinkingLevelMap: extra["thinkingLevelMap"] as Record<string, string | null> }
		: {}),
	...(isPlainObject(extra["thinkingBudgets"])
		? { thinkingBudgets: extra["thinkingBudgets"] as Record<string, number> }
		: {}),
	...(isPlainObject(extra["api"]) ? { api: extra["api"] as ProviderModelSpec["api"] } : {}),
	...(isPlainObject(extra["options"]) ? { options: extra["options"] } : {}),
	...(isPlainObject(extra["providerOptions"]) ? { providerOptions: extra["providerOptions"] } : {}),
	...(typeof extra["providerOptionsKey"] === "string" ? { providerOptionsKey: extra["providerOptionsKey"] } : {}),
	...(typeof extra["npm"] === "string" ? { npm: extra["npm"] } : {}),
});

export const customProviderFromSummary = (
	existing: ConnectionSummary,
	models: ReadonlyArray<ProviderModelSpec>,
	extra?: Record<string, unknown>,
): Effect.Effect<CustomProviderInput, ConnectCliError> => {
	const spec = existing.spec;
	const provider = spec?.capabilities.provider;
	if (existing.source !== "custom" || spec === undefined || provider === undefined) {
		return Effect.fail(
			new ConnectCliError({ message: `Connection "${existing.uid}" is not a custom provider connection` }),
		);
	}
	const icon =
		extra !== undefined && typeof extra["icon"] === "string" && extra["icon"].trim().length > 0
			? extra["icon"].trim()
			: spec.icon;
	return Effect.succeed({
		kind: "provider",
		name: existing.label ?? spec.name,
		baseUrl: provider.baseUrl ?? "",
		protocol: (provider.protocol as CustomProviderProtocol | undefined) ?? "openai-compatible",
		models,
		...(icon !== undefined ? { icon } : {}),
		...(spec.description.length > 0 ? { description: spec.description } : {}),
		...(spec.allowedHosts.length > 0 ? { allowedHosts: spec.allowedHosts } : {}),
		...(provider.headers !== undefined ? { headers: provider.headers } : {}),
		...(provider.options !== undefined ? { options: provider.options } : {}),
		...(provider.providerOptions !== undefined ? { providerOptions: provider.providerOptions } : {}),
		...(provider.providerOptionsKey !== undefined ? { providerOptionsKey: provider.providerOptionsKey } : {}),
		...(spec.auth.apikey?.inject !== undefined ? { authHeader: spec.auth.apikey.inject as HeaderInjection } : {}),
	});
};
