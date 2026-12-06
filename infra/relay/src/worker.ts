import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { Accounts } from "./accounts.ts";
import { Clerk } from "./clerk.ts";
import * as Db from "./db.ts";
import { routes, TrustCloudflareIp } from "./http.ts";
import { Machines } from "./machines.ts";

// The relay on Cloudflare Workers, deployed by alchemy.run.ts. Migrations run before each deploy
// (src/migrate.ts), never here: every isolate would race to apply them on a cold start.

interface ExecutionContext {
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

const configOf = (env: Record<string, string>) => ConfigProvider.layer(ConfigProvider.fromEnvRecord(env));

// The env bindings are the relay's secrets, the same names the Node entry reads from process.env.
const make = (env: Record<string, string>) =>
	HttpRouter.toWebHandler(
		routes.pipe(
			Layer.provide([Db.layer, HttpServer.layerServices]),
			Layer.provide(Layer.succeed(TrustCloudflareIp, true)),
			Layer.provide(configOf(env)),
		),
		{ disableLogger: true },
	);

const pruneLayer = (env: Record<string, string>) =>
	Machines.layer.pipe(
		Layer.provide(Accounts.layer),
		Layer.provide(Clerk.layer),
		Layer.provide(Db.layer),
		Layer.provide(configOf(env)),
	);

export default {
	// Built per request: Workers can't settle I/O one request started from inside another, so an app shared
	// across concurrent requests hangs them. The clients are plain HTTP, so building them is cheap.
	fetch: async (request: Request, env: Record<string, string>, ctx: ExecutionContext) => {
		const app = make(env);
		try {
			return await app.handler(request);
		} finally {
			ctx.waitUntil(app.dispose());
		}
	},
	scheduled: async (_event: unknown, env: Record<string, string>, ctx: ExecutionContext) => {
		ctx.waitUntil(
			Effect.flatMap(Machines, (machines) => machines.prune).pipe(
				Effect.provide(pruneLayer(env)),
				Effect.runPromise,
			),
		);
	},
};
