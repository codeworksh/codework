import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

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
		const clerkPublishableKey = yield* Config.String("CLERK_PUBLISHABLE_KEY").pipe(Config.option);
		const clerkIssuer = yield* Config.String("CLERK_ISSUER").pipe(Config.option);
		const clerkAuthorizedParties = yield* Config.String("CLERK_AUTHORIZED_PARTIES").pipe(Config.option);
		const hasClerkPublishableKey = Option.isSome(clerkPublishableKey) && clerkPublishableKey.value.trim() !== "";
		const hasClerkIssuer = Option.isSome(clerkIssuer) && clerkIssuer.value.trim() !== "";
		if (!hasClerkPublishableKey && !hasClerkIssuer) {
			return yield* Effect.die(
				new Error("CLERK_PUBLISHABLE_KEY or CLERK_ISSUER must be set before deploying Relay"),
			);
		}
		const mailUrl = yield* Config.String("MAIL_URL").pipe(Config.option);
		const mailToken = yield* Config.Redacted("MAIL_AUTH_TOKEN").pipe(Config.option);
		const irohRelays = yield* Config.String("IROH_RELAYS").pipe(Config.option);
		const worker = yield* Cloudflare.Worker("Relay", {
			name: `relay-${stage}`,
			main: "./src/worker.ts",
			...(stage === "live"
				? {
						domain: "relay.codework.sh",
						// Place the Worker close to the Turso primary so sequential SQL queries don't cross oceans.
						placement: { mode: "smart" },
						crons: ["0 * * * *"],
					}
				: {}),
			env: {
				DATABASE_URL: Config.Redacted("DATABASE_URL"),
				DATABASE_AUTH_TOKEN: Config.Redacted("DATABASE_AUTH_TOKEN"),
				CLERK_SECRET_KEY: Config.Redacted("CLERK_SECRET_KEY"),
				...(hasClerkPublishableKey ? { CLERK_PUBLISHABLE_KEY: clerkPublishableKey.value.trim() } : {}),
				...(hasClerkIssuer ? { CLERK_ISSUER: clerkIssuer.value.trim() } : {}),
				...(Option.isSome(clerkAuthorizedParties) && clerkAuthorizedParties.value.trim() !== ""
					? { CLERK_AUTHORIZED_PARTIES: clerkAuthorizedParties.value.trim() }
					: {}),
				IROH_AUTH_TOKEN: Config.Redacted("IROH_AUTH_TOKEN"),
				...(Option.isSome(mailUrl) && mailUrl.value.trim() !== "" ? { MAIL_URL: mailUrl.value.trim() } : {}),
				...(Option.isSome(mailToken) ? { MAIL_AUTH_TOKEN: mailToken.value } : {}),
				...(Option.isSome(irohRelays) && irohRelays.value.trim() !== ""
					? { IROH_RELAYS: irohRelays.value.trim() }
					: {}),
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
