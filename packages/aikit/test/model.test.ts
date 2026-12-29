import { describe, expect, it } from "vite-plus/test";
import { packageForModel } from "../src/llm/registry.ts";
import * as Model from "../src/model/model.ts";
import { makeModel, makeUsage } from "./utils/fixtures.ts";

describe("Model.calculateCost", () => {
	it("keeps base rates at the exact tier threshold", () => {
		const model = makeModel({
			cost: {
				input: 1,
				output: 2,
				cacheRead: 0.1,
				cacheWrite: 1.25,
				tiers: [{ inputTokensAbove: 100, input: 4, output: 6, cacheRead: 0.4, cacheWrite: 5 }],
			},
		});
		const usage = makeUsage({ input: 100, output: 1_000_000 });

		Model.calculateCost(model, usage);

		expect(usage.cost.input).toBeCloseTo(0.0001);
		expect(usage.cost.output).toBe(2);
	});

	it("uses the highest matching request-wide input pricing tier", () => {
		const model = makeModel({
			cost: {
				input: 1,
				output: 2,
				cacheRead: 0.1,
				cacheWrite: 1.25,
				tiers: [
					{ inputTokensAbove: 100, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2.5 },
					{ inputTokensAbove: 200, input: 4, output: 6, cacheRead: 0.4, cacheWrite: 5 },
				],
			},
		});
		const usage = makeUsage({ input: 100, output: 1_000_000, cacheRead: 101 });

		Model.calculateCost(model, usage);

		expect(usage.cost.input).toBeCloseTo(0.0004);
		expect(usage.cost.output).toBeCloseTo(6);
		expect(usage.cost.cacheRead).toBeCloseTo(0.0000404);
	});
});

describe("Model.clampThinkingLevel", () => {
	it("skips consecutive disabled levels while preferring higher levels", () => {
		const model = makeModel({ reasoning: true, thinkingLevelMap: { low: null, medium: null } });
		expect(Model.clampThinkingLevel(model, "low")).toBe("high");
	});

	it("falls back to the next lower supported level when nothing higher exists", () => {
		const model = makeModel({ reasoning: true, thinkingLevelMap: { high: null } });
		expect(Model.clampThinkingLevel(model, "high")).toBe("medium");
	});
});

describe("packageForModel", () => {
	it("resolves from protocol when npm is omitted or unrecognized, and honors valid npm overrides", () => {
		expect(packageForModel(makeModel({ protocol: Model.KnownProviderEnum.anthropic }))).toBe("@ai-sdk/anthropic");
		expect(packageForModel(makeModel({ protocol: Model.KnownProviderEnum.anthropic, npm: "unknown-package" }))).toBe(
			"@ai-sdk/anthropic",
		);
		expect(
			packageForModel(makeModel({ protocol: Model.KnownProviderEnum.openai, npm: "@ai-sdk/openai-compatible" })),
		).toBe("@ai-sdk/openai-compatible");
	});
});
