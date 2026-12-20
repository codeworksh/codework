import { APICallError } from "@ai-sdk/provider";

type ResponsesError = {
	code?: string;
	type?: string;
	message?: string;
	plan_type?: string;
	resets_at?: number;
};

type ResponsesErrorPayload = {
	error?: ResponsesError;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const asString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

function normalizeErrorPayload(value: unknown): ResponsesErrorPayload {
	const record = asRecord(value);
	const nested = asRecord(record?.error);
	const source = nested ?? record ?? {};
	const code = asString(source.code);
	const type = asString(source.type);
	const message = asString(source.message);
	const planType = asString(source.plan_type);
	const error: ResponsesError = {
		...(code !== undefined && { code }),
		...(type !== undefined && { type }),
		...(message !== undefined && { message }),
		...(planType !== undefined && { plan_type: planType }),
		...(typeof source.resets_at === "number" && { resets_at: source.resets_at }),
	};
	return { error };
}

function parseErrorPayload(body: string): ResponsesErrorPayload | undefined {
	try {
		return normalizeErrorPayload(JSON.parse(body) as unknown);
	} catch {
		return undefined;
	}
}

function errorIdentifiers(error: ResponsesError | undefined): string {
	return `${error?.code ?? ""} ${error?.type ?? ""}`.toLowerCase();
}

function hasIdentifier(error: ResponsesError | undefined, identifiers: readonly string[]): boolean {
	const value = errorIdentifiers(error);
	return identifiers.some((identifier) => value.includes(identifier));
}

const TERMINAL_RATE_LIMIT_IDENTIFIERS = [
	"usage_not_included",
	"insufficient_quota",
	"credit_balance_exhausted",
	"spend_limit_reached",
	"api_key_spend_limit_exceeded",
	"project_spend_limit_exceeded",
	"organization_spend_limit_exceeded",
	"organization_usage_limit_exceeded",
	"budget_reached",
	"flex_unavailable",
] as const;

const CLOUDFLARE_BLOCKED_MESSAGE =
	"Access blocked by Cloudflare. This usually happens when connecting from a restricted region";

function isUsageLimitError(error: ResponsesError | undefined): boolean {
	return hasIdentifier(error, ["usage_limit_reached", "gousagelimiterror", "freeusagelimiterror"]);
}

function isTerminalRateLimitError(body: string, payload = parseErrorPayload(body)): boolean {
	return (
		isUsageLimitError(payload?.error) ||
		hasIdentifier(payload?.error, TERMINAL_RATE_LIMIT_IDENTIFIERS) ||
		/GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|out of budget|quota exceeded|billing/i.test(
			body,
		)
	);
}

function streamErrorStatus(error: ResponsesError | undefined): number {
	if (isUsageLimitError(error) || hasIdentifier(error, [...TERMINAL_RATE_LIMIT_IDENTIFIERS, "rate_limit"])) {
		return 429;
	}
	if (hasIdentifier(error, ["server_is_overloaded", "slow_down", "policy_capacity_unavailable"])) return 503;
	if (hasIdentifier(error, ["model_not_found"])) return 404;
	if (hasIdentifier(error, ["inference_hook_denied"])) return 403;
	if (
		hasIdentifier(error, [
			"context_length_exceeded",
			"invalid_prompt",
			"content_policy_violation",
			"bio_policy",
			"cyber_policy",
			"misalignment_policy_violation",
		])
	) {
		return 400;
	}
	return 500;
}

function extractEmbeddedHeaders(value: unknown): Record<string, string> {
	const record = asRecord(value);
	const nested = asRecord(record?.error);
	const rawHeaders = asRecord(nested?.headers) ?? asRecord(record?.headers);
	if (!rawHeaders) return {};
	const headers: Record<string, string> = {};
	for (const [key, entry] of Object.entries(rawHeaders)) {
		const name = key.trim().toLowerCase();
		if (!name) continue;
		if (typeof entry === "string" && entry.trim()) headers[name] = entry.trim();
		else if (typeof entry === "number" && Number.isFinite(entry)) headers[name] = String(entry);
		else if (typeof entry === "boolean") headers[name] = String(entry);
	}
	return headers;
}

function retryAfterHeader(message: string | undefined): Record<string, string> {
	const match = message?.match(/try again in\s*(\d+(?:\.\d+)?)\s*(s|ms|seconds?)/i);
	if (!match) return {};
	const value = Number(match[1]);
	if (!Number.isFinite(value)) return {};
	return { "retry-after": String(match[2]?.toLowerCase() === "ms" ? value / 1_000 : value) };
}

/**
 * Turn a Responses error payload into a human-friendly message. Only terminal
 * ChatGPT plan exhaustion is rewritten; transient 429s retain backend detail.
 * `label` names the backend, e.g. "OpenAI Codex".
 */
function responsesErrorMessage(label: string, body: string, statusText?: string, status?: number): string {
	let message = body || statusText || `${label} request failed`;
	if (status === 403 && body.includes("Cloudflare") && body.includes("blocked")) {
		return `${CLOUDFLARE_BLOCKED_MESSAGE} (status ${status})`;
	}
	const payload = parseErrorPayload(body);
	const error = payload?.error;

	if (isUsageLimitError(error)) {
		const plan = error?.plan_type ? ` (${error.plan_type.toLowerCase()} plan)` : "";
		const minutes = error?.resets_at
			? Math.max(0, Math.round((error.resets_at * 1000 - Date.now()) / 60000))
			: undefined;
		const when = minutes === undefined ? "" : ` Try again in ~${minutes} min.`;
		return `You have hit your ChatGPT usage limit${plan}.${when}`.trim();
	}

	if (error?.message) message = error.message;
	return message;
}

export async function createResponsesAPICallError(args: {
	label: string;
	response: Response;
	url: string;
	requestBodyValues: unknown;
}): Promise<APICallError> {
	const { response, url, requestBodyValues } = args;
	const responseBody = await response.text().catch(() => "");
	const responseHeaders: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		responseHeaders[key] = value;
	});
	const data = parseErrorPayload(responseBody);

	return new APICallError({
		message: responsesErrorMessage(args.label, responseBody, response.statusText, response.status),
		url,
		requestBodyValues,
		statusCode: response.status,
		responseHeaders,
		responseBody,
		...(data !== undefined && { data }),
		isRetryable:
			response.status === 408 ||
			response.status === 409 ||
			(response.status === 429 && !isTerminalRateLimitError(responseBody, data)) ||
			response.status >= 500,
	});
}

/** Map an error embedded in a successful SSE response to the same API error shape as HTTP failures. */
export function createResponsesStreamError(args: {
	label: string;
	error: unknown;
	url: string;
	requestBodyValues: unknown;
	responseHeaders?: Record<string, string>;
}): APICallError {
	const { error: value, url, requestBodyValues } = args;
	const data = normalizeErrorPayload(value);
	const error = data.error;
	const statusCode = streamErrorStatus(error);
	const responseBody = JSON.stringify(data);
	const embeddedHeaders = extractEmbeddedHeaders(value);
	const mergedHeaders: Record<string, string> = {
		...args.responseHeaders,
		...embeddedHeaders,
	};
	const hasRetryAfter = Object.keys(mergedHeaders).some((key) => {
		const lower = key.toLowerCase();
		return lower === "retry-after" || lower === "retry-after-ms";
	});
	const responseHeaders = hasRetryAfter
		? mergedHeaders
		: {
				...mergedHeaders,
				...retryAfterHeader(error?.message),
			};

	return new APICallError({
		message: responsesErrorMessage(args.label, responseBody),
		url,
		requestBodyValues,
		statusCode,
		responseHeaders,
		responseBody,
		data,
		isRetryable:
			statusCode >= 500 || (hasIdentifier(error, ["rate_limit"]) && !isTerminalRateLimitError(responseBody, data)),
	});
}

/** A transport failure used when an SSE response ends without a terminal Responses event. */
export function createResponsesPrematureCloseError(args: {
	label: string;
	url: string;
	requestBodyValues: unknown;
	responseHeaders?: Record<string, string>;
}): APICallError {
	return new APICallError({
		message: `${args.label} stream closed before response.completed`,
		url: args.url,
		requestBodyValues: args.requestBodyValues,
		...(args.responseHeaders !== undefined && { responseHeaders: args.responseHeaders }),
		isRetryable: true,
	});
}

/** A stream failure when `response.completed` arrives before a tool call's `output_item.done`. */
export function createResponsesUnfinishedToolCallError(args: {
	label: string;
	toolName: string;
	toolCallId: string;
	url: string;
	requestBodyValues: unknown;
	responseHeaders?: Record<string, string>;
}): APICallError {
	return new APICallError({
		message: `${args.label} stream completed with an unfinished tool call: ${args.toolName} (${args.toolCallId})`,
		url: args.url,
		requestBodyValues: args.requestBodyValues,
		...(args.responseHeaders !== undefined && { responseHeaders: args.responseHeaders }),
		isRetryable: true,
	});
}

/**
 * A fetch that rejects never produced a response, but its body was still sent. Wrap
 * it the way AI SDK providers do, so it reads as a retryable transport failure that
 * carries the request. Aborts pass through untouched.
 */
export function responsesFetchError(error: unknown, url: string, requestBodyValues: unknown): unknown {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return error;
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return new APICallError({
		message: `Cannot connect to API: ${cause instanceof Error ? cause.message : String(cause)}`,
		cause: error,
		url,
		requestBodyValues,
		isRetryable: true,
	});
}
