import type { Decision, Image, Message, Model } from "@codeworksh/aikit";
import type {
	InvalidModelInputError,
	ModelCatalogError,
	ModelNotFoundError,
	ProviderError,
	UnsupportedCapabilityError,
	UnsupportedInputError,
	UnsupportedOptionError,
} from "@codeworksh/schema/model";
import type { Effect } from "effect";

export {
	Capability,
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

/** Identifies a model in the host catalog. Credentials stay on the host; plugins never pass keys or URLs. */
export interface ModelRef {
	readonly provider: string;
	readonly id: string;
}

export type ModelCredential = "apiKey" | "oauth" | "none";

export interface AvailableProvider {
	readonly id: string;
	readonly icon?: string;
	readonly credential: ModelCredential;
	readonly models: Readonly<Record<string, Model.Info>>;
}

export interface ModelFilter {
	readonly capability?: Model.Capability;
	readonly provider?: string;
}

export interface CallOptions {
	/** Tool call ID that triggered this model call, recorded in `multimodal_usage` for cost attribution. */
	readonly callID?: string;
	readonly timeoutMs?: number;
	readonly maxRetries?: number;
	readonly providerOptions?: Record<string, Record<string, unknown>>;
}

export interface CompleteOptions extends CallOptions {
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly reasoning?: Model.ActiveThinkingLevel;
}

export interface DecideOptions extends CallOptions {
	readonly maxOutputTokens?: number;
	readonly reasoning?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
}

export type GenerateImagesOptions = CallOptions;

export type ModelCallError =
	| ModelCatalogError
	| ModelNotFoundError
	| UnsupportedCapabilityError
	| UnsupportedInputError
	| UnsupportedOptionError
	| InvalidModelInputError
	| ProviderError;

/**
 * Host-backed model catalog and inference surface exposed to plugins.
 *
 * Plugins discover models and invoke chat (`complete`), decision (`decide`), and image
 * (`generateImages`) capabilities through this service without ever accessing raw credentials
 * or provider endpoints. Usage is recorded in the host's `multimodal_usage` table linked to
 * the owning session, thread, and optional tool `callID`.
 */
export interface Models {
	/** All models in the effective catalog (built-in + custom connectors + settings), optionally filtered. */
	readonly list: (filter?: ModelFilter) => Effect.Effect<ReadonlyArray<Model.Info>, ModelCatalogError>;
	/** Providers this host currently has credentials for, filtered by capability/provider (defaults to all capabilities when omitted). */
	readonly available: (filter?: ModelFilter) => Effect.Effect<ReadonlyArray<AvailableProvider>, ModelCatalogError>;
	/** Look up one model by provider and ID, optionally asserting a required capability. */
	readonly get: (
		provider: string,
		id: string,
		options?: { readonly capability?: Model.Capability },
	) => Effect.Effect<Model.Info, ModelCatalogError | ModelNotFoundError | UnsupportedCapabilityError>;
	/** Run a non-streaming chat completion using a chat-capable model. */
	readonly complete: (
		model: ModelRef,
		context: Message.Context,
		options?: CompleteOptions,
	) => Effect.Effect<Message.AssistantMessage, ModelCallError>;
	/** Run a structured decision/evaluation call using a decision-capable model. */
	readonly decide: (
		model: ModelRef,
		request: Decision.Request,
		options?: DecideOptions,
	) => Effect.Effect<Decision.SuccessResult, ModelCallError>;
	/** Generate images in memory using an image-capable model. Never writes files to the workspace implicitly. */
	readonly generateImages: (
		model: ModelRef,
		request: Image.Request,
		options?: GenerateImagesOptions,
	) => Effect.Effect<Image.SuccessResult, ModelCallError>;
}
