import { ConfigProvider, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as Db from "./db.ts";
import { routes } from "./http.ts";

// The relay on Cloudflare Workers, deployed by alchemy.run.ts. Migrations run before each deploy
// (src/migrate.ts), never here: every isolate would race to apply them on a cold start.
let app: ReturnType<typeof make> | undefined;

// The env bindings are the relay's secrets, the same names the Node entry reads from process.env.
const make = (env: Record<string, string>) =>
	HttpRouter.toWebHandler(
		routes.pipe(
			Layer.provide([Db.layer, HttpServer.layerServices]),
			Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
		),
		{ disableLogger: true },
	);

export default {
	fetch: (request: Request, env: Record<string, string>) => {
		app ??= make(env);
		return app.handler(request);
	},
};
