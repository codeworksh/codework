import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const SENDING_DOMAIN = "codework.sh";
const WORKER_DOMAIN = "mail.codework.sh";
const DEFAULT_FROM = `CodeWork <notifications@${SENDING_DOMAIN}>`;
const DEFAULT_APP_URL = "https://codework.sh/join";

/**
 * Transactional email Worker on Cloudflare Email Service.
 *
 * The live stage serves https://mail.codework.sh and, when `CLOUDFLARE_ZONE_ID` is provided,
 * registers `codework.sh` for Cloudflare Email Sending so DKIM, SPF and return-path DNS records
 * are provisioned for `notifications@codework.sh`. Under `alchemy dev`, Cloudflare's `send_email`
 * binding writes `.eml` files locally under `.alchemy/local/email` instead of delivering live mail.
 */
export default Alchemy.Stack(
	"mail",
	{
		providers: Cloudflare.providers(),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const stage = yield* Alchemy.Stage;
		const zoneId = yield* Config.String("CLOUDFLARE_ZONE_ID").pipe(Config.option);
		const mailFrom = yield* Config.String("MAIL_FROM").pipe(Config.withDefault(DEFAULT_FROM));
		const appUrl = yield* Config.String("MAIL_APP_URL").pipe(Config.withDefault(DEFAULT_APP_URL));

		const sending =
			stage === "live" && Option.isSome(zoneId) && zoneId.value.trim() !== ""
				? yield* Cloudflare.Email.SendingSubdomain("Sending", {
						zoneId: zoneId.value.trim(),
						name: SENDING_DOMAIN,
					})
				: undefined;

		const email = yield* Cloudflare.Email.SendEmail("Email");

		const worker = yield* Cloudflare.Worker("Mail", {
			name: `mail-${stage}`,
			main: "./src/worker.ts",
			...(stage === "live" ? { domain: WORKER_DOMAIN } : {}),
			env: {
				EMAIL: email,
				MAIL_AUTH_TOKEN: Config.Redacted("MAIL_AUTH_TOKEN"),
				MAIL_FROM: mailFrom,
				MAIL_APP_URL: appUrl,
			},
			build: {
				// `development` resolves workspace packages such as @codeworksh/schema to their sources.
				input: {
					resolve: { conditionNames: ["development", "workerd", "worker", "module", "browser", "production"] },
				},
			},
		});

		return {
			url: worker.url,
			...(sending !== undefined ? { sendingDomain: sending.name, sendingEnabled: sending.enabled } : {}),
		};
	}),
);
