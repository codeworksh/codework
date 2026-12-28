import { describe, expect, it } from "vite-plus/test";
import { resolveMaxOutputTokens } from "../src/llm/stream.ts";
import * as Thinking from "../src/llm/thinking.ts";
import * as Message from "../src/message/message.ts";
import type * as Model from "../src/model/model.ts";
import { makeGeneratedModel, makeModel, makeUsage } from "./utils/fixtures.ts";

const emptyContext: Message.Context = { messages: [] };

function planFor(model: ReturnType<typeof makeModel>, options: Parameters<typeof Thinking.resolvePlan>[2] = {}) {
	return Thinking.resolvePlan(model, emptyContext, options);
}

function google(id: string) {
	return makeGeneratedModel(id);
}

describe("Thinking.resolvePlan", () => {
	it("uses catalog budgets for an unknown ID and lets caller budgets override them", () => {
		const model = makeModel({
			id: "custom",
			protocol: "google",
			reasoning: true,
			maxTokens: 64_000,
			thinkingBudgets: { high: 6_000 },
		});
		expect(planFor(model, { reasoning: "high", maxTokens: 2_000 })).toMatchObject({
			budget: 6_000,
			maxTokens: 8_000,
			explicit: false,
		});
		expect(planFor(model, { reasoning: "high", maxTokens: 2_000, thinkingBudgets: { high: 3_000 } })).toMatchObject({
			budget: 3_000,
			maxTokens: 5_000,
			explicit: true,
		});
	});
});

describe("Thinking.reasoningProviderOptions", () => {
	it("falls back to the model ID for custom Google models without compat.supportsThinkingLevel", () => {
		const custom = (id: string, compat?: Model.Compatibility) =>
			makeModel({
				id,
				protocol: "google",
				providerOptionsKey: "google",
				reasoning: true,
				...(compat ? { compat } : {}),
			});

		for (const id of ["gemini-3.5-flash", "gemini-4-hydrogen", "gemma-4-31b-it"]) {
			expect(
				Thinking.reasoningProviderOptions(custom(id), planFor(custom(id), { reasoning: "low" })).google
					?.thinkingConfig,
				id,
			).toEqual({ thinkingLevel: "low", includeThoughts: true });
		}
		for (const id of ["gemini-2.5-pro", "gemini-helium"]) {
			expect(
				Thinking.reasoningProviderOptions(custom(id), planFor(custom(id), { reasoning: "low" })).google
					?.thinkingConfig,
				id,
			).toMatchObject({ includeThoughts: true, thinkingBudget: expect.any(Number) });
		}
		// Explicit compat.supportsThinkingLevel: false overrides a versioned Gemini 3+ ID.
		const forcedBudget = custom("gemini-3.5-flash", { supportsThinkingLevel: false });
		expect(
			Thinking.reasoningProviderOptions(forcedBudget, planFor(forcedBudget, { reasoning: "low" })).google
				?.thinkingConfig,
		).toMatchObject({ includeThoughts: true, thinkingBudget: expect.any(Number) });
	});
	it("keeps the high budget for xhigh on a budget model, even where its map takes xhigh", () => {
		const thinkingConfig = (model: ReturnType<typeof google>, reasoning: Model.ActiveThinkingLevel) =>
			Thinking.reasoningProviderOptions(model, planFor(model, { reasoning })).google?.thinkingConfig;
		const budgeted = google("gemini-2.5-pro");
		const high = { includeThoughts: true, thinkingBudget: 32_768 };
		expect(thinkingConfig(budgeted, "high")).toEqual(high);
		expect(thinkingConfig(budgeted, "xhigh")).toEqual(high);
		expect(thinkingConfig({ ...budgeted, thinkingLevelMap: { xhigh: "xhigh" } }, "xhigh")).toEqual(high);
	});
});

describe("Thinking.disabledProviderOptions", () => {
	const off = (overrides: Parameters<typeof makeModel>[0]) =>
		Thinking.reasoningProviderOptions(makeModel(overrides), planFor(makeModel(overrides)));

	it("leaves thinking out for a Copilot Claude that cannot disable it", () => {
		const copilotClaude = (thinkingLevelMap?: Record<string, string | null>) =>
			off({
				id: "claude-sonnet-5.5",
				protocol: "github-copilot",
				providerOptionsKey: "github-copilot",
				api: { id: "claude-sonnet-5.5", method: "messages" },
				reasoning: true,
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
			});
		expect(copilotClaude({ off: null })).toEqual({});
		expect(copilotClaude()).toEqual({ "github-copilot": { thinking: { type: "disabled" } } });
	});
});

describe("resolveMaxOutputTokens", () => {
	it("forwards maxTokens on Codex by default, and omits it when supportsMaxOutputTokens is false", () => {
		const codex = makeModel({ protocol: "openai-codex", providerOptionsKey: "openai-codex", reasoning: true });
		const plan = planFor(codex, { reasoning: "high", maxTokens: 4_096 });
		expect(resolveMaxOutputTokens(codex, plan)).toBe(plan.maxTokens);

		const optedOut = makeModel({
			protocol: "openai-codex",
			providerOptionsKey: "openai-codex",
			reasoning: true,
			compat: { supportsMaxOutputTokens: false },
		});
		expect(resolveMaxOutputTokens(optedOut, plan)).toBeUndefined();
	});
});

describe("Anthropic adaptive thinking", () => {
	const adaptive = (id = "claude-sonnet-5", thinkingLevelMap?: Record<string, string | null>) =>
		makeModel({
			id,
			protocol: "anthropic",
			providerOptionsKey: "anthropic",
			reasoning: true,
			maxTokens: 64_000,
			compat: { forceAdaptiveThinking: true },
			...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		});

	it("lets the model's own level map decide xhigh and max", () => {
		const model = adaptive("claude-opus-4-6", { xhigh: "max" });
		const options = Thinking.reasoningProviderOptions(model, planFor(model, { reasoning: "xhigh" }));
		expect(options.anthropic?.effort).toBe("max");
	});

	it("sends the whole ceiling for adaptive models, since no budget is added back", () => {
		const model = adaptive();
		const plan = planFor(model, { reasoning: "high", maxTokens: 4_096 });
		expect(plan.maxTokens).toBe(4_096 + 16_384);
		expect(resolveMaxOutputTokens(model, plan)).toBe(4_096 + 16_384);
	});
});

describe("provider thinking-budget floor", () => {
	const anthropic = makeModel({
		protocol: "anthropic",
		providerOptionsKey: "anthropic",
		reasoning: true,
		maxTokens: 64_000,
		contextWindow: 200_000,
	});

	/** A conversation that has nearly filled the model's window. */
	const nearlyFull: Message.Context = {
		messages: [
			Message.createAssistantMessage({
				role: "assistant",
				parts: [{ type: "text", text: "prior" }],
				protocol: anthropic.protocol,
				provider: anthropic.provider,
				model: anthropic.id,
				thinkingLevel: "off",
				usage: makeUsage({ input: 198_000, totalTokens: 198_000 }),
				stopReason: "stop",
				time: { created: 1, completed: 2 },
			}),
		],
	};

	it("drops thinking rather than sending a budget below Anthropic's floor", () => {
		// The context clamp leaves no room, so a fitted budget would fall under 1024
		// and Anthropic would reject the request outright.
		const plan = Thinking.resolvePlan(anthropic, nearlyFull, { reasoning: "high" });
		expect(plan.level).toBe("off");
		expect(plan.budget).toBe(0);
		expect(Thinking.reasoningProviderOptions(anthropic, plan)).toEqual({
			anthropic: { thinking: { type: "disabled" } },
		});
	});

	it("does not apply a floor to adaptive models, which send no budget", () => {
		const adaptive = makeModel({
			id: "claude-sonnet-5",
			protocol: "anthropic",
			providerOptionsKey: "anthropic",
			reasoning: true,
			maxTokens: 64_000,
			contextWindow: 200_000,
			compat: { forceAdaptiveThinking: true },
		});
		const plan = Thinking.resolvePlan(adaptive, nearlyFull, { reasoning: "high" });
		expect(plan.level).toBe("high");
		expect(Thinking.reasoningProviderOptions(adaptive, plan).anthropic).toMatchObject({
			thinking: { type: "adaptive", display: "summarized" },
		});
	});
});
