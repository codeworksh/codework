import {
	APICallError,
	EmptyResponseBodyError,
	Experimental_DecisionRefusalError,
	Experimental_DecisionUnsupportedQuestionTypeError,
	InvalidArgumentError,
	InvalidPromptError,
	InvalidResponseDataError,
	JSONParseError,
	LoadAPIKeyError,
	LoadSettingError,
	NoContentGeneratedError,
	NoSuchModelError,
	TypeValidationError,
	UnsupportedFunctionalityError,
} from "@ai-sdk/provider";
import { type FinishReason, NoImageGeneratedError, RetryError, StreamProviderError } from "ai";
import { isOverflowText } from "../utils/overflow.ts";
import type { Failure } from "./failure/schema.ts";

export * from "./failure/schema.ts";

type Metadata = Omit<Failure, "_tag" | "reason">;

const record = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const nonEmptyString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const normalizeMessage = (message: string): string => {
	const trimmed = message.trim().replace(/[.!?]+$/u, "");
	return trimmed.replace(/^[A-Za-z]+/u, (word) => word.toLowerCase());
};

const errorMessage = (error: unknown): string => {
	const value = record(error);
	const data = record(value?.data);
	if (value?.name === "ProtocolAuthError") {
		return normalizeMessage(nonEmptyString(data?.message) ?? "provider credentials are missing");
	}
	if (error instanceof Error) return normalizeMessage(nonEmptyString(error.message) ?? error.name);
	return normalizeMessage(nonEmptyString(error) ?? "the provider request failed for an unknown reason");
};

const isProtocolAuthError = (error: unknown): boolean => {
	const value = record(error);
	return value?.name === "ProtocolAuthError";
};

const errorCode = (data: unknown): string | undefined => {
	const top = record(data);
	const nested = record(top?.error);
	return (
		nonEmptyString(top?.code) ??
		nonEmptyString(top?.type) ??
		nonEmptyString(nested?.code) ??
		nonEmptyString(nested?.type)
	);
};

const header = (headers: Record<string, string> | undefined, name: string): string | undefined => {
	if (headers === undefined) return undefined;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected) return nonEmptyString(value);
	}
};

/** The server's requested wait, in the three forms providers send: `retry-after-ms`, seconds, or an HTTP date. */
const retryAfter = (headers: Record<string, string> | undefined): number | undefined => {
	const millis = Number(header(headers, "retry-after-ms"));
	if (Number.isFinite(millis) && millis >= 0) return millis;
	const value = header(headers, "retry-after");
	if (value === undefined) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
	const date = Date.parse(value);
	if (Number.isFinite(date)) return Math.max(0, date - Date.now());
};

const parseJson = (text: string | undefined): unknown => {
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const apiMetadata = (error: APICallError): Metadata => {
	// An adapter fronting another vendor's error shape (Copilot's OpenAI-style errors on the
	// Anthropic route) leaves `data` unset; the raw body still carries the message and code.
	const data = record(error.data) ?? record(parseJson(error.responseBody));
	const code = errorCode(data);
	const nested = record(data?.error);
	const structuredMessage = nonEmptyString(data?.message) ?? nonEmptyString(nested?.message);
	const message = normalizeMessage(
		structuredMessage ??
			(error.responseBody !== undefined && error.message.includes(error.responseBody)
				? `provider request failed${error.statusCode === undefined ? "" : ` with http ${error.statusCode}`}`
				: errorMessage(error)),
	);
	const requestId =
		header(error.responseHeaders, "x-request-id") ??
		header(error.responseHeaders, "x-oai-request-id") ??
		header(error.responseHeaders, "request-id") ??
		header(error.responseHeaders, "cf-ray");
	const retryAfterMs = retryAfter(error.responseHeaders);
	const said = [error.statusCode, code, message, error.message, error.responseBody].filter(
		(part) => part !== undefined,
	);
	return {
		message,
		retryable: worthRetrying(error.isRetryable, code, said.join(" "), error.statusCode),
		...(error.statusCode === undefined ? {} : { status: error.statusCode }),
		...(code === undefined ? {} : { code }),
		...(requestId === undefined ? {} : { requestId }),
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
	};
};

const includes = (value: string | undefined, terms: ReadonlyArray<string>): boolean =>
	value !== undefined && terms.some((term) => value.toLowerCase().includes(term));

/**
 * Account limits that reset in hours or need a payment, not a backoff. Codes cover OpenAI's
 * `insufficient_quota`, Codex's `subscription_sharing_usage_limit_exceeded` and OpenCode's
 * `GoUsageLimitError`/`FreeUsageLimitError`; the prose covers providers that only say it in words,
 * except when they describe a per-minute window, which is throttling however it is phrased.
 */
const QUOTA_CODE_TERMS = [
	"quota",
	"billing",
	"credit",
	"usage_limit",
	"usagelimit",
	"spend_limit",
	"budget_reached",
	"usage_not_included",
];
const NON_RETRYABLE_CODE_TERMS = ["flex_unavailable"];
const QUOTA_MESSAGE =
	/usage limit|quota exceeded|insufficient (?:quota|credits?)|credit balance|billing|out of budget|available balance/i;
const RATE_LIMIT_CODE_TERMS = ["rate_limit", "ratelimit"];
const RATE_WINDOW_MESSAGE = /per[- ](?:second|minute)|\b[rt]pm\b/i;

const isQuota = (details: { readonly code?: string | undefined; readonly message: string }): boolean => {
	if (includes(details.code, RATE_LIMIT_CODE_TERMS)) return false;
	// Zhipu's plan usage limit, sent as a 429 whose message is in Chinese.
	if (includes(details.code, QUOTA_CODE_TERMS) || details.code === "1308") return true;
	return QUOTA_MESSAGE.test(details.message) && !RATE_WINDOW_MESSAGE.test(details.message);
};

/**
 * Wording of transient failures, matched against everything the provider said: status, code,
 * message and body. Status codes and socket error codes must not be part of a longer number or
 * identifier.
 */
const TRANSIENT_MESSAGE = new RegExp(
	[
		"overloaded",
		"server_busy",
		"servers are currently busy",
		"currently experiencing high demand",
		"model is at capacity",
		"policy_capacity_unavailable",
		"admission ceiling",
		"rate.?limit",
		"too many requests",
		"rate increased too quickly",
		// 520, 524 and 525 are Cloudflare's: an unknown error, a timeout, and a failed TLS handshake with the origin.
		"(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
		"service.?(?:is.?)?(?:temporarily.?)?unavailable",
		// "temporarily" is required: a plain "provider unavailable" is often a lasting routing error.
		"provider.?(?:is.?)?temporarily.?unavailable",
		"server.?error",
		"internal.?error",
		"provider.?returned.?(?:an.?)?error",
		// Anthropic's internal error once streaming has started; gateways copying its format use it too.
		"(?<![a-z0-9_])api_error(?![a-z0-9_])",
		"exceeded request buffer limit while retrying upstream",
		"unable to forward upstream",
		"upstream.?request.?failed",
		"upstream_stream_read_error",
		"stream was interrupted",
		"http/?2 stream failed",
		"upstream.?sse.?stream.?failed",
		"network.?error",
		"connection.?error",
		"connection.?refused",
		"connection.?lost",
		"connection.?closed",
		"other side closed",
		"fetch failed",
		"request to \\S+ failed, reason:",
		"getaddrinfo",
		"(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])",
		"connection reset by peer",
		"ENOTFOUND",
		"EAI_AGAIN",
		"upstream.?connect",
		"reset before headers",
		"socket hang up",
		"socket connection was closed",
		"timed? out",
		"timeout",
		"terminated",
		"ended without",
		"returned an empty response",
		"stopped before completing the response",
		"stream disconnected before completion",
		"cut short after the reply had begun",
		"ended the response before it was complete",
		"connection to the provider was reset",
		"reported a failure while generating the response",
		"pending stream has been canceled",
		"you can retry your request",
		"try your request again",
		"please retry your request",
		"repeat the request later",
		"ResourceExhausted",
		"subscription_sharing_usage_unavailable",
		"subscription_sharing_user_unavailable",
	].join("|"),
	"i",
);

/**
 * Whether another attempt can succeed. A quota or a context overflow never can, whatever the
 * provider flagged; otherwise the provider's own flag or transient wording decides.
 */
const worthRetrying = (flagged: boolean, code: string | undefined, said: string, status?: number): boolean =>
	!includes(code, NON_RETRYABLE_CODE_TERMS) &&
	!isQuota({ code, message: said }) &&
	!isOverflowText(said, status) &&
	(flagged || TRANSIENT_MESSAGE.test(said));

/** Classify by provider error code, then HTTP status; shared by request and in-stream failures. */
const classify = (statusCode: number | undefined, details: Metadata): Failure => {
	if (isQuota(details)) return { _tag: "Quota", ...details };
	if (
		includes(details.code, [
			"content_filter",
			"content_policy",
			"safety",
			"cyber_policy",
			"bio_policy",
			"misalignment_policy",
		])
	) {
		return { _tag: "ContentPolicy", ...details };
	}
	if (statusCode === 401) return { _tag: "Authentication", reason: "invalid", ...details };
	if (statusCode === 403) return { _tag: "Authorization", ...details };
	if (statusCode === 404) return { _tag: "ModelUnavailable", ...details };
	if (statusCode === 408) return { _tag: "Timeout", ...details };
	if (statusCode === 429) return { _tag: "RateLimit", ...details };
	if (statusCode !== undefined && statusCode >= 500) return { _tag: "Unavailable", ...details };
	if (statusCode === undefined) return { _tag: "Transport", ...details };
	if (statusCode >= 400 && statusCode < 500) return { _tag: "InvalidRequest", ...details };
	return { _tag: "Unknown", ...details };
};

/**
 * A failure the provider reported after the stream started, e.g. OpenAI's
 * `context_length_exceeded` event, which it sends instead of an HTTP 400 at random.
 */
const fromStreamProvider = (error: StreamProviderError): Failure => {
	// Like apiMetadata: providers put the discriminator in `code`, or only in `type`.
	const code = error.code === undefined ? error.type : String(error.code);
	const message = normalizeMessage(errorMessage(error));
	return classify(error.statusCode, {
		message,
		retryable: worthRetrying(
			error.isRetryable,
			code,
			[error.statusCode, code, message].filter((part) => part !== undefined).join(" "),
			error.statusCode,
		),
		...(error.statusCode === undefined ? {} : { status: error.statusCode }),
		...(code === undefined ? {} : { code }),
	});
};

const resemblesTimeout = (error: unknown): boolean => {
	const value = error instanceof Error ? `${error.name} ${error.message}` : String(error);
	return /timeout|timed out/i.test(value);
};

const resemblesTransportFailure = (error: unknown): boolean => {
	if (error instanceof TypeError) return true;
	const value = error instanceof Error ? `${error.name} ${error.message}` : String(error);
	return worthRetrying(false, undefined, value);
};

/** Normalize AI SDK and provider exceptions without retaining request bodies, response bodies, or headers. */
export function normalize(error: unknown): Failure {
	if (RetryError.isInstance(error) && error.lastError !== undefined && error.lastError !== error) {
		return normalize(error.lastError);
	}
	if (LoadAPIKeyError.isInstance(error) || isProtocolAuthError(error)) {
		return { _tag: "Authentication", reason: "missing", message: errorMessage(error), retryable: false };
	}
	if (LoadSettingError.isInstance(error)) {
		return { _tag: "Configuration", message: errorMessage(error), retryable: false };
	}
	if (NoSuchModelError.isInstance(error)) {
		return { _tag: "ModelUnavailable", message: errorMessage(error), retryable: false };
	}
	if (APICallError.isInstance(error)) return classify(error.statusCode, apiMetadata(error));
	if (StreamProviderError.isInstance(error)) return fromStreamProvider(error);
	if (Experimental_DecisionRefusalError.isInstance(error)) {
		return { _tag: "ContentPolicy", message: errorMessage(error), retryable: false };
	}
	if (Experimental_DecisionUnsupportedQuestionTypeError.isInstance(error)) {
		return {
			_tag: "InvalidRequest",
			code: "unsupported_question_type",
			message: errorMessage(error),
			retryable: false,
		};
	}
	if (NoImageGeneratedError.isInstance(error)) {
		if (error.cause !== undefined && error.cause !== error) {
			const nested = normalize(error.cause);
			if (nested._tag !== "Unknown") return nested;
		}
		return { _tag: "InvalidResponse", message: errorMessage(error), retryable: false };
	}
	if (
		InvalidPromptError.isInstance(error) ||
		InvalidArgumentError.isInstance(error) ||
		UnsupportedFunctionalityError.isInstance(error)
	) {
		return { _tag: "InvalidRequest", message: errorMessage(error), retryable: false };
	}
	if (
		InvalidResponseDataError.isInstance(error) ||
		JSONParseError.isInstance(error) ||
		EmptyResponseBodyError.isInstance(error) ||
		NoContentGeneratedError.isInstance(error) ||
		TypeValidationError.isInstance(error)
	) {
		return { _tag: "InvalidResponse", message: errorMessage(error), retryable: false };
	}
	const message = errorMessage(error);
	if (isQuota({ message })) return { _tag: "Quota", message, retryable: false };
	if (resemblesTimeout(error)) return { _tag: "Timeout", message, retryable: true };
	if (resemblesTransportFailure(error)) return { _tag: "Transport", message, retryable: true };
	return { _tag: "Unknown", message, retryable: false };
}

/** A raw finish reason that starts with one of these is a provider-side failure, unlike Gemini's `MALFORMED_FUNCTION_CALL`. */
const TRANSIENT_FINISH_REASON = /^(?:error|malformed_response|schema_enforcement_failed)/i;

/** Google's `promptFeedback` for a prompt it refused, which arrives with a `content-filter` finish. */
export interface PromptBlock {
	readonly reason: string;
	readonly message?: string | undefined;
	readonly safetyRatings?: ReadonlyArray<{ readonly category?: unknown; readonly probability?: unknown }> | undefined;
}

const promptBlockMessage = (block: PromptBlock): string => {
	const details = [`provider blocked the prompt: ${block.reason}`];
	const explanation = nonEmptyString(block.message)?.replace(/[.!?]+$/u, "");
	if (explanation) details.push(explanation);
	const ratings = (block.safetyRatings ?? []).flatMap((rating) => {
		const category = nonEmptyString(rating.category);
		const probability = nonEmptyString(rating.probability);
		return category ? [probability ? `${category} (${probability})` : category] : [];
	});
	if (ratings.length > 0) details.push(`Safety rating${ratings.length === 1 ? "" : "s"}: ${ratings.join(", ")}`);
	return details.join(". ");
};

/**
 * A stream that ended without an error event but with a finish reason that is not a finished turn.
 * `raw` is the provider's own reason, e.g. OpenRouter's `error` or Gemini's `MALFORMED_RESPONSE`.
 */
export function fromFinishReason(
	reason: FinishReason | undefined,
	raw: string | undefined,
	block?: PromptBlock,
): Failure {
	if (reason === "content-filter") {
		const message = block ? promptBlockMessage(block) : `provider stopped with finish reason ${raw ?? reason}`;
		return { _tag: "ContentPolicy", message, retryable: false };
	}
	if (reason === "interrupted") {
		return {
			_tag: "Transport",
			message: "the provider stream ended before the response was complete",
			retryable: true,
		};
	}
	const message = `provider stopped with finish reason ${raw ?? reason ?? "unknown"}`;
	if (raw !== undefined && worthRetrying(TRANSIENT_FINISH_REASON.test(raw), undefined, raw)) {
		return { _tag: "Unavailable", message, retryable: true };
	}
	return { _tag: "Unknown", message, retryable: false };
}

/**
 * Claude rejects a request whose strict tools exceed its limits or use schema keywords outside
 * strict JSON Schema (such as `nullable` or `x-order` on Claude 5.6) with a 400
 * `invalid_request_error`. Observed limits: 20 strict tools, and 16 optional or union-typed
 * parameters across all strict tools.
 */
const STRICT_TOOL_REJECTION_PATTERNS = [
	/the compiled grammar is too large/i,
	/too many strict tools \(/i,
	/schemas contains too many parameters with union types \(/i,
	/\btools\.\d+(?:\.[^:\s]+)?\.input_schema\b/i,
	/\bstrict\b.*\b(?:schema|grammar|keyword|tool)\b|\b(?:schema|grammar|keyword)\b.*\bstrict\b/i,
	/(?:input_schema|\b(?:json\s+)?schema)\b.*(?:\b(?:unsupported|unknown|unrecognized|invalid|disallowed)\b.*\b(?:keyword|property|format|feature)\b|\bnot (?:supported|allowed|a valid)\b|\boutside json schema\b|\badditionalProperties\b|\btoo complex\b)/i,
	/\b(?:unsupported|unknown|unrecognized|invalid|disallowed)\b.*\b(?:json\s+schema\s+)?(?:keyword|property|format)\b.*(?:input_schema|\bschema\b)/i,
];

/** The provider's own message when it rejected the request's strict tools or their schemas. */
export function strictToolLimitMessage(error: unknown): string | undefined {
	if (RetryError.isInstance(error)) return strictToolLimitMessage(error.lastError);
	if (!APICallError.isInstance(error) || error.statusCode !== 400) return;
	const data = record(error.data) ?? record(parseJson(error.responseBody));
	// Anthropic's body is `{ type: "error", error: { type, message } }`, so the top-level type is not the code.
	const nested = record(data?.error);
	if (nested?.type !== "invalid_request_error") return;
	const message = nonEmptyString(nested.message) ?? error.message;
	return STRICT_TOOL_REJECTION_PATTERNS.some((pattern) => pattern.test(message)) ? message : undefined;
}

export function isStrictToolLimitError(error: unknown): boolean {
	return strictToolLimitMessage(error) !== undefined;
}

/** Best-effort compatibility for terminal messages written before structured failures existed. */
export function fromMessage(message: string): Failure {
	const normalized = normalizeMessage(message);
	if (/api key/i.test(normalized) && /missing|required|not set/i.test(normalized)) {
		return { _tag: "Authentication", reason: "missing", message: normalized, retryable: false };
	}
	if (/api key|credential|token/i.test(normalized) && /invalid|expired|unauthorized/i.test(normalized)) {
		return {
			_tag: "Authentication",
			reason: /expired/i.test(normalized) ? "expired" : "invalid",
			message: normalized,
			retryable: false,
		};
	}
	return { _tag: "Unknown", message: normalized, retryable: false };
}
