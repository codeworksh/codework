import { ConfigProvider, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as Db from "./db.ts";
import { routes, TrustCloudflareIp } from "./http.ts";

// The relay on Cloudflare Workers, deployed by alchemy.run.ts. Migrations run before each deploy
// (src/migrate.ts), never here: every isolate would race to apply them on a cold start.

interface ExecutionContext {
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

// The env bindings are the relay's secrets, the same names the Node entry reads from process.env.
const make = (env: Record<string, string>) =>
	HttpRouter.toWebHandler(
		routes.pipe(
			Layer.provide([Db.layer, HttpServer.layerServices]),
			Layer.provide(Layer.succeed(TrustCloudflareIp, true)),
			Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
		),
		{ disableLogger: true },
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
};
