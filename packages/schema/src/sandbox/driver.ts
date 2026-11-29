import { Schema } from "effect";

/** Open driver identity. Adding a driver never extends a union in core. */
export const Name = Schema.String.check(Schema.isNonEmpty()).pipe(Schema.brand("SandboxDriver.Name"));
export type Name = typeof Name.Type;

export * as SandboxDriver from "./driver.ts";
