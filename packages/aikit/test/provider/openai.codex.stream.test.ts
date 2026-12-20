/** Streaming, SSE decoding, usage, and error mapping for the OpenAI Codex provider. */
import { APICallError } from "@ai-sdk/provider";
import { describe, expect, it } from "vite-plus/test";
import { createOpenAICodex } from "../../src/providers/openai-codex/index.ts";
import { encodeResponsesTextSignature, joinToolCallId } from "../../src/providers/responses/prompt.ts";
import { convertResponsesUsage } from "../../src/providers/responses/usage.ts";
import { stream as aikitStream } from "../../src/stream.ts";
import { makeUserMessage } from "../utils/fixtures.ts";
import {
	createOpenAICodexMockFetch,
	OPENAI_CODEX_TEST_API_KEY,
	openAICodexModels,
	openAICodexSSEResponse,
	openAICodexUserPrompt,
	readOpenAICodexStream,
} from "../utils/openai-codex.ts";

describe("usage and finish-reason mapping", () => {
	it("accounts separately for uncached, cache-read, cache-write, text, and reasoning tokens", () => {
		const usage = {
			input_tokens: 100,
			output_tokens: 30,
			input_tokens_details: { cached_tokens: 25, cache_write_tokens: 10 },
			output_tokens_details: { reasoning_tokens: 7 },
		};
		expect(convertResponsesUsage(usage)).toEqual({
			inputTokens: { total: 100, noCache: 65, cacheRead: 25, cacheWrite: 10 },
			outputTokens: { total: 30, text: 23, reasoning: 7 },
			raw: usage,
		});
	});
});

describe("doStream", () => {
	const streamError = (response: Response) => {
		const { fetch } = createOpenAICodexMockFetch(response);
		return createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })("gpt-5.4")
			.doStream({ prompt: openAICodexUserPrompt })
			.then(
				() => undefined,
				(thrown: unknown) => thrown,
			);
	};
	it("finishes and cancels the SSE body at the terminal response event", async () => {
		const encoder = new TextEncoder();
		let cancelled = false;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`,
						),
					);
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
		const { fetch } = createOpenAICodexMockFetch(response);
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })("gpt-5.4").doStream({
			prompt: openAICodexUserPrompt,
		});
		const parts = await readOpenAICodexStream(stream);
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } });
		expect(cancelled).toBe(true);
	});

	it("decodes CRLF, comments, and multiline SSE data", async () => {
		const response = new Response(
			[
				": keep-alive",
				"event: response",
				"id: event-1",
				'data: {"type":"response.created",',
				'data: "response":{"id":"resp_crlf","model":"gpt-5.4"}}',
				"",
				'data: {"type":"response.completed","response":{"status":"completed"}}',
				"",
				"",
			].join("\r\n"),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
		const { fetch } = createOpenAICodexMockFetch(response);
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })("gpt-5.4").doStream({
			prompt: openAICodexUserPrompt,
		});
		const parts = await readOpenAICodexStream(stream);

		expect(parts.map((part) => part.type)).toEqual(["stream-start", "response-metadata", "finish"]);
		expect(parts[1]).toMatchObject({ type: "response-metadata", id: "resp_crlf", modelId: "gpt-5.4" });
	});

	it("reports a retryable transport error when SSE closes before a terminal event", async () => {
		const events = [{ type: "response.created", response: { id: "resp_truncated", model: "gpt-5.4" } }];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })("gpt-5.4").doStream({
			prompt: openAICodexUserPrompt,
		});
		const parts = await readOpenAICodexStream(stream);
		const error = parts.at(-1);

		expect(parts.some((part) => part.type === "finish")).toBe(false);
		expect(error?.type).toBe("error");
		if (error?.type === "error") {
			expect(APICallError.isInstance(error.error)).toBe(true);
			expect(error.error).toMatchObject({
				message: expect.stringContaining("closed before response.completed"),
				isRetryable: true,
			});
		}
	});

	it("does not accept the WebSocket-only response.done event on HTTP", async () => {
		const events = [{ type: "response.done", response: { status: "completed" } }];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })("gpt-5.4").doStream({
			prompt: openAICodexUserPrompt,
		});
		const parts = await readOpenAICodexStream(stream);

		expect(parts.some((part) => part.type === "finish")).toBe(false);
		expect(parts.at(-1)).toMatchObject({ type: "error" });
	});

	it("streams reasoning summaries as reasoning parts", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_2", model: "gpt-5.4" } },
			{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_1" } },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "Thinking" },
			{ type: "response.reasoning_text.delta", item_id: "rs_1", delta: " harder" },
			{ type: "response.output_item.done", item: { type: "reasoning", id: "rs_1" } },
			{ type: "response.completed", response: { status: "completed" } },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const provider = createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch });
		const { stream } = await provider("gpt-5.4").doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);

		expect(parts.map((part) => part.type)).toEqual([
			"stream-start",
			"response-metadata",
			"reasoning-start",
			"reasoning-delta",
			"reasoning-delta",
			"reasoning-end",
			"finish",
		]);
		const reasoningEnd = parts.find((part) => part.type === "reasoning-end");
		expect(reasoningEnd).toMatchObject({
			providerMetadata: { "openai-codex": { reasoningItem: expect.stringContaining('"id":"rs_1"') } },
		});
	});

	it("streams tool calls with composite ids and a tool-calls finish reason", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_3", model: "gpt-5.4" } },
			{
				type: "response.output_item.added",
				item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "math_operation", arguments: "" },
			},
			{ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"a":' },
			{ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "15}" },
			{
				type: "response.output_item.done",
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "math_operation",
					arguments: '{"a":15}',
					namespace: "math",
				},
			},
			{
				type: "response.completed",
				response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
			},
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const provider = createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch });
		const { stream } = await provider("gpt-5.4").doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);

		expect(parts.map((part) => part.type)).toEqual([
			"stream-start",
			"response-metadata",
			"tool-input-start",
			"tool-input-delta",
			"tool-input-delta",
			"tool-input-end",
			"tool-call",
			"finish",
		]);

		const toolCallId = joinToolCallId("call_1", "fc_1");
		const start = parts.find((part) => part.type === "tool-input-start");
		expect(start).toMatchObject({ id: toolCallId, toolName: "math_operation" });

		const toolCall = parts.find((part) => part.type === "tool-call");
		expect(toolCall).toMatchObject({
			toolCallId,
			toolName: "math_operation",
			input: '{"a":15}',
			providerMetadata: { "openai-codex": { namespace: "math" } },
		});

		const finish = parts.at(-1);
		expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls", raw: "completed" } });
	});

	it("maps max-output incomplete responses to a length finish reason", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_4", model: "gpt-5.4" } },
			{
				type: "response.incomplete",
				response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			},
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const provider = createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch });
		const { stream } = await provider("gpt-5.4").doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);

		expect(parts.at(-1)).toMatchObject({
			type: "finish",
			finishReason: { unified: "length", raw: "incomplete.max_output_tokens" },
		});
	});

	it("maps content-filter incomplete responses to ContentPolicy", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_cf", model: "gpt-6-luna" } },
			{
				type: "response.incomplete",
				response: { status: "incomplete", incomplete_details: { reason: "content_filter" } },
			},
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const model = openAICodexModels()["gpt-6-luna"]!;
		const result = await aikitStream.complete(
			model,
			{ messages: [makeUserMessage("blocked")] },
			{ apiKey: OPENAI_CODEX_TEST_API_KEY, factoryOptions: { fetch } },
		);

		expect(result.stopReason).toBe("error");
		expect(result.failure).toMatchObject({ _tag: "ContentPolicy", retryable: false });
	});

	it("maps incomplete responses without a max-output reason to an error", async () => {
		const events = [{ type: "response.incomplete", response: { status: "incomplete" } }];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })("gpt-5.4").doStream({
			prompt: openAICodexUserPrompt,
		});
		const parts = await readOpenAICodexStream(stream);

		expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error", raw: "incomplete" } });
	});

	it("surfaces stream error events as error parts", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_5", model: "gpt-5.4" } },
			{ type: "error", code: "rate_limit_exceeded", message: "Please try again in 250ms." },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const provider = createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch });
		const { stream } = await provider("gpt-5.4").doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);

		const error = parts.find((part) => part.type === "error");
		expect(error?.type === "error" && error.error instanceof Error && error.error.message).toContain("try again");
		if (error?.type === "error" && APICallError.isInstance(error.error)) {
			expect(error.error).toMatchObject({ statusCode: 429, isRetryable: true });
			expect(error.error.responseHeaders).toMatchObject({ "retry-after": "0.25" });
			expect(error.error.data).toEqual({
				error: {
					code: "rate_limit_exceeded",
					type: "error",
					message: "Please try again in 250ms.",
				},
			});
		}
	});

	it("surfaces response.failed events as error parts", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_6", model: "gpt-5.4" } },
			{ type: "response.failed", response: { error: { code: "server_error", message: "backend exploded" } } },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const provider = createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch });
		const { stream } = await provider("gpt-5.4").doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);

		const error = parts.find((part) => part.type === "error");
		expect(error?.type === "error" && error.error instanceof Error && error.error.message).toContain(
			"backend exploded",
		);
	});

	it("throws APICallError with a friendly message on usage limits", async () => {
		const errorBody = JSON.stringify({
			error: {
				code: "usage_limit_reached",
				type: "GoUsageLimitError",
				message: "usage limit",
				plan_type: "PLUS",
				resets_at: Math.round(Date.now() / 1000) + 30 * 60,
			},
		});
		const error = await streamError(new Response(errorBody, { status: 429, statusText: "Too Many Requests" }));

		expect(APICallError.isInstance(error)).toBe(true);
		if (APICallError.isInstance(error)) {
			expect(error.statusCode).toBe(429);
			expect(error.message).toContain("ChatGPT usage limit");
			expect(error.message).toContain("plus plan");
			expect(error.isRetryable).toBe(false);
			expect(error.data).toMatchObject({ error: { code: "usage_limit_reached" } });
		}
	});

	it("keeps transient HTTP rate limits retryable and preserves backend metadata", async () => {
		const errorBody = JSON.stringify({
			error: {
				code: "rate_limit_exceeded",
				message: "Rate limit reached. Please try again in 1.5s.",
			},
		});
		const error = await streamError(
			new Response(errorBody, {
				status: 429,
				statusText: "Too Many Requests",
				headers: { "x-oai-request-id": "req_codex" },
			}),
		);

		expect(APICallError.isInstance(error)).toBe(true);
		if (APICallError.isInstance(error)) {
			expect(error.message).toContain("Rate limit reached");
			expect(error.message).not.toContain("ChatGPT usage limit");
			expect(error.isRetryable).toBe(true);
			expect(error.data).toMatchObject({ error: { code: "rate_limit_exceeded" } });
			expect(error.responseHeaders).toMatchObject({ "x-oai-request-id": "req_codex" });
		}
	});

	it("treats usage-not-included, spend-limit, credit-exhausted, and flex-unavailable 429s as terminal", async () => {
		for (const code of [
			"usage_not_included",
			"credit_balance_exhausted",
			"spend_limit_reached",
			"api_key_spend_limit_exceeded",
			"organization_usage_limit_exceeded",
			"flex_unavailable",
		]) {
			const errorBody = JSON.stringify({ error: { code, message: `failed: ${code}` } });
			const error = await streamError(new Response(errorBody, { status: 429 }));

			expect(error).toMatchObject({
				statusCode: 429,
				message: `failed: ${code}`,
				isRetryable: false,
			});
		}
	});

	it("maps Cloudflare 403 HTML block pages to a clean error message", async () => {
		const html =
			"<html><title>Attention Required! | Cloudflare</title><body>Sorry, you have been blocked</body></html>";
		const error = await streamError(new Response(html, { status: 403, statusText: "Forbidden" }));

		expect(APICallError.isInstance(error)).toBe(true);
		if (APICallError.isInstance(error)) {
			expect(error.statusCode).toBe(403);
			expect(error.isRetryable).toBe(false);
			expect(error.message).toBe(
				"Access blocked by Cloudflare. This usually happens when connecting from a restricted region (status 403)",
			);
		}
	});

	it("maps in-stream policy, model-not-found, capacity, and embedded retry-after headers", async () => {
		const cases = [
			{
				event: { type: "error", code: "content_policy_violation", message: "blocked" },
				expected: { statusCode: 400, isRetryable: false },
			},
			{
				event: { type: "error", code: "inference_hook_denied", message: "hook denied" },
				expected: { statusCode: 403, isRetryable: false },
			},
			{
				event: { type: "error", code: "model_not_found", message: "unknown model" },
				expected: { statusCode: 404, isRetryable: false },
			},
			{
				event: {
					type: "response.failed",
					response: {
						error: {
							code: "policy_capacity_unavailable",
							message: "capacity unavailable",
							headers: { "Retry-After": "4" },
						},
					},
				},
				expected: { statusCode: 503, isRetryable: true, responseHeaders: { "retry-after": "4" } },
			},
		];

		for (const { event, expected } of cases) {
			const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse([event]));
			const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })(
				"gpt-6-luna",
			).doStream({
				prompt: openAICodexUserPrompt,
			});
			const parts = await readOpenAICodexStream(stream);
			const errorPart = parts.find((part) => part.type === "error");
			expect(errorPart?.type).toBe("error");
			if (errorPart?.type === "error") {
				expect(errorPart.error).toMatchObject(expected);
			}
		}
	});

	it("throws APICallError with the backend message on other failures", async () => {
		const errorBody = JSON.stringify({ error: { code: "server_error", message: "something broke" } });
		const error = await streamError(new Response(errorBody, { status: 500, statusText: "Server Error" }));

		expect(APICallError.isInstance(error)).toBe(true);
		if (APICallError.isInstance(error)) {
			expect(error.statusCode).toBe(500);
			expect(error.message).toContain("something broke");
			expect(error.isRetryable).toBe(true);
		}
	});

	it("captures assistant message phase and encodes it into textSignature", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_phase", model: "gpt-6.3-astra" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_phase", role: "assistant", phase: "commentary", content: [] },
			},
			{ type: "response.output_text.delta", output_index: 0, delta: "Checking" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_phase",
					role: "assistant",
					phase: "commentary",
					content: [{ type: "output_text", text: "Checking", annotations: [] }],
				},
			},
			{ type: "response.completed", response: { status: "completed" } },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const model = openAICodexModels()["gpt-6-luna"]!;
		const result = await aikitStream.complete(
			model,
			{ messages: [makeUserMessage("check")] },
			{ apiKey: OPENAI_CODEX_TEST_API_KEY, factoryOptions: { fetch } },
		);

		expect(result.parts[0]).toMatchObject({
			type: "text",
			text: "Checking",
			textSignature: encodeResponsesTextSignature("msg_phase", "commentary"),
		});
	});

	it("rejects response.completed when a tool call never received output_item.done", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_unfinished", model: "gpt-6.3-astra" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
			},
			{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"cmd":"ls' },
			{ type: "response.completed", response: { status: "completed" } },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })(
			"gpt-6.3-astra",
		).doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);
		const last = parts.at(-1);

		expect(parts.some((part) => part.type === "finish")).toBe(false);
		expect(last?.type).toBe("error");
		if (last?.type === "error") {
			expect(APICallError.isInstance(last.error)).toBe(true);
			expect(last.error).toMatchObject({
				message: expect.stringContaining("unfinished tool call: bash"),
				isRetryable: true,
			});
		}
	});

	it("streams refusal deltas and falls back to output_item.done content when no deltas arrive", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_refusal", model: "gpt-6.3-astra" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_r1", role: "assistant", content: [] },
			},
			{ type: "response.refusal.delta", output_index: 0, delta: "Cannot help" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_r1",
					role: "assistant",
					content: [{ type: "refusal", refusal: "Cannot help" }],
				},
			},
			{
				type: "response.output_item.done",
				output_index: 1,
				item: {
					type: "message",
					id: "msg_r2",
					role: "assistant",
					content: [{ type: "refusal", refusal: "Policy refusal" }],
				},
			},
			{ type: "response.completed", response: { status: "completed" } },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })(
			"gpt-6.3-astra",
		).doStream({ prompt: openAICodexUserPrompt });
		const parts = await readOpenAICodexStream(stream);
		const deltas = parts.filter((part) => part.type === "text-delta").map((part) => part.delta);

		expect(deltas).toEqual(["Cannot help", "Policy refusal"]);
	});

	it("inserts paragraph separators on reasoning_summary_part.done and backfills encrypted_content from response.output", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_rs", model: "gpt-6.3-astra" } },
			{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
			{ type: "response.reasoning_summary_text.delta", output_index: 0, delta: "First" },
			{ type: "response.reasoning_summary_part.done", output_index: 0 },
			{ type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Second" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "First" }] },
			},
			{
				type: "response.completed",
				response: {
					status: "completed",
					output: [{ type: "reasoning", id: "rs_1", encrypted_content: "enc_backfilled" }],
				},
			},
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const model = openAICodexModels()["gpt-6-luna"]!;
		const result = await aikitStream.complete(
			model,
			{ messages: [makeUserMessage("think")] },
			{ apiKey: OPENAI_CODEX_TEST_API_KEY, factoryOptions: { fetch } },
		);

		expect(result.parts[0]).toMatchObject({
			type: "thinking",
			thinking: "First\n\nSecond",
			thinkingSignature: expect.stringContaining('"encrypted_content":"enc_backfilled"'),
		});
	});

	it("seeds initial tool arguments/input on output_item.added and handles function_call_arguments.done", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_seed", model: "gpt-6.3-astra" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"q":' },
			},
			{ type: "response.function_call_arguments.done", output_index: 0, arguments: '{"q":"ok"}' },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup" },
			},
			{
				type: "response.output_item.added",
				output_index: 1,
				item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_2", name: "edit", input: "hel" },
			},
			{ type: "response.custom_tool_call_input.delta", output_index: 1, delta: "lo" },
			{
				type: "response.output_item.done",
				output_index: 1,
				item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_2", name: "edit", input: "hello" },
			},
			{ type: "response.completed", response: { status: "completed" } },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const { stream } = await createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch })(
			"gpt-6.3-astra",
		).doStream({
			prompt: openAICodexUserPrompt,
			providerOptions: { "openai-codex": { grammarToolInputProperties: { edit: "patch" } } },
		});
		const parts = await readOpenAICodexStream(stream);
		const toolCalls = parts.filter((part) => part.type === "tool-call");

		expect(toolCalls).toEqual([
			expect.objectContaining({ toolName: "lookup", input: '{"q":"ok"}' }),
			expect.objectContaining({ toolName: "edit", input: '{"patch":"hello"}' }),
		]);
	});
});

describe("doGenerate", () => {
	it("propagates stream errors as rejections", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_8", model: "gpt-5.4" } },
			{ type: "error", code: "bad", message: "boom" },
		];
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
		const provider = createOpenAICodex({ apiKey: OPENAI_CODEX_TEST_API_KEY, fetch });

		await expect(provider("gpt-5.4").doGenerate({ prompt: openAICodexUserPrompt })).rejects.toThrow(/boom/);
	});
});
