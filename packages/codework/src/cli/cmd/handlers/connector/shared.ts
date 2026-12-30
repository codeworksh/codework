/* @effect-diagnostics nodeBuiltinImport:off -- CLI OAuth flow opens a loopback listener and prompts on stdio. */
/* @effect-diagnostics asyncFunction:off -- interactive loopback/prompt race wraps Promise callbacks. */
/* @effect-diagnostics newPromise:off -- loopback HTTP server exposes Promise callbacks for Promise.race with stdin. */
/* @effect-diagnostics preferSchemaOverJson:off -- CLI --json prints formatted JSON to stdout. */
/* @effect-diagnostics abortControllerInEffect:off -- Promise.race aborts the losing loopback callback wait. */
import type * as Http from "node:http";
import type { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { oauthErrorHtml, oauthSuccessHtml, openBrowser, promptLine } from "@codeworksh/aikit/oauth/interactive";
import type {
	ConnectionSummary,
	ConnectorCategory,
	ConnectorKind,
	ConnectorSpec,
	CustomConnectorInput,
	DevicePollResult,
	DeviceStartResult,
	OAuthStartResult,
	Ownership,
	StoredAuthType,
} from "@codeworksh/schema/connector";
import { Duration, Effect, Option, Schema } from "effect";
import * as ConnectorService from "../../../../connector/service.ts";
import * as Client from "../../../../server/client.ts";
import { writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

export class ConnectCliError extends Schema.TaggedError<ConnectCliError>()("CLI.ConnectError", {
	message: Schema.String,
}) {}

const toCliError = (cause: unknown): ConnectCliError =>
	new ConnectCliError({
		message:
			typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string"
				? cause.message
				: String(cause),
	});

const mapErr = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ConnectCliError, R> =>
	effect.pipe(Effect.mapError(toCliError));

export interface ConnectApi {
	readonly catalog: (input: {
		readonly kind?: ConnectorKind | undefined;
		readonly category?: string | undefined;
		readonly query?: string | undefined;
		readonly refresh?: boolean | undefined;
	}) => Effect.Effect<
		{
			readonly schemaVersion: 1;
			readonly generatedAt: string;
			readonly categories: ReadonlyArray<ConnectorCategory>;
			readonly connectors: ReadonlyArray<ConnectorSpec>;
		},
		ConnectCliError
	>;
	readonly list: (input: {
		readonly kind?: ConnectorKind | undefined;
		readonly connectorId?: string | undefined;
		readonly enabled?: boolean | undefined;
		readonly includeEnv?: boolean | undefined;
	}) => Effect.Effect<ReadonlyArray<ConnectionSummary>, ConnectCliError>;
	readonly get: (ref: string) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly create: (input: {
		readonly connector: string;
		readonly slug?: string | undefined;
		readonly label?: string | undefined;
		readonly authType?: StoredAuthType | undefined;
		readonly ownership?: Ownership | undefined;
	}) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly createCustom: (input: {
		readonly custom: CustomConnectorInput;
		readonly slug?: string | undefined;
		readonly label?: string | undefined;
		readonly apiKey?: string | undefined;
		readonly ownership?: Ownership | undefined;
	}) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly updateCustom: (input: {
		readonly ref: string;
		readonly custom: CustomConnectorInput;
		readonly label?: string | null | undefined;
	}) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly remove: (ref: string) => Effect.Effect<boolean, ConnectCliError>;
	readonly setApiKey: (ref: string, apiKey: string) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly disconnect: (ref: string) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly oauthStart: (input: {
		readonly ref: string;
		readonly redirectUrl: string;
	}) => Effect.Effect<OAuthStartResult, ConnectCliError>;
	readonly oauthFinish: (input: {
		readonly state: string;
		readonly code: string;
	}) => Effect.Effect<ConnectionSummary, ConnectCliError>;
	readonly deviceStart: (input: {
		readonly ref: string;
		readonly enterpriseUrl?: string | undefined;
	}) => Effect.Effect<DeviceStartResult, ConnectCliError>;
	readonly devicePoll: (state: string) => Effect.Effect<DevicePollResult, ConnectCliError>;
}

/**
 * Runs an operation against either a running RPC server (`--server`) or the local `<home>/connections.db`.
 */
export const withConnectApi = <A, R = never>(
	server: Option.Option<string>,
	fn: (api: ConnectApi) => Effect.Effect<A, ConnectCliError, R>,
) =>
	Effect.gen(function* () {
		if (Option.isSome(server)) {
			return yield* Effect.gen(function* () {
				const rpc = yield* Client.make;
				const api: ConnectApi = {
					catalog: (input) => mapErr(rpc["connectors.catalog"](input)),
					list: (input) => mapErr(rpc["connections.list"](input)),
					get: (ref) => mapErr(rpc["connections.get"]({ ref })),
					create: (input) => mapErr(rpc["connections.create"](input)),
					createCustom: (input) => mapErr(rpc["connections.createCustom"](input)),
					updateCustom: (input) => mapErr(rpc["connections.updateCustom"](input)),
					remove: (ref) => mapErr(rpc["connections.remove"]({ ref }).pipe(Effect.map((r) => r.removed))),
					setApiKey: (ref, apiKey) => mapErr(rpc["connections.setApiKey"]({ ref, apiKey })),
					disconnect: (ref) => mapErr(rpc["connections.disconnect"]({ ref })),
					oauthStart: (input) => mapErr(rpc["connections.oauth.start"](input)),
					oauthFinish: (input) => mapErr(rpc["connections.oauth.finish"](input)),
					deviceStart: (input) => mapErr(rpc["connections.oauth.deviceStart"](input)),
					devicePoll: (state) => mapErr(rpc["connections.oauth.devicePoll"]({ state })),
				};
				return yield* fn(api);
			}).pipe(Effect.scoped, Service.connect(server.value));
		}

		const shared = yield* Cmd.spec;
		const layer = ConnectorService.layer(Option.isNone(shared.home) ? {} : { home: shared.home.value });
		return yield* Effect.gen(function* () {
			const svc = yield* ConnectorService.Service;
			const api: ConnectApi = {
				catalog: (input) => mapErr(svc.catalog(input)),
				list: (input) => mapErr(svc.list(input)),
				get: (ref) => mapErr(svc.get(ref)),
				create: (input) => mapErr(svc.create(input)),
				createCustom: (input) => mapErr(svc.createCustom(input)),
				updateCustom: (input) => mapErr(svc.updateCustom(input)),
				remove: (ref) => mapErr(svc.remove(ref)),
				setApiKey: (ref, apiKey) => mapErr(svc.setApiKey(ref, apiKey)),
				disconnect: (ref) => mapErr(svc.disconnect(ref)),
				oauthStart: (input) => mapErr(svc.oauthStart(input)),
				oauthFinish: (input) => mapErr(svc.oauthFinish(input)),
				deviceStart: (input) => mapErr(svc.deviceStart(input)),
				devicePoll: (state) => mapErr(svc.devicePoll(state)),
			};
			return yield* fn(api);
		}).pipe(Effect.provide(layer));
	});

const replyHtml = (res: ServerResponse, status: number, html: string, onFlushed?: () => void) => {
	res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
	// Flush the response bytes to the OS before settling the caller so closeAllConnections() never drops the page.
	if (onFlushed === undefined) res.end(html);
	else res.end(html, onFlushed);
};

const PER_SERVER_CALLBACK = /^\/oauth\/callback\/[A-Za-z0-9_-]{12}$/;

let createServerFn: (typeof Http)["createServer"] | undefined;
const createHttpServer = () =>
	(createServerFn ??= (createRequire(import.meta.url)("node:http") as typeof Http).createServer);

const startLoopback = (opts: {
	readonly host: string;
	readonly redirectHost: string;
	readonly port: number;
	readonly path: string;
}) =>
	new Promise<{
		readonly redirectUrl: string;
		readonly wait: (expectedState: string, expectedPath: string, signal: AbortSignal) => Promise<string>;
		readonly close: () => void;
	}>((resolve, reject) => {
		const server = createHttpServer()();
		let pending:
			| {
					readonly state: string;
					readonly expectedPath: string;
					readonly done: (callbackUrl: string) => void;
					readonly fail: (err: Error) => void;
			  }
			| undefined;

		server.on("request", (req, res) => {
			const addr = server.address();
			const port = addr !== null && typeof addr === "object" ? addr.port : opts.port;
			const defaultHost = `${opts.redirectHost}:${port}`;
			const rawHost = req.headers.host?.trim().toLowerCase();
			const allowedHosts = new Set([
				defaultHost.toLowerCase(),
				...(opts.redirectHost === "127.0.0.1" ? [`localhost:${port}`] : []),
			]);
			const effectiveHost = rawHost !== undefined && allowedHosts.has(rawHost) ? rawHost : defaultHost;
			const rawUrl = req.url ?? "/";
			const base = `http://${effectiveHost}`;
			if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || !URL.canParse(rawUrl, base))
				return replyHtml(res, 400, oauthErrorHtml("Bad request."));
			const url = new URL(rawUrl, base);
			if (url.origin !== base) return replyHtml(res, 400, oauthErrorHtml("Bad request."));
			const pathAccepted =
				url.pathname === opts.path || (opts.path === "/oauth/callback" && PER_SERVER_CALLBACK.test(url.pathname));
			if (!pathAccepted) return replyHtml(res, 404, oauthErrorHtml("Not found."));
			const state = url.searchParams.get("state");
			if (!pending || state !== pending.state) {
				return replyHtml(res, 400, oauthErrorHtml("Invalid or expired OAuth state."));
			}
			const current = pending;
			pending = undefined;
			if (url.pathname !== current.expectedPath) {
				return replyHtml(res, 400, oauthErrorHtml("Unexpected redirect URI."), () =>
					current.fail(new Error("The authorization response arrived on another redirect URI")),
				);
			}
			const error = url.searchParams.get("error");
			const code = url.searchParams.get("code");
			if (error !== null) {
				const desc = url.searchParams.get("error_description") ?? error;
				return replyHtml(res, 200, oauthErrorHtml("Sign-in failed. You may close this window.", desc), () =>
					current.fail(new Error(desc)),
				);
			}
			if (code === null || code.length === 0) {
				return replyHtml(res, 400, oauthErrorHtml("Missing authorization code."), () =>
					current.fail(new Error("Missing authorization code")),
				);
			}
			return replyHtml(res, 200, oauthSuccessHtml("Connected to CodeWork. You may close this window."), () =>
				current.done(url.href),
			);
		});

		server.once("error", (err) => reject(err));
		server.listen(opts.port, opts.host, () => {
			const addr = server.address();
			if (addr === null || typeof addr !== "object") {
				server.close();
				reject(new Error("Failed to bind loopback callback server"));
				return;
			}
			resolve({
				redirectUrl: `http://${opts.redirectHost}:${addr.port}${opts.path}`,
				wait: (expectedState, expectedPath, signal) =>
					new Promise<string>((done, fail) => {
						if (signal.aborted) {
							fail(new Error("Cancelled"));
							return;
						}
						const onAbort = () => {
							if (pending?.state === expectedState) pending = undefined;
							fail(new Error("Cancelled"));
						};
						signal.addEventListener("abort", onAbort, { once: true });
						pending = {
							state: expectedState,
							expectedPath,
							done: (callbackUrl) => {
								signal.removeEventListener("abort", onAbort);
								done(callbackUrl);
							},
							fail: (err) => {
								signal.removeEventListener("abort", onAbort);
								fail(err);
							},
						};
					}),
				close: () => {
					server.close();
					// close() only stops accepting new connections; a browser may hold an unused preconnect or
					// keep-alive socket that Node does not count as idle, so drop them all.
					server.closeAllConnections();
				},
			});
		});
	});

export interface AuthenticateOptions {
	readonly apiKey?: string | undefined;
	readonly device?: boolean | undefined;
	readonly enterpriseUrl?: string | undefined;
	readonly browser?: boolean | undefined;
}

/**
 * Runs the interactive authentication flow (API key, OAuth PKCE loopback raced with paste, or device code)
 * for an existing Connection via `api`.
 */
export const authenticateConnection = (
	api: ConnectApi,
	connection: ConnectionSummary,
	spec: ConnectorSpec | undefined,
	options: AuthenticateOptions,
): Effect.Effect<ConnectionSummary, ConnectCliError> =>
	Effect.gen(function* () {
		if (connection.authType === "apikey") {
			const key =
				options.apiKey ??
				(yield* Effect.tryPromise({
					try: () =>
						promptLine(
							`Enter API key for ${connection.uid}${spec?.auth.apikey?.keyUrl ? ` (${spec.auth.apikey.keyUrl})` : ""}: `,
						),
					catch: toCliError,
				}));
			return yield* api.setApiKey(connection.uid, key);
		}

		if (connection.authType !== "oauth") {
			return connection;
		}

		const oauthSpec = spec?.auth.oauth;
		const useDevice =
			options.device === true ||
			(oauthSpec !== undefined &&
				!oauthSpec.grants.includes("authorization_code") &&
				oauthSpec.grants.includes("device_code"));

		if (useDevice) {
			const started = yield* api.deviceStart({
				ref: connection.uid,
				enterpriseUrl: options.enterpriseUrl,
			});
			const openUrl = started.verificationUriComplete ?? started.verificationUri;
			process.stderr.write(`Open ${openUrl} and enter code: ${started.userCode}\n`);
			if (options.browser !== false) {
				void openBrowser(openUrl, (err) => {
					process.stderr.write(`Failed to open browser: ${err.message}\n`);
				});
			}
			let intervalSeconds = Math.max(1, started.intervalSeconds);
			while (true) {
				yield* Effect.sleep(Duration.seconds(intervalSeconds));
				const polled = yield* api.devicePoll(started.state);
				if (polled.status === "complete") return polled.connection;
				if (polled.intervalSeconds !== undefined && polled.intervalSeconds > 0) {
					intervalSeconds = polled.intervalSeconds;
				}
			}
		}

		// Authorization code + PKCE with loopback callback raced against manual redirect paste.
		const isCodex = oauthSpec?.handler === "openai-codex";
		const listener = yield* Effect.tryPromise({
			try: () =>
				startLoopback(
					isCodex
						? { host: "127.0.0.1", redirectHost: "localhost", port: 1455, path: "/auth/callback" }
						: { host: "127.0.0.1", redirectHost: "127.0.0.1", port: 0, path: "/oauth/callback" },
				),
			catch: toCliError,
		});

		try {
			const started = yield* api.oauthStart({
				ref: connection.uid,
				redirectUrl: listener.redirectUrl,
			});
			const controller = new AbortController();
			const expectedPath = new URL(started.redirectUrl).pathname;
			const callbackPromise = listener.wait(started.state, expectedPath, controller.signal);

			process.stderr.write(`Authorize ${connection.uid} in your browser:\n${started.authorizeUrl}\n`);
			if (options.browser !== false) {
				void openBrowser(started.authorizeUrl, (err) => {
					process.stderr.write(`Failed to open browser: ${err.message}\n`);
				});
			}

			const code = yield* Effect.tryPromise({
				try: async () => {
					if (!process.stdin.isTTY) {
						return await callbackPromise;
					}
					const manualPromise = promptLine("Waiting for browser callback (or paste redirected URL here): ");
					try {
						return await Promise.race([callbackPromise, manualPromise]);
					} finally {
						controller.abort();
					}
				},
				catch: toCliError,
			});

			return yield* api.oauthFinish({ state: started.state, code });
		} finally {
			listener.close();
		}
	});

export const printJson = (value: unknown) => writeOut(`${JSON.stringify(value, null, 2)}\n`);

export const formatConnectionLine = (c: ConnectionSummary): string => {
	const flags: Array<string> = [c.status, c.sourceLabel];
	if (c.isDefault) flags.push("default");
	if (!c.enabled) flags.push("disabled");
	if (c.readOnly) flags.push("read-only");
	const account = c.accountLabel ? ` [${c.accountLabel}]` : "";
	return `${c.uid}${account}  (${flags.join(", ")})`;
};
