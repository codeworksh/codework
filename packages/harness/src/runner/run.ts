/*
 * @file Defines API for actual run implementation (contract)
 * Typically drain wraps the run to be then drained by the coordinator.
 */

import { Context, Effect, Schema } from "effect";
import type { ContextDecodeError, ContextEncodeError } from "../context/errors.ts";
import * as Location from "../location/location.ts";
import type { SandboxMountError } from "../sandbox/errors.ts";
import { SandboxFileSystem } from "../sandbox/fs/filesystem.ts";
import { SandboxInstance } from "../sandbox/instance.ts";
import { SandboxIO } from "../sandbox/io.ts";
import type * as Settings from "../settings/settings.ts";
import type * as SessionSchema from "../session/schema.ts";
import type { SessionLinkedSpaceNotFoundError, SessionNotFoundError } from "../session/session.ts";
import type * as ThreadSchema from "../thread/schema.ts";
import type { ThreadNotFoundError } from "../thread/thread.ts";
import type * as State from "../state/state.ts";
import {
	InvalidModelInputError,
	ModelCatalogError,
	ModelNotFoundError,
	ProviderAuthenticationError,
	ProviderAuthorizationError,
	ProviderConfigurationError,
	ProviderContentPolicyError,
	ProviderError,
	ProviderFailureReason,
	ProviderInvalidRequestError,
	ProviderInvalidResponseError,
	ProviderModelUnavailableError,
	ProviderQuotaError,
	ProviderRateLimitError,
	ProviderTimeoutError,
	ProviderTransportError,
	ProviderUnavailableError,
	ProviderUnknownError,
	UnsupportedCapabilityError,
	UnsupportedInputError,
	UnsupportedOptionError,
} from "@codeworksh/schema/model";

export class SandboxDirectoryNotFoundError extends Schema.TaggedError<SandboxDirectoryNotFoundError>()(
	"Runner.SandboxDirectoryNotFoundError",
	{
		threadId: Schema.String,
		sandboxInstanceId: SandboxInstance.ID,
		directory: Schema.String,
	},
) {
	override get message(): string {
		return `sandbox directory not found: ${this.directory}`;
	}
}

export {
	InvalidModelInputError,
	ModelCatalogError,
	ModelNotFoundError,
	ProviderAuthenticationError,
	ProviderAuthorizationError,
	ProviderConfigurationError,
	ProviderContentPolicyError,
	ProviderError,
	ProviderFailureReason,
	ProviderInvalidRequestError,
	ProviderInvalidResponseError,
	ProviderModelUnavailableError,
	ProviderQuotaError,
	ProviderRateLimitError,
	ProviderTimeoutError,
	ProviderTransportError,
	ProviderUnavailableError,
	ProviderUnknownError,
	UnsupportedCapabilityError,
	UnsupportedInputError,
	UnsupportedOptionError,
};

export class NoModelError extends Schema.TaggedError<NoModelError>()("Runner.NoModelError", {}) {
	override get message(): string {
		return "no model available: no model is set in settings and no provider is configured";
	}
}

export class LLMStreamError extends Schema.TaggedError<LLMStreamError>()("Runner.LLMStreamError", {
	threadId: Schema.String,
	reason: Schema.String,
}) {
	override get message(): string {
		return `invalid provider event stream: ${this.reason}`;
	}
}

export type RunError =
	| ModelCatalogError
	| ModelNotFoundError
	| NoModelError
	| UnsupportedCapabilityError
	| ProviderError
	| LLMStreamError
	| ContextDecodeError
	| ContextEncodeError
	| SessionNotFoundError
	| ThreadNotFoundError
	| SessionLinkedSpaceNotFoundError
	| Settings.SettingsError
	| State.SnapshotError
	| SandboxDirectoryNotFoundError
	| SandboxMountError
	| SandboxFileSystem.FileSystemError;

/** How a run that returned ended: `drained` with its work answered, or failed with why it is not resumed. */
export type Outcome = "drained" | { readonly reason: ThreadSchema.RunFailedReason; readonly message: string };

export interface Interface {
	/** Drains eligible durable work. Explicit runs perform one provider attempt even when no work is eligible. */
	readonly run: (input: {
		readonly threadId: ThreadSchema.ID;
		readonly force: boolean;
		/** Resuming a run a previous process left unfinished: its cut-off reply is answered first. */
		readonly recovered?: boolean;
		/** The last run was ended by a clean shutdown: the request it stopped is resent at once, as the same attempt. */
		readonly shutdown?: boolean;
		/** Reason an in-progress interruption was requested for this drain, when known. */
		readonly interruptReason?: () => SessionSchema.InterruptReason | undefined;
	}) => Effect.Effect<Outcome, RunError, SandboxIO.Provides | Location.Service>;
	/**
	 * Ends a run the server no longer resumes: settles what the dead process left of its reply and
	 * returns the failure its execution records, `crashloop` with `message`.
	 */
	readonly abandon: (input: {
		readonly threadId: ThreadSchema.ID;
		readonly message: string;
	}) => Effect.Effect<Outcome>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/runner/run/Service") {}
