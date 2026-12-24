import { createClerkClient, verifyToken } from "@clerk/backend";
import { TokenVerificationError, TokenVerificationErrorReason } from "@clerk/backend/errors";
import { Config, Context, Data, Effect, Layer, Option, Redacted } from "effect";
import { Relay } from "@codeworksh/schema/relay";

/** The desktop app's renderer origins: packaged (`codework://app`) and unpackaged dev (`codeworkdev://app`). */
export const desktopOrigins = ["codework://app", "codeworkdev://app"] as const;

const TOKEN_CLOCK_SKEW_MS = 15_000;

export interface Profile {
	readonly email: string;
	readonly firstName: string | null;
	readonly name: string | null;
}

const parseList = (raw: string): ReadonlyArray<string> =>
	raw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");

/** Derives the Clerk JWT `iss` (`https://<frontendApi>`) from a `pk_test_…` or `pk_live_…` publishable key. */
export const issuerFromPublishableKey = (publishableKey: string): string | undefined => {
	const match = /^pk_(?:test|live)_([A-Za-z0-9+/=_-]+)$/.exec(publishableKey.trim());
	if (match === null) return undefined;
	try {
		const normalized = match[1]!.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
		const decoded = atob(padded);
		if (!decoded.endsWith("$")) return undefined;
		const host = decoded.slice(0, -1).trim();
		if (host === "" || host.includes("/") || host.includes(":")) return undefined;
		return `https://${host}`;
	} catch {
		return undefined;
	}
};

const keyEnvironment = (key: string): "live" | "test" | undefined =>
	key.startsWith("sk_live_") || key.startsWith("pk_live_")
		? "live"
		: key.startsWith("sk_test_") || key.startsWith("pk_test_")
			? "test"
			: undefined;

const resolveIssuer = Effect.gen(function* () {
	const explicit = Option.getOrUndefined(yield* Config.option(Config.String("CLERK_ISSUER")));
	if (explicit !== undefined && explicit.trim() !== "") {
		return explicit.trim().replace(/\/+$/, "");
	}
	const publishable = Option.getOrUndefined(yield* Config.option(Config.String("CLERK_PUBLISHABLE_KEY")));
	if (publishable !== undefined && publishable.trim() !== "") {
		const derived = issuerFromPublishableKey(publishable);
		if (derived === undefined) {
			return yield* Effect.die(new Error("CLERK_PUBLISHABLE_KEY is malformed; cannot derive Clerk JWT issuer"));
		}
		return derived;
	}
	return yield* Effect.die(
		new Error("CLERK_ISSUER or CLERK_PUBLISHABLE_KEY must be set so Relay can pin Clerk JWT issuer verification"),
	);
});

/** The auth vendor, behind the things the relay needs from it. */
class VerifyFailed extends Data.TaggedError("Clerk.VerifyFailed")<{ readonly cause: unknown }> {}

export class Clerk extends Context.Service<
	Clerk,
	{
		/** The verified subject (`auth_id`) of a session token. */
		readonly verify: (token: string) => Effect.Effect<string, Relay.Unauthorized | Relay.Unavailable>;
		readonly profile: (authId: string) => Effect.Effect<Profile, Relay.Unavailable>;
		/** Normalized lowercase verified email addresses belonging to `authId`. */
		readonly verifiedEmails: (authId: string) => Effect.Effect<ReadonlyArray<string>, Relay.Unavailable>;
	}
>()("@codeworksh/relay/clerk") {
	static readonly layer = Layer.effect(
		Clerk,
		Effect.gen(function* () {
			const secretKey = Redacted.value(yield* Config.Redacted("CLERK_SECRET_KEY"));
			const publishableKey = Option.getOrUndefined(yield* Config.option(Config.String("CLERK_PUBLISHABLE_KEY")));
			if (publishableKey !== undefined && publishableKey.trim() !== "") {
				const skEnv = keyEnvironment(secretKey);
				const pkEnv = keyEnvironment(publishableKey.trim());
				if (skEnv !== undefined && pkEnv !== undefined && skEnv !== pkEnv) {
					return yield* Effect.die(
						new Error(
							`CLERK_SECRET_KEY (${skEnv}) and CLERK_PUBLISHABLE_KEY (${pkEnv}) belong to different environments`,
						),
					);
				}
			}
			const issuer = yield* resolveIssuer;
			const configuredParties = Option.getOrUndefined(
				yield* Config.option(Config.String("CLERK_AUTHORIZED_PARTIES")),
			);
			const authorizedParties =
				configuredParties === undefined ? [...desktopOrigins] : [...parseList(configuredParties)];
			if (authorizedParties.length === 0) {
				return yield* Effect.die(new Error("CLERK_AUTHORIZED_PARTIES must contain at least one origin"));
			}
			// The vendor's API, overridable so the E2E suite can make it unreachable.
			const apiUrl = Option.getOrUndefined(yield* Config.option(Config.String("CLERK_API_URL")));
			const client = createClerkClient({ secretKey, ...(apiUrl === undefined ? {} : { apiUrl }) });
			const fetchUser = (authId: string) =>
				Effect.tryPromise({
					try: () => client.users.getUser(authId),
					catch: () => new Relay.Unavailable({ message: "CodeWork's sign-in service isn't responding" }),
				});
			return Clerk.of({
				verify: Effect.fn("Clerk.verify")(function* (token) {
					// The package's verifyToken resolves to the claims and rejects on any failure. A token it refuses
					// (`token-*`: expired, forged, wrong audience, wrong authorized party, wrong issuer) is the
					// caller's fault; anything else, such as its keys failing to load, means the vendor is out of
					// reach and the client should try again.
					const claims: unknown = yield* Effect.tryPromise({
						try: () =>
							verifyToken(token, {
								secretKey,
								authorizedParties,
								issuer,
								clockSkewInMs: TOKEN_CLOCK_SKEW_MS,
								...(apiUrl === undefined ? {} : { apiUrl }),
							}),
						catch: (cause) => new VerifyFailed({ cause }),
					}).pipe(
						Effect.catch(({ cause }) =>
							Effect.gen(function* () {
								if (cause instanceof TokenVerificationError) {
									yield* Effect.logWarning(`Clerk token verification failed: ${cause.reason}`);
									if (
										cause.reason.startsWith("token-") ||
										cause.reason === TokenVerificationErrorReason.JWKKidMismatch
									) {
										return yield* new Relay.Unauthorized({ message: "Invalid or expired session token" });
									}
								}
								return yield* new Relay.Unavailable({ message: "CodeWork's sign-in service isn't responding" });
							}),
						),
					);
					if (
						typeof claims !== "object" ||
						claims === null ||
						!("sub" in claims) ||
						typeof claims.sub !== "string"
					) {
						return yield* new Relay.Unauthorized({ message: "Invalid or expired session token" });
					}
					return claims.sub;
				}),
				profile: Effect.fn("Clerk.profile")(function* (authId) {
					// Needed once, on a person's first sign-in: the vendor out of reach then is "try again".
					const user = yield* fetchUser(authId);
					const email = user.primaryEmailAddress?.emailAddress;
					if (email === undefined)
						return yield* Effect.die(new Error(`Clerk user ${authId} has no email address`));
					return { email, firstName: user.firstName, name: user.fullName };
				}),
				verifiedEmails: Effect.fn("Clerk.verifiedEmails")(function* (authId) {
					const user = yield* fetchUser(authId);
					const emails = new Set<string>();
					for (const address of user.emailAddresses) {
						if (address.verification?.status === "verified") {
							emails.add(address.emailAddress.trim().toLowerCase());
						}
					}
					return [...emails];
				}),
			});
		}),
	);
}
