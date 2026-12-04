import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * Relay on Cloudflare Workers. The live stage serves https://relay.codework.sh; other stages, such as
 * `alchemy dev`, get no custom domain. Secrets resolve at deploy time from the shell or the env file
 * passed with `--env-file`, and bind to the Worker as secret text.
 */
export default Alchemy.Stack(
	"relay",
	{
		providers: Cloudflare.providers(),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const stage = yield* Alchemy.Stage;
		const worker = yield* Cloudflare.Worker("Relay", {
			name: `relay-${stage}`,
			main: "./src/worker.ts",
			...(stage === "live" ? { domain: "relay.codework.sh" } : {}),
			env: {
				DATABASE_URL: Config.Redacted("DATABASE_URL"),
				DATABASE_AUTH_TOKEN: Config.Redacted("DATABASE_AUTH_TOKEN"),
				CLERK_SECRET_KEY: Config.Redacted("CLERK_SECRET_KEY"),
				IROH_AUTH_TOKEN: Config.Redacted("IROH_AUTH_TOKEN"),
			},
			build: {
				// `development` resolves workspace packages such as @codeworksh/schema to their sources, as
				// `node --conditions=development` does for the Node entry; the rest is alchemy's default list.
				input: {
					resolve: { conditionNames: ["development", "workerd", "worker", "module", "browser", "production"] },
				},
			},
		});

		return {
			url: worker.url,
		};
	}),
);
