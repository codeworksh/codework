import { Schema } from "effect";
import { SandboxInstance } from "./instance.ts";

/**
 * Lifecycle errors are confined to the control plane. Once a mount succeeds,
 * consumers continue to see only FileSystemError and ShellError.
 */
export class SandboxNotFoundError extends Schema.TaggedError<SandboxNotFoundError>()("SandboxNotFoundError", {
	id: SandboxInstance.ID,
}) {
	override get message(): string {
		return `Sandbox ${this.id} does not exist.`;
	}
}

export class SandboxDriverNotRegisteredError extends Schema.TaggedError<SandboxDriverNotRegisteredError>()(
	"SandboxDriverNotRegisteredError",
	{
		driver: Schema.String,
		registered: Schema.optional(Schema.Array(Schema.String)),
	},
) {
	override get message(): string {
		return `No sandbox driver named "${this.driver}" is registered.`;
	}
}

export class SandboxDriverRegistrationError extends Schema.TaggedError<SandboxDriverRegistrationError>()(
	"SandboxDriverRegistrationError",
	{
		driver: Schema.String,
		reason: Schema.String,
	},
) {}

export const SandboxDriverLoadPhase = Schema.Literals([
	"resolve",
	"import",
	"module",
	"api-version",
	"options",
	"factory",
	"registration",
]);
export type SandboxDriverLoadPhase = typeof SandboxDriverLoadPhase.Type;

export class SandboxDriverLoadError extends Schema.TaggedError<SandboxDriverLoadError>()("SandboxDriverLoadError", {
	specifier: Schema.String,
	phase: SandboxDriverLoadPhase,
	driver: Schema.optional(Schema.String),
	reason: Schema.String,
}) {}

export class SandboxBusyError extends Schema.TaggedError<SandboxBusyError>()("SandboxBusyError", {
	id: SandboxInstance.ID,
	refCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/** No drain holds the sandbox and no handover is open: borrowing its I/O would have to attach, which can wake it. */
export class SandboxNotHeldError extends Schema.TaggedError<SandboxNotHeldError>()("SandboxNotHeldError", {
	id: SandboxInstance.ID,
}) {}

export class SandboxMustBeStoppedError extends Schema.TaggedError<SandboxMustBeStoppedError>()(
	"SandboxMustBeStoppedError",
	{
		id: SandboxInstance.ID,
		status: SandboxInstance.Status,
	},
) {}

export class SandboxRemovedError extends Schema.TaggedError<SandboxRemovedError>()("SandboxRemovedError", {
	id: SandboxInstance.ID,
	removedAt: Schema.optional(Schema.DateTimeUtc),
}) {
	override get message(): string {
		return `Sandbox ${this.id} was removed.`;
	}
}

export class SandboxUnavailError extends Schema.TaggedError<SandboxUnavailError>()("SandboxUnavailError", {
	id: SandboxInstance.ID,
	reason: Schema.String,
}) {
	override get message(): string {
		return `Sandbox ${this.id} is unavailable: ${this.reason}`;
	}
}

export class SandboxUnsupportedError extends Schema.TaggedError<SandboxUnsupportedError>()("SandboxUnsupportedError", {
	id: Schema.optional(SandboxInstance.ID),
	driver: Schema.String,
	operation: Schema.String,
}) {}

export class SandboxTransitionConflictError extends Schema.TaggedError<SandboxTransitionConflictError>()(
	"SandboxTransitionConflictError",
	{
		id: SandboxInstance.ID,
		expected: Schema.Array(SandboxInstance.Status),
		actual: SandboxInstance.Status,
	},
) {}

/**
 * A lifecycle failure safe to serialize, persist, or log.
 *
 * The raw SDK defect is deliberately absent from the schema. It is retained on
 * a non-enumerable symbol by `providerError` in `@codeworksh/plugin/sandbox/errors`, so Effect's
 * default formatting and JSON serialization cannot expose credentials nested in it.
 */
export class SandboxProviderError extends Schema.TaggedError<SandboxProviderError>()("SandboxProviderError", {
	driver: Schema.String,
	operation: Schema.String,
	sanitized: SandboxInstance.PersistedError,
}) {
	override get message(): string {
		return `The ${this.driver} sandbox failed to ${this.operation}: ${this.sanitized.message}`;
	}
}

export type SandboxMountError =
	| SandboxNotFoundError
	| SandboxDriverNotRegisteredError
	| SandboxUnavailError
	| SandboxRemovedError
	| SandboxProviderError;

export type SandboxCreateError =
	| SandboxDriverNotRegisteredError
	| SandboxDriverRegistrationError
	| SandboxProviderError;

export type SandboxRegisterError =
	| SandboxDriverNotRegisteredError
	| SandboxDriverRegistrationError
	| SandboxUnsupportedError
	| SandboxProviderError;

export type SandboxReadError = never;

export type SandboxRefreshError =
	| SandboxNotFoundError
	| SandboxDriverNotRegisteredError
	| SandboxUnavailError
	| SandboxUnsupportedError
	| SandboxProviderError;

export type SandboxWakeError = SandboxRefreshError | SandboxRemovedError;

export type SandboxStopError = SandboxWakeError | SandboxBusyError | SandboxTransitionConflictError;

export type SandboxDestroyError = SandboxStopError | SandboxMustBeStoppedError;

export * as SandboxError from "./errors.ts";
