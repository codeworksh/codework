/* @effect-diagnostics nodeBuiltinImport:off -- desktop OAuth loopback listener uses node:http. */
import { createServer, type ServerResponse } from "node:http";
import { Deferred, Effect } from "effect";

const successHtml = (title: string, detail: string) =>
	`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f1115;color:#eef1f6}main{max-width:420px;padding:32px;border-radius:14px;background:#171a21;border:1px solid #262b36;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#9aa3b2;margin:0}</style></head><body><main><h1>${title}</h1><p>${detail}</p></main></body></html>`;

const replyHtml = (res: ServerResponse, status: number, html: string) =>
	res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);

export interface LoopbackHandle {
	readonly redirectUrl: string;
	readonly wait: (state: string) => Effect.Effect<string, string>;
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
			server.once("error", (err) => resume(Effect.fail(`Could not bind OAuth callback: ${err.message}`)));
			server.listen(opts.port, opts.host, () => {
				const addr = server.address();
				if (addr !== null && typeof addr === "object") {
					resume(Effect.succeed({ server, port: addr.port }));
				} else {
					server.close();
					resume(Effect.fail("OAuth callback listener did not bind a TCP port"));
				}
			});
		}),
		({ server }) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
	).pipe(
		Effect.map(({ server, port }): LoopbackHandle => {
			const redirectUrl = `http://${opts.redirectHost}:${port}${opts.path}`;
			const pending = new Map<string, Deferred.Deferred<string, string>>();

			server.on("request", (req, res) => {
				const url = new URL(req.url ?? "/", redirectUrl);
				if (url.pathname !== opts.path) {
					return replyHtml(res, 404, successHtml("Not found", "Unexpected callback path."));
				}
				const state = url.searchParams.get("state");
				const waiting = state === null ? undefined : pending.get(state);
				if (state === null || waiting === undefined) {
					return replyHtml(
						res,
						400,
						successHtml(
							"Link expired",
							"This authorization session is no longer active. You may close this tab.",
						),
					);
				}
				pending.delete(state);
				const error = url.searchParams.get("error");
				const code = url.searchParams.get("code");
				if (error !== null) {
					const desc = url.searchParams.get("error_description") ?? error;
					Deferred.doneUnsafe(waiting, Effect.fail(desc));
					return replyHtml(res, 200, successHtml("Authorization failed", desc));
				}
				if (code === null || code.length === 0) {
					Deferred.doneUnsafe(waiting, Effect.fail("Missing authorization code"));
					return replyHtml(
						res,
						400,
						successHtml("Missing code", "The provider did not return an authorization code."),
					);
				}
				Deferred.doneUnsafe(waiting, Effect.succeed(code));
				return replyHtml(
					res,
					200,
					successHtml("Connected to CodeWork", "You can close this window and return to CodeWork."),
				);
			});

			return {
				redirectUrl,
				wait: (state) =>
					Effect.suspend(() => {
						const deferred = Deferred.makeUnsafe<string, string>();
						pending.set(state, deferred);
						return Deferred.await(deferred).pipe(Effect.ensuring(Effect.sync(() => pending.delete(state))));
					}),
			};
		}),
	);
