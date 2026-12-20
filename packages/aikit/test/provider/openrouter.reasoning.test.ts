import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import * as Message from "../../src/message/message.ts";
import * as Model from "../../src/model/model.ts";
import { stream } from "../../src/stream.ts";
import { makeModel, makeUserMessage } from "../utils/fixtures.ts";

const openRouterClaude = makeModel({
	id: "anthropic/claude-haiku-5.5",
	provider: { id: "openrouter", name: "OpenRouter", source: "api", env: ["OPENROUTER_API_KEY"] },
	protocol: Model.KnownProviderEnum.openrouter,
	npm: "@openrouter/ai-sdk-provider",
	providerOptionsKey: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: true,
});

const readTool = Message.defineTool({
	name: "read",
	description: "Read a file",
	parameters: Type.Object({ path: Type.String() }),
});

function sse(chunks: readonly Record<string, unknown>[]): Response {
	const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> {
	return {
		id: "gen-openrouter-test",
		model: openRouterClaude.id,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function toolCallChunk(
	index = 0,
	id = "call_1",
	name = "read",
	args = '{"path":"README.md"}',
): Record<string, unknown> {
	return chunk({
		tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }],
	});
}

function server(turnChunks: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>) {
	const bodies: Record<string, unknown>[] = [];
	let turn = 0;
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
		const chunks = turnChunks[turn++] ?? [chunk({ content: "ok" }), chunk({}, "stop")];
		return sse(chunks);
	};
	return { bodies, fetch };
}

function assistantPayload(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const messages = body?.messages as Array<Record<string, unknown>> | undefined;
	return messages?.find((message) => message.role === "assistant");
}

async function run(
	fetch: typeof globalThis.fetch,
	history: Message.Message[] = [],
	model: typeof openRouterClaude = openRouterClaude,
) {
	return stream(
		model,
		{ messages: [makeUserMessage("Check the readme."), ...history], tools: [readTool] },
		{ apiKey: "or-test", cacheRetention: "none", factoryOptions: { fetch } },
	).result();
}

describe("OpenRouter reasoning_details streaming and replay", () => {
	it("preserves a signature delivered in a text-less reasoning.text delta", async () => {
		const expected = [
			{
				type: "reasoning.text",
				text: "I should call the read tool.",
				index: 0,
				signature: "sha256:late-signature",
				format: "anthropic-claude-v1",
			},
		];
		const { bodies, fetch } = server([
			[
				chunk({ reasoning_details: [{ type: "reasoning.text", text: "I should call the read tool.", index: 0 }] }),
				chunk({
					reasoning_details: [
						{
							type: "reasoning.text",
							signature: "sha256:late-signature",
							format: "anthropic-claude-v1",
							index: 0,
						},
					],
				}),
				toolCallChunk(),
				chunk({}, "tool_calls"),
			],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		const thinking = message.parts.find((part) => part.type === "thinking");
		expect(thinking?.thinking).toBe("I should call the read tool.");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual(expected);

		await run(fetch, [message]);
		expect(assistantPayload(bodies[1])?.reasoning_details).toEqual(expected);
	});

	it.each([
		[
			"null text",
			{
				type: "reasoning.text",
				text: null,
				signature: "sha256:standalone-signature",
				format: "anthropic-claude-v1",
				index: 0,
			},
		],
		[
			"omitted text",
			{ type: "reasoning.text", signature: "sha256:standalone-signature", format: "anthropic-claude-v1", index: 0 },
		],
	])("normalizes standalone signature-only reasoning.text deltas with %s", async (_, delta) => {
		const expected = [
			{
				type: "reasoning.text",
				text: "",
				signature: "sha256:standalone-signature",
				format: "anthropic-claude-v1",
				index: 0,
			},
		];
		const { bodies, fetch } = server([
			[chunk({ reasoning_details: [delta] }), toolCallChunk(), chunk({}, "tool_calls")],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		const thinking = message.parts.find((part) => part.type === "thinking");
		expect(thinking?.thinking).toBe("");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual(expected);

		await run(fetch, [message]);
		expect(assistantPayload(bodies[1])?.reasoning_details).toEqual(expected);
	});

	it("keeps consecutive reasoning.text entries with distinct index separate so both signatures survive", async () => {
		const expected = [
			{
				type: "reasoning.text",
				index: 0,
				text: "",
				signature: "S0",
				format: "anthropic-claude-v1",
			},
			{
				type: "reasoning.text",
				index: 1,
				text: "Checking the calendar.",
				signature: "S1",
				format: "anthropic-claude-v1",
			},
		];
		const { bodies, fetch } = server([
			[
				chunk({
					reasoning_details: [
						{ type: "reasoning.text", index: 0, text: "", signature: "S0", format: "anthropic-claude-v1" },
					],
				}),
				chunk({
					reasoning_details: [
						{ type: "reasoning.text", index: 1, text: "Checking the calendar.", format: "anthropic-claude-v1" },
					],
				}),
				chunk({
					reasoning_details: [
						{ type: "reasoning.text", index: 1, signature: "S1", format: "anthropic-claude-v1" },
					],
				}),
				toolCallChunk(),
				chunk({}, "tool_calls"),
			],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		const thinking = message.parts.find((part) => part.type === "thinking");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual(expected);

		await run(fetch, [message]);
		expect(assistantPayload(bodies[1])?.reasoning_details).toEqual(expected);
	});

	it("keeps consecutive reasoning.summary entries with distinct index separate while merging matching indexes", async () => {
		const expected = [
			{
				type: "reasoning.summary",
				index: 0,
				summary: "First part. Second part.",
				format: "openai-responses-v1",
			},
			{
				type: "reasoning.summary",
				index: 1,
				summary: "Next thought.",
				format: "openai-responses-v1",
			},
		];
		const { bodies, fetch } = server([
			[
				chunk({
					reasoning_details: [
						{ type: "reasoning.summary", index: 0, summary: "First part.", format: "openai-responses-v1" },
					],
				}),
				chunk({
					reasoning_details: [{ type: "reasoning.summary", index: 0, summary: " Second part." }],
				}),
				chunk({
					reasoning_details: [
						{ type: "reasoning.summary", index: 1, summary: "Next thought.", format: "openai-responses-v1" },
					],
				}),
				chunk({ content: "Done." }, "stop"),
			],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		const thinking = message.parts.find((part) => part.type === "thinking");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual(expected);

		await run(fetch, [message]);
		expect(assistantPayload(bodies[1])?.reasoning_details).toEqual(expected);
	});

	it("captures a late signature-only reasoning.text delta that arrives after text starts", async () => {
		const expected = [
			{
				type: "reasoning.text",
				index: 0,
				text: "Checking first.",
				signature: "S-late",
				format: "anthropic-claude-v1",
			},
		];
		const { bodies, fetch } = server([
			[
				chunk({ reasoning_details: [{ type: "reasoning.text", index: 0, text: "Checking first." }] }),
				chunk({ content: "Here is the answer." }),
				chunk({
					reasoning_details: [
						{ type: "reasoning.text", index: 0, signature: "S-late", format: "anthropic-claude-v1" },
					],
				}),
				chunk({}, "stop"),
			],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		const thinking = message.parts.find((part) => part.type === "thinking");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual(expected);

		await run(fetch, [message]);
		expect(assistantPayload(bodies[1])?.reasoning_details).toEqual(expected);
	});

	it("preserves encrypted-only reasoning_details without visible reasoning text", async () => {
		const expected = [
			{
				type: "reasoning.encrypted",
				id: "rs_1",
				data: "encrypted-payload",
				format: "openai-responses-v1",
				index: 0,
			},
		];
		const { bodies, fetch } = server([
			[chunk({ reasoning_details: expected }), toolCallChunk(), chunk({}, "tool_calls")],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		expect(message.parts.find((part) => part.type === "thinking")).toEqual({
			type: "thinking",
			thinking: "",
			thinkingSignature: JSON.stringify(expected),
		});

		await run(fetch, [message]);
		expect(assistantPayload(bodies[1])?.reasoning_details).toEqual(expected);
	});

	it("does not replay OpenRouter reasoning_details to a different model", async () => {
		const { bodies, fetch } = server([
			[
				chunk({
					reasoning_details: [
						{
							type: "reasoning.text",
							index: 0,
							text: "Internal thought.",
							signature: "S0",
							format: "anthropic-claude-v1",
						},
					],
				}),
				chunk({ content: "Done." }, "stop"),
			],
			[chunk({ content: "ok" }), chunk({}, "stop")],
		]);

		const message = await run(fetch);
		await run(fetch, [message], { ...openRouterClaude, id: "deepseek/deepseek-v4.1-flash" });

		expect(assistantPayload(bodies[1])).not.toHaveProperty("reasoning_details");
	});
});
