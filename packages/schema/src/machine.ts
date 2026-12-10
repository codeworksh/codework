import { Schema } from "effect";
import { Connected } from "./records.ts";

// A CodeWork server as a machine: what its clients (the desktop app) see over the CodeWork RPC.

export const RelayStatus = Schema.Struct({
	url: Schema.String,
	leaving: Schema.optionalKey(Schema.Boolean),
});
export type RelayStatus = typeof RelayStatus.Type;

/** This machine and its Relay registration, from its `machine.json`. */
export const Status = Schema.Struct({
	/** None before the machine's first run gives it an identity. */
	id: Schema.NullOr(Schema.String),
	/** The OS's name for the host, read fresh. */
	localHostName: Schema.String,
	/** The user's own name for it, shown in place of `localHostName` when set. */
	givenName: Schema.NullOr(Schema.String),
	/** The Relay this machine is registered with, or null when unregistered. */
	relay: Schema.NullOr(RelayStatus),
});
export type Status = typeof Status.Type;

/** A disconnect: this machine afterwards, and whether the relay confirmed; if not, it stays leaving. */
export const Disconnected = Schema.Struct({ status: Status, revoked: Schema.Boolean });
export type Disconnected = typeof Disconnected.Type;

/** A connect's progress: the code to approve, then the registration once approved. */
export const ConnectEvent = Schema.Union([
	Schema.TaggedStruct("Code", { userCode: Schema.String }),
	Schema.TaggedStruct("Connected", { connected: Connected }),
]);
export type ConnectEvent = typeof ConnectEvent.Type;

export class ConnectError extends Schema.TaggedError<ConnectError>()("Machine.ConnectError", {
	message: Schema.String,
}) {}

export * as Machine from "./machine.ts";
