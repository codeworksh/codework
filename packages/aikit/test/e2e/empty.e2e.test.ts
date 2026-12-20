import { describe, expect, it } from "vite-plus/test";
import * as Message from "../../src/message/message.ts";
import { complete } from "../../src/stream.ts";
import { makeAssistantMessage, makeUsage, makeUserMessage } from "../utils/fixtures.ts";
import {
	ANTHROPIC_E2E_MODELS,
	anthropicOptions,
	describeIfAnthropic,
	describeIfOpenAI,
	describeIfOpenAICodex,
	describeIfOpenRouter,
	getAnthropicModel,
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

type SupportedOptions = Record<string, unknown>;

// Empty input is allowed to be rejected by the provider, but it must surface as
// a structured error response, never as a thrown exception.
function expectGracefulResponse(response: Message.AssistantMessage): void {
	expect(response).toBeDefined();
	expect(response.role).toBe("assistant");
	if (response.stopReason === "error") {
		expect(response.errorMessage).toBeTruthy();
	} else {
		expect(response.stopReason).toBe("stop");
		expect(response.errorMessage).toBeFalsy();
		expect(response.parts).toBeDefined();
	}
}

async function testEmptyParts(
	model: StreamableModel,
	parts: Message.UserMessage["parts"],
	options: SupportedOptions = {},
) {
	const message = Message.createUserMessage({ role: "user", parts, time: { created: Date.now() } });
	expectGracefulResponse(await complete(model, { messages: [message] }, options));
}

async function testEmptyAssistantMessage(model: StreamableModel, options: SupportedOptions = {}) {
	const emptyAssistant = makeAssistantMessage(model, {
		usage: makeUsage({ input: 10, totalTokens: 10 }),
	});
	const context: Message.Context = {
		messages: [makeUserMessage("Hello, how are you?"), emptyAssistant, makeUserMessage("Please respond this time.")],
	};

	const response = await complete(model, context, options);
	expectGracefulResponse(response);
	if (response.stopReason !== "error") {
		expect(response.parts.length).toBeGreaterThan(0);
	}
}

function registerEmptySuite<TModelId extends string>(
	describeIf: DescribeIf,
	providerLabel: string,
	models: readonly TModelId[],
	getModel: (modelId: TModelId) => Promise<StreamableModel>,
	options: SupportedOptions,
	timeout = 30_000,
) {
	describeIf.each(models)(`${providerLabel} Empty Messages (%s)`, (modelId) => {
		it("should handle empty content array", { retry: 3, timeout }, async () => {
			await testEmptyParts(await getModel(modelId), [], options);
		});

		it("should handle empty string content", { retry: 3, timeout }, async () => {
			await testEmptyParts(await getModel(modelId), [{ type: "text", text: "" }], options);
		});

		it("should handle whitespace-only content", { retry: 3, timeout }, async () => {
			await testEmptyParts(await getModel(modelId), [{ type: "text", text: "   \n\t  " }], options);
		});

		it("should handle empty assistant message in conversation", { retry: 3, timeout }, async () => {
			await testEmptyAssistantMessage(await getModel(modelId), options);
		});
	});
}

describe("AI Providers Empty Message Tests", () => {
	registerEmptySuite(describeIfOpenAI, "OpenAI Provider", OPENAI_E2E_MODELS, getOpenAIModel, openaiOptions());
	registerEmptySuite(
		describeIfAnthropic,
		"Anthropic Provider",
		ANTHROPIC_E2E_MODELS,
		getAnthropicModel,
		anthropicOptions(),
	);
	registerEmptySuite(
		describeIfOpenAICodex,
		"OpenAI Codex Provider",
		OPENAI_CODEX_E2E_MODELS,
		getOpenAICodexModel,
		openaiCodexOptions(),
		60_000,
	);
	registerEmptySuite(
		describeIfOpenRouter,
		"OpenRouter Provider",
		OPENROUTER_E2E_MODELS,
		getOpenRouterModel,
		openrouterOptions(),
	);
});
