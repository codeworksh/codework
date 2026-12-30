/* @effect-diagnostics nodeBuiltinImport:off -- the loopback callback is a plain node:http listener. */
/**
 * The loopback server an OAuth sign-in redirects the browser to. It listens for the length of the
 * calling scope and hands each authorization response to the sign-in waiting for its `state`.
 */

import type * as Http from "node:http";
import type { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { oauthErrorHtml, oauthSuccessHtml } from "@codeworksh/aikit/oauth/interactive";
import { Deferred, Effect, Schema } from "effect";

// Loaded lazily via createRequire so importing this module avoids loading node:http (and its ESM
// facade's lazy undici getters) in processes that never start an OAuth callback listener.
let createServerFn: (typeof Http)["createServer"] | undefined;
const createHttpServer = () =>
	(createServerFn ??= (createRequire(import.meta.url)("node:http") as typeof Http).createServer);

/** The listener could not start, or the authorization server answered with an error. */
export class CallbackError extends Schema.TaggedError<CallbackError>()("Mcp.CallbackError", {
	message: Schema.String,
}) {}

export interface Settings {
	/** Address to listen on. */
	readonly host: string;
	/** Host name in the redirect URI, `localhost` say while listening on `127.0.0.1`. */
	readonly redirectHost: string;
	readonly port?: number | undefined;
	readonly path: string;
	/** Additional paths accepted on this listener, such as a per-server CIMD callback path. */
	readonly extraPaths?: ReadonlyArray<string> | undefined;
}

export interface Response {
	readonly code: string;
	readonly iss?: string | undefined;
	/** Exact observed redirect URI (without query/hash), preserving `127.0.0.1` -> `localhost` rewrites. */
	readonly redirectUrl: string;
}

export interface Callback {
	readonly redirectUrl: string;
	/**
	 * Arms and returns an Effect waiting for the authorization response carrying `state`.
	 * When `expectedPath` is set, a callback arriving on another path fails immediately (RFC 9700 §4.4.2.2).
	 */
	readonly wait: (state: string, expectedPath?: string) => Effect.Effect<Response, CallbackError>;
}

const reply = (response: ServerResponse, status: number, html: string, onFlushed?: () => void) => {
	response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
	// Defer waking the caller until the response bytes are handed to the OS, so closeAllConnections()
	// during immediate scope teardown never resets the browser's callback page mid-write.
	if (onFlushed === undefined) response.end(html);
	else response.end(html, onFlushed);
};

const bind = (settings: Settings, port: number) =>
	Effect.acquireRelease(
		Effect.callback<{ server: Http.Server; port: number }, CallbackError>((resume) => {
			const server = createHttpServer()();
			server.once("error", (error) =>
				resume(Effect.fail(new CallbackError({ message: `OAuth callback could not listen: ${error.message}` }))),
			);
			server.listen(port, settings.host, () => {
				const address = server.address();
				resume(
					address !== null && typeof address === "object"
						? Effect.succeed({ server, port: address.port })
						: Effect.fail(new CallbackError({ message: "OAuth callback did not bind to a TCP port" })),
				);
			});
		}),
		({ server }) =>
			Effect.callback<void>((resume) => {
				server.close(() => resume(Effect.void));
				// close() only stops accepting new connections and calls back once every connection has ended.
				// A browser may keep a spare connection open (a preconnect or unused keep-alive socket), and
				// Node does not count it as idle. The callback page has been sent by now, so drop them all.
				server.closeAllConnections();
			}),
	);

/**
 * Listens on `settings.port`, or on a free port when that one is taken and not `required`: a
 * registered client's redirect port is preferred, not needed, since a new client can be registered.
 */
export const listen = Effect.fn("McpCallback.listen")(function* (settings: Settings, required: boolean) {
	const bound = yield* bind(settings, settings.port ?? 0).pipe(
		Effect.catch((error) => (required || settings.port === undefined ? Effect.fail(error) : bind(settings, 0))),
	);
	const host = settings.redirectHost.includes(":") ? `[${settings.redirectHost}]` : settings.redirectHost;
	const defaultHostHeader = `${host}:${bound.port}`;
	const redirectUrl = `http://${defaultHostHeader}${settings.path}`;
	const allowedPaths = new Set([settings.path, ...(settings.extraPaths ?? [])]);
	const allowedHosts = new Set([
		defaultHostHeader.toLowerCase(),
		...(settings.redirectHost === "127.0.0.1" ? [`localhost:${bound.port}`] : []),
	]);
	const pending = new Map<
		string,
		{ readonly deferred: Deferred.Deferred<Response, CallbackError>; readonly expectedPath?: string | undefined }
	>();

	bound.server.on("request", (request, response) => {
		const rawHost = request.headers.host?.trim();
		const effectiveHost =
			rawHost !== undefined && allowedHosts.has(rawHost.toLowerCase()) ? rawHost.toLowerCase() : defaultHostHeader;
		const rawUrl = request.url ?? "/";
		const base = `http://${effectiveHost}`;
		// Any local process can send a request target `URL` refuses or an absolute/scheme-relative URL
		// that ignores `base`; reject both without throwing or touching pending state.
		if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || !URL.canParse(rawUrl, base))
			return reply(response, 400, oauthErrorHtml("Bad request."));
		const url = new URL(rawUrl, base);
		if (url.origin !== base) return reply(response, 400, oauthErrorHtml("Bad request."));
		if (!allowedPaths.has(url.pathname)) return reply(response, 404, oauthErrorHtml("Not found."));
		const state = url.searchParams.get("state");
		const waiting = state === null ? undefined : pending.get(state);
		if (state === null || waiting === undefined)
			return reply(response, 400, oauthErrorHtml("Invalid or expired OAuth state."));
		pending.delete(state);
		if (waiting.expectedPath !== undefined && url.pathname !== waiting.expectedPath) {
			return reply(response, 400, oauthErrorHtml("Unexpected redirect URI."), () =>
				Deferred.doneUnsafe(
					waiting.deferred,
					Effect.fail(
						new CallbackError({ message: "The authorization response arrived on another redirect URI" }),
					),
				),
			);
		}
		const error = url.searchParams.get("error");
		const code = url.searchParams.get("code");
		if (error !== null) {
			const description = url.searchParams.get("error_description") ?? error;
			return reply(response, 200, oauthErrorHtml("Sign-in failed. You may close this window.", description), () =>
				Deferred.doneUnsafe(waiting.deferred, Effect.fail(new CallbackError({ message: description }))),
			);
		}
		if (code === null) {
			return reply(response, 400, oauthErrorHtml("Missing authorization code."), () =>
				Deferred.doneUnsafe(
					waiting.deferred,
					Effect.fail(new CallbackError({ message: "The authorization response has no code" })),
				),
			);
		}
		reply(response, 200, oauthSuccessHtml("Signed in to the MCP server. You may close this window."), () =>
			Deferred.doneUnsafe(
				waiting.deferred,
				Effect.succeed({
					code,
					iss: url.searchParams.get("iss") ?? undefined,
					redirectUrl: `${url.origin}${url.pathname}`,
				}),
			),
		);
	});

	return {
		redirectUrl,
		wait: (state: string, expectedPath?: string) => {
			// Register synchronously so callers can arm before opening the browser.
			const deferred = Deferred.makeUnsafe<Response, CallbackError>();
			pending.set(state, { deferred, expectedPath });
			return Deferred.await(deferred).pipe(Effect.ensuring(Effect.sync(() => pending.delete(state))));
		},
	} satisfies Callback;
});
