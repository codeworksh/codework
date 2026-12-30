import { APICallError } from "@ai-sdk/provider";

export interface PostJsonRequestOptions {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: unknown;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

export interface PostJsonResponse {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly text: string;
	readonly data: unknown;
}

function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	headers.forEach((value, key) => {
		result[key] = value;
	});
	return result;
}

function tryParseJson(text: string): unknown {
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
	if (timeoutMs === undefined) return signal;
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Direct JSON POST transport for wire protocols not handled by an installed AI SDK provider
 * (`systemOne`, `openrouterChatImages`). Non-2xx responses throw `APICallError` so
 * `Failure.normalize()` classifies auth, rate-limit, quota, content-policy, and retryability
 * identically to AI SDK calls.
 */
export async function postJsonRequest(options: PostJsonRequestOptions): Promise<PostJsonResponse> {
	const signal = combineSignal(options.signal, options.timeoutMs);
	const response = await fetch(options.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			...options.headers,
		},
		body: JSON.stringify(options.body),
		...(signal !== undefined ? { signal } : {}),
	});
	const responseHeaders = headersToRecord(response.headers);
	const text = await response.text();
	const data = tryParseJson(text);
	if (!response.ok) {
		throw new APICallError({
			message: `provider request failed with HTTP ${response.status}`,
			url: options.url,
			requestBodyValues: options.body,
			statusCode: response.status,
			responseHeaders,
			responseBody: text,
			isRetryable: response.status === 408 || response.status === 429 || response.status >= 500,
			data,
		});
	}
	return { status: response.status, headers: responseHeaders, text, data };
}
