import { describe, expect, it } from "vite-plus/test";
import type * as Protocol from "../../src/llm/protocol.ts";
import type * as Message from "../../src/message/message.ts";
import { complete, stream } from "../../src/stream.ts";
import { makeUserMessage } from "../utils/fixtures.ts";
import {
	ANTHROPIC_E2E_MODELS,
	anthropicOptions,
	describeIfAnthropic,
	describeIfOpenAI,
	describeIfOpenAICodex,
	describeIfOpenRouter,
	getAnthropicModel,
	getGeneratedText,
	getOpenAICodexModel,
	getOpenAIModel,
	getOpenRouterModel,
	OPENAI_CODEX_E2E_MODELS,
	OPENAI_E2E_MODELS,
	openaiCodexOptions,
	openaiOptions,
	OPENROUTER_E2E_MODELS,
	openrouterOptions,
	type DescribeIf,
	type StreamableModel,
} from "../utils/llm.ts";

type StreamOptionsWithExtras = Protocol.CommonOptions & Record<string, unknown>;

async function testAbortSignal(model: StreamableModel, options: StreamOptionsWithExtras = {}) {
	const context: Message.Context = {
		messages: [makeUserMessage("What is 15 + 27? Think step by step. Then list 100 first names.")],
		systemPrompt: "You are a helpful assistant.",
	};

	let abortFired = false;
	let text = "";
	const controller = new AbortController();
	const response = stream(model, context, { maxTokens: 512, ...options, signal: controller.signal });
	for await (const event of response) {
		if (event.type === "text.delta" || event.type === "thinking.delta") {
			text += event.delta;
		}
		if (!abortFired && text.length >= 1) {
			controller.abort();
			abortFired = true;
		}
	}
	const msg = await response.result();

	expect(abortFired).toBe(true);
	expect(msg.stopReason).toBe("aborted");
	expect(getGeneratedText(msg).length).toBeGreaterThan(0);

	context.messages.push(msg, makeUserMessage("Please continue, but only generate 5 names."));

	// Room for a thinking model's reasoning as well as the five names.
	const followUp = await complete(model, context, { maxTokens: 2048, ...options });
	expect(followUp.stopReason).toBe("stop");
	expect(getGeneratedText(followUp).length).toBeGreaterThan(0);
}

async function testImmediateAbort(model: StreamableModel, options: StreamOptionsWithExtras = {}) {
	const controller = new AbortController();
	controller.abort();

	const response = await complete(
		model,
		{ messages: [makeUserMessage("Hello")] },
		{ ...options, signal: controller.signal },
	);
	expect(response.stopReason).toBe("aborted");
}

async function testAbortThenNewMessage(model: StreamableModel, options: StreamOptionsWithExtras = {}) {
	const controller = new AbortController();
	controller.abort();

	const context: Message.Context = { messages: [makeUserMessage("Hello, how are you?")] };
	const abortedResponse = await complete(model, context, { ...options, signal: controller.signal });
	expect(abortedResponse.stopReason).toBe("aborted");
	expect(getGeneratedText(abortedResponse).length).toBe(0);

	context.messages.push(abortedResponse, makeUserMessage("What is 2 + 2?"));

	// Some endpoints reason regardless of what is asked for, and those tokens come
	// out of this cap, so it has to cover more than the answer alone.
	const followUp = await complete(model, context, { maxTokens: 512, ...options });
	expect(followUp.stopReason).toBe("stop");
	expect(getGeneratedText(followUp).length).toBeGreaterThan(0);
}

function registerAbortSuite<TModelId extends string>(
	describeIf: DescribeIf,
	providerLabel: string,
	models: readonly TModelId[],
	getModel: (modelId: TModelId) => Promise<StreamableModel>,
	options: StreamOptionsWithExtras,
	timeout = 30_000,
) {
	describeIf.each(models)(`${providerLabel} (%s)`, (modelId) => {
		it("should abort mid-stream", { retry: 3, timeout }, async () => {
			await testAbortSignal(await getModel(modelId), options);
		});

		it("should handle immediate abort", { retry: 3, timeout }, async () => {
			await testImmediateAbort(await getModel(modelId), options);
		});

		it("should handle abort then new message", { retry: 3, timeout }, async () => {
			await testAbortThenNewMessage(await getModel(modelId), options);
		});
	});
}

describe("AI Provider Abort Tests", () => {
	registerAbortSuite(
		describeIfAnthropic,
		"Anthropic provider",
		ANTHROPIC_E2E_MODELS,
		getAnthropicModel,
		anthropicOptions(),
	);
	registerAbortSuite(describeIfOpenAI, "OpenAI provider", OPENAI_E2E_MODELS, getOpenAIModel, openaiOptions());
	registerAbortSuite(
		describeIfOpenAICodex,
		"OpenAI Codex provider",
		OPENAI_CODEX_E2E_MODELS,
		getOpenAICodexModel,
		openaiCodexOptions(),
		60_000,
	);
	registerAbortSuite(
		describeIfOpenRouter,
		"OpenRouter provider",
		OPENROUTER_E2E_MODELS,
		getOpenRouterModel,
		openrouterOptions(),
	);
});
