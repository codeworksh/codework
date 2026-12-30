import { pathToFileURL } from "node:url";
import {
	type AuthProvider,
	type CallToolResult,
	Client,
	type FetchLike,
	type Implementation,
	InsufficientScopeError,
	isJSONRPCErrorResponse,
	isJSONRPCResultResponse,
	ProtocolError,
	ProtocolErrorCode,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	type LoggingMessageNotificationParams,
	isJSONRPCNotification,
	isJSONRPCRequest,
	type ReadResourceResult,
	type RequestId,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
	type ServerCapabilities,
	StreamableHTTPClientTransport,
	type Tool,
	type Transport,
	UnauthorizedError,
} from "@modelcontextprotocol/client";
import { Cause, Clock, Data, Duration, Effect, Exit, FiberSet, Schedule, Semaphore } from "effect";
import { hostPath } from "../host.ts";
import { ConnectError, NeedsAuthError, RequestError, SessionExpiredError } from "./error.ts";
import * as McpStdio from "./stdio.ts";

const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(60);
const TERMINATE_TIMEOUT = Duration.seconds(1);
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;

export interface Stdio {
	readonly _tag: "Stdio";
	readonly command: string;
	readonly args: ReadonlyArray<string>;
	readonly env: Record<string, string>;
	readonly cwd: string;
}

export interface Http {
	readonly _tag: "Http";
	readonly url: URL;
	readonly headers: Record<string, string>;
}

export interface Bridge {
	readonly _tag: "Bridge";
	readonly transport: () => Effect.Effect<Transport, ConnectError>;
}

export type Endpoint = Stdio | Http | Bridge;

export interface Progress {
	readonly progress: number;
	readonly total?: number | undefined;
	readonly message?: string | undefined;
}

export type Failed = RequestError | SessionExpiredError | NeedsAuthError;

/** A `tools/list` entry the SDK rejects, left out of the listing: its name when it has a usable one, and why. */
export interface Skipped {
	readonly name: string | undefined;
	readonly reason: string;
}

export interface Listing {
	readonly tools: Tool[];
	readonly skipped: ReadonlyArray<Skipped>;
}

/** Handle over a connected MCP server that keeps the SDK `Client` out of the rest of the harness. */
export interface Connection {
	readonly serverInfo: Implementation | undefined;
	readonly capabilities: ServerCapabilities | undefined;
	readonly instructions: string | undefined;
	/**
	 * Every tool the SDK accepts, following pagination. Empty when the server has no tools capability.
	 * The ones it rejects are left out; see {@link Connection.listing}.
	 */
	readonly tools: () => Effect.Effect<Tool[], Failed>;
	/** Every tool the SDK accepts, and the entries it rejected, of one listing. */
	readonly listing: () => Effect.Effect<Listing, Failed>;
	/** One page of resources, starting at `cursor`. Empty when the server has no resources capability. */
	readonly resources: (cursor?: string) => Effect.Effect<ListResourcesResult, Failed>;
	/** One page of resource templates; empty when the server does not implement the method. */
	readonly resourceTemplates: (cursor?: string) => Effect.Effect<ListResourceTemplatesResult, Failed>;
	/** Every resource, following pagination with the SDK's limits. */
	readonly allResources: () => Effect.Effect<ListResourcesResult["resources"], Failed>;
	/** Every resource template, following pagination; empty when the server does not implement the method. */
	readonly allResourceTemplates: () => Effect.Effect<ListResourceTemplatesResult["resourceTemplates"], Failed>;
	readonly readResource: (uri: string) => Effect.Effect<ReadResourceResult, Failed>;
	readonly callTool: (input: {
		readonly name: string;
		readonly args?: Record<string, unknown>;
		readonly onProgress?: (progress: Progress) => void;
	}) => Effect.Effect<CallToolResult, Failed>;
	/** Each handler has one consumer (the owner of this connection); setting it again replaces it. */
	readonly onToolsChanged: (handler: Effect.Effect<void>) => void;
	readonly onResourcesChanged: (handler: Effect.Effect<void>) => void;
	readonly onSessionExpired: (handler: Effect.Effect<void>) => void;
	/**
	 * The connection dropped (for example the server process exited). Runs right away when it already
	 * dropped before the handler was set. Never runs for a close caused by closing the owning scope.
	 */
	readonly onClose: (handler: (reason: string) => Effect.Effect<void>) => void;
	/** Why the connection dropped, as soon as it has, even before `onClose` handlers run. */
	readonly dropped: () => string | undefined;
}

export interface ConnectInput {
	readonly server: string;
	readonly endpoint: Endpoint;
	/** Directories sent as roots; only when the session's sandbox is local, where these paths exist for the server. */
	readonly roots?: ReadonlyArray<string>;
	/** HTTP only: the bearer token for each request, and what to do after a 401. */
	readonly authProvider?: AuthProvider;
	/** `startup` bounds connecting and initializing, and defaults to `request`. */
	readonly timeout?: { readonly startup?: Duration.Input; readonly request?: Duration.Input };
	readonly clientInfo?: Implementation;
	/** The server's `notifications/message` log entries, from the handshake on: startup failures log too. */
	readonly onLog?: (entry: LoggingMessageNotificationParams) => Effect.Effect<void>;
}

/** A raw SDK or transport failure, before it is mapped to one of the public errors. */
class Failure extends Data.TaggedError("Mcp.Failure")<{ readonly error: unknown }> {}
const fail = (error: unknown) => new Failure({ error });

// Node's fetch reports network failures as `TypeError("fetch failed")` with the system code on `cause`.
const systemCode = (error: Error): string | undefined => {
	const code =
		(error as { readonly code?: unknown }).code ?? (error.cause as { readonly code?: unknown } | undefined)?.code;
	return typeof code === "string" ? code : undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// The validator lists its issues as multi-line JSON; one `path: message` per issue reads better.
const issues = (json: string, prefix = ""): string | undefined => {
	try {
		const list: unknown = JSON.parse(json);
		if (!Array.isArray(list) || list.length === 0) return undefined;
		return list
			.map((issue) => {
				if (!isRecord(issue)) return String(issue);
				const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
				const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path;
				return `${relative === "" ? "" : `${relative}: `}${typeof issue.message === "string" ? issue.message : "invalid"}`;
			})
			.join("; ");
	} catch {
		return undefined;
	}
};

// The SDK reports a result that fails its schema as `Invalid result for <method>: <issues>`.
const condense = (message: string) => {
	const match = /^(Invalid result for [^:]+): (\[[\s\S]*\])$/.exec(message);
	const parts = match ? issues(match[2]!) : undefined;
	return parts === undefined ? message : `${match![1]}: ${parts}`;
};

/** The request a `notifications/cancelled` message cancels. */
const cancelled = (message: unknown) =>
	isJSONRPCNotification(message) && message.method === "notifications/cancelled"
		? (message.params as { readonly requestId?: RequestId } | undefined)?.requestId
		: undefined;

/**
 * The client's request IDs and progress tokens are integers. Some servers echo them back as decimal
 * strings ("1" for 1); map canonical integer strings back to numbers so responses and progress match.
 */
const normalizeOwnRequestId = (id: RequestId): RequestId =>
	typeof id === "string" && /^(0|[1-9]\d*)$/.test(id) ? Number(id) : id;

/** Normalizes echoed numeric IDs on inbound responses and progress notifications ahead of downstream handlers. */
const normalizeInboundIds = (transport: Transport) => {
	const receive = transport.onmessage;
	transport.onmessage = (message, extra) => {
		if ((isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) && message.id !== undefined) {
			message.id = normalizeOwnRequestId(message.id);
		} else if (isJSONRPCNotification(message) && message.method === "notifications/progress") {
			const params = message.params as { progressToken?: RequestId } | undefined;
			if (params?.progressToken !== undefined) params.progressToken = normalizeOwnRequestId(params.progressToken);
		}
		receive?.(message, extra);
	};
};

const mediaType = (contentType: string | null) => contentType?.split(";")[0]?.trim().toLowerCase() ?? "";

const isNullBodyStatus = (status: number) => status < 200 || status === 204 || status === 205 || status === 304;

/**
 * Reads a response body as text up to `maxBytes`, decoding chunks as they arrive. Once the body
 * exceeds `maxBytes`, cancels the remainder of the stream and returns only the kept prefix.
 */
// oxlint-disable-next-line effecttsgo/async-function -- SDK FetchLike boundary reads a Web ReadableStream.
const readBodyText = async (
	response: Response,
	maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> => {
	if (response.body === null) return { text: "", truncated: false };
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let remaining = maxBytes;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return { text: text + decoder.decode(), truncated: false };
			if (value.byteLength > remaining) {
				await reader.cancel().catch(() => {});
				return {
					text: text + decoder.decode(value.subarray(0, remaining), { stream: true }),
					truncated: true,
				};
			}
			remaining -= value.byteLength;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
};

/**
 * Wraps an SSE byte stream to bound every line and event to `maxBytes` in linear time (scanning only
 * newly arrived bytes). Exceeding the limit cancels the upstream response immediately and errors the stream.
 */
const boundedSseStream = (
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	onLimit: (error: Error) => void,
): ReadableStream<Uint8Array> => {
	const reader = stream.getReader();
	let lineBytes = 0;
	let lineIsComment = false;
	let eventBytes = 0;
	let skipLeadingLf = false;

	return new ReadableStream<Uint8Array>({
		// oxlint-disable-next-line effecttsgo/async-function -- Web ReadableStream pull contract.
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					return;
				}
				let offset = 0;
				if (skipLeadingLf && value.byteLength > 0) {
					skipLeadingLf = false;
					if (value[0] === 0x0a) offset = 1;
				}
				for (let i = offset; i < value.byteLength; i++) {
					const byte = value[i]!;
					if (byte === 0x0a || byte === 0x0d) {
						if (lineBytes === 0) {
							eventBytes = 0;
						} else if (!lineIsComment) {
							eventBytes += lineBytes + 1;
							if (eventBytes > maxBytes) {
								const error = new Error(`MCP SSE event exceeds ${maxBytes} bytes`);
								await reader.cancel().catch(() => {});
								onLimit(error);
								controller.error(error);
								return;
							}
						}
						lineBytes = 0;
						lineIsComment = false;
						if (byte === 0x0d) {
							if (i + 1 < value.byteLength) {
								if (value[i + 1] === 0x0a) i++;
							} else {
								skipLeadingLf = true;
							}
						}
					} else {
						if (lineBytes === 0) lineIsComment = byte === 0x3a;
						lineBytes++;
						if (lineBytes > maxBytes || (!lineIsComment && eventBytes + lineBytes > maxBytes)) {
							const error = new Error(`MCP SSE event exceeds ${maxBytes} bytes`);
							await reader.cancel().catch(() => {});
							onLimit(error);
							controller.error(error);
							return;
						}
					}
				}
				controller.enqueue(value);
			} catch (error) {
				await reader.cancel().catch(() => {});
				controller.error(error);
			}
		},
		cancel(reason) {
			return reader.cancel(reason).catch(() => {});
		},
	});
};

const requestIdsFromBody = (body: unknown): RequestId[] => {
	if (typeof body !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(body);
		const items = Array.isArray(parsed) ? parsed : [parsed];
		const ids: RequestId[] = [];
		for (const item of items) {
			if (isRecord(item) && (typeof item.id === "number" || typeof item.id === "string")) {
				ids.push(item.id);
			}
		}
		return ids;
	} catch {
		return [];
	}
};

/**
 * Runs `answered` with the id of each response the transport receives, and `closed` once it closes.
 * Set before the client connects the transport, so it runs ahead of the SDK's own handlers.
 */
const settled = (transport: Transport, answered: (id: RequestId) => void, closed: () => void) => {
	const receive = transport.onmessage;
	transport.onmessage = (message, extra) => {
		receive?.(message, extra);
		if ((isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) && message.id !== undefined)
			answered(message.id);
	};
	const close = transport.onclose;
	transport.onclose = () => {
		close?.();
		closed();
	};
};

class CheckingClient extends Client {
	/** The SDK's own check of a `tools/list` result, for the negotiated protocol version. */
	checkToolsList(result: unknown) {
		return this._wireCodec().validateResult("tools/list", result);
	}
}
const isInvalidResult = (error: unknown) => error instanceof SdkError && error.code === SdkErrorCode.InvalidResult;

// HTTP statuses and network error codes live on error properties and are lost once flattened to a message.
const describe = (error: unknown) => {
	if (!(error instanceof Error)) return String(error);
	if (isInvalidResult(error)) return condense(error.message);
	// The runtime's own TypeErrors (a bad header, say) may quote what they rejected.
	if (error instanceof TypeError && systemCode(error) === undefined) return "invalid request (TypeError)";
	const detail =
		error instanceof SdkHttpError
			? `HTTP ${error.status}`
			: !(error instanceof SdkError)
				? systemCode(error)
				: undefined;
	return detail && !error.message.includes(detail) ? `${error.message} (${detail})` : error.message;
};

// Overloaded or restarting servers usually recover within a second. 501 means the server will never
// support the request.
const isTransientHttp = (error: unknown) =>
	error instanceof SdkHttpError &&
	(error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501));
// Only a failure that carries a system code is a network one; any other `TypeError` (an invalid header
// value, say) would fail again, and its message may hold the value.
const isTransient = (error: unknown) =>
	isTransientHttp(error) || (error instanceof TypeError && systemCode(error) !== undefined);

/** Connects one MCP server; closing the calling scope tears down the transport and any spawned process. */
export const connect = Effect.fn("McpClient.connect")(function* (input: ConnectInput) {
	const { server, endpoint } = input;
	const requestTimeout = Duration.toMillis(input.timeout?.request ?? DEFAULT_REQUEST_TIMEOUT);
	const startupTimeout =
		input.timeout?.startup === undefined ? requestTimeout : Duration.toMillis(input.timeout.startup);
	const runFork = yield* FiberSet.makeRuntime<never, void, never>();

	// Handlers the owner registers after connect; notifications can arrive before that.
	const handlers = {
		tools: undefined as Effect.Effect<void> | undefined,
		resources: undefined as Effect.Effect<void> | undefined,
		expired: Effect.void as Effect.Effect<void>,
	};
	// A list that changed before its handler was set, during the first listing say, is reported once
	// the handler is set: the owner may be holding the list from before the change.
	const missed = { tools: false, resources: false };
	const changed = (list: "tools" | "resources") => {
		const handler = handlers[list];
		if (handler === undefined) missed[list] = true;
		else runFork(handler);
	};
	const listen = (list: "tools" | "resources", handler: Effect.Effect<void>) => {
		handlers[list] = handler;
		if (!missed[list]) return;
		missed[list] = false;
		runFork(handler);
	};
	// Every connect attempt builds its own client; only the one that connected reports a close.
	const closed: {
		shuttingDown: boolean;
		active?: Client | undefined;
		reason?: string | undefined;
		handler?: ((reason: string) => Effect.Effect<void>) | undefined;
	} = { shuttingDown: false };
	const early = new Map<Client, string>();
	const report = (reason: string) => {
		if (closed.reason !== undefined) return;
		closed.reason = reason;
		if (closed.handler) runFork(closed.handler(reason));
	};

	// The SDK fails pending requests with a bare "Connection closed"; the transport error before it says why.
	let lastError: string | undefined;
	const explain = (error: unknown) =>
		error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed && lastError
			? `connection closed: ${lastError}`
			: describe(error);
	// A server that wants (new) credentials, or more scope than they grant. Without an auth provider a
	// 401 is a configuration error.
	const needsAuth = (error: unknown) =>
		error instanceof UnauthorizedError ||
		error instanceof InsufficientScopeError ||
		(input.authProvider !== undefined && error instanceof SdkHttpError && error.status === 401);
	const needsAuthError = (error: unknown) =>
		new NeedsAuthError({
			server,
			message: describe(error),
			...(error instanceof InsufficientScopeError
				? {
						...(error.requiredScope === undefined ? {} : { scope: error.requiredScope }),
						...(error.resourceMetadataUrl === undefined
							? {}
							: { resourceMetadataUrl: error.resourceMetadataUrl.href }),
					}
				: {}),
		});

	// Two more attempts, 250 ms and 1 s later, while the failure is transient and the deadline has not passed.
	const retrying = <A>(what: string, effect: Effect.Effect<A, Failure>, deadline = Infinity) =>
		Effect.retry(
			effect,
			Schedule.max([Schedule.exponential("250 millis", 4), Schedule.recurs(2)]).pipe(
				Schedule.setInputType<Failure>(),
				Schedule.while(({ input, now, duration }) =>
					!isTransient(input.error) || now + Duration.toMillis(duration) >= deadline
						? Effect.succeed(false)
						: Effect.logWarning(`retrying ${what}`, { server, error: describe(input.error) }).pipe(
								Effect.as(true),
							),
				),
			),
		);
	// Listing and reading are read-only: one more attempt, 250 ms later, after a transient HTTP error.
	const retryingRead = <A>(what: string, effect: Effect.Effect<A, Failure>) =>
		Effect.retry(
			effect,
			Schedule.max([Schedule.spaced("250 millis"), Schedule.recurs(1)]).pipe(
				Schedule.setInputType<Failure>(),
				Schedule.while(({ input }) =>
					isTransientHttp(input.error)
						? Effect.logWarning(`retrying ${what}`, { server, error: describe(input.error) }).pipe(
								Effect.as(true),
							)
						: Effect.succeed(false),
				),
			),
		);

	// Last bearer token obtained for this connection; teardown DELETE reuses it without triggering a refresh.
	let lastToken: string | undefined;

	const http = (endpoint: Http, sessionId?: string) => {
		const pending = new Map<RequestId, AbortController>();
		let terminating = false;
		const authProvider: AuthProvider | undefined =
			input.authProvider === undefined
				? undefined
				: {
						token: () => {
							if (terminating) return Promise.resolve(lastToken);
							return input.authProvider!.token().then((token) => {
								lastToken = token;
								return token;
							});
						},
						...(input.authProvider.onUnauthorized === undefined
							? {}
							: {
									onUnauthorized: (ctx) => {
										if (terminating) return Promise.resolve();
										return input.authProvider!.onUnauthorized!(ctx);
									},
								}),
					};
		const boundedFetch: FetchLike =
			// oxlint-disable-next-line effecttsgo/async-function -- SDK StreamableHTTPClientTransport takes a FetchLike callback.
			async (url, init) => {
				// @effect-diagnostics-next-line globalFetch:off -- wraps the platform fetch passed to StreamableHTTPClientTransport.
				const response = await globalThis.fetch(url, init);
				if (response.type === "opaqueredirect" || isNullBodyStatus(response.status) || response.body === null)
					return response;
				const headers = new Headers(response.headers);
				headers.delete("content-length");
				headers.delete("content-encoding");
				if (!response.ok) {
					const { text } = await readBodyText(response, MAX_ERROR_BODY_BYTES);
					return new Response(text, { status: response.status, statusText: response.statusText, headers });
				}
				const type = mediaType(response.headers.get("content-type"));
				if (type === "application/json") {
					const { text, truncated } = await readBodyText(response, MAX_MESSAGE_BYTES);
					if (truncated) throw new Error(`MCP JSON response exceeds ${MAX_MESSAGE_BYTES} bytes`);
					return new Response(text, {
						status: response.status,
						statusText: response.statusText,
						headers,
					});
				}
				if (type === "text/event-stream") {
					const body = boundedSseStream(response.body, MAX_MESSAGE_BYTES, (error) => {
						if ((init?.method ?? "GET").toUpperCase() !== "POST") return;
						for (const id of requestIdsFromBody(init?.body)) {
							pending.get(id)?.abort();
							transport.onmessage?.({
								jsonrpc: "2.0",
								id,
								error: { code: ProtocolErrorCode.InternalError, message: error.message },
							});
						}
					});
					return new Response(body, { status: response.status, statusText: response.statusText, headers });
				}
				const { text } = await readBodyText(response, MAX_ERROR_BODY_BYTES);
				return new Response(text, { status: response.status, statusText: response.statusText, headers });
			};
		const transport = new StreamableHTTPClientTransport(endpoint.url, {
			fetch: boundedFetch,
			requestInit: { headers: endpoint.headers },
			...(authProvider === undefined ? {} : { authProvider }),
			...(sessionId === undefined ? {} : { sessionId }),
		});
		const terminateSession = transport.terminateSession.bind(transport);
		transport.terminateSession = () => {
			terminating = true;
			return terminateSession();
		};
		// The SDK passes no request signal to the transport in the legacy wire era, so a request cancelled
		// while it waits for a token or an authorization retry would still be sent afterwards. Each request
		// gets one, aborted when its cancellation is sent. `send` settles once an SSE response opens, while
		// the request is still pending, so the signal is kept until its response arrives.
		const send = transport.send.bind(transport);
		transport.send = (message, options) => {
			const id = cancelled(message);
			if (id !== undefined) {
				pending.get(id)?.abort();
				pending.delete(id);
			}
			if (!isJSONRPCRequest(message) || options?.requestSignal !== undefined) return send(message, options);
			const controller = new AbortController();
			pending.set(message.id, controller);
			return send(message, { ...options, requestSignal: controller.signal }).catch((error: unknown) => {
				pending.delete(message.id);
				throw error;
			});
		};
		settled(
			transport,
			(id) => pending.delete(id),
			() => pending.clear(),
		);
		return transport;
	};
	// Ends the HTTP session a transport holds, bounded: the server expires it anyway.
	const terminate = (transport: StreamableHTTPClientTransport) =>
		Effect.tryPromise({ try: () => transport.terminateSession(), catch: fail }).pipe(
			Effect.timeoutOrElse({
				duration: TERMINATE_TIMEOUT,
				orElse: () => Effect.fail(fail(`timed out after ${Duration.format(TERMINATE_TIMEOUT)}`)),
			}),
			Effect.tapError((failure) =>
				Effect.logWarning("failed to terminate mcp session", { server, error: describe(failure.error) }),
			),
			Effect.ignore,
		);

	// The SDK checks a `tools/list` page as a whole, so one entry it rejects would fail every tool of the
	// server. Each entry is checked on its own first, and the rejected ones are dropped from the page
	// before the SDK sees it. What a page dropped is kept under the cursor it was asked for, for the
	// listing in progress: listings run one at a time, each starting afresh, and read it back at the end.
	const pages = new Map<string | null, { readonly skipped: ReadonlyArray<Skipped>; readonly next?: string }>();
	const listingLock = yield* Semaphore.make(1);
	const skipped = () => {
		const all: Skipped[] = [];
		const seen = new Set<string | null>();
		for (let cursor: string | null | undefined = null; cursor !== undefined && !seen.has(cursor);) {
			seen.add(cursor);
			const page = pages.get(cursor);
			all.push(...(page?.skipped ?? []));
			cursor = page?.next;
		}
		return all;
	};
	const screen = (client: CheckingClient, result: Record<string, unknown>) => {
		const tools = result.tools;
		// A page that fails for another reason is left for the SDK to report.
		if (!Array.isArray(tools) || !client.checkToolsList({ ...result, tools: [] }).ok) return undefined;
		const dropped: Skipped[] = [];
		result.tools = tools.filter((tool: unknown) => {
			const outcome = client.checkToolsList({ ...result, tools: [tool] });
			if (outcome.ok) return true;
			const name = isRecord(tool) && typeof tool.name === "string" && tool.name !== "" ? tool.name : undefined;
			const reason =
				outcome.reason === "invalid" ? (issues(outcome.message, "tools.0.") ?? outcome.message) : outcome.reason;
			dropped.push({ name, reason });
			return false;
		});
		return { skipped: dropped, ...(typeof result.nextCursor === "string" ? { next: result.nextCursor } : {}) };
	};
	/** Wires {@link screen} into a transport before the client connects it, so it runs ahead of the SDK. */
	const screening = (client: CheckingClient, transport: Transport) => {
		const listings = new Map<RequestId, string | null>();
		const send = transport.send.bind(transport);
		transport.send = (message, options) => {
			const id = cancelled(message);
			if (id !== undefined) listings.delete(id);
			if (!isJSONRPCRequest(message) || message.method !== "tools/list") return send(message, options);
			const cursor = message.params?.cursor;
			listings.set(message.id, typeof cursor === "string" ? cursor : null);
			return send(message, options).catch((error: unknown) => {
				listings.delete(message.id);
				throw error;
			});
		};
		const receive = transport.onmessage;
		transport.onmessage = (message, extra) => {
			// A blank cursor ends the list: following it restarts most servers' paging.
			if (isJSONRPCResultResponse(message) && message.result.nextCursor === "") delete message.result.nextCursor;
			if (isJSONRPCResultResponse(message) && listings.has(message.id)) {
				const page = screen(client, message.result);
				if (page !== undefined) pages.set(listings.get(message.id)!, page);
			}
			receive?.(message, extra);
		};
		settled(
			transport,
			(id) => listings.delete(id),
			() => listings.clear(),
		);
	};

	const initialize = Effect.fnUntraced(function* (transport: Transport, timeout: number) {
		const client = new CheckingClient(input.clientInfo ?? { name: "codework", version: "unknown" }, {
			capabilities: input.roots ? { roots: {} } : {},
		});
		screening(client, transport);
		normalizeInboundIds(transport);
		// Background work such as the standalone SSE stream reports failures only here; aborts come from close.
		client.onerror = (error) => {
			if (error.name === "AbortError") return;
			lastError = describe(error);
			runFork(Effect.logWarning("mcp transport error", { server, error: lastError }));
		};
		client.onclose = () => {
			if (closed.shuttingDown) return;
			const reason = lastError ? `connection closed: ${lastError}` : "connection closed";
			// Before connect returns, a close belongs to an attempt that may still fail and be retried.
			if (closed.active === client) report(reason);
			else if (!early.has(client)) early.set(client, reason);
		};
		// Handled whether or not the server advertises `listChanged`, since some servers send them anyway.
		client.setNotificationHandler("notifications/tools/list_changed", () => changed("tools"));
		client.setNotificationHandler("notifications/resources/list_changed", () => changed("resources"));
		client.setNotificationHandler("notifications/message", (notification) => {
			if (input.onLog) runFork(input.onLog(notification.params));
		});
		const roots = input.roots;
		if (roots) {
			client.setRequestHandler("roots/list", () => ({
				roots: roots.map((directory) => ({
					uri: pathToFileURL(directory).href,
					name: hostPath.basename(directory),
				})),
			}));
		}
		yield* Effect.tryPromise({
			try: (signal) => client.connect(transport, { timeout, signal }),
			catch: fail,
		}).pipe(
			// The SDK times only the initialize request, not the initialized notification sent after it.
			Effect.timeoutOrElse({
				duration: Duration.millis(timeout),
				orElse: () => Effect.fail(fail(`mcp connect timed out after ${Duration.format(Duration.millis(timeout))}`)),
			}),
			Effect.onError(() =>
				Effect.gen(function* () {
					// A failed attempt may already hold a session (unsupported version, failed notification).
					// The SDK closes the transport itself when the handshake fails, which aborts the signal its
					// DELETE would use, so the session is ended through a fresh, never-started transport.
					if (
						endpoint._tag === "Http" &&
						transport instanceof StreamableHTTPClientTransport &&
						transport.sessionId !== undefined
					)
						yield* terminate(http(endpoint, transport.sessionId));
					yield* Effect.promise(() => transport.close()).pipe(Effect.ignore);
				}),
			),
		);
		return client;
	});

	// The transport holds the Mcp-Session-Id the server minted, and the server answering it with 404, or
	// with the 400 a freshly restarted single-session server emits, means it no longer knows this
	// connection. Other 400s pass through untouched.
	const session: { transport?: StreamableHTTPClientTransport; reported: boolean } = { reported: false };
	const failure =
		(method: string) =>
		(error: unknown): Failed => {
			if (needsAuth(error)) return needsAuthError(error);
			// The condensed message drops the validator's raw issue list; keep it for debugging.
			if (isInvalidResult(error))
				runFork(Effect.logDebug("mcp invalid result", { server, method, error: (error as Error).message }));
			const request = () => new RequestError({ server, method, message: explain(error) });
			if (!(error instanceof SdkHttpError) || session.transport?.sessionId === undefined) return request();
			const text = (error.data as { readonly text?: unknown }).text;
			const expired =
				error.status === 404 ||
				(error.status === 400 && typeof text === "string" && text.includes("Bad Request: Server not initialized"));
			if (!expired) return request();
			if (!session.reported) {
				session.reported = true;
				runFork(handlers.expired);
			}
			return new SessionExpiredError({ server });
		};

	let stderr = () => "";
	const exit = yield* Effect.gen(function* () {
		if (endpoint._tag === "Stdio") {
			const stdio = yield* McpStdio.make({
				server,
				command: endpoint.command,
				args: endpoint.args,
				cwd: endpoint.cwd,
				env: endpoint.env,
			});
			stderr = stdio.stderr;
			return yield* initialize(stdio.transport, startupTimeout);
		}
		if (endpoint._tag === "Bridge") {
			const transport = yield* endpoint.transport();
			return yield* initialize(transport, startupTimeout);
		}
		// Every attempt opens a fresh transport and gets what is left of the startup timeout.
		const deadline = (yield* Clock.currentTimeMillis) + startupTimeout;
		const open = Effect.gen(function* () {
			const remaining = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
			session.transport = http(endpoint);
			return yield* initialize(session.transport, remaining);
		});
		return yield* retrying("mcp connect", open, deadline);
	}).pipe(Effect.exit);

	if (Exit.isFailure(exit)) {
		const squashed = Cause.squash(exit.cause);
		const error = squashed instanceof Failure ? squashed.error : squashed;
		if (needsAuth(error)) return yield* needsAuthError(error);
		// A server that fails to start usually says why on stderr.
		const message = explain(error);
		const tail = stderr().trim();
		return yield* new ConnectError({
			server,
			message: tail && !message.includes(tail) ? `${message}\n${tail}` : message,
		});
	}

	const client = exit.value;
	closed.active = client;
	// The server closed between the handshake finishing and this point.
	const dropped = early.get(client);
	early.clear();
	if (dropped !== undefined) report(dropped);
	yield* Effect.addFinalizer(() =>
		Effect.gen(function* () {
			closed.shuttingDown = true;
			// Close only aborts streams; the HTTP session lives on until the server expires it unless
			// terminated explicitly. Terminate first: close aborts the signal the DELETE shares.
			const transport = session.transport;
			// Termination failures are logged below; onerror would report them a second time.
			client.onerror = () => {};
			if (transport?.sessionId !== undefined && !session.reported) yield* terminate(transport);
			yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore);
		}),
	);

	// A success means transport errors from before the request no longer explain a later close. One
	// that arrived meanwhile (a crash while other requests are pending) is kept.
	const succeeded = (before: string | undefined) =>
		Effect.sync(() => {
			if (lastError === before) lastError = undefined;
		});
	const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: run, catch: fail });
	// Maps the raw failure to a public error, traced as one span per request.
	const settle = <A>(method: string, effect: Effect.Effect<A, Failure>) =>
		Effect.suspend(() => {
			const before = lastError;
			return effect.pipe(
				Effect.mapError((error) => failure(method)(error.error)),
				Effect.tap(succeeded(before)),
			);
		}).pipe(Effect.withSpan(`McpClient.${method}`, { attributes: { "mcp.server": server } }));
	const request = <A>(method: string, run: (signal: AbortSignal) => Promise<A>) => settle(method, attempt(run));
	// Tool calls are never retried: the server may already have run them.
	const read = <A>(method: string, run: (signal: AbortSignal) => Promise<A>) =>
		settle(method, retryingRead(method, attempt(run)));
	// Only a request given a progress handler asks for progress; each notification restarts its timeout,
	// so long calls that report progress keep running.
	const options = (signal: AbortSignal, onProgress?: (progress: Progress) => void) =>
		onProgress === undefined
			? { signal, timeout: requestTimeout }
			: { signal, timeout: requestTimeout, resetTimeoutOnProgress: true, onprogress: onProgress };
	const capabilities = client.getServerCapabilities();
	// Servers that do not implement templates have none.
	const templates = (run: (signal: AbortSignal) => Promise<ListResourceTemplatesResult>) =>
		capabilities?.resources === undefined
			? Effect.succeed<ListResourceTemplatesResult>({ resourceTemplates: [] })
			: settle(
					"resources/templates/list",
					retryingRead("resources/templates/list", attempt(run)).pipe(
						Effect.catchIf(
							(failure) =>
								failure.error instanceof ProtocolError &&
								failure.error.code === ProtocolErrorCode.MethodNotFound,
							() => Effect.succeed<ListResourceTemplatesResult>({ resourceTemplates: [] }),
						),
					),
				);

	// Servers without the tools capability (prompts or resources only) do not answer tools/list. Every
	// listing asks the server, never the SDK's cache, so what it skipped is this listing's own.
	const listing = () =>
		capabilities?.tools === undefined
			? Effect.succeed({ tools: [], skipped: [] })
			: listingLock.withPermits(1)(
					Effect.suspend(() => {
						pages.clear();
						return read("tools/list", (signal) =>
							client.listTools(undefined, { ...options(signal), cacheMode: "refresh" }),
						).pipe(Effect.map((result) => ({ tools: result.tools, skipped: skipped() })));
					}),
				);

	const connection: Connection = {
		serverInfo: client.getServerVersion(),
		capabilities,
		instructions: client.getInstructions()?.trim() || undefined,
		tools: () => listing().pipe(Effect.map((result) => result.tools)),
		listing,
		resources: (cursor) =>
			capabilities?.resources === undefined
				? Effect.succeed({ resources: [] })
				: read("resources/list", (signal) =>
						client.request(
							{ method: "resources/list", params: cursor === undefined ? {} : { cursor } },
							options(signal),
						),
					),
		resourceTemplates: (cursor) =>
			templates((signal) =>
				client.request(
					{ method: "resources/templates/list", params: cursor === undefined ? {} : { cursor } },
					options(signal),
				),
			),
		allResources: () =>
			capabilities?.resources === undefined
				? Effect.succeed([])
				: read("resources/list", (signal) => client.listResources(undefined, options(signal))).pipe(
						Effect.map((result) => result.resources),
					),
		allResourceTemplates: () =>
			templates((signal) => client.listResourceTemplates(undefined, options(signal))).pipe(
				Effect.map((result) => result.resourceTemplates),
			),
		readResource: (uri) => read("resources/read", (signal) => client.readResource({ uri }, options(signal))),
		callTool: (call) =>
			request("tools/call", (signal) =>
				client.callTool({ name: call.name, arguments: call.args ?? {} }, options(signal, call.onProgress)),
			),
		onToolsChanged: (handler) => listen("tools", handler),
		onResourcesChanged: (handler) => listen("resources", handler),
		onSessionExpired: (handler) => {
			handlers.expired = handler;
		},
		onClose: (handler) => {
			closed.handler = handler;
			if (closed.reason !== undefined) runFork(handler(closed.reason));
		},
		dropped: () => closed.reason,
	};
	return connection;
});
