import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import type { AnthropicOptions, GoogleOptions, OpenAICodexOptions, OpenAIOptions } from "../../src/llm/options.ts";
import * as Message from "../../src/message/message.ts";
import * as Model from "../../src/model/model.ts";
import { complete } from "../../src/stream.ts";
import { makeUserMessage } from "../utils/fixtures.ts";
import {
	ANTHROPIC_E2E_MODELS,
	anthropicOptions,
	describeIfAnthropic,
	describeIfGoogle,
	describeIfOpenAI,
	describeIfOpenAICodex,
	describeIfOpenRouter,
	getAnthropicModel,
	getGoogleModel,
	getOpenAICodexModel,
	getOpenAIModel,
	getOpenRouterModel,
	getText,
	googleOptions,
	OPENAI_CODEX_E2E_MODELS,
	OPENAI_E2E_MODELS,
	openaiCodexOptions,
	openaiOptions,
	OPENROUTER_E2E_MODELS,
	openrouterOptions,
	type StreamableModel,
} from "../utils/llm.ts";

type SupportedOptions = AnthropicOptions | GoogleOptions | OpenAICodexOptions | OpenAIOptions;

const RED_CIRCLE_BASE64 = readFileSync(fileURLToPath(new URL("../data/red-circle.png", import.meta.url))).toString(
	"base64",
);
const RED_CIRCLE_IMAGE: Message.ImageContent = { type: "image", data: RED_CIRCLE_BASE64, mimeType: "image/png" };

function completeToolCall(
	message: Message.AssistantMessage,
	toolCall: Message.ToolCall,
	content: Array<Message.TextContent | Message.ImageContent>,
): Message.AssistantMessage {
	const now = Date.now();
	return {
		...message,
		parts: message.parts.map((part) => {
			if (part.type !== "toolCall" || part.callID !== toolCall.callID) return part;
			return {
				...part,
				status: "completed",
				result: { content, isError: false },
				time: { ...part.time, end: now },
			} satisfies Message.ToolCallCompletedPart;
		}),
	};
}

async function completeWithTransientRetry(model: StreamableModel, context: Message.Context, options: SupportedOptions) {
	for (let attempt = 0; ; attempt++) {
		const response = await complete(model, context, options as never);
		const overloaded =
			response.errorMessage?.includes("server_is_overloaded") ||
			response.errorMessage?.includes("servers are currently overloaded");
		if (!overloaded || attempt >= 3) return response;
		await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
	}
}

async function handleToolImageResult(model: StreamableModel, options: SupportedOptions, withText: boolean) {
	expect(model.input).toContain("image");
	const toolName = withText ? "get_circle_with_description" : "get_circle";
	const prompt = withText
		? "Use the get_circle_with_description tool and tell me what you learned. Also say what color the shape is."
		: "Call the get_circle tool to get an image, then describe the shape and color you see.";

	const context: Message.Context = {
		systemPrompt: "You are a helpful assistant that uses tools when asked.",
		messages: [makeUserMessage(prompt)],
		tools: [
			Message.defineTool({
				name: toolName,
				description: withText
					? "Returns a circle image with a text description"
					: "Returns a circle image for visualization",
				parameters: Type.Object({}),
			}),
		],
	};

	const firstResponse = await completeWithTransientRetry(model, context, options);
	expect(firstResponse.stopReason, firstResponse.errorMessage).toBe("toolUse");

	const toolCall = firstResponse.parts.find((block): block is Message.ToolCall => block.type === "toolCall");
	expect(toolCall).toBeTruthy();
	if (!toolCall) throw new Error("expected tool call");
	expect(toolCall.name).toBe(toolName);

	const resultContent: Array<Message.TextContent | Message.ImageContent> = withText
		? [
				{
					type: "text",
					text: "This is a geometric shape with specific properties: it has a diameter of 100 pixels.",
				},
				RED_CIRCLE_IMAGE,
			]
		: [RED_CIRCLE_IMAGE];
	context.messages.push(completeToolCall(firstResponse, toolCall, resultContent));

	const secondResponse = await completeWithTransientRetry(model, context, options);
	expect(secondResponse.stopReason, secondResponse.errorMessage).toBe("stop");
	expect(secondResponse.errorMessage).toBeFalsy();

	const text = getText(secondResponse).toLowerCase();
	if (withText) expect(text).toMatch(/diameter|100|pixel/);
	expect(text).toContain("red");
	expect(text).toMatch(/circle|dot|disc|disk|round/);
}

const OPENROUTER_IMAGE_MODELS = OPENROUTER_E2E_MODELS.filter((id) => id !== "google/gemini-3.8-flash");

describe("Tool Results with Images", () => {
	describeIfOpenAI.each(OPENAI_E2E_MODELS)("OpenAI provider (%s)", (modelId) => {
		const options = openaiOptions({ maxTokens: 256 });

		it("should handle tool result with only image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getOpenAIModel(modelId), options, false);
		});

		it("should handle tool result with text and image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getOpenAIModel(modelId), options, true);
		});
	});

	// Chat Completions cannot carry tool result images, so they follow the tool results.
	describeIfOpenAI("OpenAI Chat Completions (gpt-6-luna)", () => {
		// gpt-6-luna takes no function tools with a reasoning effort on Chat Completions.
		const { reasoning: _, ...options } = openaiOptions({ maxTokens: 256, method: Model.APIMethodEnum.chat });

		it("should handle tool result with only image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getOpenAIModel("gpt-6-luna"), options, false);
		});

		it("should handle tool result with text and image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getOpenAIModel("gpt-6-luna"), options, true);
		});
	});

	describeIfGoogle("Google provider (gemini-4-hydrogen)", () => {
		const options = googleOptions({ maxTokens: 4_096 });

		it("should handle tool result with only image", { retry: 3, timeout: 60_000 }, async () => {
			await handleToolImageResult(await getGoogleModel(), options, false);
		});

		it("should handle tool result with text and image", { retry: 3, timeout: 60_000 }, async () => {
			await handleToolImageResult(await getGoogleModel(), options, true);
		});
	});

	describeIfAnthropic.each(ANTHROPIC_E2E_MODELS)("Anthropic provider (%s)", (modelId) => {
		const options = anthropicOptions({ maxTokens: 256, temperature: 0 });

		it("should handle tool result with only image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getAnthropicModel(modelId), options, false);
		});

		it("should handle tool result with text and image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getAnthropicModel(modelId), options, true);
		});
	});

	describeIfOpenAICodex.each(OPENAI_CODEX_E2E_MODELS)("OpenAI Codex provider (%s)", (modelId) => {
		const options = openaiCodexOptions();

		it("should handle tool result with only image", { retry: 2, timeout: 120_000 }, async () => {
			await handleToolImageResult(await getOpenAICodexModel(modelId), options, false);
		});

		it("should handle tool result with text and image", { retry: 2, timeout: 120_000 }, async () => {
			await handleToolImageResult(await getOpenAICodexModel(modelId), options, true);
		});
	});

	describeIfOpenRouter.each(OPENROUTER_IMAGE_MODELS)("OpenRouter provider (%s)", (modelId) => {
		const options = openrouterOptions();

		it("should handle tool result with only image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getOpenRouterModel(modelId), options, false);
		});

		it("should handle tool result with text and image", { retry: 3, timeout: 30000 }, async () => {
			await handleToolImageResult(await getOpenRouterModel(modelId), options, true);
		});
	});
});
