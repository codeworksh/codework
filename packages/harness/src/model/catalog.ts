/*
 * @file The model catalog a Codework home keeps.
 *
 * aikit reads `models.gen.json` from wherever it is pointed; this module points it at
 * `<home>/models.gen.json` and keeps that file fresh from the published catalog
 * (catalog.codework.sh), narrowed to the host's OpenRouter key. A one-shot command checks it once, a
 * server re-checks on a timer, and both apply the same TTL -- they differ only in how often
 * they ask. `CODEWORK_MODELS_FILE` pins the catalog to a file the user manages: it is read,
 * and reloaded when it changes, but only an explicit refresh ever writes it.
 */
import { getEnvApiKey, Model } from "@codeworksh/aikit";
import { downloadCatalog } from "@codeworksh/aikit/modelgen";
import {
	filterGitHubCopilotModels,
	getGitHubCopilotApiKey,
	gitHubCopilotBaseUrl,
	JsonGitHubCopilotAuthStorage,
} from "@codeworksh/aikit/oauth/github/copilot";
import {
	getOpenAICodexApiKey,
	JsonOpenAICodexAuthStorage,
	settlePendingOAuthRefreshes,
} from "@codeworksh/aikit/oauth/openai/codex";
import type { BrokerInterface, ProviderConnectionState, ProviderModelSpec } from "@codeworksh/plugin/connector";
import { Clock, Config, Context, Duration, Effect, Layer, Option, Redacted, Ref, Schedule, Schema } from "effect";
import { fileSystem, hostPath } from "../host.ts";
import * as Runner from "../runner/run.ts";
import { type DeclaredModel, type Info, keyName } from "../settings/schema.ts";
import * as Settings from "../settings/settings.ts";

export const filename = "models.gen.json";

/** How old the catalog may get before a check downloads a new one. */
export const ttlConfig = Config.Duration("CODEWORK_MODELS_TTL").pipe(Config.withDefault(Duration.minutes(15)));

/** How often a server looks at the file. A look is a `stat`; only a stale file costs a download. */
const checkEvery = Duration.minutes(1);

export class RefreshError extends Schema.TaggedError<RefreshError>()("ModelCatalog.RefreshError", {
	path: Schema.String,
	detail: Schema.String,
}) {
	override get message(): string {
		return `failed to refresh the model catalog at ${this.path}: ${this.detail}`;
	}
}

export interface Status {
	readonly path: string;
	/** False when the catalog was fresh enough to keep. */
	readonly refreshed: boolean;
}

interface Target {
	/** The file aikit reads. */
	readonly path: string;
	/** Set when `CODEWORK_MODELS_FILE` overrides the home's catalog. */
	readonly pinned: boolean;
}

/** Point aikit at `<home>/models.gen.json`, which `CODEWORK_MODELS_FILE` overrides. */
const use = (home: string): Target => {
	const own = hostPath.resolve(home, filename);
	Model.configureCatalog(own);
	const path = Model.catalogPath();
	return { path, pinned: path !== own };
};

const modified = (path: string) =>
	fileSystem.stat(path).pipe(
		Effect.map((info) => Option.map(info.mtime, (date) => date.getTime())),
		Effect.orElseSucceed(() => Option.none<number>()),
	);

const stale = Effect.fn("ModelCatalog.stale")(function* (path: string) {
	const mtime = yield* modified(path);
	if (Option.isNone(mtime)) return true;
	const ttl = yield* ttlConfig;
	return (yield* Clock.currentTimeMillis) - mtime.value >= Duration.toMillis(ttl);
});

/** OpenRouter's catalog is narrowed to what the host's key may use, when one is set. */
const openRouterKey = () => getEnvApiKey({ env: ["OPENROUTER_API_KEY"] });

const download = (path: string) =>
	Effect.tryPromise({
		try: () => downloadCatalog({ path, openRouterKey: openRouterKey() }),
		catch: (cause) => new RefreshError({ path, detail: cause instanceof Error ? cause.message : String(cause) }),
	});

/** Download a new catalog for the home when it is missing, older than the TTL, or `force` asks. */
export const refresh = Effect.fn("ModelCatalog.refresh")(function* (
	home: string,
	options: { readonly force?: boolean } = {},
) {
	const { path } = use(home);
	if (options.force !== true && !(yield* stale(path))) return { path, refreshed: false } satisfies Status;
	yield* download(path);
	return { path, refreshed: true } satisfies Status;
});

/**
 * The automatic check: refresh a stale catalog unless it is pinned, and never fail. A failed
 * download leaves the old file in place; without one, aikit's bundled baseline is read.
 */
const check = Effect.fn("ModelCatalog.check")(function* ({ path, pinned }: Target) {
	if (pinned || !(yield* stale(path))) return;
	yield* download(path);
});

const quietly = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.asVoid,
		Effect.catch((error) => Effect.logWarning(`model catalog: ${error.message}`)),
	);

/** Check the home's catalog once, for a command that runs and exits; returns the file aikit reads. */
export const sync = Effect.fn("ModelCatalog.sync")(function* (home: string) {
	const target = use(home);
	yield* quietly(check(target));
	return target.path;
});

/**
 * Check at boot, and with `watch`, keep checking for the life of the layer. A file whose mtime
 * moved -- refreshed here, by `codework models refresh`, or by hand -- is reloaded, so the
 * process never serves a catalog older than what is on disk.
 */
export const layer = (options: { readonly home: string; readonly watch: boolean }) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			yield* Effect.addFinalizer(() => Effect.promise(() => settlePendingOAuthRefreshes()));
			const target = use(options.home);
			yield* quietly(check(target));
			if (!options.watch) return;

			const current = modified(target.path).pipe(Effect.map(Option.getOrUndefined));
			const seen = yield* Ref.make(yield* current);
			const tick = Effect.gen(function* () {
				yield* quietly(check(target));
				const mtime = yield* current;
				if (mtime !== (yield* Ref.getAndSet(seen, mtime))) Model.reloadCatalog();
			});
			yield* Effect.forkScoped(tick.pipe(Effect.repeat(Schedule.spaced(checkEvery))));
		}),
	);

/** Translate aikit's catalog failure, or undefined for anything else. */
export const loadError = (cause: unknown): Runner.ModelCatalogError | undefined => {
	if (typeof cause !== "object" || cause === null || !("name" in cause) || cause.name !== "ModelCatalogLoadError") {
		return undefined;
	}
	if (!("data" in cause) || typeof cause.data !== "object" || cause.data === null) return undefined;
	const data = cause.data;
	if (
		!("path" in data) ||
		typeof data.path !== "string" ||
		!("message" in data) ||
		typeof data.message !== "string" ||
		!("reason" in data) ||
		(data.reason !== "unreadable" && data.reason !== "empty" && data.reason !== "invalid")
	) {
		return undefined;
	}
	return new Runner.ModelCatalogError({ path: data.path, reason: data.reason, detail: data.message });
};

const catalogError = (cause: unknown): Runner.ModelCatalogError =>
	loadError(cause) ??
	new Runner.ModelCatalogError({
		path: Model.catalogPath(),
		reason: "unreadable",
		detail: cause instanceof Error ? cause.message : "failed to load the model catalog",
	});

export const models = Effect.tryPromise({ try: () => Model.getBuiltInModels(), catch: catalogError });

export const providers = Effect.tryPromise({ try: () => Model.getProviders(), catch: catalogError });

/**
 * Where this process reads OAuth logins: `<home>/aikit/auth.json` when a home was chosen,
 * otherwise `undefined`, which lets aikit resolve it (`CODEWORK_CREDENTIALS`, then the default home).
 * One value, so the model calls and {@link available} can never read different files.
 */
export class Credentials extends Context.Service<
	Credentials,
	{ readonly authFile: string | undefined; readonly broker?: BrokerInterface | undefined }
>()("@codeworksh/harness/model/catalog/Credentials") {}

/** The storage options an aikit OAuth store takes for {@link Credentials.authFile}. */
export const oauthStorage = (authFile: string | undefined) => (authFile === undefined ? {} : { path: authFile });

/**
 * Fill in what an OAuth provider needs and the model catalog cannot carry: the
 * stored access token, and for Copilot the plan-specific inference host chosen
 * at login. Anything the request already pins is left alone, and a provider
 * with no stored login resolves to `{}` so aikit reports the missing key.
 */
// oxlint-disable-next-line effecttsgo/async-function -- aikit's OAuth clients are Promise-based.
export const oauthCredentials = async (
	protocol: string,
	authFile: string | undefined,
	options?: { readonly signal?: AbortSignal | undefined },
): Promise<{ apiKey?: string; baseURL?: string }> => {
	const storage = oauthStorage(authFile);

	if (protocol === "openai-codex") {
		const apiKey = await getOpenAICodexApiKey({
			storage: new JsonOpenAICodexAuthStorage(storage),
			...(options?.signal === undefined ? {} : { signal: options.signal }),
		});
		return apiKey === undefined ? {} : { apiKey };
	}

	if (protocol === "github-copilot") {
		const store = new JsonGitHubCopilotAuthStorage(storage);
		const stored = await store.get();
		const apiKey = await getGitHubCopilotApiKey({ storage: store });
		if (apiKey === undefined) return {};
		// The plan-specific host belongs to the account the login was issued for,
		// so it only travels with that credential -- an environment token may be a
		// different account entirely, and routing it to this host would 401.
		const apiEndpoint =
			apiKey === stored?.access
				? (stored.apiEndpoint ??
					(stored.enterpriseUrl ? gitHubCopilotBaseUrl({ enterpriseUrl: stored.enterpriseUrl }) : undefined))
				: undefined;
		return { apiKey, ...(apiEndpoint === undefined ? {} : { baseURL: apiEndpoint }) };
	}

	return {};
};

/**
 * The credential a model call to `provider` sends: its OAuth login token, else its API key from
 * the environment. Undefined when it has neither, or the catalog does not know the provider.
 */
export const providerToken = Effect.fn("ModelCatalog.providerToken")(function* (
	provider: string,
	authFile: string | undefined,
	broker?: BrokerInterface,
) {
	if (broker !== undefined) {
		const resolved = yield* broker.resolveProvider(provider).pipe(Effect.orElseSucceed(() => undefined));
		if (resolved !== undefined) return Redacted.value(resolved.token);
	}
	const [model] = yield* Effect.tryPromise({ try: () => Model.getModels(provider), catch: catalogError });
	if (model === undefined) return undefined;
	const { apiKey } = yield* Effect.tryPromise({
		try: (signal) => oauthCredentials(model.protocol, authFile, { signal }),
		catch: catalogError,
	});
	return apiKey ?? getEnvApiKey(model.provider);
});

/** The OAuth login stored for the protocol, if any. Reads the file; never refreshes a token. */
const storedLogin = (protocol: string, authFile: string | undefined) => {
	const storage = oauthStorage(authFile);
	const store =
		protocol === "openai-codex"
			? new JsonOpenAICodexAuthStorage(storage)
			: protocol === "github-copilot"
				? new JsonGitHubCopilotAuthStorage(storage)
				: undefined;
	if (store === undefined) return Effect.void;
	return Effect.tryPromise(() => store.get()).pipe(Effect.orElseSucceed(() => undefined));
};

/**
 * A settings entry as the catalog reads it. Settings entries are read exactly like generated ones;
 * the one difference is `provider.key`, written `"${NAME}"`, which becomes the variable name aikit
 * looks up when it calls the model.
 */
export const fromSettings = (entry: Model.Info): Model.Info =>
	entry.provider.key === undefined
		? entry
		: { ...entry, provider: { ...entry.provider, key: keyName(entry.provider.key) } };

/** The settings entry for a model, if one declares it: the last declaration wins. */
export const entry = (declared: ReadonlyArray<DeclaredModel>, provider: string, id: string): Model.Info | undefined => {
	const found = declared.findLast((one) => one.entry.provider.id === provider && one.entry.id === id);
	return found === undefined ? undefined : fromSettings(found.entry);
};

const knownProtocols: ReadonlySet<string> = new Set(Object.values(Model.KnownProviderEnum));

const DEFAULT_CUSTOM_CONTEXT_WINDOW = 128_000;
const DEFAULT_CUSTOM_MAX_TOKENS = 16_384;

/** Materialize one custom connector's `ProviderModelSpec` into a valid aikit `Model.Info`. */
export const customModelInfo = (state: ProviderConnectionState, spec: ProviderModelSpec): Model.Info | undefined => {
	const protocol = state.protocol;
	if (protocol === undefined || !knownProtocols.has(protocol)) return undefined;
	const baseUrl = state.baseUrl ?? spec.api?.url;
	if (baseUrl === undefined || baseUrl.trim().length === 0) return undefined;
	const id = spec.id.trim();
	if (id.length === 0) return undefined;

	const mergedHeaders =
		state.headers !== undefined || spec.headers !== undefined ? { ...state.headers, ...spec.headers } : undefined;
	const mergedOptions =
		state.options !== undefined || spec.options !== undefined ? { ...state.options, ...spec.options } : undefined;
	const mergedProviderOptions =
		state.providerOptions !== undefined || spec.providerOptions !== undefined
			? { ...state.providerOptions, ...spec.providerOptions }
			: undefined;
	const providerOptionsKey = spec.providerOptionsKey ?? state.providerOptionsKey;

	return {
		id,
		name: spec.name !== undefined && spec.name.trim().length > 0 ? spec.name.trim() : id,
		provider: {
			id: state.providerId,
			name: state.name !== undefined && state.name.trim().length > 0 ? state.name.trim() : state.providerId,
			source: "custom",
			env: [],
		},
		baseUrl: baseUrl.trim(),
		protocol: protocol as Model.KnownProviderEnum,
		reasoning: spec.reasoning ?? false,
		input: Model.normalizeInput(spec.input ? [...spec.input] : undefined),
		cost: {
			input: spec.cost?.input ?? 0,
			output: spec.cost?.output ?? 0,
			cacheRead: spec.cost?.cacheRead ?? 0,
			cacheWrite: spec.cost?.cacheWrite ?? 0,
			...(spec.cost?.imageInput !== undefined ? { imageInput: spec.cost.imageInput } : {}),
			...(spec.cost?.imageOutput !== undefined ? { imageOutput: spec.cost.imageOutput } : {}),
			...(spec.cost?.tiers !== undefined ? { tiers: spec.cost.tiers.map((tier) => ({ ...tier })) } : {}),
			...(spec.cost?.serviceTierMultipliers !== undefined
				? { serviceTierMultipliers: { ...spec.cost.serviceTierMultipliers } }
				: {}),
		},
		contextWindow: spec.contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW,
		maxTokens: spec.maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS,
		...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
		...(spec.compat !== undefined ? { compat: spec.compat as Model.Compatibility } : {}),
		...(spec.capabilities !== undefined ? { capabilities: spec.capabilities as Model.Capabilities } : {}),
		...(spec.thinkingLevelMap !== undefined
			? { thinkingLevelMap: spec.thinkingLevelMap as Model.ThinkingLevelMap }
			: {}),
		...(spec.thinkingBudgets !== undefined ? { thinkingBudgets: spec.thinkingBudgets as Model.ThinkingBudgets } : {}),
		...(spec.api !== undefined ? { api: spec.api as Model.APIMetadata } : {}),
		...(mergedOptions !== undefined ? { options: mergedOptions } : {}),
		...(mergedProviderOptions !== undefined ? { providerOptions: mergedProviderOptions } : {}),
		...(providerOptionsKey !== undefined ? { providerOptionsKey } : {}),
		...(spec.npm !== undefined ? { npm: spec.npm } : {}),
	};
};

const customModelsFromStates = (states: ReadonlyArray<ProviderConnectionState>): Model.BuiltInModels => {
	const out: Model.BuiltInModels = {};
	for (const state of states) {
		if (state.models === undefined || state.models.length === 0) continue;
		const bucket: Record<string, Model.Info> = { ...out[state.providerId] };
		for (const spec of state.models) {
			const info = customModelInfo(state, spec);
			if (info !== undefined) bucket[info.id] = info;
		}
		if (Object.keys(bucket).length > 0) out[state.providerId] = bucket;
	}
	return out;
};

/** Resolve a custom provider model declared on the host connector broker, if present. */
export const customEntry = Effect.fn("ModelCatalog.customEntry")(function* (
	broker: BrokerInterface | undefined,
	provider: string,
	id: string,
) {
	if (broker === undefined) return undefined;
	const states = yield* broker.listProviderStates().pipe(Effect.orElseSucceed(() => []));
	for (const state of states) {
		if (state.providerId !== provider || state.models === undefined) continue;
		const found = state.models.find((spec) => spec.id === id);
		if (found !== undefined) return customModelInfo(state, found);
	}
	return undefined;
});

/**
 * The generated catalog with custom connector models and settings entries appended in layer order:
 * a new provider or model is added, and an entry for an existing one replaces it.
 */
export const effective = Effect.fn("ModelCatalog.effective")(function* (
	declared: ReadonlyArray<DeclaredModel>,
	broker?: BrokerInterface,
) {
	const catalog: Model.BuiltInModels = { ...(yield* models) };
	if (broker !== undefined) {
		const states = yield* broker.listProviderStates().pipe(Effect.orElseSucceed(() => []));
		for (const [providerId, entries] of Object.entries(customModelsFromStates(states))) {
			if (entries !== undefined) catalog[providerId] = { ...catalog[providerId], ...entries };
		}
	}
	for (const { entry: one } of declared) {
		catalog[one.provider.id] = { ...catalog[one.provider.id], [one.id]: fromSettings(one) };
	}
	return catalog;
});

/**
 * How a provider is credentialed: an API key in the host environment, a stored OAuth login, or
 * nothing to find because it names no key at all (a keyless endpoint defined in settings).
 */
export type Credential = "apiKey" | "oauth" | "none";

/** A provider this process can call, and how. */
export interface Provider {
	readonly id: string;
	readonly icon?: string;
	readonly credential: Credential;
	readonly models: Readonly<Record<string, Model.Info>>;
}

const oauthProtocols: ReadonlySet<string> = new Set(["openai-codex", "github-copilot"]);

/**
 * The effective catalog's providers this process has credentials for, optionally only those
 * credentialed one way. `hostDir` selects the project whose settings entries apply; without it,
 * only the user's.
 *
 * `oauth`: a login is stored in the {@link Credentials} file; a Copilot login keeps only the models
 * its account can reach. `apiKey`: the provider's `key` or `env` names are set in the host
 * environment (they include the OAuth providers' env tokens). `none`: the provider names no key and
 * isn't an OAuth provider. A provider with a stored login and an ambient env key reports `oauth`,
 * the one a model call uses first.
 *
 * Presence, not validity: nothing is sent over the network, so a revoked key still counts. A
 * client showing a model picker should still add the session's current model.
 */
const filterModelsByCapability = (
	entries: Record<string, Model.Info>,
	capability: Model.Capability | "all",
): Record<string, Model.Info> => {
	if (capability === "all") return entries;
	return Object.fromEntries(Object.entries(entries).filter(([, model]) => Model.hasCapability(model, capability)));
};

export const available = Effect.fn("ModelCatalog.available")(function* (
	filter: {
		readonly hostDir?: string;
		readonly credential?: Credential;
		/** Defaults to `"chat"` so chat pickers never surface pure image or decision models. */
		readonly capability?: Model.Capability | "all";
	} = {},
) {
	const capability = filter.capability ?? Model.CapabilityEnum.chat;
	const { authFile, broker } = yield* Credentials;
	const settings = yield* Settings.Service;
	const rawStates =
		broker === undefined ? [] : yield* broker.listProviderStates().pipe(Effect.orElseSucceed(() => []));
	const brokerStates = new Map<string, ProviderConnectionState>(rawStates.map((s) => [s.providerId, s]));
	const declared = (yield* settings.load(filter.hostDir)).models;
	const catalog: Model.BuiltInModels = { ...(yield* models) };
	for (const [providerId, entries] of Object.entries(customModelsFromStates(rawStates))) {
		if (entries !== undefined) catalog[providerId] = { ...catalog[providerId], ...entries };
	}
	for (const { entry: one } of declared) {
		catalog[one.provider.id] = { ...catalog[one.provider.id], [one.id]: fromSettings(one) };
	}
	const usable: Array<Provider> = [];
	for (const [id, entries] of Object.entries(catalog)) {
		const filtered = entries === undefined ? undefined : filterModelsByCapability(entries, capability);
		const first = filtered === undefined ? undefined : Object.values(filtered)[0];
		if (filtered === undefined || first === undefined) continue;
		const brokerState = brokerStates.get(id);
		if (brokerState !== undefined) {
			if (brokerState.status !== "active") continue;
			const credential: Credential = brokerState.authType === "oauth" ? "oauth" : "apiKey";
			if (filter.credential !== undefined && filter.credential !== credential) continue;
			const models =
				credential === "oauth" && first.protocol === "github-copilot" && brokerState.availableModelIds !== undefined
					? filterGitHubCopilotModels(filtered, {
							availableModelIds: [...brokerState.availableModelIds],
						})
					: filtered;
			if (Object.keys(models).length === 0) continue;
			usable.push({
				id,
				...(brokerState.icon !== undefined ? { icon: brokerState.icon } : {}),
				credential,
				models,
			});
			continue;
		}
		const keyless =
			first.provider.key === undefined && first.provider.env.length === 0 && !oauthProtocols.has(first.protocol);
		const login = yield* storedLogin(first.protocol, authFile);
		const credential: Credential | undefined =
			login !== undefined
				? "oauth"
				: getEnvApiKey(first.provider) !== undefined
					? "apiKey"
					: keyless
						? "none"
						: undefined;
		if (credential === undefined || (filter.credential !== undefined && filter.credential !== credential)) continue;
		const models =
			credential === "oauth" && first.protocol === "github-copilot" && login !== undefined && "access" in login
				? filterGitHubCopilotModels(filtered, login)
				: filtered;
		if (Object.keys(models).length === 0) continue;
		usable.push({ id, credential, models });
	}
	return usable;
});

/** The model each provider starts on, tried in this order when settings name none. */
const preferred: ReadonlyArray<readonly [provider: string, id: string]> = [
	["anthropic", "claude-opus-5-5"],
	["openai", "gpt-6.1-sol"],
	["openai-codex", "gpt-6.1-sol"],
	["nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b"],
	["deepseek", "deepseek-v4-pro"],
	["google", "gemini-4-carbon"],
	["google-vertex", "gemini-4-carbon"],
	["github-copilot", "gpt-6.1-sol"],
	["openrouter", "moonshotai/kimi-k2.7-code"],
	["xai", "grok-4.7"],
	["zai", "glm-5.3"],
	["minimax", "MiniMax-M3"],
	["minimax-cn", "MiniMax-M3"],
	["moonshotai", "kimi-k2.7-code"],
	["moonshotai-cn", "kimi-k2.7-code"],
	["huggingface", "moonshotai/Kimi-K2.7-Code"],
	["baseten", "zai-org/GLM-5.3"],
	["opencode", "kimi-k2.7-code"],
	["opencode-go", "kimi-k3.1-pro"],
	["meta", "muse-spark-1.3"],
	["cloudflare-workers-ai", "@cf/moonshotai/kimi-k2.7-code"],
	["xiaomi", "mimo-v2.6-pro"],
	["xiaomi-token-plan-cn", "mimo-v2.6-pro"],
	["xiaomi-token-plan-ams", "mimo-v2.6-pro"],
	["xiaomi-token-plan-sgp", "mimo-v2.6-pro"],
];

/**
 * The model a session runs when nothing at runtime names one: the one settings name, else the first
 * {@link preferred} model a logged-in provider has, else that provider list's first model. Undefined
 * when settings name none and no provider is logged in.
 */
export const selected = Effect.fn("ModelCatalog.selected")(function* (settings: Info, hostDir?: string) {
	const { provider, id } = settings.model;
	if (provider !== undefined && id !== undefined) return { provider, id };
	const usable = yield* available(hostDir === undefined ? {} : { hostDir });
	const match = preferred.find(([name, model]) => usable.some((one) => one.id === name && model in one.models));
	if (match !== undefined) return { provider: match[0], id: match[1] };
	for (const one of usable) {
		const [first] = Object.keys(one.models);
		if (first !== undefined) return { provider: one.id, id: first };
	}
	return undefined;
});

export * as ModelCatalog from "./catalog.ts";
