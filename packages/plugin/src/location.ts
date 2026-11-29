import type { Info } from "@codeworksh/schema/location";
import { Context } from "effect";

/**
 * The live location service. Its shape, `Info`, and its errors live in `@codeworksh/schema/location`;
 * building one needs Project, Space, Repo and Git, which belong to the harness. A plugin receives a
 * resolved `Info` on its context and asks for {@link Service} when it needs the live one.
 */
export { Info } from "@codeworksh/schema/location";

export interface Interface extends Info {}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/plugin/location/Service") {}
