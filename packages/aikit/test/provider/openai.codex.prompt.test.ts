/** AI SDK prompt conversion for the OpenAI Codex Responses protocol. */
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { describe, expect, it } from "vite-plus/test";
import {
	convertToResponsesPrompt,
	encodeResponsesTextSignature,
	type ResponsesPromptOptions,
} from "../../src/providers/responses/prompt.ts";
import { appendGrammarInputJsonDelta } from "../../src/providers/responses/tools.ts";

/** Codex's prompt shape: options under `openai-codex`. */
function codexPrompt(
	prompt: Parameters<typeof convertToResponsesPrompt>[0],
	options: Partial<ResponsesPromptOptions> = {},
) {
	return convertToResponsesPrompt(prompt, {
		provider: "openai-codex",
		defaultToolStrict: null,
		...options,
	});
}

describe("prompt conversion", () => {
	it("replays signed reasoning, assistant message ids, and deferred-tool namespaces", () => {
		const signedReasoning = {
			type: "reasoning" as const,
			id: "rs_1",
			summary: [],
			encrypted_content: "encrypted",
		};
		const { input } = codexPrompt([
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "summary",
						providerOptions: {
							"openai-codex": { reasoningItem: JSON.stringify(signedReasoning) },
						},
					},
					{
						type: "text",
						text: "answer",
						providerOptions: { "openai-codex": { messageId: "msg_1" } },
					},
					{
						type: "tool-call",
						toolCallId: "call_1|fc_1",
						toolName: "search",
						input: { query: "docs" },
						providerOptions: { "openai-codex": { namespace: "workspace" } },
					},
				],
			},
		]);

		expect(input).toEqual([
			signedReasoning,
			{
				type: "message",
				role: "assistant",
				id: "msg_1",
				content: [{ type: "output_text", text: "answer", annotations: [] }],
				status: "completed",
			},
			{
				type: "function_call",
				id: "fc_1",
				call_id: "call_1",
				name: "search",
				status: "completed",
				arguments: '{"query":"docs"}',
				namespace: "workspace",
			},
		]);
	});

	it("converts AI SDK V4 image file data to input_image entries", () => {
		const { input } = codexPrompt([
			{
				role: "user",
				content: [
					{
						type: "file",
						mediaType: "image/png",
						data: { type: "data", data: "aGVsbG8=" },
					},
				],
			},
		]);

		expect(input[0]).toEqual({
			role: "user",
			content: [{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=", detail: "auto" }],
		});
	});

	it("replays native custom tool calls and results from ordinary AI SDK tool parts", () => {
		const grammarToolInputProperties = new Map([["sample", "payload"]]);
		const { input } = codexPrompt(
			[
				{
					role: "assistant",
					content: [
						{
							type: "tool-call",
							toolCallId: "call_1|ctc_1",
							toolName: "sample",
							input: { payload: "abc" },
							providerOptions: { "openai-codex": { namespace: "grammar" } },
						},
					],
				},
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: "call_1|ctc_1",
							toolName: "sample",
							output: { type: "text", value: "accepted" },
						},
					],
				},
			],
			{ grammarToolInputProperties },
		);

		expect(input).toEqual([
			{
				type: "custom_tool_call",
				id: "ctc_1",
				call_id: "call_1",
				name: "sample",
				status: "completed",
				input: "abc",
				namespace: "grammar",
			},
			{ type: "custom_tool_call_output", call_id: "call_1", output: "accepted" },
		]);
	});

	it("produces append-only JSON deltas for raw grammar input", () => {
		const buffer = { input: "", started: false, closed: false };
		expect(appendGrammarInputJsonDelta(buffer, "payload", 'a"', false)).toBe('{"payload":"a\\"');
		expect(appendGrammarInputJsonDelta(buffer, "payload", 'a"\nb', true)).toBe('\\nb"}');
		expect(appendGrammarInputJsonDelta(buffer, "payload", 'a"\nb', true)).toBeUndefined();
	});

	it("omits Responses item ids for non-composite and cross-model tool calls", () => {
		const { input } = codexPrompt([
			{
				role: "assistant",
				content: [
					{ type: "tool-call", toolCallId: "plain_id", toolName: "first", input: {} },
					{
						type: "tool-call",
						toolCallId: "call_2|fc_2",
						toolName: "second",
						input: {},
						providerOptions: { "openai-codex": { omitItemId: true } },
					},
				],
			},
		]);

		expect(input).toEqual([
			{ type: "function_call", call_id: "plain_id", name: "first", status: "completed", arguments: "{}" },
			{ type: "function_call", call_id: "call_2", name: "second", status: "completed", arguments: "{}" },
		]);
	});

	it("keeps image tool results inside function_call_output for vision models", () => {
		const prompt: LanguageModelV3Prompt = [
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "call_1|fc_1",
						toolName: "screenshot",
						output: {
							type: "content",
							value: [
								{ type: "text", text: "the page" },
								{ type: "file-data", data: "aGVsbG8=", mediaType: "image/png" },
							],
						},
					},
				],
			},
		];

		expect(codexPrompt(prompt, { supportsImages: true }).input[0]).toEqual({
			type: "function_call_output",
			call_id: "call_1",
			output: [
				{ type: "input_text", text: "the page" },
				{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=", detail: "auto" },
			],
		});
		expect(codexPrompt(prompt, { supportsImages: false }).input[0]).toEqual({
			type: "function_call_output",
			call_id: "call_1",
			output: "the page",
		});
	});

	it("replays assistant phase metadata and hashes overlong message ids deterministically", () => {
		const longId = `msg_${"x".repeat(80)}`;
		const { input } = codexPrompt([
			{
				role: "assistant",
				content: [
					{
						type: "text",
						text: "checking files",
						providerOptions: { "openai-codex": { messageId: "msg_1", phase: "commentary" } },
					},
					{
						type: "text",
						text: "all done",
						providerOptions: {
							"openai-codex": { messageId: encodeResponsesTextSignature(longId, "final_answer") },
						},
					},
				],
			},
		]);

		expect(input[0]).toEqual({
			type: "message",
			role: "assistant",
			id: "msg_1",
			content: [{ type: "output_text", text: "checking files", annotations: [] }],
			status: "completed",
			phase: "commentary",
		});
		const second = input[1] as { id?: string; phase?: string };
		expect(second.phase).toBe("final_answer");
		expect(second.id).toMatch(/^msg_[0-9a-z]+$/);
		expect(second.id!.length).toBeLessThanOrEqual(64);
	});

	it("preserves multimodal image arrays inside custom_tool_call_output", () => {
		const grammarToolInputProperties = new Map([["edit", "patch"]]);
		const prompt: LanguageModelV3Prompt = [
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "call_1|ctc_1",
						toolName: "edit",
						output: {
							type: "content",
							value: [
								{ type: "text", text: "rendered" },
								{ type: "file-data", data: "aGVsbG8=", mediaType: "image/png" },
							],
						},
					},
				],
			},
		];

		expect(codexPrompt(prompt, { grammarToolInputProperties, supportsImages: true }).input[0]).toEqual({
			type: "custom_tool_call_output",
			call_id: "call_1",
			output: [
				{ type: "input_text", text: "rendered" },
				{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=", detail: "auto" },
			],
		});
	});
});
