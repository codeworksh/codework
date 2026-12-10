import { NodeServices } from "@effect/platform-node";
import { Jws } from "@codeworksh/schema/jws";
import { Machine } from "@codeworksh/schema/machine";
import { Relay } from "@codeworksh/schema/relay";
import { Clock, Config, Context, Duration, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { uuidv7 } from "uuidv7";
import pkg from "../../package.json" with { type: "json" };
import * as Private from "../framework/private.ts";
import { hostName } from "../server/identity.ts";
import * as File from "./file.ts";

/** The relay's typed client at `url`. */
const at = (url: string) => HttpApiClient.make(Relay.Api, { baseUrl: url }).pipe(Effect.provide(FetchHttpClient.layer));

/**
 * The relay new connects go to: `CODEWORK_RELAY_URL`, default https://relay.codework.sh. A registered
 * machine keeps talking to the relay it registered with, whatever this says later.
 */
export class Client extends Context.Service<
	Client,
	{ readonly url: string; readonly api: HttpApiClient.ForApi<typeof Relay.Api> }
>()("@codeworksh/cli/machine/relay/Client") {
	static readonly layer = Layer.effect(
		Client,
		Effect.gen(function* () {
			const url = yield* configuredUrl;
			return { url, api: yield* at(url) };
		}),
	);
}

const configuredUrl = Config.String("CODEWORK_RELAY_URL").pipe(Config.withDefault("https://relay.codework.sh"));

const relaysJson = Schema.fromJsonString(Relay.IrohRelays);

/** The `iroh-relay` hosts last saved in `<home>/relays.json`; empty when no cache exists yet. */
export const cachedIrohRelays = Effect.fn("Machine.cachedIrohRelays")(function* (home: string) {
	const fs = yield* FileSystem.FileSystem;
	return yield* fs.readFileString(`${home}/relays.json`).pipe(
		Effect.flatMap(Schema.decodeEffect(relaysJson)),
		Effect.map((cached) => cached.relays),
		Effect.orElseSucceed((): ReadonlyArray<string> => []),
	);
});

/**
 * Fetches the `iroh-relay` hosts from the Relay this home is registered with (else the configured one)
 * and updates `<home>/relays.json`. Returns none when Relay does not answer within 5 seconds.
 */
export const fetchIrohRelays = Effect.fn("Machine.fetchIrohRelays")(function* (home: string) {
	const stored = yield* File.read(home).pipe(Effect.orElseSucceed(() => Option.none()));
	const url =
		Option.isSome(stored) && stored.value.relay !== undefined ? stored.value.relay.url : yield* configuredUrl;
	const fetched = yield* at(url).pipe(
		Effect.flatMap((api) => api.iroh.relays()),
		Effect.timeout(Duration.seconds(5)),
		Effect.option,
	);
	if (Option.isSome(fetched)) {
		yield* Schema.encodeEffect(relaysJson)(fetched.value).pipe(
			Effect.flatMap((text) => Private.write(`${home}/relays.json`, text)),
			Effect.ignore,
		);
		return Option.some(fetched.value.relays);
	}
	yield* Effect.logWarning(`Relay at ${url} did not list iroh-relay hosts; keeping the cached list`);
	return Option.none<ReadonlyArray<string>>();
});

/** What this machine says about itself to the relay. */
const describe = Effect.fn("Machine.describe")(function* (machine: File.Machine, irohRelayUrl: string | null = null) {
	const localHostName = yield* hostName.pipe(Effect.provide(NodeServices.layer));
	return {
		id: machine.id,
		source: machine.source,
		localHostName,
		givenName: machine.givenName ?? null,
		os: process.platform,
		arch: process.arch,
		version: pkg.version,
		irohRelayUrl,
	} satisfies Relay.MachineInfo;
});

/** This machine and its Relay registration, as the desktop app shows them. */
export const status = Effect.fn("Machine.status")(function* (home: string) {
	const stored = yield* File.read(home);
	const localHostName = yield* hostName.pipe(Effect.provide(NodeServices.layer));
	if (stored._tag === "None") {
		return { id: null, localHostName, givenName: null, relay: null } satisfies Machine.Status;
	}
	const machine = stored.value;
	return {
		id: machine.id,
		localHostName,
		givenName: machine.givenName ?? null,
		relay:
			machine.relay === undefined
				? null
				: { url: machine.relay.url, ...(machine.relay.leaving === true ? { leaving: true } : {}) },
	} satisfies Machine.Status;
});

/**
 * Names this machine for people: empty clears the name back to the OS's. The relay hears it on the
 * next heartbeat.
 */
export const rename = Effect.fn("Machine.rename")(function* (home: string, givenName: string) {
	const name = givenName.trim();
	yield* File.update(home, {}, ({ givenName: _previous, ...machine }) =>
		Effect.succeed(name === "" ? machine : { ...machine, givenName: name }),
	);
	return yield* status(home);
});

/**
 * Registers this machine with Relay using its identity key, shows the code a person approves, and
 * polls with that key until Relay activates the registration, then saves `relay.url`.
 */
export const connect = Effect.fn("Machine.connect")(function* (options: {
	readonly home: string;
	readonly machineId?: string | undefined;
	readonly challenge?: string | undefined;
	readonly onCode: (
		userCode: string,
		identity: { readonly fingerprint: string; readonly endpointId: string },
	) => Effect.Effect<void>;
}) {
	const client = yield* Client;
	yield* File.checkId(options.machineId);
	const machine = yield* File.update(options.home, { machineId: options.machineId }, Effect.succeed);
	const iat = yield* Clock.currentTimeMillis;
	const claims: Relay.RegisterClaims = {
		op: "machine.register",
		iat,
		machine: yield* describe(machine),
		...(options.challenge === undefined ? {} : { challenge: options.challenge }),
	};
	const pairing = yield* client.api.machine.register({
		payload: { jws: yield* Jws.sign(claims, machine.identity.key, { embed: true }) },
	});
	const endpointId = yield* Jws.irohEndpointId(Jws.publicOf(machine.identity.key));
	yield* options.onCode(pairing.userCode, {
		fingerprint: Jws.fingerprintOf(machine.identity.keyId),
		endpointId,
	});

	const poll = Effect.gen(function* () {
		const claims: Relay.PollClaims = {
			op: "machine.poll",
			iat: yield* Clock.currentTimeMillis,
			userCode: pairing.userCode,
		};
		return yield* client.api.machine.poll({
			payload: { jws: yield* Jws.sign(claims, machine.identity.key, { kid: machine.identity.keyId }) },
		});
	}).pipe(
		// A dropped request or a relay restart doesn't end the connect; the next poll asks again.
		Effect.catchTag("HttpClientError", (error) =>
			Effect.logDebug("Registration poll failed", error).pipe(Effect.as(undefined)),
		),
	);

	const deadline = (yield* Clock.currentTimeMillis) + pairing.expiresIn * 1000;
	while ((yield* Clock.currentTimeMillis) < deadline) {
		yield* Effect.sleep(Duration.seconds(pairing.interval));
		const state = yield* poll;
		if (state === undefined) continue;
		if (state.status !== "approved") {
			if (state.status === "pending") continue;
			if (state.status === "expired") break;
			return yield* new Machine.ConnectError({
				message: "Another connect for this machine finished first",
			});
		}
		yield* File.update(options.home, {}, (current) => Effect.succeed({ ...current, relay: { url: client.url } }));
		return state.connected;
	}
	return yield* new Machine.ConnectError({
		message: "The code expired before it was approved; run codework machine register again",
	});
});

/**
 * Asks the registered Relay to revoke this machine, signed with its identity key: true once Relay
 * confirms or says it was already revoked; false when Relay can't be reached in time.
 */
const revoke = (
	machine: File.Machine & { readonly identity: NonNullable<File.Machine["identity"]> },
	relayUrl: string,
) =>
	Effect.gen(function* () {
		const claims: Relay.RevokeClaims = {
			op: "machine.revoke",
			iat: yield* Clock.currentTimeMillis,
			jti: uuidv7(),
			machineId: machine.id,
		};
		const api = yield* at(relayUrl);
		yield* api.machine.revoke({
			payload: { jws: yield* Jws.sign(claims, machine.identity.key, { kid: machine.identity.keyId }) },
		});
	}).pipe(
		// Leave time for the local update before the desktop RPC expires.
		Effect.timeout("3 seconds"),
		Effect.as(true),
		Effect.catchTag("Relay.MachineRevoked", () => Effect.succeed(true)),
		Effect.catch((error) => Effect.logDebug(`Revoke at ${relayUrl} failed`, error).pipe(Effect.as(false))),
	);

/**
 * Single heartbeat per registered machine, to the Relay it registered with. If Relay refuses with
 * `MachineRevoked`, clears local `relay` state. If the machine is `leaving`, retries revoke until
 * Relay confirms and then clears local `relay` state.
 */
export const heartbeat = Effect.fn("Machine.heartbeat")(function* (
	home: string,
	options: { readonly irohRelayUrl?: string | null; readonly onRevoked?: Effect.Effect<void> } = {},
) {
	const stored = yield* File.read(home);
	if (stored._tag === "None") return;
	const machine = stored.value;
	if (machine.relay === undefined || machine.identity === undefined) return;
	const identified = { ...machine, identity: machine.identity };
	const relayUrl = machine.relay.url;

	if (machine.relay.leaving === true) {
		if (options.onRevoked !== undefined) yield* options.onRevoked;
		const revoked = yield* revoke(identified, relayUrl);
		if (revoked) {
			yield* File.clearRelay(home, relayUrl).pipe(
				Effect.catch((error) => Effect.logDebug("Clearing leaving relay state failed", error)),
			);
		}
		return;
	}

	const info = yield* describe(machine, options.irohRelayUrl ?? null);
	yield* Effect.gen(function* () {
		const api = yield* at(relayUrl);
		const claims: Relay.HeartbeatClaims = {
			op: "machine.heartbeat",
			iat: yield* Clock.currentTimeMillis,
			machine: info,
		};
		yield* api.machine.heartbeat({
			payload: { jws: yield* Jws.sign(claims, identified.identity.key, { kid: identified.identity.keyId }) },
		});
	}).pipe(
		Effect.timeout("10 seconds"),
		Effect.catchTags({
			"Relay.MachineRevoked": (revoked) =>
				Effect.logWarning(`Deregistered from ${relayUrl}: ${revoked.message}`).pipe(
					Effect.andThen(File.clearRelay(home, relayUrl)),
					Effect.andThen(options.onRevoked ?? Effect.void),
				),
			// Refused but not revoked, most often a clock more than a minute off: worth seeing in the log.
			"Relay.Unauthorized": (refused) => Effect.logWarning(`Heartbeat to ${relayUrl} refused: ${refused.message}`),
		}),
		Effect.catch((error) => Effect.logDebug(`Heartbeat to ${relayUrl} failed`, error)),
	);
});

/**
 * Deregisters this machine from Relay: asks Relay to revoke it, then clears local `relay` state.
 * When Relay can't confirm, sets `leaving: true` so the machine immediately stops acting as enrolled
 * and retries revoke on every heartbeat until Relay confirms.
 */
export const disconnect = Effect.fn("Machine.disconnect")(function* (home: string) {
	const stored = yield* File.read(home);
	if (stored._tag === "None" || stored.value.relay === undefined || stored.value.identity === undefined) {
		return yield* new Machine.ConnectError({ message: "This machine is not registered with Relay" });
	}
	const machine = { ...stored.value, identity: stored.value.identity };
	const relayUrl = stored.value.relay.url;
	const revoked = yield* revoke(machine, relayUrl);
	yield* revoked ? File.clearRelay(home, relayUrl) : File.markLeaving(home, relayUrl);
	return { relay: relayUrl, revoked };
});
