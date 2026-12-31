import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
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
	getGitHubCopilotModel,
	getGoogleModel,
	getOpenAICodexModel,
	getOpenAIModel,
	getOpenRouterModel,
	googleOptions,
	loadGitHubCopilot,
	openaiCodexOptions,
	openaiOptions,
	openrouterOptions,
	recordRequests,
	type StreamableModel,
} from "../utils/llm.ts";

const baseTool = Message.defineTool({
	name: "base_tool",
	description: "Starts the task. Call it first.",
	parameters: Type.Object({}),
});

const lateTool = Message.defineTool({
	name: "late_tool",
	description: "Finishes the task. Pass the code base_tool returned.",
	parameters: Type.Object({ code: Type.String() }),
});

const copilot = await loadGitHubCopilot();

function toolName(tool: unknown): string | undefined {
	if (typeof tool !== "object" || tool === null) return;
	const record = tool as { name?: unknown; function?: { name?: unknown } };
	if (typeof record.name === "string") return record.name;
	if (typeof record.function?.name === "string") return record.function.name;
}

/** Names of the tools in the request's top-level tool list, across wire formats. */
function topLevelTools(body: Record<string, unknown>): string[] {
	const tools = (body.tools ?? []) as unknown[];
	return tools.flatMap((tool) => {
		const declarations = (tool as { functionDeclarations?: unknown[] }).functionDeclarations;
		return (declarations ?? [tool]).map(toolName).filter((name): name is string => name !== undefined);
	});
}

/** The Responses input as one line per item, so where each tool was declared stays visible. */
function responsesLayout(body: Record<string, unknown>): string[] | undefined {
	const input = body.input as Array<Record<string, unknown>> | undefined;
	if (!Array.isArray(input)) return;
	return input.flatMap((item) => {
		if (item.type === "reasoning") return [];
		if (item.type === "additional_tools" || item.type === "tool_search_output") {
			return [`${item.type}: ${(item.tools as unknown[]).map(toolName).join(", ")}`];
		}
		if (item.type === "function_call") return [`function_call: ${String(item.name)}`];
		if (typeof item.type === "string") return [item.type];
		const content = typeof item.content === "string" ? `: ${item.content.split("\n")[0]}` : "";
		return [`${String(item.role)}${content}`];
	});
}

/** The tool changes in the Messages request's system messages, one line per block. */
function anthropicToolChanges(body: Record<string, unknown>): string[] {
	const messages = (body.messages ?? []) as Array<{ role?: unknown; content?: unknown }>;
	return messages.flatMap((message) => {
		if (message.role !== "system" || !Array.isArray(message.content)) return [];
		return (message.content as Array<{ type?: unknown; tool?: { type?: unknown; name?: unknown } }>).flatMap(
			(block) =>
				block.type === "tool_addition" || block.type === "tool_removal"
					? [`${block.type}: ${String(block.tool?.type)} ${String(block.tool?.name)}`]
					: [],
		);
	});
}

/** Tool names declared in Kimi-style tool-bearing system messages. */
function inPlaceSystemTools(body: Record<string, unknown>): string[] {
	const messages = (body.messages ?? []) as Array<{ role?: unknown; tools?: unknown }>;
	return messages.flatMap((message) => {
		if (message.role !== "system" || !Array.isArray(message.tools)) return [];
		return message.tools.map(toolName).filter((name): name is string => name !== undefined);
	});
}

/*
 * A tool added mid-conversation is callable on the next request. The first turn only has
 * `base_tool`; after its result a system message adds `late_tool` (and removes `base_tool`
 * unless `removeBase` is false, for additions-only transports like Kimi K3), and the second
 * turn must call `late_tool`. The artifact records where each tool went.
 */
async function callToolAddedMidConversation(
	model: StreamableModel,
	options: object,
	name: string,
	{ removeBase = true }: { removeBase?: boolean } = {},
) {
	const context: Message.Context = {
		systemPrompt: "You complete tasks by calling tools. Never answer in text when a tool can do the step.",
		messages: [makeUserMessage("Call base_tool now. Once it returns, call late_tool with the code it gave you.")],
		tools: [baseTool],
	};

	const first = await complete(model, context, options as never);
	expect(first.stopReason, first.errorMessage).toBe("toolUse");
	const call = first.parts.find((part): part is Message.ToolCall => part.type === "toolCall");
	if (!call || call.name !== "base_tool") throw new Error(`expected a base_tool call, received ${call?.name}`);
	context.messages.push({
		...first,
		parts: first.parts.map((part) =>
			part === call
				? {
						...call,
						status: "completed",
						result: {
							content: [{ type: "text", text: "Code: 4711. late_tool is now available; call it next." }],
							isError: false,
						},
						time: { ...call.time, end: Date.now() },
					}
				: part,
		),
	});
	context.messages.push(
		Message.createSystemMessage({
			toolsAdded: [lateTool],
			...(removeBase ? { toolsRemoved: [{ name: "base_tool" }] } : {}),
		}),
	);

	const requests = recordRequests();
	const second = await complete(model, context, {
		...options,
		factoryOptions: { ...(options as { factoryOptions?: object }).factoryOptions, fetch: requests.fetch },
	} as never);
	expect(second.stopReason, second.errorMessage).toBe("toolUse");
	const called = second.parts.filter((part): part is Message.ToolCall => part.type === "toolCall");
	// Some models call it more than once in parallel; every call must be the added tool.
	expect(called.length).toBeGreaterThan(0);
	expect(new Set(called.map((part) => part.name))).toEqual(new Set(["late_tool"]));
	expect(called[0]?.arguments).toMatchObject({ code: expect.stringContaining("4711") });

	const body = requests.bodies.at(-1);
	if (!body) throw new Error("expected a recorded request");
	const layout = responsesLayout(body);
	const toolChanges = anthropicToolChanges(body);
	const inPlaceTools = inPlaceSystemTools(body);
	const deferred = ((body.tools ?? []) as Array<{ name?: unknown; defer_loading?: unknown }>)
		.filter((tool) => tool.defer_loading === true)
		.map((tool) => String(tool.name));
	const artifact = {
		topLevelTools: topLevelTools(body),
		...(layout ? { input: layout } : {}),
		...(inPlaceTools.length > 0 ? { inPlaceTools } : {}),
		...(toolChanges.length > 0
			? { deferredTools: deferred, toolChanges, anthropicBeta: requests.betas.at(-1)?.toSorted() }
			: {}),
		called: "late_tool",
	};
	await expect(JSON.stringify(artifact, null, "\t")).toMatchFileSnapshot(`./__artifacts__/tools-added.${name}.json`);
	return artifact;
}

describe("Tools added mid-conversation", () => {
	describeIfOpenAICodex("OpenAI Codex provider", () => {
		it("gpt-6-luna declares tool changes in place", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getOpenAICodexModel("gpt-6-luna");
			const artifact = await callToolAddedMidConversation(model, openaiCodexOptions(), "openai-codex");
			expect(artifact.topLevelTools).toEqual([]);
		});
	});

	describeIfAnthropic("Anthropic provider", () => {
		it(ANTHROPIC_E2E_MODELS[0], { retry: 2, timeout: 120_000 }, async () => {
			const model = await getAnthropicModel(ANTHROPIC_E2E_MODELS[0]);
			const artifact = await callToolAddedMidConversation(model, anthropicOptions({ maxTokens: 512 }), "anthropic");
			expect(artifact.topLevelTools).toEqual(["late_tool"]);
		});
	});

	describeIfOpenAI("OpenAI provider", () => {
		it("gpt-6-luna", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getOpenAIModel("gpt-6-luna");
			const artifact = await callToolAddedMidConversation(model, openaiOptions(), "openai");
			expect(artifact.topLevelTools).toEqual(["late_tool"]);
		});
	});

	describeIfGoogle("Google provider", () => {
		it("gemini-4-hydrogen", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getGoogleModel();
			const artifact = await callToolAddedMidConversation(model, googleOptions(), "google");
			expect(artifact.topLevelTools).toEqual(["late_tool"]);
		});
	});

	copilot.describeIf("GitHub Copilot provider", () => {
		const options = (extras: object = {}) => ({ apiKey: copilot.apiKey!, baseURL: copilot.baseUrl, ...extras });

		it("gpt-6-luna declares tool changes in place on /responses", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getGitHubCopilotModel("gpt-6-luna");
			const artifact = await callToolAddedMidConversation(
				model,
				options({ reasoning: "low" }),
				"github-copilot-responses",
			);
			expect(artifact.topLevelTools).toEqual([]);
		});

		it("claude-haiku-5.5 changes tools by reference on /v1/messages", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getGitHubCopilotModel("claude-haiku-5.5");
			const artifact = await callToolAddedMidConversation(model, options(), "github-copilot-messages");
			expect(artifact.topLevelTools).toEqual(["base_tool", "late_tool"]);
			expect(artifact.toolChanges).toEqual([
				"tool_removal: tool_reference base_tool",
				"tool_addition: tool_reference late_tool",
			]);
		});

		it("gemini-3.8-flash takes the current tools on /chat/completions", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getGitHubCopilotModel("gemini-3.8-flash");
			const artifact = await callToolAddedMidConversation(model, options(), "github-copilot-chat");
			expect(artifact.topLevelTools).toEqual(["late_tool"]);
		});
	});

	describeIfOpenRouter("OpenRouter provider", () => {
		it("deepseek/deepseek-v4.1-flash", { retry: 2, timeout: 120_000 }, async () => {
			const model = await getOpenRouterModel("deepseek/deepseek-v4.1-flash");
			const artifact = await callToolAddedMidConversation(model, openrouterOptions(), "openrouter");
			expect(artifact.topLevelTools).toEqual(["late_tool"]);
		});

		it(
			"moonshotai/kimi-k3.2-flash declares added tools in place over openai-compatible",
			{ retry: 2, timeout: 120_000 },
			async () => {
				const model: Model.TModel<"openai-compatible"> = {
					id: "moonshotai/kimi-k3.2-flash",
					name: "Kimi K3.2 Flash",
					provider: { id: "moonshotai", name: "Moonshot AI", source: "api", env: ["OPENROUTER_API_KEY"] },
					baseUrl: "https://openrouter.ai/api/v1",
					reasoning: true,
					input: ["text"],
					cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
					contextWindow: 262_144,
					maxTokens: 16_384,
					npm: "@ai-sdk/openai-compatible",
					api: {
						id: "moonshotai/kimi-k3.2-flash",
						url: "https://openrouter.ai/api/v1",
						method: Model.APIMethodEnum.languageModel,
					},
					providerOptionsKey: "openai-compatible",
					protocol: Model.KnownProviderEnum.openaiCompatible,
					compat: {
						supportsMidConvoSystemMessages: true,
						supportsMidConvoToolAdditions: true,
					},
				};
				const artifact = await callToolAddedMidConversation(
					model,
					{
						apiKey: process.env.OPENROUTER_API_KEY,
						providerOptions: {
							moonshotai: { provider: { order: ["moonshotai"], allow_fallbacks: false } },
						},
					},
					"kimi-k3-flash",
					{ removeBase: false },
				);
				expect(artifact.topLevelTools).toEqual(["base_tool"]);
				expect(artifact.inPlaceTools).toEqual(["late_tool"]);
			},
		);
	});
});
