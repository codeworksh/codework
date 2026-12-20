import type { Warning } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { RuntimeOptions } from "../src/llm/options.ts";
import * as Model from "../src/model/model.ts";
import { stream } from "../src/stream.ts";
import { makeModel, makeUserMessage } from "./utils/fixtures.ts";
import { openAICodexTextEvents } from "./utils/openai-codex.ts";

const responsesEvents = openAICodexTextEvents.map((event) => {
	if (event.type === "response.created") {
		return { ...event, response: { ...(event.response as object), created_at: 1 } };
	}
	if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
		return { ...event, output_index: 0 };
	}
	return event;
});

function openAIModel(id: string, method?: Model.APIMethodEnum, reasoning = true, compat?: Model.Compatibility) {
	return makeModel({
		id,
		provider: { id: "openai", name: "OpenAI", source: "api", env: ["OPENAI_API_KEY"] },
		protocol: Model.KnownProviderEnum.openai,
		npm: "@ai-sdk/openai",
		providerOptionsKey: "openai",
		reasoning,
		...(method ? { api: { id, url: "https://api.openai.com/v1", method } } : {}),
		...(compat ? { compat } : {}),
	});
}

async function captureOpenAI(model: ReturnType<typeof openAIModel>, options: RuntimeOptions) {
	let body: Record<string, unknown> | undefined;
	const warnings: Warning[] = [];
	const previousLogger = globalThis.AI_SDK_LOG_WARNINGS;
	globalThis.AI_SDK_LOG_WARNINGS = ({ warnings: emitted }) => warnings.push(...emitted);
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
		if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
		body = JSON.parse(init.body) as Record<string, unknown>;
		if (url.endsWith("/chat/completions")) {
			const sse =
				`data: ${JSON.stringify({ id: "chatcmpl-1", model: model.id, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n` +
				"data: [DONE]\n\n";
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}
		const sse = responsesEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	try {
		const message = await stream(
			model,
			{ messages: [makeUserMessage("hi")] },
			{ apiKey: "sk-test", ...options, factoryOptions: { fetch } },
		).result();
		expect(message.stopReason, message.errorMessage).not.toBe("error");
		if (!body) throw new Error("Request body was not captured");
		return { body, warnings };
	} finally {
		globalThis.AI_SDK_LOG_WARNINGS = previousLogger;
	}
}

describe("OpenAI prompt cache options", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("sends prompt_cache_options without warnings on GPT-5.6+ Responses models", async () => {
		const short = await captureOpenAI(openAIModel("gpt-6-luna"), { cacheRetention: "short", sessionId: "sess-1" });
		expect(short.body.prompt_cache_key).toBe("sess-1");
		expect(short.body.prompt_cache_options).toEqual({ ttl: "30m" });
		expect(short.body).not.toHaveProperty("prompt_cache_retention");
		expect(short.warnings).toEqual([]);

		const gpt56 = await captureOpenAI(openAIModel("gpt-5.6-luna"), { cacheRetention: "short" });
		expect(gpt56.body.prompt_cache_options).toEqual({ ttl: "30m" });
		expect(gpt56.body).not.toHaveProperty("prompt_cache_retention");
		expect(gpt56.warnings).toEqual([]);

		const long = await captureOpenAI(openAIModel("gpt-6.2-astra"), { cacheRetention: "long" });
		expect(long.body.prompt_cache_options).toEqual({ ttl: "12h" });
		expect(long.body).not.toHaveProperty("prompt_cache_retention");
		expect(long.warnings).toEqual([]);
	});

	it("caps GPT-6 Chat Completions prompt_cache_options ttl at 30m without warnings", async () => {
		const short = await captureOpenAI(openAIModel("gpt-6-luna", Model.APIMethodEnum.chat), {
			cacheRetention: "short",
		});
		expect(short.body.prompt_cache_options).toEqual({ ttl: "30m" });
		expect(short.body).not.toHaveProperty("prompt_cache_retention");
		expect(short.warnings).toEqual([]);

		const long = await captureOpenAI(openAIModel("gpt-6-luna", Model.APIMethodEnum.chat), {
			cacheRetention: "long",
		});
		expect(long.body.prompt_cache_options).toEqual({ ttl: "30m" });
		expect(long.body).not.toHaveProperty("prompt_cache_retention");
		expect(long.warnings).toEqual([]);
	});

	it("keeps prompt_cache_retention for pre-GPT-5.6 models", async () => {
		const short = await captureOpenAI(openAIModel("gpt-5.4"), { cacheRetention: "short", sessionId: "sess-2" });
		expect(short.body.prompt_cache_key).toBe("sess-2");
		expect(short.body.prompt_cache_retention).toBe("in_memory");
		expect(short.body).not.toHaveProperty("prompt_cache_options");
		expect(short.warnings).toEqual([]);

		const long = await captureOpenAI(openAIModel("gpt-4.1", undefined, false), { cacheRetention: "long" });
		expect(long.body.prompt_cache_retention).toBe("24h");
		expect(long.body).not.toHaveProperty("prompt_cache_options");
		expect(long.warnings).toEqual([]);
	});

	it("omits cache options when cacheRetention is none or unset", async () => {
		const disabled = await captureOpenAI(openAIModel("gpt-6-luna"), { cacheRetention: "none", sessionId: "sess-3" });
		expect(disabled.body).not.toHaveProperty("prompt_cache_key");
		expect(disabled.body).not.toHaveProperty("prompt_cache_options");
		expect(disabled.body).not.toHaveProperty("prompt_cache_retention");

		const unset = await captureOpenAI(openAIModel("gpt-6-luna"), { sessionId: "sess-4" });
		expect(unset.body.prompt_cache_key).toBe("sess-4");
		expect(unset.body).not.toHaveProperty("prompt_cache_options");
		expect(unset.body).not.toHaveProperty("prompt_cache_retention");
	});

	it("prefers catalog compat.supportsPromptCacheOptions over the model ID", async () => {
		const daybreak = await captureOpenAI(
			openAIModel("gpt-daybreak-red-latest", undefined, true, { supportsPromptCacheOptions: true }),
			{ cacheRetention: "long" },
		);
		expect(daybreak.body.prompt_cache_options).toEqual({ ttl: "12h" });
		expect(daybreak.body).not.toHaveProperty("prompt_cache_retention");

		const overridden = await captureOpenAI(
			openAIModel("gpt-5.6-luna", undefined, true, { supportsPromptCacheOptions: false }),
			{ cacheRetention: "short" },
		);
		expect(overridden.body.prompt_cache_retention).toBe("in_memory");
		expect(overridden.body).not.toHaveProperty("prompt_cache_options");
		expect(overridden.warnings).toEqual([]);
	});

	it("falls back to Model.usesOpenAIPromptCacheOptionsById when compat is absent", async () => {
		const hyphenated = await captureOpenAI(openAIModel("neon/gpt-5-6-luna"), { cacheRetention: "short" });
		expect(hyphenated.body.prompt_cache_options).toEqual({ ttl: "30m" });
		expect(hyphenated.body).not.toHaveProperty("prompt_cache_retention");

		const prefixed = await captureOpenAI(openAIModel("openai/gpt-6.3-astra"), { cacheRetention: "long" });
		expect(prefixed.body.prompt_cache_options).toEqual({ ttl: "12h" });
		expect(prefixed.body).not.toHaveProperty("prompt_cache_retention");

		const dated = await captureOpenAI(openAIModel("gpt-5-2025-08-07"), { cacheRetention: "short" });
		expect(dated.body.prompt_cache_retention).toBe("in_memory");
		expect(dated.body).not.toHaveProperty("prompt_cache_options");

		expect(Model.usesOpenAIPromptCacheOptionsById("gpt-5.6-luna")).toBe(true);
		expect(Model.usesOpenAIPromptCacheOptionsById("gpt-5-6-luna")).toBe(true);
		expect(Model.usesOpenAIPromptCacheOptionsById("gpt-6-luna")).toBe(true);
		expect(Model.usesOpenAIPromptCacheOptionsById("openai/gpt-6.3-astra")).toBe(true);
		expect(Model.usesOpenAIPromptCacheOptionsById("gpt-5.5")).toBe(false);
		expect(Model.usesOpenAIPromptCacheOptionsById("gpt-5-2025-08-07")).toBe(false);
		expect(Model.usesOpenAIPromptCacheOptionsById("gpt-daybreak-red-latest")).toBe(false);
	});

	it("captures and replays assistant itemId and phase on direct OpenAI Responses", async () => {
		const model = openAIModel("gpt-6.3-astra");
		const bodies: Array<Record<string, unknown>> = [];
		const turn1Events = [
			{ type: "response.created", response: { id: "resp_1", model: "gpt-6.3-astra", created_at: 1 } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_oai_phase",
					role: "assistant",
					status: "in_progress",
					phase: "commentary",
					content: [],
				},
			},
			{
				type: "response.output_text.delta",
				item_id: "msg_oai_phase",
				output_index: 0,
				content_index: 0,
				delta: "Working",
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_oai_phase",
					role: "assistant",
					status: "completed",
					phase: "commentary",
					content: [{ type: "output_text", text: "Working", annotations: [] }],
				},
			},
			{
				type: "response.completed",
				response: {
					id: "resp_1",
					model: "gpt-6.3-astra",
					status: "completed",
					usage: { input_tokens: 10, output_tokens: 5 },
				},
			},
		];
		const sse = (events: Array<Record<string, unknown>>) =>
			new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		let call = 0;
		const fetch: typeof globalThis.fetch = async (_input, init) => {
			if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
			bodies.push(JSON.parse(init.body) as Record<string, unknown>);
			call++;
			return sse(call === 1 ? turn1Events : responsesEvents);
		};

		const first = await stream(
			model,
			{ messages: [makeUserMessage("start")] },
			{ apiKey: "sk-test", factoryOptions: { fetch } },
		).result();
		expect(first.stopReason, first.errorMessage).toBe("stop");
		expect(first.parts[0]).toMatchObject({
			type: "text",
			text: "Working",
			textSignature: JSON.stringify({ v: 1, id: "msg_oai_phase", phase: "commentary" }),
		});

		const second = await stream(
			model,
			{ messages: [makeUserMessage("start"), first, makeUserMessage("continue")] },
			{ apiKey: "sk-test", factoryOptions: { fetch } },
		).result();
		expect(second.stopReason, second.errorMessage).toBe("stop");
		expect(bodies[1]?.input).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				content: "Working",
				phase: "commentary",
			}),
		);
	});
});
