/* @effect-diagnostics nodeBuiltinImport:off -- desktop OAuth loopback listener uses node:http. */
import { createServer, type ServerResponse } from "node:http";
import { Deferred, Effect } from "effect";

const PER_SERVER_CALLBACK = /^\/oauth\/callback\/[A-Za-z0-9_-]{12}$/;

const escapeHtml = (value: string) =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

const statusHtml = (ok: boolean, title: string, detail: string, errorDetail?: string) => {
	const icon = ok
		? `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 10.5L8.25 14.25L15.5 6.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`
		: `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5.75 5.75L14.25 14.25M14.25 5.75L5.75 14.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>`;
	const extra = errorDetail ? `<p class="code">${escapeHtml(errorDetail)}</p>` : "";
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>:root{color-scheme:light dark;--bg:light-dark(#f9f9fa,#09090a);--ink:light-dark(#1b1b1b,#f7f8f8);--muted:light-dark(#5e5e60,#959597);--edge:light-dark(#e2e2e2,#212224);--tone:${ok ? "light-dark(#16a34a,#4cb782)" : "light-dark(#dc2626,#eb5757)"}}*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 24px 8vh;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased;text-align:center}main{width:100%;max-width:360px;display:flex;flex-direction:column;align-items:center}.mark{color:var(--tone);margin-bottom:14px;display:grid;place-items:center}h1{margin:0 0 6px;font-size:17px;font-weight:560;letter-spacing:-0.02em;line-height:1.3;text-wrap:balance}p{margin:0;font-size:13.5px;line-height:1.55;color:var(--muted);text-wrap:balance}.code{margin-top:16px;padding-top:12px;width:100%;border-top:1px solid var(--edge);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--muted);white-space:pre-wrap;word-break:break-word}</style></head><body><main><div class="mark">${icon}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>${extra}</main></body></html>`;
};

const replyHtml = (res: ServerResponse, status: number, html: string, onFlushed?: () => void) => {
	res.writeHead(status, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		connection: "close",
	});
	// Flush the response bytes to the OS before settling the caller so closeAllConnections() never drops the page,
	// while still settling if the client drops the socket early.
	if (onFlushed === undefined) {
		res.end(html);
		return;
	}
	let settled = false;
	const settle = () => {
		if (settled) return;
		settled = true;
		onFlushed();
	};
	res.once("close", settle);
	res.once("error", settle);
	res.end(html, settle);
};

export interface LoopbackHandle {
	readonly redirectUrl: string;
	/**
	 * Arms and returns an Effect waiting for the full observed callback URL carrying `state`.
	 * When `expectedPath` is given, a response on another path fails immediately (RFC 9700 §4.4.2.2).
	 */
	readonly wait: (state: string, expectedPath?: string) => Effect.Effect<string, string>;
}

/**
 * Opens an ephemeral loopback HTTP callback server on the desktop machine, scoped so cancelling the
 * OAuth stream immediately closes the TCP listener.
 */
export const acquireLoopback = (opts: {
	readonly host: string;
	readonly redirectHost: string;
	readonly port: number;
	readonly path: string;
}) =>
	Effect.acquireRelease(
		Effect.callback<{ readonly server: ReturnType<typeof createServer>; readonly port: number }, string>((resume) => {
			const server = createServer();
			const onError = (err: Error) => resume(Effect.fail(`Could not bind OAuth callback: ${err.message}`));
			server.once("error", onError);
			server.listen(opts.port, opts.host, () => {
				server.off("error", onError);
				const addr = server.address();
				if (addr !== null && typeof addr === "object") {
					resume(Effect.succeed({ server, port: addr.port }));
				} else {
					server.close();
					resume(Effect.fail("OAuth callback listener did not bind a TCP port"));
				}
			});
		}),
		({ server }) =>
			Effect.callback<void>((resume) => {
				server.close(() => resume(Effect.void));
				// Drop idle and preconnect/keep-alive sockets so fixed loopback ports (e.g. 1455) release immediately.
				server.closeAllConnections();
			}),
	).pipe(
		Effect.map(({ server, port }): LoopbackHandle => {
			const defaultHost = `${opts.redirectHost}:${port}`;
			const redirectUrl = `http://${defaultHost}${opts.path}`;
			const allowedHosts = new Set([
				defaultHost.toLowerCase(),
				...(opts.redirectHost === "127.0.0.1" ? [`localhost:${port}`] : []),
			]);
			const pending = new Map<
				string,
				{ readonly deferred: Deferred.Deferred<string, string>; readonly expectedPath?: string | undefined }
			>();

			server.on("request", (req, res) => {
				try {
					if (req.method !== "GET") {
						return replyHtml(res, 405, statusHtml(false, "Method not allowed", "Expected a GET OAuth callback."));
					}
					const rawHost = req.headers.host?.trim().toLowerCase();
					const effectiveHost = rawHost !== undefined && allowedHosts.has(rawHost) ? rawHost : defaultHost;
					const rawUrl = req.url ?? "/";
					const base = `http://${effectiveHost}`;
					if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || !URL.canParse(rawUrl, base)) {
						return replyHtml(res, 400, statusHtml(false, "Bad request", "Invalid OAuth callback request."));
					}
					const url = new URL(rawUrl, base);
					if (url.origin !== new URL(base).origin) {
						return replyHtml(res, 400, statusHtml(false, "Bad request", "Unexpected OAuth callback origin."));
					}
					const pathAccepted =
						url.pathname === opts.path ||
						(opts.path === "/oauth/callback" && PER_SERVER_CALLBACK.test(url.pathname));
					if (!pathAccepted) {
						return replyHtml(res, 404, statusHtml(false, "Not found", "Unexpected callback path."));
					}
					const state = url.searchParams.get("state");
					const waiting = state === null ? undefined : pending.get(state);
					if (state === null || waiting === undefined) {
						return replyHtml(
							res,
							400,
							statusHtml(
								false,
								"Link expired",
								"This authorization session is no longer active. You can close this tab.",
							),
						);
					}
					pending.delete(state);
					if (waiting.expectedPath !== undefined && url.pathname !== waiting.expectedPath) {
						return replyHtml(
							res,
							400,
							statusHtml(
								false,
								"Unexpected redirect URI",
								"This callback path does not match the active sign-in.",
							),
							() =>
								Deferred.doneUnsafe(
									waiting.deferred,
									Effect.fail("The authorization response arrived on another redirect URI"),
								),
						);
					}
					const error = url.searchParams.get("error");
					const code = url.searchParams.get("code");
					if (error !== null) {
						const desc = url.searchParams.get("error_description") ?? error;
						return replyHtml(
							res,
							200,
							statusHtml(
								false,
								"Authorization failed",
								"You can close this tab and try again in CodeWork.",
								desc,
							),
							() => Deferred.doneUnsafe(waiting.deferred, Effect.fail(desc)),
						);
					}
					if (code === null || code.length === 0) {
						return replyHtml(
							res,
							400,
							statusHtml(false, "Missing code", "The provider did not return an authorization code."),
							() => Deferred.doneUnsafe(waiting.deferred, Effect.fail("Missing authorization code")),
						);
					}
					return replyHtml(
						res,
						200,
						statusHtml(true, "Connected to CodeWork", "You can close this tab and return to CodeWork."),
						() => Deferred.doneUnsafe(waiting.deferred, Effect.succeed(url.href)),
					);
				} catch {
					if (!res.headersSent) {
						replyHtml(res, 500, statusHtml(false, "Callback error", "Could not process OAuth callback."));
					}
				}
			});

			return {
				redirectUrl,
				wait: (state, expectedPath) => {
					const deferred = Deferred.makeUnsafe<string, string>();
					pending.set(state, { deferred, expectedPath });
					return Deferred.await(deferred).pipe(Effect.ensuring(Effect.sync(() => pending.delete(state))));
				},
			};
		}),
	);
