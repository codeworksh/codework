import dedent from "dedent";
import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import type * as Protocol from "../../src/llm/protocol.ts";
import type * as Message from "../../src/message/message.ts";
import type * as Model from "../../src/model/model.ts";
import { complete } from "../../src/stream.ts";
import { makeAssistantMessage, makeCompletedToolCall, makeUserMessage } from "../utils/fixtures.ts";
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

type StreamOptionsWithExtras = Protocol.CommonOptions & Record<string, unknown>;

const emptySchema = Type.Object({});

function createToolResultContext(
	model: Model.Info,
	toolCallId: string,
	resultText: string,
	followUp: string,
): Message.Context {
	return {
		systemPrompt: "You are a helpful assistant.",
		messages: [
			makeUserMessage("Use the test_tool tool"),
			makeAssistantMessage(model, {
				stopReason: "toolUse",
				parts: [makeCompletedToolCall(toolCallId, "test_tool", [{ type: "text", text: resultText }])],
			}),
			makeUserMessage(followUp),
		],
		tools: [{ name: "test_tool", description: "A test tool", parameters: emptySchema }],
	};
}

/**
 * Providers reject requests whose JSON contains unpaired UTF-16 surrogates
 * (e.g. Anthropic's "no low surrogate in string"). Both valid non-BMP emoji and
 * intentionally unpaired surrogates in tool results must survive round-tripping.
 */
async function expectToolResultAccepted(
	model: StreamableModel,
	options: StreamOptionsWithExtras,
	toolCallId: string,
	resultText: string,
	followUp: string,
) {
	const response = await complete(model, createToolResultContext(model, toolCallId, resultText, followUp), options);
	expect(response.stopReason).not.toBe("error");
	expect(response.errorMessage).toBeFalsy();
	expect(response.parts.length).toBeGreaterThan(0);
}

const EMOJI_TEXT = dedent`
	Test with emoji 🙈 and other characters:
	- Monkey emoji: 🙈
	- Thumbs up: 👍
	- Heart: ❤️
	- Thinking face: 🤔
	- Rocket: 🚀
	- Mixed text: करें चाय पे चर्चा 🙈
	- Japanese: こんにちは
	- Chinese: 你好
	- Mathematical symbols: ∑∫∂√
	- Special quotes: "curly" 'quotes'
`;

const UNPAIRED_SURROGATE_TEXT = `Text with unpaired surrogate: ${String.fromCharCode(0xd83d)} <- should be sanitized`;

function registerUnicodeSuite<TModelId extends string>(
	describeIf: DescribeIf,
	providerLabel: string,
	models: readonly TModelId[],
	getModel: (modelId: TModelId) => Promise<StreamableModel>,
	options: StreamOptionsWithExtras,
	timeout = 30_000,
) {
	describeIf.each(models)(`${providerLabel} Unicode Handling (%s)`, (modelId) => {
		it("should handle emoji in tool results", { retry: 3, timeout }, async () => {
			await expectToolResultAccepted(await getModel(modelId), options, "test_1", EMOJI_TEXT, "Summarize briefly.");
		});

		it("should handle unpaired high surrogate (0xD83D) in tool results", { retry: 3, timeout }, async () => {
			await expectToolResultAccepted(
				await getModel(modelId),
				options,
				"test_2",
				UNPAIRED_SURROGATE_TEXT,
				"What did the tool return?",
			);
		});
	});
}

describe("AI Providers Unicode Surrogate Pair Tests", () => {
	registerUnicodeSuite(
		describeIfAnthropic,
		"Anthropic Provider",
		ANTHROPIC_E2E_MODELS,
		getAnthropicModel,
		anthropicOptions(),
	);
	registerUnicodeSuite(describeIfOpenAI, "OpenAI Provider", OPENAI_E2E_MODELS, getOpenAIModel, openaiOptions());
	registerUnicodeSuite(
		describeIfOpenAICodex,
		"OpenAI Codex Provider",
		OPENAI_CODEX_E2E_MODELS,
		getOpenAICodexModel,
		openaiCodexOptions(),
		60_000,
	);
	registerUnicodeSuite(
		describeIfOpenRouter,
		"OpenRouter Provider",
		OPENROUTER_E2E_MODELS,
		getOpenRouterModel,
		openrouterOptions(),
	);
});
