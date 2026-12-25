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

/** Start a provider stream using the model pinned by State. */
export const openWith = (options: OpenOptions = {}): Open =>
	Effect.fn("LLM.open")(function* (input, signal) {
		const model = Attribution.withAttribution(input.resolvedModel);
		const configured = runtimeOptions(input, model, signal);

		const resolved =
			configured.apiKey === undefined
				? yield* Effect.gen(function* () {
						if (options.broker !== undefined) {
							const fromBroker = yield* options.broker.resolveProvider(model.provider.id).pipe(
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
								return {
									apiKey: Redacted.value(fromBroker.token),
									...(fromBroker.baseUrl === undefined || model.api?.url !== undefined
										? {}
										: { baseURL: fromBroker.baseUrl }),
								};
							}
						}
						return yield* Effect.tryPromise({
							try: () => ModelCatalog.oauthCredentials(model.protocol, options.authFile),
							catch: (cause) => providerErrorFromUnknown(input, cause),
						});
					})
				: {};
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
