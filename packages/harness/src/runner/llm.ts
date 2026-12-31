/*
 * @file Effect boundary for one aikit LLM request.
 *
 * aikit owns provider normalization and emits an AsyncIterable of canonical LLM
 * events. This module owns the lifecycle that aikit cannot see: Effect fiber
 * interruption aborts the transport, while a scoped consumer stays alive long
 * enough to publish aikit's terminal error event durably.
 */

import {
	complete as aikitComplete,
	decide as aikitDecide,
	generateImages as aikitGenerateImages,
	GITHUB_COPILOT_DEFAULT_BASE_URL,
	isAllowedCredentialTarget,
	llm,
	Model,
	parseHttpOrigin,
	stream as aikitStream,
	type CallError,
	type Decision,
	type Event as AikitEvent,
	type Image,
	type Message,
} from "@codeworksh/aikit";
import * as AikitFailure from "@codeworksh/aikit/failure";
import type { BrokerInterface } from "@codeworksh/plugin/connector";
import type { CompleteOptions, DecideOptions, GenerateImagesOptions, ModelCallError } from "@codeworksh/plugin/plugin";
import type { SessionID, ThreadID } from "@codeworksh/schema/ids";
import { Duration, Effect, Exit, Fiber, Redacted, Scope, Stream } from "effect";
import * as ModelCatalog from "../model/catalog.ts";
import type * as ThreadSchema from "../thread/schema.ts";
import { merge } from "../settings/merge.ts";
import { resolveOverrides, resolveRequest } from "../settings/resolve.ts";
import { type Block, type DeclaredModel, keyName } from "../settings/schema.ts";
import type * as State from "../state/state.ts";
import type * as MultimodalUsage from "../usage/multimodal.ts";
import * as Attribution from "./attribution.ts";
import * as LLMEventPublisher from "./event.ts";
import * as Runner from "./run.ts";

export interface Input {
	/** Also the provider session and prompt-cache key: fresh per thread, never inherited. */
	readonly threadId: ThreadSchema.ID;
	readonly context: Message.Context;
	readonly provider: string;
	readonly model: string;
	readonly resolvedModel: Model.Info;
	readonly thinkingLevel?: Model.ThinkingLevel;
	readonly options?: State.RequestOptions;
	readonly settings?: Block;
}

export interface RequestInput extends Input {
	readonly publisher: LLMEventPublisher.Publisher;
}

export type Open = (
	input: Input,
	signal: AbortSignal,
) => Effect.Effect<
	AsyncIterable<AikitEvent.LLMMessageEvent>,
	Runner.ModelCatalogError | Runner.ModelNotFoundError | Runner.ProviderError
>;

export interface OpenOptions {
	/**
	 * `auth.json` holding OAuth credentials for providers that have no API key
	 * environment variable. Omitted, aikit resolves its own default location.
	 */
	readonly authFile?: string;
	/** Optional host connector broker; when present, resolves workspace/actor provider credentials first. */
	readonly broker?: BrokerInterface;
}

export type Request = (
	input: RequestInput,
) => Effect.Effect<
	LLMEventPublisher.Terminal,
	Runner.ModelCatalogError | Runner.ModelNotFoundError | Runner.ProviderError | Runner.LLMStreamError
>;

export const runtimeOptions = (input: Input, model: Model.Info, signal: AbortSignal) => {
	const { activeTools, ...options } = merge(resolveRequest(input.settings ?? {}, model), input.options);
	return {
		...options,
		...(activeTools === undefined ? {} : { activeTools: [...activeTools] }),
		...(input.thinkingLevel === undefined || input.thinkingLevel === "off" ? {} : { reasoning: input.thinkingLevel }),
		sessionId: input.threadId,
		signal,
	};
};

const reasonFields = (failure: AikitFailure.Failure) => ({
	message: failure.message,
	isRetryable: failure.retryable,
	...(failure.status === undefined ? {} : { status: failure.status }),
	...(failure.code === undefined ? {} : { code: failure.code }),
	...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
	...(failure.retryAfterMs === undefined ? {} : { retryAfter: Duration.millis(failure.retryAfterMs) }),
});

/** Lift Aikit's JSON-safe failure data into the Effect-native Runner error channel. */
export const providerError = (
	input: Pick<Input, "provider" | "model">,
	failure: AikitFailure.Failure,
): Runner.ProviderError => {
	const fields = reasonFields(failure);
	const reason: Runner.ProviderFailureReason = (() => {
		switch (failure._tag) {
			case "Authentication":
				return new Runner.ProviderAuthenticationError({ authentication: failure.reason, ...fields });
			case "Configuration":
				return new Runner.ProviderConfigurationError(fields);
			case "Authorization":
				return new Runner.ProviderAuthorizationError(fields);
			case "ModelUnavailable":
				return new Runner.ProviderModelUnavailableError(fields);
			case "RateLimit":
				return new Runner.ProviderRateLimitError(fields);
			case "Quota":
				return new Runner.ProviderQuotaError(fields);
			case "InvalidRequest":
				return new Runner.ProviderInvalidRequestError(fields);
			case "ContentPolicy":
				return new Runner.ProviderContentPolicyError(fields);
			case "Timeout":
				return new Runner.ProviderTimeoutError(fields);
			case "Transport":
				return new Runner.ProviderTransportError(fields);
			case "Unavailable":
				return new Runner.ProviderUnavailableError(fields);
			case "InvalidResponse":
				return new Runner.ProviderInvalidResponseError(fields);
			case "Unknown":
				return new Runner.ProviderUnknownError(fields);
		}
	})();
	return new Runner.ProviderError({ provider: input.provider, model: input.model, reason });
};

const providerErrorFromUnknown = (input: Pick<Input, "provider" | "model">, cause: unknown) =>
	providerError(input, AikitFailure.normalize(cause));

/** Read structured terminal data while remaining compatible with older Aikit messages. */
export const messageFailure = (message: Message.AssistantMessage): AikitFailure.Failure => {
	const candidate = (message as Message.AssistantMessage & { readonly failure?: unknown }).failure;
	return AikitFailure.isFailure(candidate)
		? candidate
		: AikitFailure.fromMessage(message.errorMessage ?? "The provider turn failed.");
};

export type ResolutionInput = Pick<Input, "provider" | "model" | "settings"> & {
	/** Required capability; defaults to `"chat"` so non-chat models fail fast for chat turns. */
	readonly capability?: Model.Capability;
	/** Catalog entries from the session's settings, which take precedence over the generated catalog. */
	readonly models?: ReadonlyArray<DeclaredModel>;
	/** Optional host connector broker for resolving custom provider models. */
	readonly broker?: BrokerInterface | undefined;
};
export type Resolve = (
	input: ResolutionInput,
) => Effect.Effect<
	Model.Info,
	Runner.ModelCatalogError | Runner.ModelNotFoundError | Runner.UnsupportedCapabilityError | Runner.ProviderError
>;

/** Resolve once before turn setup; execution reuses this exact instance. */
export const resolve: Resolve = Effect.fn("LLM.resolve")(function* (input) {
	const overrides = resolveOverrides(input.settings ?? {});
	const declared = ModelCatalog.entry(input.models ?? [], input.provider, input.model);
	const custom =
		declared === undefined ? yield* ModelCatalog.customEntry(input.broker, input.provider, input.model) : undefined;
	const candidate = declared ?? custom;
	const model =
		candidate !== undefined
			? { ...candidate, ...overrides }
			: yield* Effect.tryPromise({
					try: () => llm(input.provider, input.model, overrides),
					catch: (cause) => ModelCatalog.loadError(cause) ?? providerErrorFromUnknown(input, cause),
				});
	if (model === undefined) {
		return yield* new Runner.ModelNotFoundError({ provider: input.provider, model: input.model });
	}
	const required = input.capability ?? Model.CapabilityEnum.chat;
	if (!Model.hasCapability(model, required)) {
		return yield* new Runner.UnsupportedCapabilityError({
			provider: input.provider,
			model: input.model,
			required,
			supported: Model.supportedCapabilities(model),
		});
	}
	// `model.options.apiKey` picks the variable aikit reads the key from, by name only.
	const apiKey = input.settings?.apiKey;
	return apiKey === undefined ? model : { ...model, provider: { ...model.provider, key: keyName(apiKey) } };
});

const nonEmptyString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

interface AuthResolutionInput {
	readonly provider: string;
	readonly model: string;
	readonly resolvedModel: Model.Info;
	readonly capability: Model.Capability;
	readonly apiKey?: string;
	readonly baseURL?: string;
	readonly factoryOptions?: Record<string, unknown>;
	readonly settingsApiKey?: string;
	readonly signal?: AbortSignal;
}

/** Shared credential + origin-guard resolution used by streaming turns and non-chat/plugin calls. */
const resolveRequestAuth = (options: OpenOptions) =>
	Effect.fn("LLM.resolveRequestAuth")(function* (input: AuthResolutionInput) {
		const isAnthropicSdk =
			input.resolvedModel.npm !== undefined
				? input.resolvedModel.npm === "@ai-sdk/anthropic"
				: input.resolvedModel.protocol === "anthropic";
		const hasExplicitApiKey =
			nonEmptyString(input.apiKey) !== undefined ||
			nonEmptyString(input.factoryOptions?.apiKey) !== undefined ||
			typeof input.factoryOptions?.apiKey === "function" ||
			(isAnthropicSdk &&
				(nonEmptyString(input.factoryOptions?.authToken) !== undefined ||
					typeof input.factoryOptions?.authToken === "function"));
		if (hasExplicitApiKey) return {} as { readonly apiKey?: string; readonly baseURL?: string };

		const overrideBaseURL = nonEmptyString(input.baseURL) ?? nonEmptyString(input.factoryOptions?.baseURL);
		const overrideDecisionsBaseURL =
			input.capability === Model.CapabilityEnum.decision
				? nonEmptyString(input.factoryOptions?.decisionsBaseURL)
				: undefined;
		const modelDecisionsBaseURL =
			input.capability === Model.CapabilityEnum.decision
				? nonEmptyString(input.resolvedModel.options?.decisionsBaseURL)
				: undefined;
		const capApi = Model.capabilityApi(input.resolvedModel, input.capability);
		const modelBaseURL =
			nonEmptyString(capApi?.url) ??
			nonEmptyString(input.resolvedModel.api?.url) ??
			nonEmptyString(input.resolvedModel.baseUrl) ??
			nonEmptyString(input.resolvedModel.options?.baseURL);
		const settingsApiKeyEnv = input.settingsApiKey === undefined ? undefined : keyName(input.settingsApiKey);

		const isAllowedTarget = (
			effectiveBaseURL: string | undefined,
			credentialBaseURL: string | undefined,
		): string | undefined => {
			if (
				!isAllowedCredentialTarget({
					model: input.resolvedModel,
					effectiveBaseURL,
					overrideBaseURL,
					modelBaseURL,
					credentialBaseURL,
				})
			) {
				return effectiveBaseURL ?? "";
			}
			const decisionsTarget = overrideDecisionsBaseURL ?? modelDecisionsBaseURL;
			if (
				decisionsTarget !== undefined &&
				!isAllowedCredentialTarget({
					model: input.resolvedModel,
					effectiveBaseURL: decisionsTarget,
					overrideBaseURL: overrideDecisionsBaseURL,
					modelBaseURL,
					credentialBaseURL,
				})
			) {
				return decisionsTarget;
			}
			return undefined;
		};

		const mismatchError = (target: string) =>
			new Runner.ProviderError({
				provider: input.provider,
				model: input.model,
				reason: new Runner.ProviderAuthenticationError({
					authentication: "missing",
					message: `Refusing to send stored ${input.resolvedModel.provider.id} credentials to custom baseURL "${target}". Pass an explicit apiKey or configure a custom provider connection for this host.`,
					isRetryable: false,
				}),
			});

		const resolveSettingsApiKey = (
			envName: string,
		): Effect.Effect<{ readonly apiKey: string; readonly baseURL?: string }, Runner.ProviderError> => {
			const value = nonEmptyString(process.env[envName]);
			if (value !== undefined) return Effect.succeed({ apiKey: value });
			return Effect.fail(
				new Runner.ProviderError({
					provider: input.provider,
					model: input.model,
					reason: new Runner.ProviderAuthenticationError({
						authentication: "missing",
						message: `Environment variable "${envName}" configured in settings apiKey is not set.`,
						isRetryable: false,
					}),
				}),
			);
		};

		// Guard fixed-origin OAuth providers before resolving so a mismatched
		// baseURL never triggers an unnecessary OAuth token refresh.
		if (input.resolvedModel.protocol === "openai-codex") {
			const target = overrideBaseURL ?? modelBaseURL;
			if (
				target !== undefined &&
				!isAllowedCredentialTarget({
					model: input.resolvedModel,
					effectiveBaseURL: target,
					overrideBaseURL,
					modelBaseURL,
					credentialBaseURL: undefined,
				})
			) {
				if (settingsApiKeyEnv !== undefined) {
					return yield* resolveSettingsApiKey(settingsApiKeyEnv);
				}
				return yield* mismatchError(target);
			}
		}

		if (options.broker !== undefined) {
			const fromBroker = yield* options.broker.resolveProvider(input.resolvedModel.provider.id).pipe(
				Effect.mapError(
					(error) =>
						new Runner.ProviderError({
							provider: input.provider,
							model: input.model,
							reason: new Runner.ProviderAuthenticationError({
								authentication:
									error._tag === "Connector.AuthRequiredError" && error.reason === "expired"
										? "expired"
										: "missing",
								message: error.message,
								isRetryable: false,
							}),
						}),
				),
			);
			const isAmbientEnvProjection = fromBroker?.connectionId.startsWith("env:") ?? false;
			if (fromBroker !== undefined && !(settingsApiKeyEnv !== undefined && isAmbientEnvProjection)) {
				const useBrokerBaseUrl =
					fromBroker.baseUrl !== undefined &&
					(input.resolvedModel.api?.url === undefined ||
						(input.resolvedModel.protocol === "github-copilot" &&
							parseHttpOrigin(input.resolvedModel.api.url) ===
								parseHttpOrigin(GITHUB_COPILOT_DEFAULT_BASE_URL)));
				const resolvedBaseURL = useBrokerBaseUrl ? fromBroker.baseUrl : undefined;
				const effectiveBaseURL = overrideBaseURL ?? resolvedBaseURL ?? modelBaseURL;
				const disallowedTarget = isAllowedTarget(effectiveBaseURL, fromBroker.baseUrl);
				if (disallowedTarget !== undefined) {
					if (settingsApiKeyEnv !== undefined) {
						return yield* resolveSettingsApiKey(settingsApiKeyEnv);
					}
					return yield* mismatchError(disallowedTarget);
				}
				return {
					apiKey: Redacted.value(fromBroker.token),
					...(resolvedBaseURL === undefined ? {} : { baseURL: resolvedBaseURL }),
				};
			}
		}

		const oauth = yield* Effect.tryPromise({
			try: (effectSignal) =>
				ModelCatalog.oauthCredentials(input.resolvedModel.protocol, options.authFile, {
					signal: input.signal === undefined ? effectSignal : AbortSignal.any([input.signal, effectSignal]),
				}),
			catch: (cause) => providerErrorFromUnknown(input, cause),
		});
		if (oauth.apiKey !== undefined) {
			const effectiveBaseURL = overrideBaseURL ?? oauth.baseURL ?? modelBaseURL;
			const disallowedTarget = isAllowedTarget(effectiveBaseURL, oauth.baseURL);
			if (disallowedTarget !== undefined) {
				if (settingsApiKeyEnv !== undefined) {
					return yield* resolveSettingsApiKey(settingsApiKeyEnv);
				}
				return yield* mismatchError(disallowedTarget);
			}
			return oauth;
		}

		if (settingsApiKeyEnv !== undefined) {
			return yield* resolveSettingsApiKey(settingsApiKeyEnv);
		}
		return {};
	});

/** Start a provider stream using the model pinned by State. */
export const openWith = (options: OpenOptions = {}): Open => {
	const resolveAuth = resolveRequestAuth(options);
	return Effect.fn("LLM.open")(function* (input, signal) {
		const configured = runtimeOptions(input, input.resolvedModel, signal);
		const overrideBaseURL = nonEmptyString(configured.baseURL) ?? nonEmptyString(configured.factoryOptions?.baseURL);
		const resolved = yield* resolveAuth({
			provider: input.provider,
			model: input.model,
			resolvedModel: input.resolvedModel,
			capability: Model.CapabilityEnum.chat,
			...(configured.apiKey !== undefined ? { apiKey: configured.apiKey } : {}),
			...(configured.baseURL !== undefined ? { baseURL: configured.baseURL } : {}),
			...(configured.factoryOptions !== undefined ? { factoryOptions: configured.factoryOptions } : {}),
			...(input.settings?.apiKey !== undefined ? { settingsApiKey: input.settings.apiKey } : {}),
			signal,
		});
		const effectiveBaseURL = overrideBaseURL ?? resolved.baseURL;
		const model = Attribution.withAttribution(input.resolvedModel, effectiveBaseURL);
		const request = {
			...configured,
			...resolved,
			...(overrideBaseURL === undefined ? {} : { baseURL: overrideBaseURL }),
		};

		return yield* Effect.try({
			try: () => aikitStream(model, input.context, request),
			catch: (cause) => providerErrorFromUnknown(input, cause),
		});
	});
};

export const open: Open = openWith();

const hasBilledUsage = (usage: Message.Usage | undefined): usage is Message.Usage =>
	usage !== undefined && (usage.totalTokens > 0 || usage.cost.total > 0);

const liftCallError = (
	input: Pick<Input, "provider" | "model">,
	error: CallError.CallError,
): Effect.Effect<never, ModelCallError> => {
	switch (error._tag) {
		case "Aborted":
			return Effect.interrupt;
		case "UnsupportedCapability":
			return Effect.fail(
				new Runner.UnsupportedCapabilityError({
					provider: error.provider,
					model: error.model,
					required: error.required,
					supported: error.supported,
				}),
			);
		case "UnsupportedInput":
			return Effect.fail(
				new Runner.UnsupportedInputError({
					provider: error.provider,
					model: error.model,
					modality: error.modality,
					reason: error.reason,
				}),
			);
		case "UnsupportedOption":
			return Effect.fail(
				new Runner.UnsupportedOptionError({
					provider: error.provider,
					model: error.model,
					option: error.option,
					reason: error.reason,
				}),
			);
		case "InvalidInput":
			return Effect.fail(
				new Runner.InvalidModelInputError({
					...(error.field !== undefined ? { field: error.field } : {}),
					detail: error.message,
				}),
			);
		case "UnsupportedMethod":
			return Effect.fail(
				new Runner.ProviderError({
					provider: error.provider,
					model: error.model,
					reason: new Runner.ProviderConfigurationError({
						message: error.message,
						isRetryable: false,
					}),
				}),
			);
		default:
			return Effect.fail(providerError(input, error));
	}
};

export interface MultimodalContext {
	readonly sessionId: SessionID;
	readonly threadId: ThreadID;
	readonly callId?: string;
	readonly multimodalUsage?: MultimodalUsage.Interface;
}

const recordUsageIfPresent = (
	ctx: MultimodalContext,
	capability: Model.Capability,
	model: Model.Info,
	usage: Message.Usage | undefined,
	durationMs: number,
	responseId?: string,
	onlyIfBilled = false,
): Effect.Effect<void> => {
	if (ctx.multimodalUsage === undefined || usage === undefined) return Effect.void;
	if (onlyIfBilled && !hasBilledUsage(usage)) return Effect.void;
	return Effect.uninterruptible(
		ctx.multimodalUsage
			.record({
				sessionId: ctx.sessionId,
				threadId: ctx.threadId,
				...(ctx.callId !== undefined ? { callId: ctx.callId } : {}),
				capability,
				provider: model.provider.id,
				model: model.id,
				usage,
				durationMs,
				...(responseId !== undefined ? { responseId } : {}),
			})
			.pipe(Effect.asVoid),
	);
};

export const completeWith = (options: OpenOptions = {}) => {
	const resolveAuth = resolveRequestAuth(options);
	return Effect.fn("LLM.complete")(function* (
		model: Model.Info,
		context: Message.Context,
		callOptions: CompleteOptions | undefined,
		tracking: MultimodalContext,
	): Effect.fn.Return<Message.AssistantMessage, ModelCallError> {
		if (!Model.hasCapability(model, Model.CapabilityEnum.chat)) {
			return yield* new Runner.UnsupportedCapabilityError({
				provider: model.provider.id,
				model: model.id,
				required: Model.CapabilityEnum.chat,
				supported: Model.supportedCapabilities(model),
			});
		}
		const resolved = yield* resolveAuth({
			provider: model.provider.id,
			model: model.id,
			resolvedModel: model,
			capability: Model.CapabilityEnum.chat,
		});
		const attributed = Attribution.withAttribution(model, resolved.baseURL);
		const message = yield* Effect.tryPromise({
			try: (signal) =>
				aikitComplete(attributed, context, {
					...resolved,
					...(callOptions?.maxTokens !== undefined ? { maxTokens: callOptions.maxTokens } : {}),
					...(callOptions?.temperature !== undefined ? { temperature: callOptions.temperature } : {}),
					...(callOptions?.reasoning !== undefined ? { reasoning: callOptions.reasoning } : {}),
					...(callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : {}),
					maxRetries: callOptions?.maxRetries ?? 0,
					...(callOptions?.providerOptions !== undefined ? { providerOptions: callOptions.providerOptions } : {}),
					sessionId: tracking.threadId,
					signal,
				}),
			catch: (cause) => providerErrorFromUnknown({ provider: model.provider.id, model: model.id }, cause),
		});
		const durationMs = Math.max(0, message.time.completed - message.time.created);
		if (message.stopReason === "aborted") {
			yield* recordUsageIfPresent(
				tracking,
				Model.CapabilityEnum.chat,
				model,
				message.usage,
				durationMs,
				message.responseId,
				true,
			);
			return yield* Effect.interrupt;
		}
		if (message.stopReason === "error") {
			yield* recordUsageIfPresent(
				tracking,
				Model.CapabilityEnum.chat,
				model,
				message.usage,
				durationMs,
				message.responseId,
				true,
			);
			return yield* providerError({ provider: model.provider.id, model: model.id }, messageFailure(message));
		}
		yield* recordUsageIfPresent(
			tracking,
			Model.CapabilityEnum.chat,
			model,
			message.usage,
			durationMs,
			message.responseId,
		);
		return message;
	});
};

export const decideWith = (options: OpenOptions = {}) => {
	const resolveAuth = resolveRequestAuth(options);
	return Effect.fn("LLM.decide")(function* (
		model: Model.Info,
		request: Decision.Request,
		callOptions: DecideOptions | undefined,
		tracking: MultimodalContext,
	): Effect.fn.Return<Decision.SuccessResult, ModelCallError> {
		if (!Model.hasCapability(model, Model.CapabilityEnum.decision)) {
			return yield* new Runner.UnsupportedCapabilityError({
				provider: model.provider.id,
				model: model.id,
				required: Model.CapabilityEnum.decision,
				supported: Model.supportedCapabilities(model),
			});
		}
		const resolved = yield* resolveAuth({
			provider: model.provider.id,
			model: model.id,
			resolvedModel: model,
			capability: Model.CapabilityEnum.decision,
		});
		const attributed = Attribution.withAttribution(model, resolved.baseURL);
		const result = yield* Effect.tryPromise({
			try: (signal) =>
				aikitDecide(attributed, request, {
					...resolved,
					...(callOptions?.maxOutputTokens !== undefined ? { maxOutputTokens: callOptions.maxOutputTokens } : {}),
					...(callOptions?.reasoning !== undefined ? { reasoning: callOptions.reasoning } : {}),
					...(callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : {}),
					maxRetries: callOptions?.maxRetries ?? 0,
					...(callOptions?.providerOptions !== undefined ? { providerOptions: callOptions.providerOptions } : {}),
					signal,
				}),
			catch: (cause) => providerErrorFromUnknown({ provider: model.provider.id, model: model.id }, cause),
		});
		const durationMs = Math.max(0, result.time.completed - result.time.created);
		if (!result.ok) {
			yield* recordUsageIfPresent(
				tracking,
				Model.CapabilityEnum.decision,
				model,
				result.usage,
				durationMs,
				undefined,
				true,
			);
			return yield* liftCallError({ provider: model.provider.id, model: model.id }, result.error);
		}
		yield* recordUsageIfPresent(
			tracking,
			Model.CapabilityEnum.decision,
			model,
			result.usage,
			durationMs,
			result.responseId,
		);
		return result;
	});
};

export const generateImagesWith = (options: OpenOptions = {}) => {
	const resolveAuth = resolveRequestAuth(options);
	return Effect.fn("LLM.generateImages")(function* (
		model: Model.Info,
		request: Image.Request,
		callOptions: GenerateImagesOptions | undefined,
		tracking: MultimodalContext,
	): Effect.fn.Return<Image.SuccessResult, ModelCallError> {
		if (!Model.hasCapability(model, Model.CapabilityEnum.image)) {
			return yield* new Runner.UnsupportedCapabilityError({
				provider: model.provider.id,
				model: model.id,
				required: Model.CapabilityEnum.image,
				supported: Model.supportedCapabilities(model),
			});
		}
		const resolved = yield* resolveAuth({
			provider: model.provider.id,
			model: model.id,
			resolvedModel: model,
			capability: Model.CapabilityEnum.image,
		});
		const attributed = Attribution.withAttribution(model, resolved.baseURL);
		const result = yield* Effect.tryPromise({
			try: (signal) =>
				aikitGenerateImages(attributed, request, {
					...resolved,
					...(callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : {}),
					maxRetries: callOptions?.maxRetries ?? 0,
					...(callOptions?.providerOptions !== undefined ? { providerOptions: callOptions.providerOptions } : {}),
					signal,
				}),
			catch: (cause) => providerErrorFromUnknown({ provider: model.provider.id, model: model.id }, cause),
		});
		const durationMs = Math.max(0, result.time.completed - result.time.created);
		if (!result.ok) {
			yield* recordUsageIfPresent(
				tracking,
				Model.CapabilityEnum.image,
				model,
				result.usage,
				durationMs,
				undefined,
				true,
			);
			return yield* liftCallError({ provider: model.provider.id, model: model.id }, result.error);
		}
		yield* recordUsageIfPresent(
			tracking,
			Model.CapabilityEnum.image,
			model,
			result.usage,
			durationMs,
			result.responseId,
		);
		return result;
	});
};

/**
 * Build a provider request from an opener. Tests use this with deterministic
 * aikit event streams; production uses `open` above.
 */
export const make = (openStream: Open): Request =>
	Effect.fn("LLM.run")(function* (input: RequestInput) {
		/*
		 * Give the transport signal its own closeable scope. Closing it aborts the
		 * signal immediately without closing this request's outer scope, which must
		 * remain alive while the consumer drains and commits aikit's terminal event.
		 */
		const signalScope = yield* Scope.make();
		yield* Effect.addFinalizer((exit) => Scope.close(signalScope, exit));
		const signal = yield* Effect.abortSignal.pipe(Scope.provide(signalScope));
		const abort = Scope.close(signalScope, Exit.void);

		return yield* Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const iterable = yield* restore(openStream(input, signal)).pipe(Effect.onInterrupt(() => abort));
				const consume = Stream.fromAsyncIterable(iterable, (cause) => providerErrorFromUnknown(input, cause)).pipe(
					Stream.runForEach((event) => input.publisher.publish(event)),
					Effect.andThen(input.publisher.terminal),
					Effect.interruptible,
				);

				/*
				 * The consumer is deliberately a separate scoped fiber. Interrupting the
				 * owning turn only interrupts its wait, not this consumer. The interrupt
				 * handler aborts aikit's transport; aikit then emits its terminal `error`,
				 * which the same consumer publishes before the parent rethrows the original
				 * interruption. No second iterator can steal or lose that terminal event.
				 */
				const consumer = yield* consume.pipe(Effect.forkScoped({ startImmediately: true }));
				const awaited = yield* restore(Fiber.await(consumer)).pipe(
					Effect.onInterrupt(() => abort),
					Effect.exit,
				);

				if (Exit.isFailure(awaited)) {
					const consumed = yield* Fiber.await(consumer);
					if (Exit.isFailure(consumed)) return yield* Effect.failCause(consumed.cause);
					return yield* Effect.failCause(awaited.cause);
				}

				const completed = awaited.value;
				if (Exit.isFailure(completed)) return yield* Effect.failCause(completed.cause);
				return completed.value;
			}),
		);
	}, Effect.scoped);

export const run = make(open);
