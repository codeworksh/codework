import { Global } from "@codeworksh/harness/effect";
import { Actor } from "@codeworksh/schema/actor";
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { NodeServices } from "@effect/platform-node";
import { Clock, Context, Duration, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as MachineFile from "../machine/file.ts";
import * as Door from "./door.ts";

/** Tunable timings for Relay access checks and negative caching; tests shorten these for fast runs. */
export interface Timings {
	readonly refreshInterval: Duration.Input;
	readonly answerLife: Duration.Input;
	readonly negativeCacheTtl: Duration.Input;
	readonly requestTimeout: Duration.Input;
}

const defaultTimings: Timings = {
	refreshInterval: "15 seconds",
	answerLife: "30 seconds",
	negativeCacheTtl: "10 seconds",
	requestTimeout: "5 seconds",
};

export const Config = Context.Reference<Timings>("@codeworksh/cli/server/authority/Config", {
	defaultValue: () => defaultTimings,
});

export type Decision =
	| { readonly allowed: true; readonly access: Relay.Access; readonly name: string | null }
	| { readonly allowed: false };

type ProbeResult =
	| { readonly _tag: "Allowed"; readonly access: Relay.Access; readonly name: string | null }
	| { readonly _tag: "Denied"; readonly cache: boolean }
	| { readonly _tag: "Unavailable" };

/**
 * The single service on a machine that asks Relay whether an incoming actor may reach this machine, as
 * its owner or as a viewing workspace member.
 * Enforces local enrollment (`EnrolledOnly`), reserves root id/scope (`NoRootOverRelay`), caches
 * recent denials for 10s on admission, refreshes standing answers every 15s, fails closed at 30s,
 * and drops local Relay config + all open actor connections immediately on `MachineRevoked`.
 */
export class Service extends Context.Service<
	Service,
	{
		/** Initial admission check for an incoming Iroh `actor` hello. */
		readonly admit: (endpoint: string, actor: Actor.ActorRef) => Effect.Effect<Decision>;
		/**
		 * Keeps an admitted actor connection valid by refreshing with Relay at half-life. Ends `key`
		 * via {@link Door.Connections.end} immediately on denial, unenrollment, `MachineRevoked`, an
		 * answer granting other than `access`, or if no fresh answer arrives before `answerLife` elapses.
		 */
		readonly watch: (
			key: string,
			endpoint: string,
			actor: Actor.ActorRef,
			access: Relay.Access,
		) => Effect.Effect<void>;
	}
>()("@codeworksh/cli/server/authority/Service") {}

const isReservedRoot = (actor: Actor.ActorRef) => actor.id === Actor.root.id || actor.scope === Actor.root.scope;

const cacheKey = (endpoint: string, actor: Actor.ActorRef) => `${endpoint}\0${actor.id}\0${actor.scope}`;

// Deadlines run on the monotonic clock: a wall-clock step back must not stretch a standing answer.
const monotonicMillis = Effect.map(Clock.currentTimeNanos, (nanos) => Number(nanos / 1_000_000n));

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const global = yield* Global.Service;
		const connections = yield* Door.Connections;
		const timings = yield* Config;
		const refreshMs = Duration.toMillis(timings.refreshInterval);
		const lifeMs = Duration.toMillis(timings.answerLife);
		const negativeMs = Duration.toMillis(timings.negativeCacheTtl);

		// Short-lived negative cache bounding outbound Relay checks if an unauthorized peer loops Hello.
		const deniedUntil = new Map<string, number>();

		const probe = Effect.fn("Authority.probe")(function* (
			endpoint: string,
			actor: Actor.ActorRef,
			timeout: Duration.Input = timings.requestTimeout,
		): Effect.fn.Return<ProbeResult> {
			// Machine-side invariant NoRootOverRelay: root id and scope never come through Relay.
			if (isReservedRoot(actor)) return { _tag: "Denied", cache: false };

			// Machine-side invariant EnrolledOnly: unregistered or locally leaving machines admit no actors.
			const stored = yield* MachineFile.read(global.home).pipe(
				Effect.provide(NodeServices.layer),
				Effect.orElseSucceed(() => ({ _tag: "None" }) as const),
			);
			if (
				stored._tag === "None" ||
				stored.value.identity === undefined ||
				stored.value.relay === undefined ||
				stored.value.relay.leaving === true
			) {
				return { _tag: "Denied", cache: false };
			}
			const { identity, relay } = stored.value;
			const relayUrl = relay.url;

			const claims: Relay.CheckClaims = {
				op: "machine.check",
				iat: yield* Clock.currentTimeMillis,
				endpoint,
				actor,
			};

			return yield* Effect.gen(function* () {
				const api = yield* HttpApiClient.make(Relay.Api, { baseUrl: relayUrl }).pipe(
					Effect.provide(FetchHttpClient.layer),
				);
				const jws = yield* Jws.sign(claims, identity.key, { kid: identity.keyId });
				const answer = yield* api.machine.check({ payload: { jws } });
				return answer.allowed
					? ({ _tag: "Allowed", access: answer.access, name: answer.name } as const)
					: ({ _tag: "Denied", cache: true } as const);
			}).pipe(
				Effect.timeout(timeout),
				Effect.catchTag("Relay.MachineRevoked", (revoked) =>
					Effect.logWarning(`Machine revoked at ${relayUrl}: ${revoked.message}`).pipe(
						Effect.andThen(
							MachineFile.clearRelay(global.home, relayUrl).pipe(
								Effect.provide(NodeServices.layer),
								Effect.ignore,
							),
						),
						Effect.andThen(connections.endAllActors),
						Effect.as({ _tag: "Denied", cache: false } as const),
					),
				),
				Effect.catch((error) =>
					Effect.logDebug(`Relay check at ${relayUrl} failed`, error).pipe(
						Effect.as({ _tag: "Unavailable" } as const),
					),
				),
			);
		});

		const rememberDenied = (key: string, now: number) => {
			if (deniedUntil.size > 1024) {
				for (const [entry, expires] of deniedUntil) if (expires <= now) deniedUntil.delete(entry);
			}
			deniedUntil.set(key, now + negativeMs);
		};

		return Service.of({
			admit: Effect.fn("Authority.admit")(function* (endpoint, actor) {
				if (isReservedRoot(actor)) return { allowed: false };
				const now = yield* monotonicMillis;
				const key = cacheKey(endpoint, actor);
				const cached = deniedUntil.get(key);
				if (cached !== undefined && cached > now) return { allowed: false };

				const result = yield* probe(endpoint, actor);
				if (result._tag === "Allowed") {
					deniedUntil.delete(key);
					return { allowed: true, access: result.access, name: result.name };
				}
				if (result._tag === "Denied") {
					if (result.cache) rememberDenied(key, yield* monotonicMillis);
				}
				return { allowed: false };
			}),

			watch: Effect.fn("Authority.watch")(function* (connKey, endpoint, actor, access) {
				const requestTimeoutMs = Duration.toMillis(timings.requestTimeout);
				const retryGapMs = Math.max(50, Math.floor(refreshMs / 4));
				const start = yield* monotonicMillis;
				let expiresAt = start + lifeMs;
				let nextCheckAt = start + refreshMs;
				while (connections.find(connKey) !== undefined) {
					const now = yield* monotonicMillis;
					if (now >= expiresAt) {
						yield* connections.end(connKey);
						return;
					}
					const waitMs = Math.max(1, Math.min(nextCheckAt, expiresAt) - now);
					yield* Effect.sleep(Duration.millis(waitMs));
					if (connections.find(connKey) === undefined) return;
					const beforeProbe = yield* monotonicMillis;
					const remaining = expiresAt - beforeProbe;
					if (remaining <= 0) {
						yield* connections.end(connKey);
						return;
					}
					const result = yield* probe(endpoint, actor, Duration.millis(Math.min(requestTimeoutMs, remaining)));
					const after = yield* monotonicMillis;
					// A changed grant ends the connection rather than changing what it may do under it.
					if (result._tag === "Allowed" && result.access !== access) {
						yield* connections.end(connKey);
						return;
					}
					if (result._tag === "Allowed") {
						expiresAt = after + lifeMs;
						nextCheckAt = after + refreshMs;
						continue;
					}
					if (result._tag === "Denied") {
						if (result.cache) rememberDenied(cacheKey(endpoint, actor), after);
						yield* connections.end(connKey);
						return;
					}
					// Unavailable (Relay down): do NOT extend expiresAt. Retry sooner if time remains,
					// and fail closed once the standing answer's life runs out.
					nextCheckAt = after + retryGapMs;
				}
			}),
		});
	}),
);
