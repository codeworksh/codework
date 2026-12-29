/*
 * @file Effect boundary for one aikit LLM request.
 *
 * aikit owns provider normalization and emits an AsyncIterable of canonical LLM
 * events. This module owns the lifecycle that aikit cannot see: Effect fiber
 * interruption aborts the transport, while a scoped consumer stays alive long
 * enough to publish aikit's terminal error event durably.
 */

import { stream as aikitStream, llm, type Event as AikitEvent, type Message, type Model } from "@codeworksh/aikit";
import * as AikitFailure from "@codeworksh/aikit/failure";
import type { BrokerInterface } from "@codeworksh/plugin/connector";
import { Duration, Effect, Exit, Fiber, Redacted, Scope, Stream } from "effect";
import * as ModelCatalog from "../model/catalog.ts";
import type * as ThreadSchema from "../thread/schema.ts";
import { merge } from "../settings/merge.ts";
import { resolveOverrides, resolveRequest } from "../settings/resolve.ts";
import { type Block, type DeclaredModel, keyName } from "../settings/schema.ts";
import type * as State from "../state/state.ts";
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
	/** Catalog entries from the session's settings, which take precedence over the generated catalog. */
	readonly models?: ReadonlyArray<DeclaredModel>;
	/** Optional host connector broker for resolving custom provider models. */
	readonly broker?: BrokerInterface | undefined;
};
export type Resolve = (
	input: ResolutionInput,
) => Effect.Effect<Model.Info, Runner.ModelCatalogError | Runner.ModelNotFoundError | Runner.ProviderError>;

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
	// `model.options.apiKey` picks the variable aikit reads the key from, by name only.
	const apiKey = input.settings?.apiKey;
	return apiKey === undefined ? model : { ...model, provider: { ...model.provider, key: keyName(apiKey) } };
});

const GITHUB_COPILOT_DEFAULT_BASE_URL = "https://api.githubcopilot.com";

const PROTOCOL_DEFAULT_BASE_URLS: Partial<Record<Model.KnownProviderEnum, string>> = {
	anthropic: "https://api.anthropic.com/v1",
	openai: "https://api.openai.com/v1",
	google: "https://generativelanguage.googleapis.com/v1beta",
	openrouter: "https://openrouter.ai/api/v1",
	xai: "https://api.x.ai/v1",
	"openai-codex": "https://chatgpt.com/backend-api",
	"github-copilot": GITHUB_COPILOT_DEFAULT_BASE_URL,
};

const nonEmptyString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const parseHttpOrigin = (url: string | undefined): string | undefined => {
	const trimmed = url?.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.origin.toLowerCase();
	} catch {
		return undefined;
	}
};

const isGitHubCopilotHost = (url: string | undefined): boolean => {
	const trimmed = url?.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "https:" || parsed.port !== "") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "api.githubcopilot.com" || host.endsWith(".githubcopilot.com");
	} catch {
		return false;
	}
};

const isGoogleApisHost = (url: string | undefined): boolean => {
	const trimmed = url?.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "https:" || parsed.port !== "") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "googleapis.com" || host.endsWith(".googleapis.com");
	} catch {
		return false;
	}
};

const isAllowedCredentialTarget = (input: {
	readonly model: Model.Info;
	readonly effectiveBaseURL: string | undefined;
	readonly overrideBaseURL: string | undefined;
	readonly modelBaseURL: string | undefined;
	readonly credentialBaseURL: string | undefined;
}): boolean => {
	const { model, effectiveBaseURL, overrideBaseURL, modelBaseURL, credentialBaseURL } = input;
	if (effectiveBaseURL === undefined) return true;
	const targetOrigin = parseHttpOrigin(effectiveBaseURL);
	if (targetOrigin === undefined) return false;

	if (credentialBaseURL !== undefined) {
		const credentialOrigin = parseHttpOrigin(credentialBaseURL);
		if (credentialOrigin === undefined) return false;
		if (targetOrigin === credentialOrigin) return true;
		if (
			overrideBaseURL === undefined &&
			model.protocol === "github-copilot" &&
			isGitHubCopilotHost(credentialBaseURL) &&
			isGitHubCopilotHost(effectiveBaseURL)
		) {
			return true;
		}
		return false;
	}

	if (model.protocol === "google-vertex" || model.protocol === "google-vertex-anthropic") {
		return isGoogleApisHost(effectiveBaseURL);
	}
	if (model.protocol === "github-copilot") {
		return isGitHubCopilotHost(effectiveBaseURL);
	}
	const protocolDefault = PROTOCOL_DEFAULT_BASE_URLS[model.protocol];
	if (protocolDefault !== undefined) {
		return targetOrigin === parseHttpOrigin(protocolDefault);
	}
	if (overrideBaseURL !== undefined) {
		const modelOrigin = parseHttpOrigin(modelBaseURL);
		return modelOrigin !== undefined && targetOrigin === modelOrigin;
	}
	return true;
};

/** Start a provider stream using the model pinned by State. */
export const openWith = (options: OpenOptions = {}): Open =>
	Effect.fn("LLM.open")(function* (input, signal) {
		const configured = runtimeOptions(input, input.resolvedModel, signal);
		const hasExplicitApiKey =
			nonEmptyString(configured.apiKey) !== undefined ||
			nonEmptyString(configured.factoryOptions?.apiKey) !== undefined ||
			typeof configured.factoryOptions?.apiKey === "function" ||
			nonEmptyString(configured.factoryOptions?.authToken) !== undefined;
		const overrideBaseURL = nonEmptyString(configured.baseURL) ?? nonEmptyString(configured.factoryOptions?.baseURL);
		const modelBaseURL =
			nonEmptyString(input.resolvedModel.api?.url) ??
			nonEmptyString(input.resolvedModel.baseUrl) ??
			nonEmptyString(input.resolvedModel.options?.baseURL);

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

		const resolved = !hasExplicitApiKey
			? yield* Effect.gen(function* () {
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
						if (fromBroker !== undefined) {
							const useBrokerBaseUrl =
								fromBroker.baseUrl !== undefined &&
								(input.resolvedModel.api?.url === undefined ||
									(input.resolvedModel.protocol === "github-copilot" &&
										parseHttpOrigin(input.resolvedModel.api.url) ===
											parseHttpOrigin(GITHUB_COPILOT_DEFAULT_BASE_URL)));
							const resolvedBaseURL = useBrokerBaseUrl ? fromBroker.baseUrl : undefined;
							const effectiveBaseURL = overrideBaseURL ?? resolvedBaseURL ?? modelBaseURL;
							if (
								!isAllowedCredentialTarget({
									model: input.resolvedModel,
									effectiveBaseURL,
									overrideBaseURL,
									modelBaseURL,
									credentialBaseURL: fromBroker.baseUrl,
								})
							) {
								return yield* mismatchError(effectiveBaseURL ?? "");
							}
							return {
								apiKey: Redacted.value(fromBroker.token),
								...(resolvedBaseURL === undefined ? {} : { baseURL: resolvedBaseURL }),
							};
						}
					}
					const oauth = yield* Effect.tryPromise({
						try: () => ModelCatalog.oauthCredentials(input.resolvedModel.protocol, options.authFile),
						catch: (cause) => providerErrorFromUnknown(input, cause),
					});
					if (oauth.apiKey !== undefined) {
						const effectiveBaseURL = overrideBaseURL ?? oauth.baseURL ?? modelBaseURL;
						if (
							!isAllowedCredentialTarget({
								model: input.resolvedModel,
								effectiveBaseURL,
								overrideBaseURL,
								modelBaseURL,
								credentialBaseURL: oauth.baseURL,
							})
						) {
							return yield* mismatchError(effectiveBaseURL ?? "");
						}
					}
					return oauth;
				})
			: {};
		const effectiveBaseURL = overrideBaseURL ?? resolved.baseURL;
		const model = Attribution.withAttribution(input.resolvedModel, effectiveBaseURL);
		const request = {
			...configured,
			...resolved,
			...(configured.baseURL === undefined ? {} : { baseURL: configured.baseURL }),
		};

		return yield* Effect.try({
			try: () => aikitStream(model, input.context, request),
			catch: (cause) => providerErrorFromUnknown(input, cause),
		});
	});

export const open: Open = openWith();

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
