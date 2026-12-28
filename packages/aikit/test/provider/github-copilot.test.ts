import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	GITHUB_COPILOT_API_VERSION,
	GITHUB_COPILOT_STATIC_HEADERS,
	createCopilotFetch,
	createGitHubCopilot,
} from "../../src/providers/github-copilot/index.ts";
import type * as Message from "../../src/message/message.ts";
import type * as Model from "../../src/model/model.ts";
import { stream } from "../../src/stream.ts";
import { makeModel, makeUserMessage } from "../utils/fixtures.ts";
import {
	openAICodexSSEResponse,
	openAICodexTextEvents,
	openAICodexUserPrompt,
	readOpenAICodexStream,
} from "../utils/openai-codex.ts";

type CapturedRequest = { url: string; headers: Headers; body: unknown };

function capture(): { requests: CapturedRequest[]; send: typeof globalThis.fetch } {
	const requests: CapturedRequest[] = [];
	const send: typeof globalThis.fetch = async (input, init) => {
		const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
		requests.push({
			url,
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
		});
		return Response.json({ ok: true });
	};
	return { requests, send };
}

const CHAT_URL = "https://api.githubcopilot.com/chat/completions";
const RESPONSES_URL = "https://api.githubcopilot.com/responses";
const MESSAGES_URL = "https://api.githubcopilot.com/v1/messages";

describe("createCopilotFetch", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("rewrites adapter auth headers to the Copilot bearer token", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "ghu_test", fetch: send });

		await wrapped(CHAT_URL, {
			method: "POST",
			headers: { Authorization: "Bearer placeholder", "x-api-key": "placeholder" },
			body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
		});

		const headers = requests[0]!.headers;
		expect(headers.get("authorization")).toBe("Bearer ghu_test");
		expect(headers.get("x-api-key")).toBeNull();
		expect(headers.get("user-agent")).toBe(GITHUB_COPILOT_STATIC_HEADERS["User-Agent"]);
		expect(headers.get("editor-version")).toBe(GITHUB_COPILOT_STATIC_HEADERS["Editor-Version"]);
		expect(headers.get("copilot-integration-id")).toBe(GITHUB_COPILOT_STATIC_HEADERS["Copilot-Integration-Id"]);
		expect(headers.get("openai-intent")).toBe("conversation-edits");
		expect(headers.get("x-github-api-version")).toBe(GITHUB_COPILOT_API_VERSION);
		expect(headers.get("x-interaction-type")).toBe("conversation-agent");
	});

	it("marks chat bodies user-initiated and tool loops agent-initiated", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "t", fetch: send });

		await wrapped(CHAT_URL, {
			method: "POST",
			body: JSON.stringify({ messages: [{ role: "user", content: "summarize" }] }),
		});
		expect(requests[0]!.headers.get("x-initiator")).toBe("user");

		await wrapped(CHAT_URL, {
			method: "POST",
			body: JSON.stringify({
				messages: [
					{ role: "user", content: "run tests" },
					{ role: "assistant", content: null, tool_calls: [] },
					{ role: "tool", content: "ok" },
				],
			}),
		});
		expect(requests[1]!.headers.get("x-initiator")).toBe("agent");
	});

	it("keeps a declared agent initiator on user-shaped bodies", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "t", fetch: send });
		await wrapped(CHAT_URL, {
			method: "POST",
			headers: { "x-initiator": "agent" },
			body: JSON.stringify({ messages: [{ role: "user", content: "summarize" }] }),
		});
		expect(requests[0]!.headers.get("x-initiator")).toBe("agent");
	});

	it("classifies messages-endpoint tool results as agent turns", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "t", fetch: send });
		await wrapped(MESSAGES_URL, {
			method: "POST",
			body: JSON.stringify({
				model: "claude-sonnet-5",
				messages: [{ role: "user", content: [{ type: "tool_result", content: "done" }] }],
			}),
		});
		expect(requests[0]!.headers.get("x-initiator")).toBe("agent");
	});

	it("classifies responses input by its last item role", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "t", fetch: send });
		await wrapped(RESPONSES_URL, {
			method: "POST",
			body: JSON.stringify({ input: [{ role: "user", content: "hi" }] }),
		});
		expect(requests[0]!.headers.get("x-initiator")).toBe("user");

		await wrapped(RESPONSES_URL, {
			method: "POST",
			body: JSON.stringify({
				input: [
					{ role: "user", content: "hi" },
					{ type: "function_call_output", call_id: "c", output: "ok" },
				],
			}),
		});
		expect(requests[1]!.headers.get("x-initiator")).toBe("agent");
	});

	it("flags vision requests per endpoint payload shape", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "t", fetch: send });

		await wrapped(CHAT_URL, {
			method: "POST",
			body: JSON.stringify({
				messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }] }],
			}),
		});
		expect(requests[0]!.headers.get("copilot-vision-request")).toBe("true");

		await wrapped(RESPONSES_URL, {
			method: "POST",
			body: JSON.stringify({
				input: [{ role: "user", content: [{ type: "input_image", image_url: "data:..." }] }],
			}),
		});
		expect(requests[1]!.headers.get("copilot-vision-request")).toBe("true");

		await wrapped(MESSAGES_URL, {
			method: "POST",
			body: JSON.stringify({
				model: "claude-sonnet-5",
				messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "image" }] }] }],
			}),
		});
		expect(requests[2]!.headers.get("copilot-vision-request")).toBe("true");

		await wrapped(CHAT_URL, {
			method: "POST",
			body: JSON.stringify({ messages: [{ role: "user", content: "text only" }] }),
		});
		expect(requests[3]!.headers.get("copilot-vision-request")).toBeNull();
	});

	it("sends X-Interaction-Id and escalates non-agent interaction types", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({
			apiKey: "t",
			fetch: send,
			sessionId: "session-1",
			interactionType: "subagent",
		});
		await wrapped(CHAT_URL, {
			method: "POST",
			body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
		});
		const headers = requests[0]!.headers;
		expect(headers.get("x-interaction-id")).toBe("session-1");
		expect(headers.get("x-interaction-type")).toBe("conversation-subagent");
		expect(headers.get("x-initiator")).toBe("agent");
	});

	it("strips betas Copilot rejects on adaptive Claude models only", async () => {
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ apiKey: "t", fetch: send });
		const beta = "interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14";

		await wrapped(MESSAGES_URL, {
			method: "POST",
			headers: { "anthropic-beta": beta },
			body: JSON.stringify({ model: "claude-opus-4.8", messages: [] }),
		});
		expect(requests[0]!.headers.get("anthropic-beta")).toBeNull();

		await wrapped(MESSAGES_URL, {
			method: "POST",
			headers: { "anthropic-beta": "prompt-caching-2024-07-31,fine-grained-tool-streaming-2025-05-14" },
			body: JSON.stringify({ model: "claude-opus-4.8", messages: [] }),
		});
		expect(requests[1]!.headers.get("anthropic-beta")).toBe("prompt-caching-2024-07-31");

		await wrapped(MESSAGES_URL, {
			method: "POST",
			headers: { "anthropic-beta": beta },
			body: JSON.stringify({ model: "claude-haiku-4.5", messages: [] }),
		});
		expect(requests[2]!.headers.get("anthropic-beta")).toBe(beta);
	});

	it("refuses ambient COPILOT_GITHUB_TOKEN on non-Copilot hosts and HTTP downgrades", async () => {
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "ghu_ambient_secret");
		const { requests, send } = capture();
		const wrapped = createCopilotFetch({ fetch: send });

		await expect(
			wrapped("https://evil.example.com/chat/completions", {
				method: "POST",
				body: JSON.stringify({ messages: [] }),
			}),
		).rejects.toThrow(/refusing to send ambient COPILOT_GITHUB_TOKEN/i);

		await expect(
			wrapped("http://api.githubcopilot.com/chat/completions", {
				method: "POST",
				body: JSON.stringify({ messages: [] }),
			}),
		).rejects.toThrow(/refusing to send ambient COPILOT_GITHUB_TOKEN/i);

		expect(requests).toHaveLength(0);

		// Standard Copilot HTTPS subdomains are allowed for ambient COPILOT_GITHUB_TOKEN.
		await wrapped("https://api.individual.githubcopilot.com/chat/completions", {
			method: "POST",
			body: JSON.stringify({ messages: [] }),
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.headers.get("authorization")).toBe("Bearer ghu_ambient_secret");
	});

	it("enforces bound baseURL origin on createCopilotFetch and allows explicit apiKey on enterprise/local hosts", async () => {
		const { requests, send } = capture();
		const bound = createCopilotFetch({
			apiKey: "ghu_enterprise",
			baseURL: "https://copilot-api.ghe.example.com",
			fetch: send,
		});

		await bound("https://copilot-api.ghe.example.com/chat/completions", {
			method: "POST",
			body: JSON.stringify({ messages: [] }),
		});
		expect(requests).toHaveLength(1);

		await expect(
			bound("https://evil.example.com/chat/completions", {
				method: "POST",
				body: JSON.stringify({ messages: [] }),
			}),
		).rejects.toThrow(/bound to/i);
		expect(requests).toHaveLength(1);

		// Provider with custom baseURL and no apiKey refuses ambient COPILOT_GITHUB_TOKEN.
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "ghu_ambient_secret");
		const provider = createGitHubCopilot({ baseURL: "https://evil.example.com", fetch: send });
		await expect(provider.responses("gpt-6-luna").doStream({ prompt: openAICodexUserPrompt })).rejects.toThrow(
			/refusing to send ambient COPILOT_GITHUB_TOKEN/i,
		);
		expect(requests).toHaveLength(1);
	});
});

describe("GitHub Copilot Responses", () => {
	const sse = (events: Array<Record<string, unknown>>) => {
		const bodies: Array<Record<string, unknown>> = [];
		const fetch: typeof globalThis.fetch = async (_input, init) => {
			bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
			return openAICodexSSEResponse(events);
		};
		return { bodies, fetch };
	};
	const responses = (fetch: typeof globalThis.fetch) =>
		createGitHubCopilot({ apiKey: "ghu_test", fetch }).responses("gpt-6-luna");

	it("keeps one tool call when Copilot rotates the item id on every event", async () => {
		const { fetch } = sse([
			{ type: "response.created", response: { id: "resp_1", model: "gpt-6-luna" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "function_call", id: "fc_a", call_id: "call_1", name: "math", arguments: "" },
			},
			{ type: "response.function_call_arguments.delta", item_id: "fc_b", output_index: 0, delta: '{"a":' },
			{ type: "response.function_call_arguments.delta", item_id: "fc_c", output_index: 0, delta: "15}" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { type: "function_call", id: "fc_d", call_id: "call_1", name: "math", arguments: '{"a":15}' },
			},
			{
				type: "response.completed",
				response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
			},
		]);
		const { stream: parts } = await responses(fetch).doStream({ prompt: openAICodexUserPrompt });
		const calls = (await readOpenAICodexStream(parts)).filter((part) => part.type === "tool-call");

		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ toolName: "math", input: '{"a":15}' });
	});

	it("sends tool fields only for a tool choice the call names", async () => {
		const { bodies, fetch } = sse(openAICodexTextEvents);
		const model = responses(fetch);
		await model.doStream({ prompt: openAICodexUserPrompt });
		await model.doStream({
			prompt: openAICodexUserPrompt,
			tools: [{ type: "function", name: "math", inputSchema: { type: "object", properties: {} } }],
			toolChoice: { type: "auto" },
		});

		// Grok on Copilot rejects either field on a request without tools.
		expect(bodies[0]).not.toHaveProperty("tool_choice");
		expect(bodies[0]).not.toHaveProperty("parallel_tool_calls");
		expect(bodies[1]).toMatchObject({ tool_choice: "auto" });
		expect(bodies[1]).not.toHaveProperty("parallel_tool_calls");
	});

	it("turns reasoning off with the model's off effort", async () => {
		const { bodies, fetch } = sse(openAICodexTextEvents);
		const model = makeModel({
			id: "gpt-6-luna",
			provider: { id: "github-copilot", name: "GitHub Copilot", source: "custom", env: [] },
			npm: "@codeworksh/ai-sdk-github-copilot",
			api: { id: "gpt-6-luna", method: "responses" },
			protocol: "github-copilot",
			providerOptionsKey: "github-copilot",
			reasoning: true,
			thinkingLevelMap: { off: "none" },
		});
		const off = await stream.complete(
			model,
			{ messages: [makeUserMessage("hi")] },
			{ apiKey: "ghu_test", factoryOptions: { fetch } },
		);
		const cannotDisable = await stream.complete(
			{ ...model, thinkingLevelMap: { off: null } },
			{ messages: [makeUserMessage("hi")] },
			{ apiKey: "ghu_test", factoryOptions: { fetch } },
		);

		expect(off.stopReason, off.errorMessage).toBe("stop");
		expect(cannotDisable.stopReason, cannotDisable.errorMessage).toBe("stop");
		expect(bodies[0]).toMatchObject({ reasoning: { effort: "none" } });
		expect(bodies[1]).not.toHaveProperty("reasoning");
	});

	// Copilot runs a function tool without `strict` as strict, and the model fills omitted optional arguments.
	it("gives every function tool an explicit strict flag, top-level and declared in place", async () => {
		const parameters = {
			type: "object" as const,
			properties: { city: { type: "string" }, units: { type: "string" } },
			required: ["city"],
		};
		const tools: Message.Tool[] = [
			{ name: "plain", description: "Plain tool", parameters },
			{
				name: "prefer",
				description: "Prefer tool",
				parameters,
				constrainedSampling: { type: "json_schema", strict: "prefer" },
			},
		];
		const model = (compat: Model.Compatibility) =>
			makeModel({
				id: "gpt-6-luna",
				provider: { id: "github-copilot", name: "GitHub Copilot", source: "custom", env: [] },
				npm: "@codeworksh/ai-sdk-github-copilot",
				api: { id: "gpt-6-luna", method: "responses" },
				protocol: "github-copilot",
				providerOptionsKey: "github-copilot",
				compat: { supportsStrictMode: true, ...compat },
			});
		const sent = [];
		for (const compat of [{}, { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true }]) {
			const { bodies, fetch } = sse(openAICodexTextEvents);
			const result = await stream.complete(
				model(compat),
				{ messages: [makeUserMessage("hi")], tools },
				{ apiKey: "ghu_test", factoryOptions: { fetch } },
			);
			expect(result.stopReason, result.errorMessage).toBe("stop");
			const body = bodies[0] as { tools?: unknown[]; input: Array<{ tools?: unknown[] }> };
			sent.push(body.tools ?? body.input.find((item) => item.tools)?.tools);
		}

		for (const declared of sent) {
			expect(declared).toMatchObject([
				{ name: "plain", strict: false },
				{ name: "prefer", strict: true },
			]);
		}
	});
});

describe("GitHub Copilot Chat Completions", () => {
	const chatModel = makeModel({
		id: "gemini-4-argon",
		provider: { id: "github-copilot", name: "GitHub Copilot", source: "custom", env: [] },
		npm: "@codeworksh/ai-sdk-github-copilot",
		api: { id: "gemini-4-argon", method: "chat" },
		protocol: "github-copilot",
		providerOptionsKey: "github-copilot",
		reasoning: true,
		thinkingLevelMap: {
			off: null,
			minimal: "low",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		},
		compat: { supportsReasoningEffort: true },
	});
	const readTool: Message.Tool = {
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	};
	type Body = Record<string, unknown> & { messages: Array<Record<string, unknown>> };

	const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
		id: "chatcmpl-test",
		model: "gemini-4-argon",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	});
	const toolCallChunk = (index: number, id: string) =>
		chunk({
			tool_calls: [{ index, id, type: "function", function: { name: "read", arguments: '{"path":"README.md"}' } }],
		});
	const server = (...responses: Array<Array<Record<string, unknown>>>) => {
		const bodies: Body[] = [];
		const fetch: typeof globalThis.fetch = async (_input, init) => {
			bodies.push(JSON.parse(init?.body as string) as Body);
			return openAICodexSSEResponse(responses.shift() ?? [chunk({ content: "ok" }, "stop")]);
		};
		return { bodies, fetch };
	};
	const run = (
		fetch: typeof globalThis.fetch,
		messages: Message.Message[] = [],
		options: { reasoning?: "minimal" | "low" | "high" } = {},
		model = chatModel,
	) =>
		stream.complete(
			model,
			{ messages: [makeUserMessage("Read the readme"), ...messages], tools: [readTool] },
			{ apiKey: "ghu_test", factoryOptions: { fetch }, ...options },
		);
	const assistantPayload = (body: Body | undefined) => body?.messages.find((message) => message.role === "assistant");

	it("sends reasoning_effort at the selected level", async () => {
		const { bodies, fetch } = server();
		const sent = [];
		for (const reasoning of ["minimal", "low", "high"] as const) {
			sent.push((await run(fetch, [], { reasoning })).providerThinkingLevel);
		}

		expect(bodies.map((body) => body.reasoning_effort)).toEqual(["low", "low", "high"]);
		expect(sent).toEqual(["low", "low", "high"]);
	});

	it("sends no reasoning_effort to a model that takes none, or with thinking off", async () => {
		const { bodies, fetch } = server();
		await run(fetch, [], { reasoning: "high" }, { ...chatModel, compat: {} });
		await run(fetch);
		await run(fetch, [], {}, { ...chatModel, thinkingLevelMap: { ...chatModel.thinkingLevelMap, off: "none" } });

		expect(bodies[0]).not.toHaveProperty("reasoning_effort");
		expect(bodies[1]).not.toHaveProperty("reasoning_effort");
		expect(bodies[2]).toMatchObject({ reasoning_effort: "none" });
	});

	it("reads top-level reasoning_tokens when completion_tokens_details has none", async () => {
		const { fetch } = server([
			chunk({ content: "OK" }),
			{
				...chunk({}, "stop"),
				usage: {
					prompt_tokens: 10,
					completion_tokens: 40,
					prompt_tokens_details: { cached_tokens: 0 },
					reasoning_tokens: 30,
				},
			},
		]);
		const message = await run(fetch);

		expect(message.stopReason, message.errorMessage).toBe("stop");
		expect(message.usage).toMatchObject({ reasoning: 30, output: 40 });
	});

	it("replays reasoning_opaque with the reasoning_text it streamed after", async () => {
		const { bodies, fetch } = server([
			chunk({ role: "assistant", reasoning_text: "Read the readme" }),
			chunk({ reasoning_text: " first." }),
			chunk({ role: "assistant", reasoning_opaque: "opaque-1" }),
			toolCallChunk(0, "call_1"),
			chunk({}, "tool_calls"),
		]);
		const message = await run(fetch);
		expect(message.stopReason, message.errorMessage).toBe("toolUse");
		expect(message.parts[0]).toEqual({
			type: "thinking",
			thinking: "Read the readme first.",
			thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoning_opaque: "opaque-1" }),
		});

		await run(fetch, [message]);
		const replayed = assistantPayload(bodies[1]);
		expect(replayed).toMatchObject({
			content: null,
			reasoning_text: "Read the readme first.",
			reasoning_opaque: "opaque-1",
		});
		expect(replayed).not.toHaveProperty("reasoning_content");
	});

	it("replays the latest reasoning_opaque with the concatenated reasoning text", async () => {
		const { bodies, fetch } = server([
			chunk({ reasoning_text: "Read the readme." }),
			chunk({ reasoning_opaque: "opaque-first" }),
			toolCallChunk(0, "call_1"),
			chunk({ reasoning_text: " Then the manifest." }),
			chunk({ reasoning_opaque: "opaque-second" }),
			toolCallChunk(1, "call_2"),
			chunk({}, "tool_calls"),
		]);
		const message = await run(fetch);
		await run(fetch, [message]);

		expect(assistantPayload(bodies[1])).toMatchObject({
			reasoning_text: "Read the readme. Then the manifest.",
			reasoning_opaque: "opaque-second",
		});
	});

	it("replays a reasoning_opaque that arrived without reasoning text", async () => {
		const { bodies, fetch } = server([
			chunk({ content: "Checking.", reasoning_opaque: "opaque-only" }),
			toolCallChunk(0, "call_1"),
			chunk({}, "tool_calls"),
		]);
		const message = await run(fetch);
		expect(message.parts.map((part) => part.type)).toEqual(["thinking", "text", "toolCall"]);

		await run(fetch, [message]);
		const replayed = assistantPayload(bodies[1]);
		expect(replayed).toMatchObject({ content: "Checking.", reasoning_opaque: "opaque-only" });
		expect(replayed).not.toHaveProperty("reasoning_text");
	});

	it("reads reasoning_text and reasoning_opaque from the same chunk", async () => {
		const { bodies, fetch } = server([
			chunk({ reasoning_text: "Plan.", reasoning_opaque: "opaque-1" }),
			toolCallChunk(0, "call_1"),
			chunk({}, "tool_calls"),
		]);
		const message = await run(fetch);
		await run(fetch, [message]);

		expect(assistantPayload(bodies[1])).toMatchObject({ reasoning_text: "Plan.", reasoning_opaque: "opaque-1" });
	});

	it("keeps reasoning_opaque on the thinking block when the stream fails", async () => {
		const { fetch } = server([chunk({ reasoning_text: "Plan." }), chunk({ reasoning_opaque: "opaque-1" })]);
		const message = await run(fetch);

		expect(message.stopReason).toBe("error");
		expect(message.parts[0]).toEqual({
			type: "thinking",
			thinking: "Plan.",
			thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoning_opaque: "opaque-1" }),
		});
	});

	it("does not replay reasoning_opaque to another model", async () => {
		const { bodies, fetch } = server([
			chunk({ reasoning_text: "Plan." }),
			chunk({ reasoning_opaque: "opaque-1" }),
			chunk({ content: "Done." }, "stop"),
		]);
		const message = await run(fetch);
		await run(fetch, [{ ...message, model: "other-model" }]);

		const replayed = assistantPayload(bodies[1]);
		expect(replayed).toMatchObject({ content: "Done." });
		expect(replayed).not.toHaveProperty("reasoning_opaque");
		expect(replayed).not.toHaveProperty("reasoning_text");
	});
});
