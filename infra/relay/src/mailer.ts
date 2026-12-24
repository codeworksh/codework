import { Relay } from "@codeworksh/schema/relay";
import { Config, Context, Duration, Effect, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export interface InviteMail {
	readonly to: string;
	readonly workspaceName: string;
	readonly inviterName: string | null;
	readonly inviterEmail: string;
	readonly role: typeof Relay.Role.Type;
	readonly expiresAt: string;
}

/**
 * Swappable email delivery provider for Relay. When `MAIL_URL` is configured (pointing at `infra/mail`),
 * sends invite emails over HTTP with `MAIL_AUTH_TOKEN`; otherwise logs and succeeds so invites work
 * in-app without any email infrastructure. Failures are logged and never roll back an invite.
 */
export class Mailer extends Context.Service<
	Mailer,
	{
		readonly sendInvite: (mail: InviteMail) => Effect.Effect<void>;
	}
>()("@codeworksh/relay/mailer") {
	static readonly layer = Layer.effect(
		Mailer,
		Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			const mailUrl = yield* Config.String("MAIL_URL").pipe(Config.option);
			const mailToken = yield* Config.String("MAIL_AUTH_TOKEN").pipe(Config.option);
			const endpoint =
				Option.isSome(mailUrl) && mailUrl.value.trim() !== "" ? mailUrl.value.replace(/\/$/, "") : null;
			const token = Option.isSome(mailToken) && mailToken.value !== "" ? mailToken.value : null;

			return Mailer.of({
				sendInvite: Effect.fn("Mailer.sendInvite")(function* (mail) {
					if (endpoint === null) {
						yield* Effect.logInfo(
							`Invite created for ${mail.to} to "${mail.workspaceName}" as ${mail.role} (no MAIL_URL configured)`,
						);
						return;
					}
					const base = HttpClientRequest.post(`${endpoint}/v1/invite`).pipe(
						token === null ? (req) => req : HttpClientRequest.bearerToken(token),
					);
					const request = yield* HttpClientRequest.bodyJson(base, mail).pipe(Effect.orDie);
					yield* client.execute(request).pipe(
						Effect.flatMap(HttpClientResponse.filterStatusOk),
						Effect.timeout(Duration.seconds(5)),
						Effect.asVoid,
						Effect.catchCause((cause) =>
							Effect.logWarning(
								`Failed to send invite email to ${mail.to}; invite remains active in-app`,
								cause,
							),
						),
					);
				}),
			});
		}),
	).pipe(Layer.provide(FetchHttpClient.layer));
}
