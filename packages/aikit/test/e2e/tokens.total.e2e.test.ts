/** `usage.totalTokens` equals `input + output + cacheRead + cacheWrite` across cached turns. */
import { describe, expect, it } from "vite-plus/test";
import type * as Protocol from "../../src/llm/protocol.ts";
import type * as Message from "../../src/message/message.ts";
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
	OPENAI_CODEX_E2E_MODELS,
	OPENAI_E2E_MODELS,
	openaiCodexOptions,
	openaiOptions,
	OPENROUTER_E2E_MODELS,
	openrouterOptions,
	type StreamableModel,
} from "../utils/llm.ts";

type Usage = Message.AssistantMessage["usage"];
type StreamOptionsWithExtras = Protocol.CommonOptions & Record<string, unknown>;

// Claude Haiku 4.5 requires at least 4,096 tokens for prompt caching.
const LONG_SYSTEM_PROMPT = `You are a helpful assistant. Be concise in your responses.

Here is some additional context that makes this system prompt long enough to trigger caching:

${Array(100)
	.fill(
		"Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris.",
	)
	.join("\n\n")}

Remember: Always be helpful and concise.`;

async function testTotalTokensWithCache(
	model: StreamableModel,
	options: StreamOptionsWithExtras = {},
): Promise<{ first: Usage; second: Usage }> {
	const context1: Message.Context = {
		systemPrompt: LONG_SYSTEM_PROMPT,
		messages: [makeUserMessage("What is 2 + 2? Reply with just the number.")],
	};
	const response1 = await complete(model, context1, options);
	expect(response1.stopReason, response1.errorMessage).toBe("stop");

	const context2: Message.Context = {
		systemPrompt: LONG_SYSTEM_PROMPT,
		messages: [...context1.messages, response1, makeUserMessage("What is 3 + 3? Reply with just the number.")],
	};
	const response2 = await complete(model, context2, options);
	expect(response2.stopReason, response2.errorMessage).toBe("stop");

	return { first: response1.usage, second: response2.usage };
}

function assertTotalTokensEqualsComponents(usage: Usage) {
	expect(usage.totalTokens).toBe(usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
}

describe("totalTokens field", () => {
	describeIfAnthropic.each(ANTHROPIC_E2E_MODELS)("Anthropic (%s)", (modelId) => {
		it("should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const { first, second } = await testTotalTokensWithCache(
				await getAnthropicModel(modelId),
				anthropicOptions({ cacheRetention: "short" }),
			);
			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
			expect(second.cacheRead > 0 || second.cacheWrite > 0 || first.cacheWrite > 0).toBe(true);
		});
	});

	describeIfOpenAI.each(OPENAI_E2E_MODELS)("OpenAI (%s)", (modelId) => {
		it("should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const { first, second } = await testTotalTokensWithCache(await getOpenAIModel(modelId), openaiOptions());
			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	describeIfOpenAICodex.each(OPENAI_CODEX_E2E_MODELS)("OpenAI Codex (%s)", (modelId) => {
		it("should return totalTokens equal to sum of components", { retry: 3, timeout: 120000 }, async () => {
			const { first, second } = await testTotalTokensWithCache(
				await getOpenAICodexModel(modelId),
				openaiCodexOptions({ sessionId: `aikit-e2e-${Date.now()}` }),
			);
			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	describeIfOpenRouter.each(OPENROUTER_E2E_MODELS)("OpenRouter (%s)", (modelId) => {
		it("should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const { first, second } = await testTotalTokensWithCache(
				await getOpenRouterModel(modelId),
				openrouterOptions(),
			);
			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});
});
