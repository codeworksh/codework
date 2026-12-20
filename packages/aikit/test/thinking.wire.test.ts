import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { stream } from "../src/llm/stream.ts";
import type { RuntimeOptions } from "../src/llm/options.ts";
import type * as Message from "../src/message/message.ts";
import type * as Model from "../src/model/model.ts";
import { fakeAnthropic, textReply } from "./utils/anthropic.ts";
import {
	makeAssistantMessage,
	makeCompletedToolCall,
	makeGeneratedModel,
	makeModel,
	makeUserMessage,
} from "./utils/fixtures.ts";
import { OPENAI_CODEX_TEST_API_KEY, openAICodexModels, openAICodexTextEvents } from "./utils/openai-codex.ts";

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

	it("sends OpenRouter's off effort on the wire when the model maps one", async () => {
		const disableable = {
			...openrouter,
			id: "openai/gpt-6-luna",
			thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high" },
		};
		const { body, message } = await capture(disableable, {});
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

	it("uses catalog flags for versionless Gemini models and falls back to ID for custom models", async () => {
		const helium = makeModel({
			id: "gemini-helium",
			protocol: "google",
			npm: "@ai-sdk/google",
			reasoning: true,
			compat: { supportsThinkingLevel: true },
		});
		const customGemini3 = makeModel({
			id: "gemini-3.5-flash",
			protocol: "google",
			npm: "@ai-sdk/google",
			reasoning: true,
		});
		for (const model of [helium, customGemini3]) {
			const { body, message } = await capture(model, { reasoning: "low" });
			expect(path(body, "generationConfig", "thinkingConfig"), model.id).toEqual({
				thinkingLevel: "low",
				includeThoughts: true,
			});
			expect(message.providerThinkingLevel, model.id).toBe("low");
		}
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

/*
 * A thinking level change keeps the cached prefix: the top-level effort stays fixed, every earlier
 * reply is preceded by a marker with the level it ran at, and a final marker carries the new level.
 */
type Captured = { body: Wire; headers: Headers; message: Message.AssistantMessage };

async function answered(
	model: Parameters<typeof stream>[0],
	messages: Message.Message[],
	options: RuntimeOptions,
	events: ReadonlyArray<Record<string, unknown>>,
): Promise<Captured> {
	let body: Wire | undefined;
	let headers = new Headers();
	const anthropic = model.npm === "@ai-sdk/anthropic" || model.api?.method === "messages";
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		// Codex zstd-compresses its body.
		const raw = init?.body instanceof Uint8Array ? zstdDecompressSync(init.body).toString() : init?.body;
		if (typeof raw !== "string") throw new Error("Expected a JSON request body");
		body = JSON.parse(raw) as Wire;
		headers = new Headers(init?.headers);
		const sse = events
			.map((event) => `${anthropic ? `event: ${String(event.type)}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
			.join("");
		return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	const message = await stream(
		model,
		{ messages },
		{ apiKey: "sk-test", cacheRetention: "none", ...options, factoryOptions: { fetch } },
	).result();
	expect(message.stopReason, message.errorMessage).not.toBe("error");
	if (!body) throw new Error("Request body was not captured");
	return { body, headers, message };
}

const items = (body: Wire, key: "messages" | "input") => (body[key] ?? []) as Wire[];

// The fields @ai-sdk/openai requires and the Codex backend's events leave out.
const events = openAICodexTextEvents.map((event) => {
	if (event.type === "response.created")
		return { ...event, response: { ...(event.response as object), created_at: 1 } };
	if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
		return { ...event, output_index: 0 };
	}
	return event;
});

describe("mid-conversation effort on Anthropic Messages", () => {
	const claude = (overrides: Parameters<typeof makeModel>[0] = {}) =>
		makeModel({
			id: "claude-fable-5-1",
			npm: "@ai-sdk/anthropic",
			reasoning: true,
			maxTokens: 32_000,
			compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
			thinkingLevelMap: {
				off: null,
				minimal: "low",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: "max",
			},
			...overrides,
		});
	const reply = (model: ReturnType<typeof makeModel>, level?: string) =>
		makeAssistantMessage(model, {
			parts: [
				{ type: "thinking", thinking: "reasoning", thinkingSignature: "signature" },
				{ type: "text", text: "answer" },
			],
			thinkingLevel: "high",
			...(level === undefined ? {} : { providerThinkingLevel: level }),
		});
	const marker = (effort: string) => ({ role: "system", content: [], output_config: { effort } });
	const markers = (body: Wire) => items(body, "messages").filter((message) => message.role === "system");
	const send = (model: ReturnType<typeof makeModel>, messages: Message.Message[], options: RuntimeOptions = {}) =>
		answered(model, messages, options, textReply);

	it("replays each reply at its recorded effort and appends the current one", async () => {
		const model = claude();
		const one = makeUserMessage("one");
		const first = await send(model, [one], { reasoning: "low" });
		const second = await send(model, [one, reply(model, "low"), makeUserMessage("two")], { reasoning: "high" });

		expect(items(first.body, "messages")).toEqual([
			{ role: "user", content: [{ type: "text", text: "one" }] },
			marker("low"),
		]);
		const prefix = items(first.body, "messages");
		expect(items(second.body, "messages").slice(0, prefix.length)).toEqual(prefix);
		expect(items(second.body, "messages").at(-1)).toEqual(marker("high"));
		expect(markers(second.body)).toEqual([marker("low"), marker("high")]);
		for (const { body } of [first, second]) {
			expect(body.output_config).toEqual({ effort: "low" });
			expect(body.thinking).toEqual({
				type: "adaptive",
				display: "summarized",
				block_binding: { prefix_mismatch_behavior: "drop_block" },
			});
		}
		expect([first.message.providerThinkingLevel, second.message.providerThinkingLevel]).toEqual(["low", "high"]);
	});

	it.each(["low", "medium", "high", "xhigh", "max"] as const)("sends native effort %s as a marker", async (effort) => {
		const { body, message } = await send(claude(), [makeUserMessage("one")], { reasoning: effort });
		expect(markers(body)).toEqual([marker(effort)]);
		expect(body.output_config).toEqual({ effort: "low" });
		expect(message.providerThinkingLevel).toBe(effort);
	});

	it("keeps adaptive thinking at the default effort when off is unsupported", async () => {
		const { body, message } = await send(claude(), [makeUserMessage("one")]);
		expect(path(body, "thinking", "type")).toBe("adaptive");
		expect(path(body, "thinking", "block_binding")).toEqual({ prefix_mismatch_behavior: "drop_block" });
		expect(markers(body)).toEqual([marker("high")]);
		expect(message).toMatchObject({ thinkingLevel: "off", providerThinkingLevel: "high" });
	});

	// Anthropic rejects block_binding with disabled thinking, and markers that change level while it is disabled.
	it("sends plain disabled thinking without markers when off is supported", async () => {
		const model = claude({
			id: "claude-haiku-5-5",
			thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high" },
		});
		const { body, message } = await send(model, [
			makeUserMessage("one"),
			reply(model, "low"),
			makeUserMessage("two"),
			reply(model, "medium"),
			makeUserMessage("three"),
		]);
		expect(body.thinking).toEqual({ type: "disabled" });
		expect(body.output_config).toBeUndefined();
		expect(markers(body)).toEqual([]);
		expect(message.providerThinkingLevel).toBeUndefined();
	});

	it("adds markers only before replies this provider recorded", async () => {
		const model = claude();
		const otherProvider = { ...reply(model, "low"), provider: { ...model.provider, id: "other-provider" } };
		const otherModel = { ...reply(model, "max"), model: "claude-opus-5" };
		const { body } = await send(
			model,
			[
				makeUserMessage("one"),
				reply(model),
				makeUserMessage("two"),
				otherProvider,
				makeUserMessage("three"),
				otherModel,
				makeUserMessage("four"),
			],
			{ reasoning: "medium" },
		);
		expect(items(body, "messages").map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"system",
			"assistant",
			"user",
			"system",
		]);
		expect(markers(body)).toEqual([marker("max"), marker("medium")]);
	});

	it("leaves a model without the flag on top-level effort", async () => {
		const model = claude({ compat: { forceAdaptiveThinking: true } });
		const { body, message } = await send(
			model,
			[makeUserMessage("one"), reply(model, "low"), makeUserMessage("two")],
			{
				reasoning: "medium",
			},
		);
		expect(markers(body)).toEqual([]);
		expect(body.output_config).toEqual({ effort: "medium" });
		expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(message.providerThinkingLevel).toBe("medium");
	});

	it("sends the effort marker and thinking binding betas", async () => {
		const { headers } = await send(claude(), [makeUserMessage("one")], { reasoning: "low" });
		const betas = headers.get("anthropic-beta")?.split(",") ?? [];
		expect(betas).toContain("mid-conversation-output-config-2026-07-01");
		expect(betas).toContain("thinking-binding-controls-2026-08-01");
	});

	it("sends the markers on Copilot's Messages route", async () => {
		const model = claude({
			id: "claude-fable-5.1",
			provider: { id: "github-copilot", name: "GitHub Copilot", source: "custom", env: [] },
			npm: "@codeworksh/ai-sdk-github-copilot",
			api: { id: "claude-fable-5.1", method: "messages" },
			protocol: "github-copilot",
			providerOptionsKey: "github-copilot",
		});
		const { body } = await send(model, [makeUserMessage("one"), reply(model, "low"), makeUserMessage("two")], {
			reasoning: "high",
			apiKey: "ghu_test",
		});
		expect(markers(body)).toEqual([marker("low"), marker("high")]);
		expect(body.output_config).toEqual({ effort: "low" });
		expect(path(body, "thinking", "block_binding")).toEqual({ prefix_mismatch_behavior: "drop_block" });
	});
});

describe("mid-conversation effort on OpenAI Responses", () => {
	const gpt = (overrides: Parameters<typeof makeModel>[0] = {}) =>
		makeModel({
			id: "gpt-6-luna",
			provider: { id: "openai", name: "OpenAI", source: "custom", env: [] },
			protocol: "openai",
			npm: "@ai-sdk/openai",
			api: { id: "gpt-6-luna", method: "responses" },
			reasoning: true,
			thinkingLevelMap: { off: "none", minimal: null, xhigh: "xhigh", max: "max" },
			compat: { supportsMidConvoEffort: true },
			...overrides,
		});
	const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });
	const updates = (body: Wire) => items(body, "input").filter((item) => item.type === "configuration_update");
	const send = (model: ReturnType<typeof makeModel>, messages: Message.Message[], options: RuntimeOptions = {}) =>
		answered(model, messages, options, events);

	it("keeps reasoning.effort fixed and only appends input when the level changes", async () => {
		const model = gpt();
		const history: Message.Message[] = [makeUserMessage("one")];
		const first = await send(model, history, { reasoning: "high" });
		history.push(first.message, makeUserMessage("two"));
		const second = await send(model, history, { reasoning: "high" });
		history.push(second.message, makeUserMessage("three"));
		const third = await send(model, history, { reasoning: "low" });

		expect(items(first.body, "input")).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "one" }] },
			update("high"),
		]);
		for (const { body } of [first, second, third]) expect(path(body, "reasoning", "effort")).toBe("medium");
		expect(items(second.body, "input").slice(0, items(first.body, "input").length)).toEqual(
			items(first.body, "input"),
		);
		expect(items(third.body, "input").slice(0, items(second.body, "input").length)).toEqual(
			items(second.body, "input"),
		);
		expect(updates(third.body)).toEqual([update("high"), update("high"), update("low")]);
		expect(items(third.body, "input").at(-1)).toEqual(update("low"));
		expect([first, second, third].map(({ message }) => message.providerThinkingLevel)).toEqual([
			"high",
			"high",
			"low",
		]);
	});

	it("applies a level change made during a tool loop to the next reply", async () => {
		const model = gpt();
		const toolCall = makeAssistantMessage(model, {
			parts: [makeCompletedToolCall("call_1", "lookup")],
			thinkingLevel: "high",
			providerThinkingLevel: "high",
			stopReason: "toolUse",
		});
		const before = await send(model, [makeUserMessage("one")], { reasoning: "high" });
		const after = await send(model, [makeUserMessage("one"), toolCall], { reasoning: "low" });

		const prefix = items(before.body, "input");
		expect(items(after.body, "input").slice(0, prefix.length)).toEqual(prefix);
		expect(items(after.body, "input").slice(-2)).toEqual([
			expect.objectContaining({ type: "function_call_output", call_id: "call_1" }),
			update("low"),
		]);
		expect(after.message.providerThinkingLevel).toBe("low");
	});

	it("adds updates only before replies this model recorded with thinking on", async () => {
		const model = gpt();
		const recorded = (level: string, overrides: Partial<Message.AssistantMessage> = {}) =>
			makeAssistantMessage(model, {
				parts: [{ type: "text", text: "answer" }],
				thinkingLevel: "high",
				providerThinkingLevel: level,
				...overrides,
			});
		const { body } = await send(
			model,
			[
				makeUserMessage("one"),
				makeAssistantMessage(model, { parts: [{ type: "text", text: "answer" }], thinkingLevel: "high" }),
				makeUserMessage("two"),
				recorded("high", { provider: { ...model.provider, id: "other-provider" } }),
				makeUserMessage("three"),
				recorded("high", { model: "gpt-6-sol" }),
				makeUserMessage("four"),
				recorded("none", { thinkingLevel: "off" }),
				makeUserMessage("five"),
				recorded("xhigh"),
				makeUserMessage("six"),
			],
			{ reasoning: "low" },
		);

		expect(items(body, "input").map((item) => item.type ?? item.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"configuration_update",
			"assistant",
			"user",
			"configuration_update",
		]);
		expect(updates(body)).toEqual([update("xhigh"), update("low")]);
	});

	it.each([
		["the flag off", gpt({ compat: {} }), "low", "low"],
		["thinking off", gpt(), undefined, "none"],
	] as const)("sends the level as reasoning.effort with %s", async (_name, model, reasoning, effort) => {
		const first = await send(model, [makeUserMessage("one")], { reasoning: "high" });
		const { body, message } = await send(
			model,
			[makeUserMessage("one"), first.message, makeUserMessage("two")],
			reasoning === undefined ? {} : { reasoning },
		);
		expect(path(body, "reasoning", "effort")).toBe(effort);
		expect(updates(body)).toEqual([]);
		expect(message.providerThinkingLevel).toBe(effort);
	});
});

describe("mid-conversation effort on Codex", () => {
	const codex = (overrides: Partial<Model.Info> = {}) => ({ ...openAICodexModels()["gpt-6-luna"]!, ...overrides });
	const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });
	const updates = (body: Wire) => items(body, "input").filter((item) => item.type === "configuration_update");
	const send = (model: Model.Info, messages: Message.Message[], options: RuntimeOptions = {}) =>
		answered(model, messages, { apiKey: OPENAI_CODEX_TEST_API_KEY, ...options }, events);

	it("is flagged for GPT-6", () => {
		expect(codex().compat?.supportsMidConvoEffort).toBe(true);
	});

	it("takes the first level as the request effort and adds an update only when it changes", async () => {
		const model = codex();
		const history: Message.Message[] = [makeUserMessage("one")];
		const turns: Captured[] = [];
		for (const reasoning of ["high", "high", "low", undefined] as const) {
			const turn = await send(model, history, reasoning === undefined ? {} : { reasoning });
			turns.push(turn);
			history.push(turn.message, makeUserMessage(`after ${turns.length}`));
		}

		for (const { body } of turns) expect(path(body, "reasoning", "effort")).toBe("high");
		expect(turns.map(({ body }) => updates(body))).toEqual([
			[],
			[],
			[update("low")],
			[update("low"), update("none")],
		]);
		for (let index = 1; index < turns.length; index++) {
			const prefix = items(turns[index - 1]!.body, "input");
			expect(items(turns[index]!.body, "input").slice(0, prefix.length)).toEqual(prefix);
		}
		expect(items(turns[3]!.body, "input").at(-1)).toEqual(update("none"));
		expect(turns.map(({ message }) => message.providerThinkingLevel)).toEqual(["high", "high", "low", "none"]);
	});

	it("starts from the level the first recorded reply ran at", async () => {
		const model = codex();
		const earlier = makeAssistantMessage(model, {
			parts: [{ type: "text", text: "answer" }],
			thinkingLevel: "off",
			providerThinkingLevel: "none",
		});
		const { body } = await send(model, [makeUserMessage("one"), earlier, makeUserMessage("two")], {
			reasoning: "medium",
		});
		expect(path(body, "reasoning", "effort")).toBe("none");
		expect(updates(body)).toEqual([update("medium")]);
	});

	it("sends no updates and no effort when the model cannot turn reasoning off", async () => {
		const model = codex({ thinkingLevelMap: { ...codex().thinkingLevelMap, off: null } });
		const { body, message } = await send(model, [makeUserMessage("one")]);
		expect(body.reasoning).toBeUndefined();
		expect(updates(body)).toEqual([]);
		expect(message.providerThinkingLevel).toBeUndefined();
	});
});

describe("mid-conversation effort on Copilot", () => {
	const copilot = { id: "github-copilot", name: "GitHub Copilot", source: "custom" as const, env: [] };
	const gpt = makeModel({
		id: "gpt-6-luna",
		provider: copilot,
		npm: "@codeworksh/ai-sdk-github-copilot",
		api: { id: "gpt-6-luna", method: "responses" },
		protocol: "github-copilot",
		providerOptionsKey: "github-copilot",
		reasoning: true,
		thinkingLevelMap: { off: "none", minimal: "low", xhigh: "xhigh", max: "max" },
		compat: { supportsMidConvoEffort: true },
	});
	const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });
	const updates = (body: Wire) => items(body, "input").filter((item) => item.type === "configuration_update");
	const send = (model: Model.Info, messages: Message.Message[], options: RuntimeOptions = {}) =>
		answered(model, messages, { apiKey: "ghu_test", ...options }, events);

	it("keeps reasoning.effort fixed on the Responses route", async () => {
		const first = await send(gpt, [makeUserMessage("one")], { reasoning: "high" });
		const second = await send(gpt, [makeUserMessage("one"), first.message, makeUserMessage("two")], {
			reasoning: "low",
		});
		for (const { body } of [first, second]) expect(path(body, "reasoning", "effort")).toBe("medium");
		const prefix = items(first.body, "input");
		expect(items(second.body, "input").slice(0, prefix.length)).toEqual(prefix);
		expect(updates(second.body)).toEqual([update("high"), update("low")]);
		expect(second.message.providerThinkingLevel).toBe("low");
	});

	it("sends no updates with thinking off", async () => {
		const { body } = await send(gpt, [makeUserMessage("one")]);
		expect(updates(body)).toEqual([]);
	});

	// The trailing marker is not a turn: a user prompt stays user-initiated.
	it.each([
		["Responses", gpt, "configuration_update"],
		[
			"Messages",
			makeModel({
				id: "claude-fable-5.1",
				provider: copilot,
				npm: "@codeworksh/ai-sdk-github-copilot",
				api: { id: "claude-fable-5.1", method: "messages" },
				protocol: "github-copilot",
				providerOptionsKey: "github-copilot",
				reasoning: true,
				maxTokens: 32_000,
				compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
			}),
			"system",
		],
	] as const)("keeps a user prompt user-initiated on the %s route", async (_route, model, trailing) => {
		const reply = model.api?.method === "messages" ? textReply : events;
		const turn = await answered(model, [makeUserMessage("one")], { apiKey: "ghu_test", reasoning: "low" }, reply);
		const last = items(turn.body, model.api?.method === "messages" ? "messages" : "input").at(-1);
		expect(last?.type ?? last?.role).toBe(trailing);
		expect(turn.headers.get("x-initiator")).toBe("user");
	});
});
