import { describe, expect, it } from "vite-plus/test";
import * as Pricing from "../src/llm/pricing.ts";
import { mapUsage } from "../src/llm/transform.ts";
import { makeGeneratedModel, makeLanguageModelUsage, makeModel } from "./utils/fixtures.ts";

const openai = makeGeneratedModel("gpt-5.6", "@ai-sdk/openai");
const codex = makeModel({ id: "gpt-5.4", protocol: "openai-codex", providerOptionsKey: "openai-codex" });
const anthropic = makeModel({ id: "claude-sonnet-5", protocol: "anthropic", providerOptionsKey: "anthropic" });

describe("Pricing.requestedServiceTier", () => {
	it("ignores protocols that do not price by service tier", () => {
		expect(Pricing.requestedServiceTier(anthropic, {}, { anthropic: { serviceTier: "flex" } })).toBeUndefined();
	});
});

describe("Pricing.servedServiceTier", () => {
	it("keeps an explicit codex flex or priority request over a default response", () => {
		expect(Pricing.servedServiceTier(codex, "priority", { "openai-codex": { serviceTier: "default" } })).toBe(
			"priority",
		);
	});

	it("takes a default openai response at face value", () => {
		expect(Pricing.servedServiceTier(openai, "priority", { openai: { serviceTier: "default" } })).toBe("default");
	});
});

describe("Pricing.cacheWrite1hTokens", () => {
	// claude-opus-4-8 rates: input 5, cacheWrite (5m) 6.25 per Mtok. A 1h write costs 2x input = 10.
	const opus = makeModel({
		id: "claude-opus-4-8",
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	});

	it("reads the same split from Vertex Anthropic", () => {
		expect(
			Pricing.cacheWrite1hTokens({
				"google-vertex-anthropic": { usage: { cache_creation: { ephemeral_1h_input_tokens: 25 } } },
			}),
		).toBe(25);
	});

	it("reads the 1h split out of Anthropic's raw usage metadata in mapUsage", () => {
		const usage = makeLanguageModelUsage({
			inputTokens: 1_000_100,
			outputTokens: 5,
			totalTokens: 1_000_105,
			inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 1_000_000 },
		});
		const result = mapUsage(usage, opus, 1, {
			anthropic: {
				usage: {
					cache_creation: { ephemeral_5m_input_tokens: 600_000, ephemeral_1h_input_tokens: 400_000 },
				},
			},
		});

		expect(result.cacheWrite).toBe(1_000_000);
		expect(result.cacheWrite1h).toBe(400_000);
		expect(result.cost.cacheWrite).toBeCloseTo(7.75, 10);
	});
});
