import { Model } from "@codeworksh/aikit";
import type { BrokerInterface } from "@codeworksh/plugin/connector";
import type { Models as PluginModels } from "@codeworksh/plugin/plugin";
import type { SessionID, ThreadID } from "@codeworksh/schema/ids";
import { Effect } from "effect";
import * as ModelCatalog from "../model/catalog.ts";
import * as LLM from "../runner/llm.ts";
import * as Runner from "../runner/run.ts";
import type { DeclaredModel } from "../settings/schema.ts";
import * as Settings from "../settings/settings.ts";
import type * as MultimodalUsage from "../usage/multimodal.ts";

export interface MakeModelsInput {
	readonly sessionId: SessionID;
	readonly threadId: ThreadID;
	readonly hostDir?: string;
	readonly declaredModels: ReadonlyArray<DeclaredModel>;
	readonly credentials: { readonly authFile: string | undefined; readonly broker?: BrokerInterface | undefined };
	readonly settings: Settings.Interface;
	readonly multimodalUsage?: MultimodalUsage.Interface;
}

/**
 * Host-backed `ctx.models` implementation provided to plugins during a turn snapshot.
 * Resolves credentials on the host and records auxiliary/non-chat usage into `multimodal_usage`.
 */
export const makeModels = (input: MakeModelsInput): PluginModels.Models => {
	const openOptions: LLM.OpenOptions = {
		...(input.credentials.authFile !== undefined ? { authFile: input.credentials.authFile } : {}),
		...(input.credentials.broker !== undefined ? { broker: input.credentials.broker } : {}),
	};
	const runComplete = LLM.completeWith(openOptions);
	const runDecide = LLM.decideWith(openOptions);
	const runGenerateImages = LLM.generateImagesWith(openOptions);

	const tracking = (callId?: string): LLM.MultimodalContext => ({
		sessionId: input.sessionId,
		threadId: input.threadId,
		...(callId !== undefined ? { callId } : {}),
		...(input.multimodalUsage !== undefined ? { multimodalUsage: input.multimodalUsage } : {}),
	});

	const lookup = Effect.fn("PluginModels.lookup")(function* (
		provider: string,
		id: string,
		requiredCapability?: Model.Capability,
	) {
		const declared = ModelCatalog.entry(input.declaredModels, provider, id);
		const custom =
			declared === undefined ? yield* ModelCatalog.customEntry(input.credentials.broker, provider, id) : undefined;
		const model =
			declared ??
			custom ??
			(yield* Effect.tryPromise({
				try: () => Model.getModel(provider, id),
				catch: (cause) =>
					ModelCatalog.loadError(cause) ??
					new Runner.ModelCatalogError({
						path: Model.catalogPath(),
						reason: "unreadable",
						detail: cause instanceof Error ? cause.message : String(cause),
					}),
			}));
		if (model === undefined) {
			return yield* new Runner.ModelNotFoundError({ provider, model: id });
		}
		if (requiredCapability !== undefined && !Model.hasCapability(model, requiredCapability)) {
			return yield* new Runner.UnsupportedCapabilityError({
				provider,
				model: id,
				required: requiredCapability,
				supported: Model.supportedCapabilities(model),
			});
		}
		return model;
	});

	return Object.freeze<PluginModels.Models>({
		list: Effect.fn("PluginModels.list")(function* (filter) {
			const catalog = yield* ModelCatalog.effective(input.declaredModels, input.credentials.broker);
			const result: Model.Info[] = [];
			for (const [providerId, entries] of Object.entries(catalog)) {
				if (filter?.provider !== undefined && providerId !== filter.provider) continue;
				for (const model of Object.values(entries ?? {})) {
					if (filter?.capability !== undefined && !Model.hasCapability(model, filter.capability)) continue;
					result.push(model);
				}
			}
			return result;
		}),
		available: Effect.fn("PluginModels.available")(function* (filter) {
			const providers = yield* ModelCatalog.available({
				...(input.hostDir !== undefined ? { hostDir: input.hostDir } : {}),
				capability: filter?.capability ?? "all",
			}).pipe(
				Effect.provideService(ModelCatalog.Credentials, input.credentials),
				Effect.provideService(Settings.Service, input.settings),
				Effect.mapError((error) =>
					error._tag === "Runner.ModelCatalogError"
						? error
						: new Runner.ModelCatalogError({
								path: Model.catalogPath(),
								reason: "unreadable",
								detail: error.message,
							}),
				),
			);
			return filter?.provider !== undefined
				? providers.filter((provider) => provider.id === filter.provider)
				: providers;
		}),
		get: (provider, id, options) => lookup(provider, id, options?.capability),
		complete: Effect.fn("PluginModels.complete")(function* (ref, context, options) {
			const model = yield* lookup(ref.provider, ref.id, Model.CapabilityEnum.chat);
			return yield* runComplete(model, context, options, tracking(options?.callID));
		}),
		decide: Effect.fn("PluginModels.decide")(function* (ref, request, options) {
			const model = yield* lookup(ref.provider, ref.id, Model.CapabilityEnum.decision);
			return yield* runDecide(model, request, options, tracking(options?.callID));
		}),
		generateImages: Effect.fn("PluginModels.generateImages")(function* (ref, request, options) {
			const model = yield* lookup(ref.provider, ref.id, Model.CapabilityEnum.image);
			return yield* runGenerateImages(model, request, options, tracking(options?.callID));
		}),
	});
};
