import { APICallError, LoadAPIKeyError } from "@ai-sdk/provider";
import { StreamProviderError } from "ai";
import { describe, expect, it } from "vite-plus/test";
import { Failure } from "../src/index.ts";
import { stream } from "../src/llm/stream.ts";
import * as Model from "../src/model/model.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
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
		["Zhipu plan usage limit", { error: { code: "1308", message: "已达到 5 小时的使用上限。" } }],
		["spend limit reached", { error: { code: "spend_limit_reached", message: "Spend limit reached" } }],
		["API key spend limit", { error: { code: "api_key_spend_limit_exceeded", message: "Spend limit exceeded" } }],
		["session budget reached", { error: { code: "budget_reached", message: "Budget reached" } }],
		["usage not included", { error: { code: "usage_not_included", message: "Not included in plan" } }],
	])("classifies a %s 429 as quota, not rate limiting", (_name, data) => {
		expect(limited(data)._tag).toBe("Quota");
	});

	it("marks flex_unavailable as non-retryable without misclassifying it as quota", () => {
		expect(limited({ error: { code: "flex_unavailable", message: "Flex capacity unavailable." } })).toMatchObject({
			_tag: "RateLimit",
			code: "flex_unavailable",
			retryable: false,
		});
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
		["Policy capacity temporarily unavailable.", "policy_capacity_unavailable"],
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

	it("does not retry a context overflow, even in transient wording", () => {
		const failure = inStream("Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes");
		expect(failure.retryable).toBe(false);
	});
});

describe("transient wording on a failure with an HTTP status", () => {
	const rejected = (statusCode: number, data: unknown) =>
		Failure.normalize(
			new APICallError({
				message: "Request failed",
				url: "https://provider.invalid/v1/chat",
				requestBodyValues: {},
				statusCode,
				responseBody: JSON.stringify(data),
				data,
			}),
		);

	it.each([
		["400", 400, { error: { code: 400, message: "Provider returned error" } }, "InvalidRequest"],
		["401", 401, { error: { code: 401, message: "Provider returned error" } }, "Authentication"],
		["404", 404, { error: { code: 404, message: "Provider returned error" } }, "ModelUnavailable"],
		[
			"400",
			400,
			{ error: { type: "invalid_request_error", message: "Invalid value for 'timeout'" } },
			"InvalidRequest",
		],
		["422", 422, { error: { message: "upstream_error: upstream SSE stream failed" } }, "InvalidRequest"],
	])("retries a %s whose body reads as transient, keeping its category", (_name, status, data, tag) => {
		expect(rejected(status, data)).toMatchObject({ _tag: tag, retryable: true, status });
	});

	it("retries a stream error whose status alone is not transient", () => {
		const failure = Failure.normalize(
			new StreamProviderError({ message: "upstream SSE stream failed", code: "upstream_error", statusCode: 400 }),
		);
		expect(failure).toMatchObject({ _tag: "InvalidRequest", retryable: true });
	});

	it.each([
		[
			"an authentication error whose request id holds a status",
			401,
			{
				type: "error",
				error: { type: "authentication_error", message: "invalid x-api-key" },
				request_id: "req_011CU503xyz",
			},
		],
		[
			"a size limit naming byte counts",
			400,
			{ error: { message: "image exceeds 5 MB maximum: 5316784 bytes > 5242880 bytes" } },
		],
		[
			"a missing model",
			404,
			{ error: { message: "The model `gpt-x` does not exist or you do not have access to it." } },
		],
		[
			"a context overflow in gateway wording",
			400,
			{ error: { message: "Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes" } },
		],
		[
			"a context overflow",
			400,
			{ error: { type: "invalid_request_error", message: "prompt is too long: 213462 tokens > 200000 maximum" } },
		],
		["a 413, an overflow whatever its body says", 413, { error: { message: "Upstream request failed" } }],
	])("does not retry %s", (_name, status, data) => {
		expect(rejected(status, data).retryable).toBe(false);
	});

	it.each([
		["a quota 429", 429, { error: { code: "insufficient_quota", message: "You exceeded your current quota" } }],
		["a Zhipu plan limit 429", 429, { error: { code: "1308", message: "已达到 5 小时的使用上限。" } }],
		["a 503 naming billing", 503, { error: { message: "Service unavailable: billing account suspended" } }],
	])("does not retry %s, checked before the transient wording", (_name, status, data) => {
		expect(rejected(status, data).retryable).toBe(false);
	});
});

describe("error finish reasons", () => {
	it.each([
		["error", "other"],
		["ERROR", "other"],
		["error_upstream", "other"],
		["network_error", "other"],
		["server_error", "other"],
		["timeout", "other"],
		["MALFORMED_RESPONSE", "other"],
		["schema_enforcement_failed", "other"],
	] as const)("retries a stream that stopped with %s", (raw, reason) => {
		expect(Failure.fromFinishReason(reason, raw)).toMatchObject({ _tag: "Unavailable", retryable: true });
	});

	it.each([
		["MALFORMED_FUNCTION_CALL", "error"],
		["content_filter", "content-filter"],
		["SAFETY", "content-filter"],
		["refusal", "content-filter"],
		["failed", "error"],
		["incomplete.content_filter", "error"],
		["model_context_window_exceeded", "other"],
		[undefined, "other"],
	] as const)("does not retry a stream that stopped with %s", (raw, reason) => {
		expect(Failure.fromFinishReason(reason, raw).retryable).toBe(false);
	});

	it.each(["content_filter", "SAFETY", "refusal", "incomplete.content_filter"])(
		"calls a %s content filter stop a content policy failure",
		(raw) => {
			expect(Failure.fromFinishReason("content-filter", raw)).toEqual({
				_tag: "ContentPolicy",
				message: `provider stopped with finish reason ${raw}`,
				retryable: false,
			});
		},
	);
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

	it.each(["error", "network_error"])(
		"retries an OpenRouter stream that finishes with finish_reason %s",
		async (finish) => {
			const message = await streamed(
				openrouter,
				sse([chunk({ role: "assistant", content: "hal" }), chunk({}, finish), "[DONE]"]),
			);
			expect(message.stopReason).toBe("error");
			expect(message.failure).toMatchObject({ retryable: true });
		},
	);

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
		expect(message.failure?._tag).toBe("ContentPolicy");
		expect(retried(message.failure)).toBe(false);
	});

	it("retries a Gemini stream that ends without a finish reason", async () => {
		const message = await streamed(google, sse([candidate("hal")]));
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ retryable: true });
	});

	// The SDK's own fixture for a refused prompt, without candidates, as Google sends it when nothing was generated;
	// blockReasonMessage is the documented explanation Vertex adds.
	const promptBlocked = {
		promptFeedback: {
			blockReason: "PROHIBITED_CONTENT",
			blockReasonMessage: "The prompt was blocked due to prohibited content.",
			safetyRatings: [
				{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", probability: "NEGLIGIBLE" },
				{ category: "HARM_CATEGORY_HATE_SPEECH", probability: "NEGLIGIBLE" },
				{ category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE" },
				{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "NEGLIGIBLE" },
			],
		},
	};

	it.each([
		["google", google],
		["google-vertex", makeGeneratedModel("gemini-3.5-flash", "@ai-sdk/google-vertex")],
	] as const)("ends a %s prompt block as a content policy failure naming the reason", async (_name, model) => {
		const message = await streamed(model, sse([promptBlocked]));
		expect(message.stopReason).toBe("error");
		expect(message.failure).toEqual({
			_tag: "ContentPolicy",
			message:
				"provider blocked the prompt: PROHIBITED_CONTENT. The prompt was blocked due to prohibited content. " +
				"Safety ratings: HARM_CATEGORY_SEXUALLY_EXPLICIT (NEGLIGIBLE), HARM_CATEGORY_HATE_SPEECH (NEGLIGIBLE), " +
				"HARM_CATEGORY_HARASSMENT (NEGLIGIBLE), HARM_CATEGORY_DANGEROUS_CONTENT (NEGLIGIBLE)",
			retryable: false,
		});
	});

	it.each([
		["google", google],
		["google-vertex", makeGeneratedModel("gemini-3.5-flash", "@ai-sdk/google-vertex")],
	] as const)("still retries a %s stream that sends nothing", async (_name, model) => {
		const message = await streamed(model, sse([]));
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({ _tag: "Transport", retryable: true });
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

	it("retries an Anthropic stream that stops with schema_enforcement_failed", async () => {
		const server = fakeAnthropic([
			messageStart,
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hal" } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "schema_enforcement_failed", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		]);
		const message = await streamed(anthropic, server.fetch);
		expect(message.stopReason).toBe("error");
		expect(message.failure).toMatchObject({
			_tag: "Unavailable",
			message: "provider stopped with finish reason schema_enforcement_failed",
			retryable: true,
		});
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

describe("GitHub Copilot request-size rejection", () => {
	const copilot = (method: Model.APIMethodEnum) =>
		makeModel({
			id: "copilot-model",
			provider: { id: "github-copilot", name: "GitHub Copilot", source: "custom", env: [] },
			baseUrl: "https://copilot.invalid",
			npm: "@codeworksh/ai-sdk-github-copilot",
			protocol: Model.KnownProviderEnum.githubCopilot,
			providerOptionsKey: "github-copilot",
			api: { id: "copilot-model", url: "https://copilot.invalid", method },
		});
	// Copilot's answer to a request body over its size limit, on every route.
	const rejected =
		(status: number): typeof globalThis.fetch =>
		async () =>
			new Response(JSON.stringify({ message: "failed to parse request", code: "" }), {
				status,
				headers: { "content-type": "application/json" },
			});

	it.each([Model.APIMethodEnum.responses, Model.APIMethodEnum.messages, Model.APIMethodEnum.chat])(
		"treats a 413 on %s as an overflow, never retried",
		async (method) => {
			const message = await streamed(copilot(method), rejected(413));
			expect(message.stopReason).toBe("error");
			expect(message.failure).toMatchObject({ status: 413, retryable: false });
			expect(isContextOverflow(message, 1_000_000)).toBe(true);
		},
	);

	it("does not treat the same body under a 400 as an overflow", async () => {
		const message = await streamed(copilot(Model.APIMethodEnum.responses), rejected(400));
		expect(message.failure).toMatchObject({ status: 400 });
		expect(isContextOverflow(message, 1_000_000)).toBe(false);
	});
});

describe("strict tool rejection detection", () => {
	const invalidRequest = (message: string, statusCode = 400) =>
		new APICallError({
			message,
			url: "https://api.anthropic.com/v1/messages",
			requestBodyValues: {},
			statusCode,
			data: { type: "error", error: { type: "invalid_request_error", message } },
		});

	it.each([
		"The compiled grammar is too large",
		"Too many strict tools (22). The maximum number of strict tools supported is 20.",
		"Schemas contains too many parameters with union types (17 parameters with type arrays or anyOf).",
		"tools.0.custom.input_schema: 'nullable' is not supported",
		"tools.1.input_schema.properties.foo: Unknown keyword 'x-order'",
		"tools.0.custom.input_schema: Extra inputs are not permitted",
		"Strict tool 'search' uses unsupported keyword 'x-order'",
		"Invalid JSON Schema: unknown keyword 'nullable'",
		"Unsupported keyword 'x-order' in input_schema",
		"For 'object' schema, 'additionalProperties' must be set to false",
	])("matches strict-tool rejection: %s", (message) => {
		const error = invalidRequest(message);
		expect(Failure.strictToolLimitMessage(error)).toBe(message);
		expect(Failure.isStrictToolLimitError(error)).toBe(true);
	});

	it.each([
		"Your credit balance is too low",
		"prompt is too long: 213462 tokens > 200000 maximum",
		"temperature is not supported for this model",
		"tools: Tool names must be unique",
		"tools.0.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'",
		"tool_choice: tool_choice type 'any' is not supported with thinking enabled",
		"Invalid value for 'timeout'",
	])("does not match unrelated 400 error: %s", (message) => {
		const error = invalidRequest(message);
		expect(Failure.strictToolLimitMessage(error)).toBeUndefined();
		expect(Failure.isStrictToolLimitError(error)).toBe(false);
	});
});
