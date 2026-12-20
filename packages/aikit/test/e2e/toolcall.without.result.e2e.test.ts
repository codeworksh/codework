import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import type * as Protocol from "../../src/llm/protocol.ts";
import * as Message from "../../src/message/message.ts";
import { complete } from "../../src/stream.ts";
import { makeUserMessage } from "../utils/fixtures.ts";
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
	getText,
	OPENAI_CODEX_E2E_MODELS,
	OPENAI_E2E_MODELS,
	openaiCodexOptions,
	openaiOptions,
	OPENROUTER_E2E_MODELS,
	openrouterOptions,
	type StreamableModel,
} from "../utils/llm.ts";
import { expectAssistantToolUseMessage } from "../utils/message.ts";

type StreamOptionsWithExtras = Protocol.CommonOptions & Record<string, unknown>;

const calculateTool = Message.defineTool({
	name: "calculate",
	description: "Evaluate mathematical expressions",
	parameters: Type.Object({
		expression: Type.String({ description: "The mathematical expression to evaluate" }),
	}),
});

async function testToolCallWithoutResult(model: StreamableModel, options: StreamOptionsWithExtras = {}) {
	const context: Message.Context = {
		systemPrompt: "You are a helpful assistant. Use the calculate tool when asked to perform calculations.",
		messages: [makeUserMessage("Please calculate 25 * 18 using the calculate tool.")],
		tools: [calculateTool],
	};

	const firstResponse = await complete(model, context, options);
	context.messages.push(firstResponse);

	const toolCalls = expectAssistantToolUseMessage(firstResponse);
	for (const toolCall of toolCalls) {
		expect(toolCall.name).toBe("calculate");
	}

	// Follow up without resolving the pending tool call to verify synthetic result handling.
	context.messages.push(makeUserMessage("Never mind, just tell me what is 2+2?"));

	const secondResponse = await complete(model, context, options);
	expect(secondResponse.stopReason, secondResponse.errorMessage).not.toBe("error");
	expect(secondResponse.parts.length).toBeGreaterThan(0);

	const textContent = getText(secondResponse);
	const newToolCalls = secondResponse.parts.filter((block): block is Message.ToolCall => block.type === "toolCall");
	expect(newToolCalls.length > 0 || textContent.length > 0).toBe(true);
	expect(["stop", "toolUse"]).toContain(secondResponse.stopReason);
}

describe("Tool Call Without Result Tests", () => {
	describeIfAnthropic.each(ANTHROPIC_E2E_MODELS)("Anthropic Provider (%s)", (modelId) => {
		const options = anthropicOptions();

		it("should tolerate tool calls without corresponding tool results", { retry: 3, timeout: 30000 }, async () => {
			const model = await getAnthropicModel(modelId);
			await testToolCallWithoutResult(model, options);
		});
	});

	describeIfOpenAI.each(OPENAI_E2E_MODELS)("OpenAI Provider (%s)", (modelId) => {
		const options = openaiOptions();

		it("should tolerate tool calls without corresponding tool results", { retry: 3, timeout: 30000 }, async () => {
			const model = await getOpenAIModel(modelId);
			await testToolCallWithoutResult(model, options);
		});
	});

	describeIfOpenAICodex.each(OPENAI_CODEX_E2E_MODELS)("OpenAI Codex Provider (%s)", (modelId) => {
		const options = openaiCodexOptions();

		it("should tolerate tool calls without corresponding tool results", { retry: 3, timeout: 120_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await testToolCallWithoutResult(model, options);
		});
	});

	describeIfOpenRouter.each(OPENROUTER_E2E_MODELS)("OpenRouter Provider (%s)", (modelId) => {
		const options = openrouterOptions();

		it("should tolerate tool calls without corresponding tool results", { retry: 3, timeout: 30000 }, async () => {
			const model = await getOpenRouterModel(modelId);
			await testToolCallWithoutResult(model, options);
		});
	});
});
