import type { Machine } from "@codeworksh/schema/machine";
import type { Relay } from "@codeworksh/schema/relay";
import { useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { machinesAtom, machinesKey, relayFailure } from "./relay";

type Machines = Atom.Type<ReturnType<typeof machinesAtom>>;

const noMachines = Atom.make<Machines>(AsyncResult.initial());

/**
 * Whether a machine is listed for the workspace (owned in personal `local`, or linked in a shared workspace).
 * Relay alone decides; while it can't be reached, its last answer stands, marked stale.
 */
export type Membership =
	| { readonly state: "loading" }
	| { readonly state: "unknown"; readonly reason: string }
	| { readonly state: "unlinked"; readonly stale: boolean }
	| {
			readonly state: "linked";
			readonly keyId: string;
			readonly held: boolean;
			readonly leaving: boolean;
			readonly stale: boolean;
	  };

function membershipOf(machines: Machines, machineId: string | null, relay: Machine.RelayStatus | null): Membership {
	if (AsyncResult.isInitial(machines)) return { state: "loading" };
	const last = AsyncResult.isFailure(machines) ? Option.getOrUndefined(machines.previousSuccess) : undefined;
	if (AsyncResult.isFailure(machines) && last === undefined)
		return { state: "unknown", reason: relayFailure(machines.cause) };
	const list = AsyncResult.isSuccess(machines) ? machines.value : (last?.value ?? []);
	const stale = !AsyncResult.isSuccess(machines);
	const listed = list.find((machine) => machine.id === machineId);
	if (listed === undefined) return { state: "unlinked", stale };
	const held = relay !== null;
	return { state: "linked", keyId: listed.keyId, held, leaving: relay?.leaving === true, stale };
}

/** A machine's membership in the workspace the app works in; none without a workspace. */
export function useMembership(
	machineId: string | null,
	relay: Machine.RelayStatus | null,
	workspace: Relay.Workspace | undefined,
): Membership | undefined {
	const machines = useAtomValue(workspace === undefined ? noMachines : machinesAtom(machinesKey(workspace)));
	return workspace === undefined ? undefined : membershipOf(machines, machineId, relay);
}
