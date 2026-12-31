/** Prompt and tool changes carried by transcript system messages, from the context down to the Responses and Anthropic wires. */
import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import * as Message from "../src/message/message.ts";
import * as Transcript from "../src/message/transcript.ts";
import * as Model from "../src/model/model.ts";
import { stream } from "../src/stream.ts";
import { fakeAnthropic, textReply } from "./utils/anthropic.ts";
import { makeAssistantMessage, makeCompletedToolCall, makeModel, makeUserMessage } from "./utils/fixtures.ts";
import {
	createOpenAICodexMockFetch,
	OPENAI_CODEX_TEST_API_KEY,
	openAICodexModels,
	openAICodexSSEResponse,
	openAICodexTextEvents,
} from "./utils/openai-codex.ts";

type ResponsesBody = {
	tools?: Array<{ name: string; description?: string }>;
	input: Array<{
		type?: string;
		role?: string;
		content?: unknown;
		call_id?: string;
		execution?: string;
		status?: string;
		tools?: Array<{ name: string; description?: string; defer_loading?: boolean }>;
	}>;
};

function tool(name: string, description = `${name} tool`): Message.Tool {
	return { name, description, parameters: Type.Object({}) };
}

const baseTool = tool("base_tool");
const dropTool = tool("drop_tool");
const lateTool = tool("late_tool");

const system = (change: Omit<Message.SystemMessage, "messageId" | "role" | "time">) =>
	Message.createSystemMessage(change);

const changesModel = () => openAICodexModels()["gpt-6-luna"]!;
const additionsModel = (): Model.Info => {
	const model = changesModel();
	return { ...model, compat: { ...model.compat, supportsAdditionalTools: false, supportsToolSearch: true } };
};
// Every Codex model takes both; this stands in for a Responses model that takes neither.
const plainModel = (): Model.Info => ({ ...changesModel(), compat: { supportsOpenAIGrammarTools: true } });

async function capture(model: Model.Info, context: Message.Context): Promise<ResponsesBody> {
	const { fetch, body } = createOpenAICodexMockFetch(openAICodexSSEResponse(openAICodexTextEvents));
	const result = await stream.complete(model, context, {
		apiKey: OPENAI_CODEX_TEST_API_KEY,
		factoryOptions: { fetch },
	});
	expect(result.stopReason, result.errorMessage).toBe("stop");
	return body() as ResponsesBody;
}

/**
 * One request after each step: the initial tools, the removal of drop_tool, then two loads.
 * Returns the request before the removal followed by the one after each later step.
 */
async function captureToolHistory(model: Model.Info): Promise<ResponsesBody[]> {
	const steps: Message.Message[][] = [
		[makeUserMessage("first")],
		[system({ toolsRemoved: [{ name: "drop_tool" }] }), makeUserMessage("after removal")],
		[system({ toolsAdded: [lateTool] }), makeUserMessage("after first load")],
		[system({ toolsAdded: [tool("later_tool")] }), makeUserMessage("after second load")],
	];
	const messages: Message.Message[] = [];
	const bodies: ResponsesBody[] = [];
	for (const step of steps) {
		messages.push(...step);
		bodies.push(
			await capture(model, { systemPrompt: "base prompt", tools: [baseTool, dropTool], messages: [...messages] }),
		);
	}
	return bodies;
}

/** Every request's input starts with the previous request's input, so the cached prefix holds. */
function expectGrowingPrefix(inputs: ReadonlyArray<ResponsesBody["input"]>): void {
	for (let index = 1; index < inputs.length; index++) {
		const previous = inputs[index - 1] ?? [];
		expect(inputs[index]?.slice(0, previous.length)).toEqual(previous);
	}
}

const declared = (body: ResponsesBody | undefined, type: string) =>
	body?.input.filter((item) => item.type === type).map((item) => item.tools?.map(({ name }) => name));
const notices = (body: ResponsesBody | undefined, text: string) =>
	body?.input.flatMap((item) =>
		typeof item.content === "string" && item.content.includes(text) ? [item.content] : [],
	);

describe("transcript tool changes on the Responses wire", () => {
	it("keeps the request prefix across a removal and later loads", async () => {
		const bodies = await captureToolHistory(changesModel());

		for (const body of bodies) expect(body.tools).toBeUndefined();
		expectGrowingPrefix(bodies.map((body) => body.input));
		const last = bodies.at(-1);
		expect(declared(last, "additional_tools")).toEqual([["base_tool", "drop_tool"], ["late_tool"], ["later_tool"]]);
		expect(notices(last, "no longer available. Do not call them:\n- drop_tool")).toHaveLength(1);
		// Each later load restates the tools that are still unavailable.
		expect(notices(last, "incremental tools update")).toEqual([
			expect.stringContaining("\nStill unavailable: drop_tool."),
			expect.stringContaining("\nStill unavailable: drop_tool."),
		]);
	});

	it("moves the tool search boundary once on a removal and keeps the prefix across later loads", async () => {
		const [beforeRemoval, ...afterRemoval] = await captureToolHistory(additionsModel());

		expect(beforeRemoval?.tools?.map(({ name }) => name)).toEqual(["base_tool", "drop_tool"]);
		for (const body of afterRemoval) expect(body.tools?.map(({ name }) => name)).toEqual(["base_tool"]);
		expectGrowingPrefix(afterRemoval.map((body) => body.input));
		const last = afterRemoval.at(-1);
		expect(declared(last, "tool_search_output")).toEqual([["late_tool"], ["later_tool"]]);
		const searchCall = last?.input.find((item) => item.type === "tool_search_call");
		const searchOutput = last?.input.find((item) => item.type === "tool_search_output");
		expect(searchCall).toMatchObject({ execution: "client", status: "completed" });
		expect(searchOutput).toMatchObject({
			call_id: searchCall?.call_id,
			execution: "client",
			status: "completed",
			tools: [expect.objectContaining({ name: "late_tool", defer_loading: true })],
		});
	});

	it("redefines a tool in place instead of announcing a removal", async () => {
		const body = await capture(changesModel(), {
			tools: [baseTool],
			messages: [
				makeUserMessage("before"),
				system({ toolsRemoved: [{ name: "base_tool" }], toolsAdded: [tool("base_tool", "changed")] }),
			],
		});

		expect(body.tools).toBeUndefined();
		expect(body.input).toMatchObject([
			{ type: "additional_tools", tools: [{ name: "base_tool", description: "base_tool tool" }] },
			{ role: "user" },
			{ role: "developer", content: expect.stringContaining("latest definition replaces the earlier one") },
			{ type: "additional_tools", tools: [{ name: "base_tool", description: "changed" }] },
		]);
		expect(body.input).toHaveLength(4);
	});

	it("stops listing a tool as unavailable once it is declared again", async () => {
		const body = await capture(changesModel(), {
			tools: [baseTool, dropTool],
			messages: [
				system({ toolsRemoved: [{ name: "drop_tool" }] }),
				system({ toolsAdded: [dropTool] }),
				makeUserMessage("go"),
			],
		});

		const [notice] = notices(body, "incremental tools update") ?? [];
		expect(notice).toBeDefined();
		expect(notice).not.toContain("Still unavailable");
		expect(body.input.at(-2)).toMatchObject({ type: "additional_tools", tools: [{ name: "drop_tool" }] });
	});

	it("announces a removal after the additions of the same change", async () => {
		const body = await capture(changesModel(), {
			tools: [baseTool, dropTool],
			messages: [system({ toolsAdded: [lateTool], toolsRemoved: [{ name: "drop_tool" }] }), makeUserMessage("go")],
		});

		const [notice, ...rest] = body.input.slice(-4);
		expect(notice?.content).toEqual(expect.stringContaining("incremental tools update"));
		expect(notice?.content).not.toEqual(expect.stringContaining("Still unavailable"));
		expect(rest).toMatchObject([
			{ type: "additional_tools", tools: [{ name: "late_tool" }] },
			{ content: expect.stringContaining("no longer available. Do not call them:\n- drop_tool") },
			{ role: "user" },
		]);
	});

	it("sends the current tools top-level on a model without in-place declarations", async () => {
		const body = await capture(plainModel(), {
			tools: [baseTool, dropTool],
			messages: [
				makeUserMessage("before"),
				system({ toolsAdded: [lateTool], toolsRemoved: [{ name: "drop_tool" }] }),
			],
		});

		expect(body.tools?.map(({ name }) => name)).toEqual(["base_tool", "late_tool"]);
		expect(body.input.some((item) => item.type === "additional_tools" || item.type === "tool_search_call")).toBe(
			false,
		);
	});
});

describe("transcript prompt changes on the Responses wire", () => {
	const update = system({ sections: { codeword: "<codeword>bravo</codeword>" } });
	const steps = (model: Model.Info) =>
		Promise.all(
			[[makeUserMessage("first")], [makeUserMessage("first"), update, makeUserMessage("second")]].map((messages) =>
				capture(model, {
					systemPrompt: "base prompt",
					messages: [system({ sections: { codeword: "<codeword>alpha</codeword>" } }), ...messages],
				}),
			),
		);

	it("keeps the leading prompt and sends a section change in place", async () => {
		const [before, after] = await steps(changesModel());

		expect(before).not.toHaveProperty("instructions");
		expect(after).not.toHaveProperty("instructions");
		expectGrowingPrefix([before?.input ?? [], after?.input ?? []]);
		expect(after?.input).toMatchObject([
			{ role: "developer", content: "base prompt" },
			{ role: "developer", content: 'Updated system prompt section "codeword":\n\n<codeword>alpha</codeword>' },
			{ role: "user" },
			{ role: "developer", content: 'Updated system prompt section "codeword":\n\n<codeword>bravo</codeword>' },
			{ role: "user" },
		]);
	});

	it("folds every change into the leading prompt on a model without mid-conversation system messages", async () => {
		const [, after] = await steps(plainModel());

		expect(after).not.toHaveProperty("instructions");
		expect(after?.input).toMatchObject([
			{ role: "developer", content: "base prompt\n\n<codeword>bravo</codeword>" },
			{ role: "user" },
			{ role: "user" },
		]);
	});

	it("sends no instructions field and no developer item without a system prompt", async () => {
		const body = await capture(changesModel(), { messages: [makeUserMessage("first")] });

		expect(body).not.toHaveProperty("instructions");
		expect(body.input).toMatchObject([{ role: "user" }]);
	});

	it("sends a prompt update and a tool removal of one message as one developer message", async () => {
		const body = await capture(changesModel(), {
			systemPrompt: "base prompt",
			tools: [baseTool, dropTool],
			messages: [
				makeUserMessage("first"),
				system({ content: "Be brief.", toolsRemoved: [{ name: "drop_tool" }] }),
				makeUserMessage("second"),
			],
		});

		expect(body.input.slice(-2)).toMatchObject([
			{
				role: "developer",
				content: "Be brief.\n\nThe following tools are no longer available. Do not call them:\n- drop_tool",
			},
			{ role: "user" },
		]);
	});
});

describe("Transcript", () => {
	const context: Message.Context = {
		systemPrompt: "base",
		messages: [
			system({ sections: { a: "<a>1</a>", b: "<b>1</b>" } }),
			makeUserMessage("hello"),
			system({ content: "also do this" }),
			system({ sections: { a: "<a>2</a>", b: null, c: "<c>1</c>" } }),
		],
	};

	it("replays content and sections into the current prompt", () => {
		expect(Transcript.getCurrentSystemPrompt(context)).toBe("base\n\nalso do this\n\n<a>2</a>\n\n<c>1</c>");
		expect(Transcript.getCurrentSystemPrompt({ messages: [makeUserMessage("hi")] })).toBe("");
	});

	it("appends a removed section added again", () => {
		const readded = {
			messages: [
				system({ sections: { a: "<a/>", b: "<b/>" } }),
				system({ sections: { a: null } }),
				system({ sections: { a: "<a>again</a>" } }),
			],
		};
		expect(Transcript.getCurrentSystemPrompt(readded)).toBe("<b/>\n\n<a>again</a>");
	});

	it("resolves the leading prompt per transport", () => {
		// Without a prompt or initial tools, a leading system message is the prompt.
		const { systemPrompt: _, ...headless } = context;
		expect(Transcript.resolveTranscriptPrompt(headless, true)).toEqual({
			systemPrompt: "<a>1</a>\n\n<b>1</b>",
			foldedSystemMessages: 1,
		});
		expect(Transcript.resolveTranscriptPrompt({ ...headless, tools: [baseTool] }, true)).toEqual({
			systemPrompt: "",
			foldedSystemMessages: 0,
		});
	});

	it("resolves the top-level tool boundary per transport", () => {
		const messages = [
			system({ toolsRemoved: [{ name: "drop_tool" }] }),
			system({ toolsAdded: [dropTool] }),
			system({ toolsAdded: [tool("late_tool", "x")] }),
			system({ toolsAdded: [tool("late_tool", "y")] }),
		];
		const context = (count: number) => ({ tools: [baseTool, dropTool], messages: messages.slice(0, count) });

		expect(Transcript.resolveTranscriptTools(context(1), "additions")).toEqual({
			requestTools: [baseTool],
			initialToolsInPlace: false,
			foldedSystemMessages: 1,
		});
		// A removed tool declared again moves the boundary; the new late_tool after it stays in place.
		expect(Transcript.resolveTranscriptTools(context(3), "additions")).toEqual({
			requestTools: [baseTool, dropTool],
			initialToolsInPlace: false,
			foldedSystemMessages: 2,
		});
		// The redefinition of late_tool moves the boundary to its message.
		expect(Transcript.resolveTranscriptTools(context(4), "additions")).toEqual({
			requestTools: [baseTool, dropTool, tool("late_tool", "y")],
			initialToolsInPlace: false,
			foldedSystemMessages: 4,
		});
		expect(Transcript.resolveTranscriptTools(context(4), "changes")).toEqual({
			requestTools: [],
			initialToolsInPlace: true,
			foldedSystemMessages: 0,
		});
		expect(Transcript.resolveTranscriptTools(context(4), "none")).toEqual({
			requestTools: [baseTool, dropTool, tool("late_tool", "y")],
			initialToolsInPlace: false,
			foldedSystemMessages: 4,
		});
	});

	it("treats a changed definition as a removal plus an addition", () => {
		const changed = tool("base_tool", "changed");
		expect(Transcript.getToolStateChanges([baseTool, dropTool], [changed, lateTool])).toEqual({
			toolsAdded: [changed, lateTool],
			toolsRemoved: [{ name: "base_tool" }, { name: "drop_tool" }],
		});
		// Typebox symbol keys are not part of the declaration.
		const plain: Message.Tool = {
			name: "base_tool",
			description: "base_tool tool",
			parameters: { type: "object", properties: {} },
		};
		expect(Transcript.declarationsEqual(baseTool, plain)).toBe(true);
	});
});

describe("transcript prompt changes on the Anthropic wire", () => {
	type AnthropicBody = {
		system?: Array<{ text: string }>;
		messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
	};
	const claude = (inPlace: boolean) =>
		makeModel({ npm: "@ai-sdk/anthropic", compat: { supportsMidConvoSystemMessages: inPlace } });
	const wire = async (model: Model.Info) => {
		const server = fakeAnthropic(textReply);
		await stream(
			model,
			{
				systemPrompt: "base prompt",
				messages: [
					makeUserMessage("first"),
					system({ sections: { codeword: "<codeword>alpha</codeword>" } }),
					makeAssistantMessage(model, { stopReason: "toolUse", parts: [makeCompletedToolCall("call-1")] }),
					system({ sections: { codeword: "<codeword>bravo</codeword>" } }),
					makeUserMessage("second"),
				],
			},
			{ apiKey: "test-key", factoryOptions: { fetch: server.fetch } },
		).result();
		const body = server.body() as AnthropicBody;
		return {
			system: body.system?.map((part) => part.text),
			messages: body.messages.map((message) => [
				message.role,
				message.content.map((part) => part.text ?? part.type).join(" | "),
			]),
		};
	};

	it("joins a declaration before the first reply to the leading prompt and holds a later one past the tool result and prompt", async () => {
		expect(await wire(claude(true))).toEqual({
			system: ["base prompt", 'Updated system prompt section "codeword":\n\n<codeword>alpha</codeword>'],
			messages: [
				["user", "first"],
				["assistant", "tool_use"],
				["user", "tool_result | second"],
				["system", 'Updated system prompt section "codeword":\n\n<codeword>bravo</codeword>'],
			],
		});
	});

	it("folds every change into the leading prompt on a model without mid-conversation system messages", async () => {
		expect(await wire(claude(false))).toEqual({
			system: ["base prompt\n\n<codeword>bravo</codeword>"],
			messages: [
				["user", "first"],
				["assistant", "tool_use"],
				["user", "tool_result | second"],
			],
		});
	});
});

describe("transcript tool changes on the Anthropic wire", () => {
	type ToolsBody = {
		tools?: Array<{ name: string; defer_loading?: boolean }>;
		messages: Array<{ role: string; content: Array<{ type: string; text?: string; tool?: { name: string } }> }>;
	};
	const compat = { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true };
	const claude = makeModel({ npm: "@ai-sdk/anthropic", compat });
	// Copilot's Messages route runs the same adapter under its own provider name.
	const copilotClaude = makeModel({
		provider: { id: "github-copilot", name: "GitHub Copilot", source: "custom", env: [] },
		npm: "@codeworksh/ai-sdk-github-copilot",
		protocol: Model.KnownProviderEnum.githubCopilot,
		providerOptionsKey: "github-copilot",
		api: { id: "test-model", method: Model.APIMethodEnum.messages },
		compat,
	});
	const capture = async (messages: Message.Message[], model = claude) => {
		const server = fakeAnthropic(textReply);
		await stream(
			model,
			{
				systemPrompt: "base prompt",
				tools: [baseTool, dropTool],
				deferredTools: [lateTool, tool("spare_tool")],
				messages,
			},
			{ apiKey: "test-key", factoryOptions: { fetch: server.fetch } },
		).result();
		const body = server.body() as ToolsBody;
		return {
			tools: body.tools?.map((one) => `${one.name}${one.defer_loading ? " (deferred)" : ""}`),
			messages: body.messages.map((message) => [
				message.role,
				message.content
					.map((part) => (part.tool ? `${part.type} ${part.tool.name}` : (part.text ?? part.type)))
					.join(" | "),
			]),
		};
	};
	const first = [makeUserMessage("first"), system({ toolsAdded: [tool("early_tool")] })];
	const toolTurn = makeAssistantMessage(claude, { stopReason: "toolUse", parts: [makeCompletedToolCall("call-1")] });
	const later = [
		toolTurn,
		system({ toolsAdded: [lateTool], toolsRemoved: [{ name: "drop_tool" }] }),
		makeUserMessage("second"),
	];

	it.each([
		["Anthropic", claude],
		["GitHub Copilot", copilotClaude],
	])("declares the catalog deferred up front and references a later change on %s", async (_name, model) => {
		const before = await capture(first, model);
		const after = await capture([...first, ...later], model);

		// Every tool is declared from the first request on, so a later change keeps the list as it was.
		expect(after.tools).toEqual(before.tools);
		expect(after.tools).toEqual([
			"base_tool",
			"drop_tool",
			"early_tool",
			"late_tool (deferred)",
			"spare_tool (deferred)",
		]);
		expect(after.messages).toEqual([
			["user", "first"],
			["assistant", "tool_use"],
			["user", "tool_result | second"],
			["system", "tool_removal drop_tool | tool_addition late_tool"],
		]);
	});
});

describe("transcript tool changes on the Kimi Chat Completions wire", () => {
	type ChatBody = {
		tools?: Array<{ type: string; function?: { name: string } }>;
		tool_choice?: unknown;
		messages: Array<{
			role: string;
			content?: string;
			tools?: Array<{ type: string; function?: { name: string } }>;
		}>;
	};

	function chatSSEResponse(chunks: unknown[]): Response {
		const payload = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(payload));
					controller.close();
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	}

	const textChunks = [
		{
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 0,
			model: "kimi-k3",
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
		},
		{
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 0,
			model: "kimi-k3",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
		},
	];

	const kimiModel = (id: string, compat?: Model.Info["compat"]) =>
		makeModel({
			id,
			provider: { id: "moonshotai", name: "Moonshot AI", source: "api", env: ["MOONSHOT_API_KEY"] },
			baseUrl: "https://api.moonshot.ai/v1",
			npm: "@ai-sdk/openai-compatible",
			protocol: Model.KnownProviderEnum.openaiCompatible,
			providerOptionsKey: "openai-compatible",
			api: { id, url: "https://api.moonshot.ai/v1", method: Model.APIMethodEnum.languageModel },
			...(compat ? { compat } : {}),
		});

	const kimiK3 = () =>
		kimiModel("kimi-k3", { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true });
	const kimiK2 = () => kimiModel("kimi-k2.7-code", { supportsMidConvoSystemMessages: true });
	const kimiHighspeed = () => kimiModel("kimi-for-coding-highspeed", { supportsMidConvoSystemMessages: true });
	const plainCompat = () => kimiModel("custom-model");

	async function captureChat(
		model: Model.Info,
		context: Message.Context,
		chunks: unknown[] = textChunks,
	): Promise<{ body: ChatBody; result: Message.AssistantMessage }> {
		let captured: ChatBody | undefined;
		const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
			if (typeof init?.body === "string") captured = JSON.parse(init.body) as ChatBody;
			return chatSSEResponse(chunks);
		};
		const result = await stream.complete(model, context, {
			apiKey: "test-key",
			factoryOptions: { fetch: fetchImpl },
		});
		expect(result.stopReason, result.errorMessage).not.toBe("error");
		if (!captured) throw new Error("expected captured chat request body");
		return { body: captured, result };
	}

	const additionContext: Message.Context = {
		systemPrompt: "base prompt",
		tools: [baseTool],
		messages: [makeUserMessage("before"), system({ content: "updated guidance", toolsAdded: [lateTool] })],
	};

	it("anchors Kimi K3 additions in tool-bearing system messages and parses calls to them", async () => {
		const toolCallChunks = [
			{
				id: "chatcmpl-2",
				object: "chat.completion.chunk",
				created: 0,
				model: "kimi-k3",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_late",
									type: "function",
									function: { name: "late_tool", arguments: "{}" },
								},
							],
						},
						finish_reason: null,
					},
				],
			},
			{
				id: "chatcmpl-2",
				object: "chat.completion.chunk",
				created: 0,
				model: "kimi-k3",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			},
		];
		const { body, result } = await captureChat(kimiK3(), additionContext, toolCallChunks);

		expect(body.tools?.map((entry) => entry.function?.name)).toEqual(["base_tool"]);
		expect(body.messages.find((message) => message.tools)?.tools?.map((entry) => entry.function?.name)).toEqual([
			"late_tool",
		]);
		expect(body.messages.filter((message) => message.role === "system").map((message) => message.content)).toEqual([
			"base prompt",
			"",
			"updated guidance",
		]);
		expect(result.stopReason).toBe("toolUse");
		expect(result.parts).toMatchObject([{ type: "toolCall", callID: "call_late", name: "late_tool", arguments: {} }]);
	});

	it("keeps the Kimi K3 prefix across loads after a removal", async () => {
		const steps: Message.Message[][] = [
			[makeUserMessage("first")],
			[system({ toolsRemoved: [{ name: "drop_tool" }] }), makeUserMessage("after removal")],
			[system({ toolsAdded: [lateTool] }), makeUserMessage("after first load")],
			[system({ toolsAdded: [tool("later_tool")] }), makeUserMessage("after second load")],
		];
		const messages: Message.Message[] = [];
		const bodies: ChatBody[] = [];
		for (const step of steps) {
			messages.push(...step);
			const { body } = await captureChat(kimiK3(), {
				systemPrompt: "base prompt",
				tools: [baseTool, dropTool],
				messages: [...messages],
			});
			bodies.push(body);
		}

		const [beforeRemoval, ...afterRemoval] = bodies;
		expect(beforeRemoval?.tools?.map((entry) => entry.function?.name)).toEqual(["base_tool", "drop_tool"]);
		for (const body of afterRemoval) {
			expect(body.tools?.map((entry) => entry.function?.name)).toEqual(["base_tool"]);
		}
		for (let index = 1; index < afterRemoval.length; index++) {
			const previous = afterRemoval[index - 1]?.messages ?? [];
			expect(afterRemoval[index]?.messages.slice(0, previous.length)).toEqual(previous);
		}
		expect(
			afterRemoval
				.at(-1)
				?.messages.filter((message) => message.tools)
				.map((message) => message.tools?.[0]?.function?.name),
		).toEqual(["late_tool", "later_tool"]);
	});

	it("omits top-level tools when every tool is added in place", async () => {
		const { body } = await captureChat(kimiK3(), {
			systemPrompt: "base prompt",
			messages: [makeUserMessage("before"), system({ toolsAdded: [lateTool] })],
		});

		expect(body.tools).toBeUndefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.messages.find((message) => message.tools)?.tools?.map((entry) => entry.function?.name)).toEqual([
			"late_tool",
		]);
	});

	it("keeps Kimi Coding Highspeed additions in top-level tools", async () => {
		const { body } = await captureChat(kimiHighspeed(), additionContext);

		expect(body.tools?.map((entry) => entry.function?.name)).toEqual(["base_tool", "late_tool"]);
		expect(body.messages.some((message) => message.tools !== undefined)).toBe(false);
	});

	it("keeps Kimi K2 system text inline without dynamic tool messages", async () => {
		const { body } = await captureChat(kimiK2(), additionContext);

		expect(body.tools?.map((entry) => entry.function?.name)).toEqual(["base_tool", "late_tool"]);
		expect(body.messages.some((message) => message.tools !== undefined)).toBe(false);
		expect(body.messages.filter((message) => message.role === "system").map((message) => message.content)).toEqual([
			"base prompt",
			"updated guidance",
		]);
	});

	it("folds OpenAI-compatible updates into the system prompt without native support", async () => {
		const { body } = await captureChat(plainCompat(), {
			systemPrompt: "base prompt",
			tools: [baseTool],
			messages: [
				system({ sections: { rules: "<rules>\nold rules\n</rules>", docs: "<docs>\nread docs\n</docs>" } }),
				makeUserMessage("before"),
				system({
					content: "updated guidance",
					sections: { rules: "<rules>\nnew rules\n</rules>", docs: null },
					toolsRemoved: [{ name: "base_tool" }],
					toolsAdded: [lateTool],
				}),
			],
		});

		expect(body.tools?.map((entry) => entry.function?.name)).toEqual(["late_tool"]);
		expect(body.messages.map((message) => message.role)).toEqual(["system", "user"]);
		expect(body.messages[0]?.content).toBe("base prompt\n\nupdated guidance\n\n<rules>\nnew rules\n</rules>");
	});
});

describe("Transcript.diffSections prototype-key safety", () => {
	it("records adding, updating, and removing own __proto__ and toString section keys without prototype mutation", () => {
		const withProto = Object.fromEntries([
			["__proto__", "proto body"],
			["toString", "toString body"],
		]) as Record<string, string>;

		const added = Transcript.diffSections({}, withProto);
		expect(added).toBeDefined();
		expect(Object.hasOwn(added!, "__proto__")).toBe(true);
		expect(added!["__proto__"]).toBe("proto body");
		expect(Object.hasOwn(added!, "toString")).toBe(true);
		expect(added!.toString).toBe("toString body");

		const unchanged = Transcript.diffSections(withProto, withProto);
		expect(unchanged).toBeUndefined();

		const removed = Transcript.diffSections(withProto, {});
		expect(removed).toBeDefined();
		expect(Object.getPrototypeOf(removed)).toBe(Object.prototype);
		expect(Object.hasOwn(removed!, "__proto__")).toBe(true);
		expect(removed!["__proto__"]).toBeNull();
		expect(Object.hasOwn(removed!, "toString")).toBe(true);
		expect(removed!.toString).toBeNull();
	});
});
