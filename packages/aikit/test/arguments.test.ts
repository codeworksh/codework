/** Final tool-call arguments: parsed strictly, and reported instead of run when they are not a JSON object. */
import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import { stream } from "../src/llm/stream.ts";
import type * as Message from "../src/message/message.ts";
import { parseToolCallArguments } from "../src/utils/jsonparse.ts";
import { validateToolArguments } from "../src/utils/validation.ts";
import { fakeAnthropic, messageStart } from "./utils/anthropic.ts";
import { makeModel, makeUserMessage } from "./utils/fixtures.ts";
import {
	createOpenAICodexMockFetch,
	OPENAI_CODEX_TEST_API_KEY,
	openAICodexModels,
	openAICodexSSEResponse,
} from "./utils/openai-codex.ts";

const write: Message.Tool = {
	name: "write",
	description: "Write a file",
	parameters: Type.Object({ path: Type.String(), content: Type.String() }),
};

const context: Message.Context = { messages: [makeUserMessage("Write the file.")], tools: [write] };

const MALFORMED = '{"path":"notes.txt","content":"hi","mode":.5}';
const CUT_OFF = '{"path":"notes.txt","content":"hel';

function onlyToolCall(message: Message.AssistantMessage): Message.ToolCall {
	expect(message.stopReason, message.errorMessage).toBe("toolUse");
	const calls = message.parts.filter((part) => part.type === "toolCall");
	expect(calls).toHaveLength(1);
	return calls[0]!;
}

describe("parseToolCallArguments", () => {
	it("parses complete JSON and repairs invalid escapes", () => {
		expect(parseToolCallArguments(String.raw`{"kind":"seek","note":"\qurl"}`)).toEqual({
			arguments: { kind: "seek", note: "\\qurl" },
		});
	});

	it("uses empty arguments for empty text", () => {
		expect(parseToolCallArguments("")).toEqual({ arguments: {} });
		expect(parseToolCallArguments(undefined)).toEqual({ arguments: {} });
	});

	it("does not keep the valid prefix of malformed JSON", () => {
		const result = parseToolCallArguments(MALFORMED);
		expect(result.arguments).toEqual({});
		expect(result.argumentsError).toMatch(/\n\nReceived arguments:\n/);
		expect(result.argumentsError?.endsWith(MALFORMED)).toBe(true);
	});

	it("does not complete cut-off JSON", () => {
		const result = parseToolCallArguments(CUT_OFF);
		expect(result.arguments).toEqual({});
		expect(result.argumentsError?.endsWith(CUT_OFF)).toBe(true);
	});

	it("rejects JSON that is not an object", () => {
		expect(parseToolCallArguments("[1,2]")).toEqual({
			arguments: {},
			argumentsError: "Tool arguments must be a JSON object\n\nReceived arguments:\n[1,2]",
		});
	});
});

/** One Anthropic `tool_use` block whose streamed input is `input`. */
function anthropicToolUse(input: string) {
	return [
		messageStart,
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_1", name: "write", input: {} },
		},
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: input } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
}

const anthropic = makeModel({ id: "claude-haiku-4-5", npm: "@ai-sdk/anthropic" });

async function throughAnthropic(input: string) {
	const server = fakeAnthropic(anthropicToolUse(input));
	const events = stream(anthropic, context, { apiKey: "test-key", factoryOptions: { fetch: server.fetch } });
	const finals: Message.ToolCall[] = [];
	for await (const event of events) if (event.type === "toolcall.final") finals.push(structuredClone(event.toolCall));
	return { call: onlyToolCall(await events.result()), finals };
}

// The AI SDK marks a call whose text is not JSON as invalid and keeps that text on the error, unrepaired.
describe("final arguments through the AI SDK", () => {
	it("reports malformed arguments with the parser's reason and the raw text", async () => {
		const { call, finals } = await throughAnthropic(MALFORMED);
		expect(call.arguments).toEqual({});
		expect(call.argumentsError).toMatch(/^Unexpected token/);
		expect(call.argumentsError?.endsWith(`\n\nReceived arguments:\n${MALFORMED}`)).toBe(true);
		expect(finals).toEqual([call]);
	});

	it("reports cut-off arguments instead of completing them", async () => {
		const { call } = await throughAnthropic(CUT_OFF);
		expect(call.arguments).toEqual({});
		expect(call.argumentsError?.endsWith(`\n\nReceived arguments:\n${CUT_OFF}`)).toBe(true);
	});

	it("repairs invalid escapes the SDK refuses", async () => {
		const { call } = await throughAnthropic(String.raw`{"path":"C:\xdir","content":"a"}`);
		expect(call.arguments).toEqual({ path: "C:\\xdir", content: "a" });
		expect(call).not.toHaveProperty("argumentsError");
	});

	it("reports arguments that are JSON but not an object", async () => {
		const { call } = await throughAnthropic("[1,2]");
		expect(call.arguments).toEqual({});
		expect(call.argumentsError).toBe("Tool arguments must be a JSON object\n\nReceived arguments:\n[1,2]");
	});

	it("keeps valid arguments as they are", async () => {
		const { call } = await throughAnthropic('{"path":"notes.txt","content":"hi"}');
		expect(call.arguments).toEqual({ path: "notes.txt", content: "hi" });
		expect(call).not.toHaveProperty("argumentsError");
	});
});

describe("final arguments through our Responses transport", () => {
	it("reports malformed arguments with the parser's reason and the raw text", async () => {
		const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "write" };
		const { fetch } = createOpenAICodexMockFetch(
			openAICodexSSEResponse([
				{ type: "response.created", response: { id: "resp_1", model: "gpt-6-luna" } },
				{ type: "response.output_item.added", item: { ...item, arguments: "" } },
				{ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: MALFORMED },
				{ type: "response.output_item.done", item: { ...item, arguments: MALFORMED } },
				{ type: "response.completed", response: { status: "completed" } },
			]),
		);
		const message = await stream(openAICodexModels()["gpt-6-luna"]!, context, {
			apiKey: OPENAI_CODEX_TEST_API_KEY,
			factoryOptions: { fetch },
		}).result();

		const call = onlyToolCall(message);
		expect(call.arguments).toEqual({});
		expect(call.argumentsError).toMatch(/^Unexpected token/);
		expect(call.argumentsError?.endsWith(`\n\nReceived arguments:\n${MALFORMED}`)).toBe(true);
	});
});

describe("validateToolArguments", () => {
	it("reports malformed arguments JSON instead of validating empty arguments", () => {
		const call: Message.ToolCallInFlight = {
			callID: "tool-1",
			name: "write",
			rawArgs: {},
			argumentsError: "Unexpected token",
		};
		expect(() => validateToolArguments(write, call)).toThrow('Invalid arguments for tool "write": Unexpected token');
	});
});
