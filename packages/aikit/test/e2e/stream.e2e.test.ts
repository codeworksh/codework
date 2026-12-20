import type { Warning } from "ai";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import * as Protocol from "../../src/llm/protocol.ts";
import { packageForModel } from "../../src/llm/registry.ts";
import * as Message from "../../src/message/message.ts";
import * as Model from "../../src/model/model.ts";
import { stream } from "../../src/stream.ts";
import { StringEnum } from "../../src/utils/helpers.ts";
import {
	ANTHROPIC_E2E_MODELS,
	anthropicOptions,
	anthropicThinkingLevel,
	describeIfAnthropic,
	describeIfOpenAI,
	describeIfOpenAICodex,
	describeIfOpenRouter,
	OPENROUTER_E2E_MODELS,
	getAnthropicModel,
	getOpenAICodexModel,
	getOpenAIModel,
	getOpenRouterModel,
	OPENAI_CODEX_E2E_MODELS,
	OPENAI_E2E_MODELS,
	getText,
	openaiCodexOptions,
	openaiOptions,
	openrouterOptions,
	type StreamableModel,
} from "../utils/llm.ts";
import { expectAssistantToolUseMessage, expectToolCallPart, expectValidToolCall } from "../utils/message.ts";

async function basicTextGeneration<TOptions extends Protocol.CommonOptions>(model: StreamableModel, options: TOptions) {
	const context = {
		systemPrompt: "You are a helpful assistant. Be concise.",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: {
					created: Date.now(),
				},
				parts: [
					{
						type: "text",
						text: "Reply with exactly: Hello test successful",
					},
				],
			}),
		],
	};
	const response = await stream.complete(model, context, options);

	expect(response.role).toBe("assistant");
	expect(response.provider.id).toBe(model.provider.id);
	expect(response.model).toBe(model.id);
	expect(response.usage.input + response.usage.cacheRead).toBeGreaterThan(0);
	expect(response.usage.output).toBeGreaterThan(0);
	expect(response.errorMessage).toBeFalsy();
	expect(response.parts.length).toBeGreaterThan(0);
	expect(getText(response)).toContain("Hello test successful");
}

// Calculator tool definition (same as examples)
// Note: Using StringEnum helper because Google's API doesn't support anyOf/const patterns
// that Type.Enum generates. Google requires { type: "string", enum: [...] } format.
const calculatorSchema = Type.Object({
	a: Type.Number({ description: "First number" }),
	b: Type.Number({ description: "Second number" }),
	operation: StringEnum(["add", "subtract", "multiply", "divide"], {
		description: "The operation to perform. One of 'add', 'subtract', 'multiply', 'divide'.",
	}),
});

const calculatorTool = Message.defineTool({
	name: "math_operation",
	description: "The operation to perform. One of `add`, `subtract`, `multiply`, `divide`",
	parameters: calculatorSchema,
});

async function handleToolCall<TOptions extends Protocol.CommonOptions>(model: StreamableModel, options: TOptions) {
	const context: Message.Context = {
		systemPrompt: "You are helpful assistant that uses tools when asked",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: {
					created: Date.now(),
				},
				parts: [
					{
						type: "text",
						text: "Calculate 15 + 27 using `math_operation` tool.",
					},
				],
			}),
		],
		tools: [calculatorTool],
	};

	const s = stream(model, context, options);
	let hasToolStart = false;
	let hasToolDelta = false;
	let hasToolEnd = false;
	let hasToolFinal = false;
	let accumulatedToolArgs = "";
	let index: number | undefined;
	let callId: string | undefined;

	for await (const event of s) {
		if (event.type === "toolcall.start") {
			hasToolStart = true;
			const toolCall = expectToolCallPart(event.partial.parts, event.partIndex);
			index = event.partIndex;
			expect(toolCall.name).toBe("math_operation");
			expect(toolCall.callID).toBeTruthy();
			callId = toolCall.callID;
		}
		if (event.type === "toolcall.delta") {
			hasToolDelta = true;
			const toolCall = expectToolCallPart(event.partial.parts, event.partIndex);
			if (index !== undefined) expect(event.partIndex).toBe(index); // must be the same parts index
			expect(toolCall.name).toBe("math_operation");
			accumulatedToolArgs += event.delta;
			// Check that we have a parsed arguments object during streaming
			expect(toolCall.arguments).toBeDefined();
			expect(typeof toolCall.arguments).toBe("object");
			// The arguments should be partially populated as we stream
			// At minimum it should be an empty object, never undefined
			expect(toolCall.arguments).not.toBeNull();
			expect(toolCall.callID).toEqual(callId); // must have same call ID
		}
		if (event.type === "toolcall.end") {
			hasToolEnd = true;
			const toolCall = expectToolCallPart(event.partial.parts, event.partIndex);
			if (index !== undefined) expect(event.partIndex).toBe(index);
			expect(toolCall.name).toBe("math_operation");
			if (accumulatedToolArgs) expect(() => JSON.parse(accumulatedToolArgs)).not.toThrow();
			expect(toolCall.arguments).not.toBeUndefined();
			expect(toolCall.arguments["a"]).toBe(15);
			expect(toolCall.arguments["b"]).toBe(27);
			expect(toolCall.arguments["operation"]).oneOf(["add", "subtract", "multiply", "divide"]);
		}
		if (event.type === "toolcall.final") {
			hasToolFinal = true;
			const toolCall = event.toolCall;
			expectValidToolCall(toolCall);
			expect(toolCall.name).toBe("math_operation");
			if (callId) expect(toolCall.callID).toBe(callId);
			expect(toolCall.arguments["a"]).toBe(15);
			expect(toolCall.arguments["b"]).toBe(27);
			expect(toolCall.arguments["operation"]).oneOf(["add", "subtract", "multiply", "divide"]);
		}
	}

	expect(hasToolFinal).toBe(true);
	if (hasToolStart || hasToolDelta || hasToolEnd) {
		expect(hasToolStart).toBe(true);
		expect(hasToolDelta).toBe(true);
		expect(hasToolEnd).toBe(true);
	}

	const response = await s.result();
	const toolCalls = expectAssistantToolUseMessage(response);
	expect(toolCalls.some((toolCall) => toolCall.name === "math_operation")).toBe(true);
}

async function handleThinking<TOptions extends Protocol.CommonOptions>(model: StreamableModel, options: TOptions) {
	let thinkingStarted = false;
	let thinkingChunks = "";
	let thinkingCompleted = false;

	const context: Message.Context = {
		systemPrompt: "You are helpful assistant",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: {
					created: Date.now(),
				},
				parts: [
					{
						type: "text",
						text: `Think long and hard about ${(Math.random() * 255) | 0} + 27. Think step by step. Then output the result.`,
					},
				],
			}),
		],
	};

	const s = stream(model, context, options);

	for await (const event of s) {
		if (event.type === "thinking.start") {
			thinkingStarted = true;
		} else if (event.type === "thinking.delta") {
			thinkingChunks += event.delta;
		} else if (event.type === "thinking.end") {
			thinkingCompleted = true;
		}
	}

	const response = await s.result();
	const thinkingBlocks = response.parts.filter((part): part is Message.ThinkingContent => part.type === "thinking");
	const hasThinkingContent =
		thinkingChunks.length > 0 ||
		thinkingBlocks.some((block) => block.thinking.length > 0 || Boolean(block.thinkingSignature));

	expect(response.stopReason, `Error: ${response.errorMessage}`).toBe("stop");
	expect(thinkingStarted).toBe(true);
	expect(hasThinkingContent).toBe(true);
	expect(thinkingCompleted).toBe(true);
	expect(thinkingBlocks.length).toBeGreaterThan(0);
}

async function handleStreaming<TOptions extends Protocol.CommonOptions>(model: StreamableModel, options: TOptions) {
	let textStarted = false;
	let textChunks = "";
	let textCompleted = false;

	const context: Message.Context = {
		systemPrompt: "You are helpful assistant",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: {
					created: Date.now(),
				},
				parts: [
					{
						type: "text",
						text: "Count from 1 to 3",
					},
				],
			}),
		],
	};

	const s = stream(model, context, options);

	for await (const event of s) {
		if (event.type === "text.start") {
			textStarted = true;
		} else if (event.type === "text.delta") {
			textChunks += event.delta;
		} else if (event.type === "text.end") {
			textCompleted = true;
		}
	}

	const response = await s.result();

	expect(textStarted).toBe(true);
	expect(textChunks.length).toBeGreaterThan(0);
	expect(textCompleted).toBe(true);
	expect(response.parts.some((b) => b.type === "text")).toBeTruthy();
}

async function handleMultiTurn<TOptions extends Protocol.CommonOptions>(model: StreamableModel, options: TOptions) {
	const context: Message.Context = {
		systemPrompt: "You are a helpful assistant that can use tools to answer questions.",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: {
					created: Date.now(),
				},
				parts: [
					{
						type: "text",
						text: "Think about this briefly, then calculate 42 * 17 and 453 + 434 using the math_operation tool.",
					},
				],
			}),
		],
		tools: [calculatorTool],
	};

	let allTextContent = "";
	let hasSeenThinking = false;
	let hasSeenToolCalls = false;
	const maxTurns = 5; // Prevent infinite loops

	for (let turn = 0; turn < maxTurns; turn++) {
		const response = await stream.complete(model, context, options);
		expect(response.stopReason, `Error: ${response.errorMessage}`).not.toBe("error");

		// Process content blocks
		let hasPendingToolCalls = false;
		for (const [partIndex, block] of response.parts.entries()) {
			if (block.type === "text") {
				allTextContent += block.text;
			} else if (block.type === "thinking") {
				hasSeenThinking = true;
			} else if (block.type === "toolCall") {
				hasSeenToolCalls = true;

				// Process the tool call
				expect(block.name).toBe("math_operation");
				expect(block.callID).toBeTruthy();
				expect(block.arguments).toBeTruthy();

				if (block.status !== "pending" && block.status !== "running") continue;

				hasPendingToolCalls = true;
				const a = Number(block.arguments.a);
				const b = Number(block.arguments.b);
				const operation = String(block.arguments.operation);
				let result: number;
				switch (operation) {
					case "add":
						result = a + b;
						break;
					case "multiply":
						result = a * b;
						break;
					default:
						result = 0;
				}

				const completedToolCall: Message.ToolCallCompletedPart = {
					...block,
					status: "completed",
					result: {
						content: [{ type: "text", text: `${result}` }],
						isError: false,
					},
					time: {
						start: block.time.start,
						end: Date.now(),
					},
				};
				response.parts[partIndex] = completedToolCall;
			}
		}

		// Add the assistant response, including completed tool results, to context
		context.messages.push(response);

		if (response.stopReason === "stop" || !hasPendingToolCalls) {
			break;
		}
	}

	// Verify we got either thinking content or tool calls (or both)
	expect(hasSeenThinking || hasSeenToolCalls).toBe(true);

	// The accumulated text should reference both calculations
	expect(allTextContent).toBeTruthy();
	expect(allTextContent.includes("714")).toBe(true);
	expect(allTextContent.includes("887")).toBe(true);
}

async function handleOpenAIReasoningReplay<TOptions extends Protocol.CommonOptions>(
	model: StreamableModel,
	options: TOptions,
) {
	const context: Message.Context = {
		systemPrompt: "Reason briefly before answering. Keep the final answer concise.",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: { created: Date.now() },
				parts: [{ type: "text", text: "What is 17 multiplied by 19?" }],
			}),
		],
	};
	const warnings: Warning[] = [];
	const previousLogger = globalThis.AI_SDK_LOG_WARNINGS;
	globalThis.AI_SDK_LOG_WARNINGS = ({ warnings: emitted }) => warnings.push(...emitted);

	try {
		const first = await stream.complete(model, context, options);
		expect(first.stopReason, `Error: ${first.errorMessage}`).toBe("stop");
		const thinking = first.parts.find((part): part is Message.ThinkingContent => part.type === "thinking");
		expect(thinking?.thinkingSignature).toBeTruthy();
		const metadata: unknown = JSON.parse(thinking?.thinkingSignature ?? "null");
		// OpenAI stores the item reference; Codex stores the whole encrypted reasoning item.
		expect(metadata).toMatchObject(
			model.protocol === Model.KnownProviderEnum.openaiCodex
				? { type: "reasoning", id: expect.any(String), encrypted_content: expect.any(String) }
				: { itemId: expect.any(String) },
		);

		context.messages.push(
			first,
			Message.createUserMessage({
				role: "user",
				time: { created: Date.now() },
				parts: [{ type: "text", text: "Is that result greater than 300? Answer yes or no." }],
			}),
		);
		const second = await stream.complete(model, context, options);
		expect(second.stopReason, `Error: ${second.errorMessage}`).toBe("stop");
		expect(getText(second).toLowerCase()).toContain("yes");
		expect(warnings).toEqual([]);
	} finally {
		globalThis.AI_SDK_LOG_WARNINGS = previousLogger;
	}
}

async function handleImage<TOptions extends Protocol.CommonOptions>(model: StreamableModel, options: TOptions) {
	// Read the test image
	const imagePath = fileURLToPath(new URL("../data/red-circle.png", import.meta.url));
	const base64Image = readFileSync(imagePath).toString("base64");

	const context: Message.Context = {
		systemPrompt: "You are helpful assistant that uses tools when asked",
		messages: [
			Message.createUserMessage({
				role: "user",
				time: {
					created: Date.now(),
				},
				parts: [
					{
						type: "text",
						text: "What do you see in this image? Please describe the shape (circle, rectangle, square, triangle, ...) and color (red, blue, green, ...). You MUST reply in English.",
					},
					{
						type: "image",
						data: base64Image,
						mimeType: "image/png",
					},
				],
			}),
		],
		tools: [calculatorTool],
	};

	const response = await stream.complete(model, context, options);

	// Check the response mentions red and circle
	expect(response.parts.length > 0).toBeTruthy();
	const textContent = response.parts.find((b) => b.type === "text");
	if (textContent && textContent.type === "text") {
		const lowerContent = textContent.text.toLowerCase();
		expect(lowerContent).toContain("red");
		expect(lowerContent).toContain("circle");
	}
}

describe("Generate E2E Tests", () => {
	// ── Anthropic E2E tests (no reasoning by default; high for thinking and multi-turn) ──

	describeIfAnthropic.each(ANTHROPIC_E2E_MODELS)("Anthropic provider (%s)", (modelId) => {
		const options = anthropicOptions();

		it("should resolve appropriate protocol", async () => {
			const model = await getAnthropicModel(modelId);
			expect(model.protocol).toBe(Model.KnownProviderEnum.anthropic);
		});

		it("should complete basic text generation", { retry: 3, timeout: 90_000 }, async () => {
			const model = await getAnthropicModel(modelId);
			await basicTextGeneration(model, options);
		});

		it("should handle tool calling", { retry: 3, timeout: 90_000 }, async () => {
			const model = await getAnthropicModel(modelId);
			await handleToolCall(model, options);
		});

		it("should handle streaming", { retry: 3, timeout: 90_000 }, async () => {
			const model = await getAnthropicModel(modelId);
			await handleStreaming(model, options);
		});

		it("should handle thinking", { retry: 3, timeout: 120_000 }, async () => {
			const model = await getAnthropicModel(modelId);
			await handleThinking(model, anthropicOptions({ reasoning: anthropicThinkingLevel(modelId) }));
		});

		it("should handle multi-turn with thinking and tools", { retry: 3, timeout: 180_000 }, async () => {
			const model = await getAnthropicModel(modelId);
			await handleMultiTurn(model, anthropicOptions({ reasoning: "high" }));
		});

		it("should handle image input", { retry: 3, timeout: 90_000 }, async (ctx) => {
			const model = await getAnthropicModel(modelId);
			if (!model.input.includes("image")) ctx.skip();
			await handleImage(model, options);
		});
	});

	// ── OpenAI E2E tests (low reasoning by default; medium for thinking, high for multi-turn) ──

	describeIfOpenAI.each(OPENAI_E2E_MODELS)("OpenAI provider (%s)", (modelId) => {
		const options = openaiOptions();

		it("should resolve appropriate protocol", async () => {
			const model = await getOpenAIModel(modelId);
			expect(model.protocol).toBe(Model.KnownProviderEnum.openai);
		});

		it("should complete basic text generation", { retry: 3, timeout: 60_000 }, async () => {
			const model = await getOpenAIModel(modelId);
			await basicTextGeneration(model, options);
		});

		it("should handle tool calling", { retry: 3, timeout: 60_000 }, async () => {
			const model = await getOpenAIModel(modelId);
			await handleToolCall(model, options);
		});

		it("should handle streaming", { retry: 3, timeout: 60_000 }, async () => {
			const model = await getOpenAIModel(modelId);
			await handleStreaming(model, options);
		});

		it("should handle thinking", { retry: 3, timeout: 120_000 }, async () => {
			const model = await getOpenAIModel(modelId);
			await handleThinking(
				model,
				openaiOptions({ reasoning: "medium", providerOptions: { openai: { reasoningSummary: "detailed" } } }),
			);
		});

		it("should handle multi-turn with thinking and tools", { retry: 3, timeout: 180_000 }, async () => {
			const model = await getOpenAIModel(modelId);
			await handleMultiTurn(model, openaiOptions({ reasoning: "high" }));
		});

		it("should handle image input", { retry: 3, timeout: 60_000 }, async (ctx) => {
			const model = await getOpenAIModel(modelId);
			if (!model.input.includes("image")) ctx.skip();
			await handleImage(model, options);
		});

		it("should persist and replay native reasoning metadata without warnings", { timeout: 120_000 }, async () => {
			const model = await getOpenAIModel(modelId);
			// High: smaller models skip reasoning on easy prompts at lower efforts.
			await handleOpenAIReasoningReplay(
				model,
				openaiOptions({ reasoning: "high", providerOptions: { openai: { reasoningSummary: "detailed" } } }),
			);
		});
	});

	// ── OpenAI Codex E2E tests (ChatGPT OAuth; low by default, medium thinking, high multi-turn) ──

	describeIfOpenAICodex.each(OPENAI_CODEX_E2E_MODELS)("OpenAI Codex provider (%s)", (modelId) => {
		const options = openaiCodexOptions();

		it("should resolve appropriate protocol", async () => {
			const model = await getOpenAICodexModel(modelId);
			expect(model.protocol).toBe(Model.KnownProviderEnum.openaiCodex);
		});

		it("should complete basic text generation", { retry: 2, timeout: 60_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await basicTextGeneration(model, options);
		});

		it("should handle tool calling", { retry: 2, timeout: 60_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await handleToolCall(model, options);
		});

		it("should handle streaming", { retry: 2, timeout: 60_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await handleStreaming(model, options);
		});

		it("should handle thinking", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await handleThinking(model, openaiCodexOptions({ reasoning: "medium" }));
		});

		it("should handle multi-turn with thinking and tools", { retry: 2, timeout: 180_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await handleMultiTurn(model, openaiCodexOptions({ reasoning: "high" }));
		});

		it("should handle image input", { retry: 2, timeout: 60_000 }, async (ctx) => {
			const model = await getOpenAICodexModel(modelId);
			if (!model.input.includes("image")) ctx.skip();
			await handleImage(model, options);
		});

		it("should persist and replay native reasoning metadata without warnings", { timeout: 120_000 }, async () => {
			const model = await getOpenAICodexModel(modelId);
			await handleOpenAIReasoningReplay(model, openaiCodexOptions({ reasoning: "high" }));
		});
	});

	// ── OpenRouter E2E (reasoning left to the model by default; high for thinking and multi-turn) ──

	describeIfOpenRouter.each(OPENROUTER_E2E_MODELS)("OpenRouter provider (%s)", (modelId) => {
		const options = openrouterOptions();

		it("should resolve appropriate protocol", async () => {
			const model = await getOpenRouterModel(modelId);
			expect(model.protocol).toBe(Model.KnownProviderEnum.openrouter);
		});

		it("should complete basic text generation", { retry: 3, timeout: 60_000 }, async () => {
			const model = await getOpenRouterModel(modelId);
			await basicTextGeneration(model, options);
		});

		it("should handle tool calling", { retry: 3, timeout: 60_000 }, async () => {
			const model = await getOpenRouterModel(modelId);
			await handleToolCall(model, options);
		});

		it("should handle streaming", { retry: 3, timeout: 60_000 }, async () => {
			const model = await getOpenRouterModel(modelId);
			await handleStreaming(model, options);
		});

		it("should handle thinking", { retry: 3, timeout: 120_000 }, async () => {
			const model = await getOpenRouterModel(modelId);
			await handleThinking(model, openrouterOptions({ reasoning: "high" }));
		});

		it("should handle multi-turn with thinking and tools", { retry: 3, timeout: 180_000 }, async () => {
			const model = await getOpenRouterModel(modelId);
			await handleMultiTurn(model, openrouterOptions({ reasoning: "high" }));
		});

		it("should handle image input", { retry: 3, timeout: 60_000 }, async (ctx) => {
			const model = await getOpenRouterModel(modelId);
			if (!model.input.includes("image")) ctx.skip();
			await handleImage(model, options);
		});
	});

	describeIfOpenRouter("OpenRouter Claude reasoning signature replay", () => {
		it(
			"captures and replays reasoning_details signatures without warnings",
			{ retry: 2, timeout: 120_000 },
			async () => {
				const model = await getOpenRouterModel("anthropic/claude-haiku-5.5");
				const options = openrouterOptions({ reasoning: "high" });
				const warnings: Warning[] = [];
				const previousLogger = globalThis.AI_SDK_LOG_WARNINGS;
				globalThis.AI_SDK_LOG_WARNINGS = ({ warnings: emitted }) => warnings.push(...emitted);
				try {
					const question = Message.createUserMessage({
						role: "user",
						time: { created: Date.now() },
						parts: [{ type: "text", text: "What is 17 multiplied by 19? Think it through." }],
					});
					const first = await stream.complete(model, { messages: [question] }, options);
					expect(first.stopReason, first.errorMessage).toBe("stop");
					const thinking = first.parts.find((part): part is Message.ThinkingContent => part.type === "thinking");
					expect(thinking?.thinkingSignature).toBeTruthy();
					const details = JSON.parse(thinking?.thinkingSignature ?? "null") as Array<Record<string, unknown>>;
					expect(details).toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								type: "reasoning.text",
								format: "anthropic-claude-v1",
								signature: expect.any(String),
							}),
						]),
					);

					const second = await stream.complete(
						model,
						{
							messages: [
								question,
								first,
								Message.createUserMessage({
									role: "user",
									time: { created: Date.now() },
									parts: [{ type: "text", text: "Is that result greater than 300? Answer yes or no." }],
								}),
							],
						},
						options,
					);
					expect(second.stopReason, second.errorMessage).toBe("stop");
					expect(getText(second).toLowerCase()).toContain("yes");
					expect(warnings).toEqual([]);
				} finally {
					globalThis.AI_SDK_LOG_WARNINGS = previousLogger;
				}
			},
		);
	});

	describeIfOpenRouter("OpenRouter protocol-resolved transport without npm", () => {
		it(
			"resolves @openrouter/ai-sdk-provider from protocol alone when npm is omitted",
			{ retry: 3, timeout: 60_000 },
			async () => {
				const model: Model.TModel<typeof Model.KnownProviderEnum.openrouter> = {
					id: "deepseek/deepseek-v4.1-flash-1017",
					name: "DeepSeek V4.1 Flash 1017",
					provider: { id: "openrouter", name: "OpenRouter", source: "custom", env: ["OPENROUTER_API_KEY"] },
					baseUrl: "https://openrouter.ai/api/v1",
					protocol: Model.KnownProviderEnum.openrouter,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 131_072,
					maxTokens: 32_768,
				};
				expect(packageForModel(model)).toBe("@openrouter/ai-sdk-provider");
				await basicTextGeneration(model, openrouterOptions());
			},
		);
	});
});
