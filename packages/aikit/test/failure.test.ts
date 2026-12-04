import { APICallError, LoadAPIKeyError } from "@ai-sdk/provider";
import { StreamProviderError } from "ai";
import { describe, expect, it } from "vite-plus/test";
import { Failure } from "../src/index.ts";
import { stream } from "../src/llm/stream.ts";
import type * as Model from "../src/model/model.ts";
import { fakeAnthropic, messageStart } from "./utils/anthropic.ts";
import { makeGeneratedModel, makeModel, makeUserMessage } from "./utils/fixtures.ts";

/** What the harness retries: a retryable failure that is not a quota. */
const retried = (failure: Failure.Failure | undefined) =>
	failure !== undefined && failure.retryable && failure._tag !== "Quota";

/** A provider that answers with these SSE `data:` payloads, then closes. */
const sse =
	(events: ReadonlyArray<unknown>): typeof globalThis.fetch =>
	async () =>
		new Response(
			events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);

const streamed = (model: Model.Info, fetch: typeof globalThis.fetch) =>
	stream(
		model,
		{ messages: [makeUserMessage("hello")] },
		{ apiKey: "test-key", maxRetries: 0, factoryOptions: { fetch } },
	).result();

describe("provider failure normalization", () => {
	it("classifies a missing API key as authentication", () => {
		const failure = Failure.normalize(new LoadAPIKeyError({ message: "OpenRouter API key is missing" }));

		expect(failure).toEqual({
			_tag: "Authentication",
			reason: "missing",
			message: "openrouter API key is missing",
			retryable: false,
		});
	});

	it("keeps safe rate-limit metadata and drops provider payloads", () => {
		const failure = Failure.normalize(
			new APICallError({
				message: "Too many requests",
				url: "https://provider.invalid/v1/chat",
				requestBodyValues: { secret: "request body" },
				statusCode: 429,
				responseHeaders: { "retry-after": "2", "x-request-id": "req_test" },
				responseBody: "sensitive response body",
			}),
		);

		expect(failure).toEqual({
			_tag: "RateLimit",
			message: "too many requests",
			retryable: true,
			status: 429,
			requestId: "req_test",
			retryAfterMs: 2_000,
		});
		expect(JSON.stringify(failure)).not.toContain("sensitive");
	});

	it("reads the message from a body the adapter could not parse", () => {
		// Copilot answers its Anthropic route with OpenAI-style errors.
		const failure = Failure.normalize(
			new APICallError({
				message: "Bad Request",
				url: "https://api.githubcopilot.com/v1/messages",
				requestBodyValues: {},
				statusCode: 400,
				responseBody: JSON.stringify({
					error: {
						message: "The requested model is not supported.",
						code: "model_not_supported",
						type: "invalid_request_error",
					},
				}),
			}),
		);

		expect(failure).toMatchObject({
			message: "the requested model is not supported",
			code: "model_not_supported",
			status: 400,
		});
	});

	it("reads retry-after-ms and an HTTP-date retry-after", () => {
		const retryAfter = (responseHeaders: Record<string, string>) =>
			Failure.normalize(
				new APICallError({
					message: "Overloaded",
					url: "https://provider.invalid/v1/chat",
					requestBodyValues: {},
					statusCode: 529,
					responseHeaders,
				}),
			).retryAfterMs;

		expect(retryAfter({ "retry-after-ms": "1500", "retry-after": "9" })).toBe(1_500);
		const at = retryAfter({ "retry-after": new Date(Date.now() + 45_000).toUTCString() });
		expect(at).toBeGreaterThan(43_000);
		expect(at).toBeLessThanOrEqual(45_000);
		expect(retryAfter({ "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT" })).toBe(0);
	});

	it("distinguishes quota exhaustion from ordinary rate limiting", () => {
		const failure = Failure.normalize(
			new APICallError({
				message: "Insufficient quota",
				url: "https://provider.invalid/v1/chat",
				requestBodyValues: {},
				statusCode: 429,
				data: { error: { code: "insufficient_quota" } },
			}),
		);

		expect(failure._tag).toBe("Quota");
		expect(failure.code).toBe("insufficient_quota");
	});

	const limited = (data: unknown, message = "Too many requests") =>
		Failure.normalize(
			new APICallError({
				message,
				url: "https://provider.invalid/v1/chat",
				requestBodyValues: {},
				statusCode: 429,
				responseHeaders: { "retry-after": "2" },
				data,
			}),
		);

	it.each([
		["Codex subscription usage limit", { error: { code: "subscription_sharing_usage_limit_exceeded" } }],
		["OpenCode Go usage limit", { type: "GoUsageLimitError", message: "Usage limit exceeded" }],
		["OpenCode free-tier usage limit", { type: "FreeUsageLimitError" }],
		["monthly usage prose", { error: { message: "Monthly usage limit reached. Enable available balance usage." } }],
		["generic usage limit prose", { error: { message: "You have hit your usage limit for this period" } }],
		["budget prose", { error: { message: "Organization is out of budget" } }],
		["monthly quota prose", { error: { message: "Monthly quota exceeded" } }],
	])("classifies a %s 429 as quota, not rate limiting", (_name, data) => {
		expect(limited(data)._tag).toBe("Quota");
	});

	it.each([
		["a rate-limit code", { error: { code: "rate_limit_exceeded", message: "Rate limit reached" } }],
		[
			"a rate-limit code with quota prose",
			{ error: { code: "rate_limit_exceeded", message: "Usage limit: slow down" } },
		],
		["a per-minute quota", { error: { message: "Quota exceeded for quota metric 'Requests per minute'" } }],
		["a per-minute usage limit", { error: { message: "Usage limit of 60 requests per minute exceeded" } }],
		["a rate-limit code naming a quota", { error: { code: "rate_limit_quota_exceeded" } }],
		["a bare 429", undefined],
	])("keeps %s as a retryable rate limit", (_name, data) => {
		expect(limited(data)).toMatchObject({ _tag: "RateLimit", retryable: true, retryAfterMs: 2_000 });
	});

	it("classifies an exhausted credit balance as quota, whatever the status", () => {
		const failure = Failure.normalize(
			new APICallError({
				message: "Your credit balance is too low",
				url: "https://api.anthropic.com/v1/messages",
				requestBodyValues: {},
				statusCode: 400,
				data: { error: { type: "invalid_request_error", message: "Your credit balance is too low" } },
			}),
		);
		expect(failure).toMatchObject({ _tag: "Quota", retryable: false, status: 400 });
	});

	it("recognizes Codex policy codes and OpenAI request ids", () => {
		const failure = Failure.normalize(
			new APICallError({
				message: "Request blocked",
				url: "https://chatgpt.com/backend-api/codex/responses",
				requestBodyValues: {},
				statusCode: 400,
				responseHeaders: { "x-oai-request-id": "req_codex" },
				data: { error: { code: "cyber_policy" } },
			}),
		);

		expect(failure).toMatchObject({
			_tag: "ContentPolicy",
			code: "cyber_policy",
			requestId: "req_codex",
		});
	});

	it("classifies a Zhipu plan usage limit 429 as quota", () => {
		const failure = limited({ error: { code: "1308", message: "已达到 5 小时的使用上限。" } });
		expect(failure._tag).toBe("Quota");
	});
});

describe("transient failures that arrive as text", () => {
	// A stream error event the SDK could not attach a status to.
	const inStream = (message: string, code?: string) =>
		Failure.normalize(new StreamProviderError({ message, ...(code === undefined ? {} : { code }) }));

	it.each([
		["upstream SSE stream failed", "upstream_error"],
		["Upstream request failed", "upstream_error"],
		["Upstream response stream was interrupted", "upstream_stream_read_error"],
		["Unable to forward upstream stream", undefined],
		["Upstream HTTP/2 stream failed", undefined],
		["The provider is temporarily unavailable. Retry shortly.", undefined],
		["The upstream provider is temporarily unavailable. Try again shortly.", undefined],
		["The provider ended the response before it was complete.", undefined],
		["The connection to the provider was reset. Retry shortly.", undefined],
		["The provider reported a failure while generating the response.", undefined],
		["Connection closed.", undefined],
		["Your request rate increased too quickly", undefined],
		["525 <!DOCTYPE html><title>SSL handshake failed</title>", undefined],
		["520 status code (no body)", undefined],
		["Provider returned error", undefined],
		["Provider returned an empty response", undefined],
		["Upstream error from Relace: The model stopped before completing the response.", undefined],
		["Claude Code's stream from Anthropic was cut short after the reply had begun", undefined],
		["stream disconnected before completion: stream closed before response.completed", undefined],
		["Unable to complete this request right now. Please try again.", "api_error"],
		["The server had an error while processing your request", "server_error"],
		["Unable to process request. Repeat the request later.", undefined],
		[
			"waited 73.4s in queue, reaching this model's admission ceiling of 60s; retry after the hinted delay",
			undefined,
		],
		["The system is currently experiencing high demand and cannot process your request.", undefined],
		["ResourceExhausted: Worker local total request limit reached (288/48)", undefined],
		["Usage cannot be checked.", "subscription_sharing_usage_unavailable"],
	])("retries a stream error: %s", (message, code) => {
		expect(inStream(message, code)).toMatchObject({ retryable: true });
	});

	it.each([
		["Provider unavailable for this model", undefined],
		["The provider is unavailable in your region", undefined],
		["messages: at least one message is required", "invalid_request_error"],
		["image exceeds 5 MB maximum: 5316784 bytes > 5242880 bytes", undefined],
		["invalid x-api-key (request req_011CU503xyz)", "authentication_error"],
		["Monthly quota exceeded", "api_error"],
		["Usage limit reached.", "subscription_sharing_usage_limit_exceeded"],
		["429 quota exceeded", undefined],
	])("does not retry a stream error: %s", (message, code) => {
		expect(retried(inStream(message, code))).toBe(false);
	});

	it.each([
		"read ECONNRESET",
		"connect ETIMEDOUT 140.82.113.3:443",
		"write EPIPE",
		"connect ECONNREFUSED 127.0.0.1:443",
		"ECONNABORTED",
		"Connection reset by peer",
		"socket hang up",
		"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		"getaddrinfo ENOTFOUND api.example.com",
		"EAI_AGAIN api.example.com",
		"request to https://oauth2.googleapis.com/token failed, reason:",
		"The pending stream has been canceled (caused by: socket closed)",
		"other side closed",
	])("retries a thrown transport error: %s", (message) => {
		expect(Failure.normalize(new Error(message))).toMatchObject({ retryable: true });
	});

	it.each([
		"Invalid value EXECONNRESET",
		"Unknown field ETIMEDOUTX",
		"Invalid key ERR_EPIPE_ID",
		"connection limit reached",
		"The operation was aborted",
		"connection error: monthly quota exceeded",
	])("does not retry a thrown error: %s", (message) => {
		expect(retried(Failure.normalize(new Error(message)))).toBe(false);
	});
});

describe("in-stream provider failures", () => {
	const openrouter = makeGeneratedModel("test/model", "@openrouter/ai-sdk-provider");
	const google = makeGeneratedModel("gemini-3.5-flash");
	const anthropic = makeModel({ npm: "@ai-sdk/anthropic" });

	const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
		id: "gen-test",
		model: "test/model",
		choices: [{ index: 0, delta, finish_reason: finish }],
	});
	const candidate = (text: string, finishReason?: string) => ({
		candidates: [{ content: { role: "model", parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
	});

	it("retries an OpenRouter stream that finishes with finish_reason error", async () => {
		const message = await streamed(
			openrouter,
			sse([chunk({ role: "assistant", content: "hal" }), chunk({}, "error"), "[DONE]"]),
		);
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("retries an OpenRouter stream that finishes with finish_reason network_error", async () => {
		const message = await streamed(
			openrouter,
			sse([chunk({ content: "hal" }), chunk({}, "network_error"), "[DONE]"]),
		);
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("does not retry an OpenRouter content filter stop", async () => {
		const message = await streamed(openrouter, sse([chunk({ content: "" }), chunk({}, "content_filter"), "[DONE]"]));
		expect(message.stopReason).toBe("error");
		expect(retried(message.failure)).toBe(false);
	});

	it("retries an OpenRouter error event with gateway wording", async () => {
		const message = await streamed(
			openrouter,
			sse([chunk({ content: "hal" }), { error: { code: "upstream_error", message: "upstream SSE stream failed" } }]),
		);
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("retries a Gemini MALFORMED_RESPONSE stop", async () => {
		const message = await streamed(google, sse([candidate("hal", "MALFORMED_RESPONSE")]));
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("does not retry a Gemini MALFORMED_FUNCTION_CALL stop", async () => {
		const message = await streamed(google, sse([candidate("", "MALFORMED_FUNCTION_CALL")]));
		expect(message.stopReason).toBe("error");
		expect(retried(message.failure)).toBe(false);
	});

	it("does not retry a Gemini SAFETY stop", async () => {
		const message = await streamed(google, sse([candidate("", "SAFETY")]));
		expect(message.stopReason).toBe("error");
		expect(retried(message.failure)).toBe(false);
	});

	it("retries a Gemini stream that ends without a finish reason", async () => {
		const message = await streamed(google, sse([candidate("hal")]));
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("retries an Anthropic stream cut off before message_stop", async () => {
		const server = fakeAnthropic([
			messageStart,
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hal" } },
		]);
		const message = await streamed(anthropic, server.fetch);
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("retries an Anthropic stream that closes before any content or message_stop", async () => {
		const message = await streamed(anthropic, fakeAnthropic([messageStart]).fetch);
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it.each([
		["api_error", "Unable to complete this request right now. Please try again."],
		["api_error", "Connection closed."],
		["overloaded_error", "Overloaded"],
	])("retries an Anthropic mid-stream %s", async (type, text) => {
		const server = fakeAnthropic([
			messageStart,
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hal" } },
			{ type: "error", error: { type, message: text } },
		]);
		const message = await streamed(anthropic, server.fetch);
		expect(message.failure).toMatchObject({ retryable: true });
	});

	it("does not retry an Anthropic mid-stream api_error that reports a quota", async () => {
		const server = fakeAnthropic([
			messageStart,
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hal" } },
			{ type: "error", error: { type: "api_error", message: "Monthly quota exceeded" } },
		]);
		const message = await streamed(anthropic, server.fetch);
		expect(retried(message.failure)).toBe(false);
	});
});
