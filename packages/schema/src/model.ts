import { Schema } from "effect";
import { optional } from "./common.ts";

/** How hard a model reasons, ascending: aikit's `ThinkingLevel`, which the harness holds this to. */
export const ThinkingLevel = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = typeof ThinkingLevel.Type;

/** Model capability modes supported by aikit and the harness. */
export const Capability = Schema.Literals(["chat", "decision", "image"]);
export type Capability = typeof Capability.Type;

export class ModelCatalogError extends Schema.TaggedError<ModelCatalogError>()("Runner.ModelCatalogError", {
	path: Schema.String,
	reason: Schema.Literals(["unreadable", "empty", "invalid"]),
	detail: Schema.String,
}) {
	override get message(): string {
		return this.detail;
	}
}

export class ModelNotFoundError extends Schema.TaggedError<ModelNotFoundError>()("Runner.ModelNotFoundError", {
	provider: Schema.String,
	model: Schema.String,
}) {
	override get message(): string {
		return `model "${this.model}" is not present for provider "${this.provider}" in the model catalog`;
	}
}

export class UnsupportedCapabilityError extends Schema.TaggedError<UnsupportedCapabilityError>()(
	"Model.UnsupportedCapabilityError",
	{
		provider: Schema.String,
		model: Schema.String,
		required: Capability,
		supported: Schema.Array(Capability),
	},
) {
	override get message(): string {
		const list = this.supported.length > 0 ? this.supported.join(", ") : "none";
		return `model "${this.provider}/${this.model}" does not support "${this.required}" (supported: ${list})`;
	}
}

export class UnsupportedInputError extends Schema.TaggedError<UnsupportedInputError>()("Model.UnsupportedInputError", {
	provider: Schema.String,
	model: Schema.String,
	modality: Schema.String,
	reason: Schema.String,
}) {
	override get message(): string {
		return `model "${this.provider}/${this.model}" does not accept ${this.modality} input: ${this.reason}`;
	}
}

export class UnsupportedOptionError extends Schema.TaggedError<UnsupportedOptionError>()(
	"Model.UnsupportedOptionError",
	{
		provider: Schema.String,
		model: Schema.String,
		option: Schema.String,
		reason: Schema.String,
	},
) {
	override get message(): string {
		return `model "${this.provider}/${this.model}" does not support option "${this.option}": ${this.reason}`;
	}
}

export class InvalidModelInputError extends Schema.TaggedError<InvalidModelInputError>()(
	"Model.InvalidModelInputError",
	{
		field: optional(Schema.String),
		detail: Schema.String,
	},
) {
	override get message(): string {
		return this.detail;
	}
}

const ProviderFailureFields = {
	message: Schema.String,
	isRetryable: Schema.Boolean,
	status: optional(Schema.Finite),
	code: optional(Schema.String),
	requestId: optional(Schema.String),
	retryAfter: optional(Schema.Duration),
};

export class ProviderAuthenticationError extends Schema.TaggedError<ProviderAuthenticationError>()(
	"Runner.ProviderAuthenticationError",
	{
		authentication: Schema.Literals(["missing", "invalid", "expired"]),
		...ProviderFailureFields,
	},
) {}

export class ProviderConfigurationError extends Schema.TaggedError<ProviderConfigurationError>()(
	"Runner.ProviderConfigurationError",
	ProviderFailureFields,
) {}

export class ProviderAuthorizationError extends Schema.TaggedError<ProviderAuthorizationError>()(
	"Runner.ProviderAuthorizationError",
	ProviderFailureFields,
) {}

export class ProviderModelUnavailableError extends Schema.TaggedError<ProviderModelUnavailableError>()(
	"Runner.ProviderModelUnavailableError",
	ProviderFailureFields,
) {}

export class ProviderRateLimitError extends Schema.TaggedError<ProviderRateLimitError>()(
	"Runner.ProviderRateLimitError",
	ProviderFailureFields,
) {}

export class ProviderQuotaError extends Schema.TaggedError<ProviderQuotaError>()(
	"Runner.ProviderQuotaError",
	ProviderFailureFields,
) {}

export class ProviderInvalidRequestError extends Schema.TaggedError<ProviderInvalidRequestError>()(
	"Runner.ProviderInvalidRequestError",
	ProviderFailureFields,
) {}

export class ProviderContentPolicyError extends Schema.TaggedError<ProviderContentPolicyError>()(
	"Runner.ProviderContentPolicyError",
	ProviderFailureFields,
) {}

export class ProviderTimeoutError extends Schema.TaggedError<ProviderTimeoutError>()(
	"Runner.ProviderTimeoutError",
	ProviderFailureFields,
) {}

export class ProviderTransportError extends Schema.TaggedError<ProviderTransportError>()(
	"Runner.ProviderTransportError",
	ProviderFailureFields,
) {}

export class ProviderUnavailableError extends Schema.TaggedError<ProviderUnavailableError>()(
	"Runner.ProviderUnavailableError",
	ProviderFailureFields,
) {}

export class ProviderInvalidResponseError extends Schema.TaggedError<ProviderInvalidResponseError>()(
	"Runner.ProviderInvalidResponseError",
	ProviderFailureFields,
) {}

export class ProviderUnknownError extends Schema.TaggedError<ProviderUnknownError>()(
	"Runner.ProviderUnknownError",
	ProviderFailureFields,
) {}

export const ProviderFailureReason = Schema.Union([
	ProviderAuthenticationError,
	ProviderConfigurationError,
	ProviderAuthorizationError,
	ProviderModelUnavailableError,
	ProviderRateLimitError,
	ProviderQuotaError,
	ProviderInvalidRequestError,
	ProviderContentPolicyError,
	ProviderTimeoutError,
	ProviderTransportError,
	ProviderUnavailableError,
	ProviderInvalidResponseError,
	ProviderUnknownError,
]);
export type ProviderFailureReason = Schema.Schema.Type<typeof ProviderFailureReason>;

/** Stable provider boundary for SDK and RPC consumers; inspect `reason._tag` for the category. */
export class ProviderError extends Schema.TaggedError<ProviderError>()("Runner.ProviderError", {
	provider: Schema.String,
	model: Schema.String,
	reason: ProviderFailureReason,
}) {
	override readonly cause = this.reason;

	override get message(): string {
		return `${this.provider}/${this.model}: ${this.reason.message}`;
	}

	get isRetryable(): boolean {
		return this.reason.isRetryable;
	}
}

export * as ModelSchema from "./model.ts";
