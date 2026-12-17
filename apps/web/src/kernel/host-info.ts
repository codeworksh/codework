import { Atom } from "effect/reactivity";

import { Server } from "./rpc";

// Keyed by machine, `""` being the default one: each machine has its own home, folders and gh.
const on = (machineId: string | undefined) => (machineId === undefined ? {} : { machineId });
export const infoAtom = Atom.family((machineId: string) => Server.query("host.info", on(machineId || undefined)));
