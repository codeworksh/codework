import { Global } from "@codeworksh/harness/effect";
import { Effect, Layer, Schedule } from "effect";
import * as Door from "../server/door.ts";
import * as Iroh from "../server/iroh.ts";
import * as Relay from "./relay.ts";

/**
 * While the server runs, a registered machine sends one heartbeat to its Relay every 30 seconds;
 * Relay shows it online for 90. `machine.json` is read on every beat, so a `codework machine register`
 * or offline `codework machine unregister` made while the server runs is picked up without a restart.
 * Nothing here is fatal: local work never waits on Relay.
 */
export const layer = Layer.effectDiscard(
	Effect.gen(function* () {
		const global = yield* Global.Service;
		const iroh = yield* Iroh.Service;
		const connections = yield* Door.Connections;
		yield* Effect.gen(function* () {
			const irohRelayUrl = yield* iroh.homeRelayUrl;
			yield* Relay.heartbeat(global.home, { irohRelayUrl, onRevoked: connections.endAllActors });
		}).pipe(
			Effect.catch((error) => Effect.logDebug("Machine heartbeat failed", error)),
			Effect.repeat(Schedule.spaced("30 seconds")),
			Effect.forkScoped,
		);
	}),
);
