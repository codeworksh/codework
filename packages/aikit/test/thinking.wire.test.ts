import { describe, expect, it } from "vite-plus/test";
import { stream } from "../src/llm/stream.ts";
import type { RuntimeOptions } from "../src/llm/options.ts";
import { fakeAnthropic, textReply } from "./utils/anthropic.ts";
import { makeGeneratedModel, makeModel, makeUserMessage } from "./utils/fixtures.ts";

async function capture(model: ReturnType<typeof makeModel>, options: RuntimeOptions) {
	let body: unknown;
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
		body = JSON.parse(init.body);
		return new Response(JSON.stringify({ error: { message: "Captured request", type: "invalid_request_error" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	};
	const message = await stream(
		model,
		{ messages: [makeUserMessage("hello")] },
		{
			...options,
			apiKey: "test-key",
			factoryOptions: { ...options.factoryOptions, fetch },
		},
	).result();
	expect(body).toBeDefined();
	return { body, message };
}

/** The same bookkeeping on a request the provider answered, so `start-step` carries the body. */
async function complete(model: ReturnType<typeof makeModel>, options: RuntimeOptions) {
	const server = fakeAnthropic(textReply);
	const message = await stream(
		model,
		{ messages: [makeUserMessage("hello")] },
		{ ...options, apiKey: "test-key", factoryOptions: { fetch: server.fetch } },
	).result();
	expect(message.stopReason).toBe("stop");
	return { body: server.body(), message };
}

const captureBody = async (...args: Parameters<typeof capture>) => (await capture(...args)).body;

const google = (overrides: Parameters<typeof makeModel>[0] = {}) =>
	makeModel({
		...makeGeneratedModel(overrides.id ?? "gemini-2.5-pro"),
		protocol: "google",
		npm: "@ai-sdk/google",
		reasoning: true,
		maxTokens: 64_000,
		...overrides,
	});

describe("thinking wire budgets", () => {
	it("adds Google's family budget to the requested answer allowance", async () => {
		expect(await captureBody(google(), { reasoning: "high", maxTokens: 4_096 })).toMatchObject({
			generationConfig: {
				maxOutputTokens: 36_864,
				thinkingConfig: { thinkingBudget: 32_768, includeThoughts: true },
			},
		});
	});

	it.each([undefined, { high: 32_768 }])(
		"keeps Google's fitted budget under context pressure (%j)",
		async (thinkingBudgets) => {
			// hello = 2 estimated tokens; 10,000 - 2 - 4,096 = 5,902.
			expect(
				await captureBody(google({ contextWindow: 10_000 }), {
					reasoning: "high",
					maxTokens: 4_096,
					...(thinkingBudgets ? { thinkingBudgets } : {}),
				}),
			).toMatchObject({
				generationConfig: {
					maxOutputTokens: 5_902,
					thinkingConfig: { thinkingBudget: 4_878 },
				},
			});
		},
	);

	it("fits Google's budget under the model ceiling", async () => {
		expect(await captureBody(google({ maxTokens: 8_192 }), { reasoning: "high" })).toMatchObject({
			generationConfig: { maxOutputTokens: 8_192, thinkingConfig: { thinkingBudget: 7_168 } },
		});
	});

	it("preserves Google's dynamic sentinel without subtracting it from the ceiling", async () => {
		expect(
			await captureBody(google({ id: "gemini-unknown" }), { reasoning: "high", maxTokens: 4_096 }),
		).toMatchObject({
			generationConfig: { maxOutputTokens: 4_096, thinkingConfig: { thinkingBudget: -1 } },
		});
	});

	it("sends xhigh to a budget model as the high budget", async () => {
		expect(await captureBody(google(), { reasoning: "xhigh", maxTokens: 4_096 })).toMatchObject({
			generationConfig: { thinkingConfig: { thinkingBudget: 32_768, includeThoughts: true } },
		});
	});

	it("lets the Anthropic adapter add the budget exactly once", async () => {
		const model = makeModel({
			id: "claude-haiku-4-5",
			npm: "@ai-sdk/anthropic",
			reasoning: true,
			maxTokens: 64_000,
		});
		expect(await captureBody(model, { reasoning: "high", maxTokens: 4_096 })).toMatchObject({
			max_tokens: 20_480,
			thinking: { type: "enabled", budget_tokens: 16_384 },
		});
	});
});

type Wire = Record<string, unknown>;
const path = (value: unknown, ...keys: string[]): unknown =>
	keys.reduce<unknown>((at, key) => (typeof at === "object" && at !== null ? (at as Wire)[key] : undefined), value);

// GPT-6 takes no minimal effort; its catalog entry says so, and minimal clamps up to low.
const openai = makeModel({
	id: "gpt-6-luna",
	protocol: "openai",
	npm: "@ai-sdk/openai",
	reasoning: true,
	thinkingLevelMap: { off: "none", minimal: null },
});
const adaptiveClaude = makeModel({
	id: "claude-opus-4-8",
	npm: "@ai-sdk/anthropic",
	reasoning: true,
	maxTokens: 64_000,
	compat: { forceAdaptiveThinking: true },
});
const budgetClaude = makeModel({
	id: "claude-haiku-4-5",
	npm: "@ai-sdk/anthropic",
	reasoning: true,
	maxTokens: 64_000,
});
const alwaysThinkingClaude = makeModel({
	id: "claude-opus-5-5",
	npm: "@ai-sdk/anthropic",
	reasoning: true,
	maxTokens: 64_000,
	compat: { forceAdaptiveThinking: true },
	thinkingLevelMap: { off: null, minimal: null },
});
const gemini3 = google({ id: "gemini-3-pro", compat: { supportsThinkingLevel: true } });
const gemini4 = (id: string, xhigh: boolean) =>
	google({
		id,
		compat: { supportsThinkingLevel: true },
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: xhigh ? "xhigh" : null,
			max: null,
		},
	});
const openrouter = makeModel({
	id: "z-ai/glm-5.3-flash",
	protocol: "openrouter",
	npm: "@openrouter/ai-sdk-provider",
	providerOptionsKey: "openrouter",
	reasoning: true,
});

/*
 * `providerThinkingLevel` must be the effort the request carried, so every case
 * reads it back off the captured wire body rather than restating the mapping.
 */
describe("thinking level bookkeeping", () => {
	it.each([
		["OpenAI", openai, ["reasoning", "effort"]],
		["Anthropic adaptive", adaptiveClaude, ["output_config", "effort"]],
		["Gemini 3", gemini3, ["generationConfig", "thinkingConfig", "thinkingLevel"]],
		["OpenRouter", openrouter, ["reasoning", "effort"]],
	] as const)("records the effort %s was sent", async (_name, model, effort) => {
		for (const reasoning of ["minimal", "low", "medium", "high"] as const) {
			const { body, message } = await capture(model, { reasoning });
			expect(message.thinkingLevel).toBe(reasoning);
			expect(message.providerThinkingLevel).toBeDefined();
			expect(message.providerThinkingLevel).toBe(path(body, ...effort));
		}
	});

	it("records the requested level beside the clamped effort", async () => {
		const { body, message } = await capture(adaptiveClaude, { reasoning: "minimal" });
		expect(path(body, "output_config", "effort")).toBe("low");
		expect(message).toMatchObject({ thinkingLevel: "minimal", providerThinkingLevel: "low" });
	});

	it("records off, and the provider's own off, when no level is requested", async () => {
		const { body, message } = await capture(openai, {});
		expect(path(body, "reasoning", "effort")).toBe("none");
		expect(message).toMatchObject({ thinkingLevel: "off", providerThinkingLevel: "none" });
	});

	it.each([
		["a token budget", budgetClaude, { reasoning: "high" }],
		["disabled thinking", adaptiveClaude, {}],
		["OpenRouter's pass-through off", openrouter, {}],
	] as const)("records no native level for %s", async (_name, model, options) => {
		const { body, message } = await capture(model, options);
		expect(path(body, "output_config", "effort") ?? path(body, "reasoning", "effort")).toBeUndefined();
		expect(message.providerThinkingLevel).toBeUndefined();
		expect(message.thinkingLevel).toBe("reasoning" in options ? options.reasoning : "off");
	});

	it.each([
		["an OpenAI effort", openai, { openai: { reasoningEffort: "low" } }, ["reasoning", "effort"], "low"],
		[
			"an effort on a budgeted Claude",
			budgetClaude,
			{ anthropic: { effort: "max" } },
			["output_config", "effort"],
			"max",
		],
	] as const)("records %s override as what was sent", async (_name, model, providerOptions, effort, sent) => {
		const { body, message } = await capture(model, { reasoning: "high", providerOptions });
		expect(path(body, ...effort)).toBe(sent);
		expect(message).toMatchObject({ thinkingLevel: "high", providerThinkingLevel: sent });
	});

	it("records nothing when the adapter drops the effort for a model it does not know", async () => {
		const unknown = makeModel({ id: "custom-reasoner", protocol: "openai", npm: "@ai-sdk/openai", reasoning: true });
		const { body, message } = await capture(unknown, { reasoning: "high" });
		expect(path(body, "reasoning")).toBeUndefined();
		expect(message).toMatchObject({ thinkingLevel: "high" });
		expect(message.providerThinkingLevel).toBeUndefined();
	});

	it("records Anthropic's default effort for a model that cannot disable thinking", async () => {
		const { body, message } = await capture(alwaysThinkingClaude, {});
		expect(path(body, "thinking")).toBeUndefined();
		expect(path(body, "output_config", "effort")).toBe("high");
		expect(message).toMatchObject({ thinkingLevel: "off", providerThinkingLevel: "high" });
	});

	it.each([
		["the default effort of an always-thinking Claude", alwaysThinkingClaude, {}, "high"],
		["a clamped effort", adaptiveClaude, { reasoning: "minimal" }, "low"],
		["a requested effort", adaptiveClaude, { reasoning: "medium" }, "medium"],
	] as const)("records %s off the answered request", async (_name, model, options, effort) => {
		const { body, message } = await complete(model, options);
		expect(path(body, "output_config", "effort")).toBe(effort);
		expect(message).toMatchObject({
			thinkingLevel: "reasoning" in options ? options.reasoning : "off",
			providerThinkingLevel: effort,
		});
	});

	it("records no native level off an answered request with thinking disabled", async () => {
		const { body, message } = await complete(adaptiveClaude, {});
		expect(path(body, "thinking", "type")).toBe("disabled");
		expect(message.providerThinkingLevel).toBeUndefined();
	});

	it("records no native level when thinking is disabled, whatever effort the adapter sends", async () => {
		const { body, message } = await capture(adaptiveClaude, { providerOptions: { anthropic: { effort: "max" } } });
		expect(path(body, "thinking", "type")).toBe("disabled");
		expect(message.providerThinkingLevel).toBeUndefined();
	});
});

describe("Gemini thinking levels on the wire", () => {
	const hydrogen = gemini4("gemini-4-hydrogen", true);

	it.each([
		["minimal", "low"],
		["low", "low"],
		["medium", "medium"],
		["high", "high"],
		["xhigh", "xhigh"],
	] as const)("sends %s as thinkingLevel %s where the map takes xhigh", async (reasoning, level) => {
		const { body, message } = await capture(hydrogen, { reasoning });
		expect(path(body, "generationConfig", "thinkingConfig")).toEqual({ thinkingLevel: level, includeThoughts: true });
		expect(message).toMatchObject({ thinkingLevel: reasoning, providerThinkingLevel: level });
	});

	it("clamps xhigh to high where the map does not take it", async () => {
		const { body } = await capture(gemini4("gemini-4-argon", false), { reasoning: "xhigh" });
		expect(path(body, "generationConfig", "thinkingConfig")).toEqual({
			thinkingLevel: "high",
			includeThoughts: true,
		});
	});

	it("asks for the lowest level, thoughts hidden, when thinking cannot be turned off", async () => {
		const { body, message } = await capture(hydrogen, {});
		expect(path(body, "generationConfig", "thinkingConfig")).toEqual({ thinkingLevel: "low" });
		expect(message).toMatchObject({ thinkingLevel: "off", providerThinkingLevel: "low" });
	});
});

/*
 * Vertex reads request options under `googleVertex` (Gemini), or `anthropic` and `googleVertex`
 * (Claude), never under the protocol's own `google-vertex` key.
 */
describe("thinking options on Vertex", () => {
	const vertexAuth = {
		factoryOptions: { project: "test-project", location: "us-central1", generateAuthToken: async () => "test-token" },
	};

	it.each([
		["Gemini", "@ai-sdk/google"],
		["Vertex Gemini", "@ai-sdk/google-vertex"],
	] as const)("sends %s its thinking config", async (_, npm) => {
		const { body, message } = await capture(makeGeneratedModel("gemini-3.5-flash", npm), {
			reasoning: "high",
			...vertexAuth,
		});
		expect(path(body, "generationConfig", "thinkingConfig")).toEqual({
			thinkingLevel: "high",
			includeThoughts: true,
		});
		expect(message.providerThinkingLevel).toBe("high");
	});

	it.each([
		["Claude", "@ai-sdk/anthropic", "anthropic"],
		["Vertex Claude", "@ai-sdk/google-vertex/anthropic", "google-vertex-anthropic"],
	] as const)("sends %s its thinking budget and cache control", async (_, npm, protocol) => {
		const model = makeModel({ ...budgetClaude, protocol, npm });
		const body = await captureBody(model, {
			reasoning: "high",
			maxTokens: 4_096,
			cacheRetention: "short",
			...vertexAuth,
		});
		expect(body).toMatchObject({
			max_tokens: 20_480,
			thinking: { type: "enabled", budget_tokens: 16_384 },
			cache_control: { type: "ephemeral" },
		});
	});
});
