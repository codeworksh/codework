/*
 * @file Runtime state snapshot for one turn.
 *
 * State.Snapshot answers "what is this agent, right now": its system prompt, its tool
 * set, and the provider options a request is built from. It is captured before every
 * turn and pinned for that turn, so a change (a model switch, a tool declared mid-chain)
 * lands on the next request and never inside a turn's tool batch.
 *
 * State.Snapshot should read the mount; it never acquires one. `snapshot` therefore declares
 * `SandboxIO.Provides | Location.Service` in its requirements, which makes
 * "mount first" a type-level fact: the method cannot be called outside a session
 * drain.
 */

import { Model, type Protocol } from "@codeworksh/aikit";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import * as Event from "../event/event.ts";
import * as EventList from "../event/list.ts";
import * as EventRegistry from "../event/registry.ts";
import * as Location from "../location/location.ts";
import { select, type Origin, type PluginRef, type Pool } from "../plugin/catalog.ts";
import { makeEvents, type PromptResolver } from "../plugin/context.ts";
import { run as setup } from "../plugin/host.ts";
import { makeModels } from "../plugin/models.ts";
import type { Plugin } from "../plugin/plugin.ts";
import * as McpLayers from "../mcp/layers.ts";
import * as Mcp from "../mcp/mcp.ts";
import * as McpStore from "../mcp/store.ts";
import * as ModelCatalog from "../model/catalog.ts";
import * as LLM from "../runner/llm.ts";
import * as Runner from "../runner/run.ts";
import { SandboxIO } from "../sandbox/io.ts";
import * as Document from "../document/document.ts";
import * as SessionRuntime from "../session/runtime.ts";
import type { ID as SessionId } from "../session/schema.ts";
import * as SessionStore from "../session/session.ts";
import type * as ThreadSchema from "../thread/schema.ts";
import * as Thread from "../thread/thread.ts";
import * as Global from "../global.ts";
import { merge } from "../settings/merge.ts";
import { compose, resolveOptions } from "../settings/resolve.ts";
import type { Block, Info, MaxTurns, RetryPolicy } from "../settings/schema.ts";
import * as Settings from "../settings/settings.ts";
import type { Rendered } from "../plugin/prompt/render.ts";
import type { Resolved } from "../tool/registry.ts";
import * as MultimodalUsage from "../usage/multimodal.ts";

/**
 * How a turn's tool calls are scheduled once the array has been re-read.
 *
 * Pinned in the snapshot so a configuration change cannot switch scheduling
 * halfway through a turn. State supplies the value; Loop implements it.
 */
export type ToolExecutionMode = "sequential" | "parallel";

/**
 * Everything a caller may legally inject into aikit's
 * `stream(model, context, options)`.
 *
 * aikit's bag is generic per protocol (`Protocol.OptionsFor<TProtocol>`); this is
 * the erased form, the same move the tool registry makes when it discharges a
 * tool's capability `R`. Four fields are excluded:
 *
 * - `signal` -- `LLM.run` binds it to the scope that aborts the transport on
 *   interruption. A caller value would silently break cancellation.
 * - `sessionId` -- Loop owns it: the thread's id.
 * - `reasoning` -- this *is* the thinking level. Exposing it alongside
 *   `thinkingLevel` would be two spellings of one value, free to drift.
 * - `modelId` -- duplicates {@link Options.model}.
 *
 * Note: keep options in sync with aikit see @codeworksh/aikit
 */
export type RequestOptions = Omit<Protocol.CommonOptions, "signal" | "sessionId" | "reasoning"> & {
	readonly baseURL?: string;
	readonly method?: Model.APIMethodEnum;
	readonly toolChoice?: unknown;
	readonly activeTools?: ReadonlyArray<string>;
	readonly factoryOptions?: Record<string, unknown>;
	readonly providerOptions?: Record<string, Record<string, unknown>>;
};

export interface Options extends RequestOptions {
	/** Optional caller inputs interpreted by prompt plugins. */
	readonly promptCustom?: string | PromptResolver;
	readonly promptSystemAppend?: string | PromptResolver;
	readonly provider?: string;
	readonly model?: string;
	readonly thinkingLevel?: Model.ThinkingLevel;
	readonly toolExecution?: ToolExecutionMode;
	readonly maxTurns?: MaxTurns;
}

/**
 * A plugin's setup failed while capturing a turn's snapshot.
 *
 * Typed rather than a defect: a caller's callback failing is a caller bug, but it
 * is one the session should report and survive rather than crash on. The turn
 * fails before any provider request goes out.
 */
export class SnapshotError extends Schema.TaggedError<SnapshotError>()("State.SnapshotError", {
	threadId: Schema.String,
	reason: Schema.String,
	cause: Schema.Defect(),
}) {
	override get message(): string {
		return this.reason;
	}
}

/**
 * Immutable runtime state for one turn.
 *
 * `tools.handle` is executable, and that is deliberate: the definitions the model
 * is shown, the wire schemas it is given, and the handlers that run all come from
 * one resolved registry. Splitting them would let the advertised set drift from
 * the executed one.
 *
 * Not durable and not serializable. It holds no mutable refs and owns no
 * lifecycle -- the mount it reads outlives it.
 */
export interface Snapshot {
	readonly sessionId: SessionId;
	readonly threadId: ThreadSchema.ID;
	readonly sandbox: SandboxIO.Identity;
	readonly location: Location.Info;
	/** The foundation goes out as `systemPrompt`; the sections reach the transcript as system messages. */
	readonly prompt: Rendered;
	readonly tools: Resolved;
	readonly provider: string;
	readonly model: string;
	readonly resolvedModel: Model.Info;
	readonly thinkingLevel: Model.ThinkingLevel;
	readonly request: RequestOptions;
	/** Matched file attributes used to construct provider requests. */
	readonly settings: Block;
	readonly toolExecution: ToolExecutionMode;
	/** Agent-level retry of a transiently failed provider request. */
	readonly retry: RetryPolicy;
	/** Maximum tool-calling turns per run; absent = unlimited. */
	readonly maxTurns?: number;
}

export interface Configuration {
	readonly provider: string;
	readonly model: string;
	readonly thinkingLevel: Model.ThinkingLevel;
}

export interface Reloaded {
	/** How many plugins the new set holds, when it swapped. */
	readonly plugins: number;
	/** Why the swap did not happen. The previous set is still the one in use. */
	readonly failure?: string;
}

export interface Interface {
	/**
	 * Re-import every configured plugin, and swap the loaded set if it works.
	 *
	 * This covers exactly one case the turn boundary cannot: a **local** plugin whose contents
	 * changed while its path did not. Nothing in settings changed and no generation moved -- there
	 * is none, because a local source is never copied into the store -- so neither boundary check
	 * fires, and the module registry holds the old module against an unchanged URL.
	 *
	 * Which settles what reload *is*: not a way to reach the store, but a way to say "re-import
	 * even though nothing looks different". The store is reached by `install` and `update`.
	 *
	 * **A failure here is not fatal**, deliberately unlike boot. At boot a broken plugin entry
	 * fails fast, matching the settings loader. At reload the last good set stays and the failure
	 * is reported: a long-running server that empties its tool registry because someone typo'd a
	 * settings file is worse than one that keeps working and says so.
	 *
	 * A reload lands at the next turn, never inside one, because `snapshot` reads the loaded
	 * set once at its top.
	 */
	readonly reload: Effect.Effect<Reloaded>;
	/**
	 * The model and thinking level a thread's next turn runs with: its session's runtime bindings
	 * over its `agent` document over the caller's options over settings, resolved the way
	 * {@link snapshot} resolves them. The level is the one the model will actually run at.
	 */
	readonly configuration: (
		threadId: ThreadSchema.ID,
	) => Effect.Effect<
		Configuration,
		| Settings.SettingsError
		| Runner.ModelCatalogError
		| Runner.ModelNotFoundError
		| Runner.NoModelError
		| Runner.UnsupportedCapabilityError
		| Runner.ProviderError
	>;
	/**
	 * Capture runtime state for one request. Called inside a thread drain,
	 * where the mount it reads is already open.
	 */
	readonly snapshot: (
		threadId: ThreadSchema.ID,
	) => Effect.Effect<
		Snapshot,
		| SnapshotError
		| Settings.SettingsError
		| Runner.ModelCatalogError
		| Runner.ModelNotFoundError
		| Runner.NoModelError
		| Runner.UnsupportedCapabilityError
		| Runner.ProviderError,
		SandboxIO.Provides | Location.Service
	>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/state/state/Service") {}

const resolver = (input: string | PromptResolver): PromptResolver => (typeof input === "string" ? () => input : input);

/**
 * `pool` is the loaded module set, behind a `Ref` rather than a frozen array.
 *
 * The split it enables: **loading** a module costs a store lookup and an ESM import, so it happens
 * at boot and at `reload`; **configuring** one -- `enabled`, `options`, order -- is pure data over
 * modules already in memory, so it happens at every turn. That is why editing `options` in a
 * settings file takes effect at the next turn without anything being re-imported.
 *
 * `snapshot` reads the `Ref` once, at the top, so a reload lands on the next turn and never
 * mid-turn. Combined with generations, a reload that brings new bytes for a loaded plugin imports
 * a genuinely different URL, so the module registry cannot hand back the old one.
 *
 * `references` says which entries the config pass walks. It is a function of the settings that
 * turn read, so a caller that pinned an explicit list keeps it and everyone else follows the
 * files.
 *
 * `pool` is the **process view**: what boot loaded from the user layers. A session in a project
 * runs from that project's own view, a pool created from the process view the first time the
 * project is seen and moved only by its own sessions. The same spec can be owned by different
 * files -- and so name different registries -- in two views; one shared pool could hold only one of
 * those builds, and sessions in different projects would keep evicting each other's.
 */
export const layer = (
	options: Options,
	pool: Ref.Ref<Pool>,
	references: (settings: Info) => ReadonlyArray<PluginRef>,
	/**
	 * The turn-boundary check: the new pool when the store has moved, nothing when it has not.
	 * State does not know what a store is, so whoever built the pool answers this.
	 */
	follow: (
		refs: ReadonlyArray<PluginRef>,
		current: Pool,
		settings: Info,
		/** The view's project root, whose host directory the view resolves against. */
		root: string | undefined,
	) => Effect.Effect<Option.Option<Pool>, { readonly message: string }>,
	/**
	 * A full load pass, told to re-import even where nothing looks different. Resolve-only, like
	 * `follow`: reload re-imports what is on disk, it does not fetch.
	 *
	 * It takes a view rather than references and reads that view's settings itself, because the set
	 * it must produce is the view's -- every module any of its sessions has named -- and State only
	 * ever sees one session. Handing it `references` from here would quietly narrow the pool to
	 * whatever the caller declares, and drop what the view's other sessions loaded on the floor.
	 */
	rebuild: (root: string | undefined, current: Pool) => Effect.Effect<Pool, { readonly message: string }>,
	/** The view a session in `hostDir` runs from: its project root, or the process view. */
	viewOf: (hostDir: string | undefined) => Effect.Effect<string | undefined> = () => Effect.undefined,
) => {
	return Layer.effect(
		Service,
		Effect.gen(function* () {
			const runtime = yield* SessionRuntime.Service;
			const sessions = yield* SessionStore.Service;
			const threads = yield* Thread.Service;
			const documents = yield* Document.Service;
			const settings = yield* Settings.Service;
			const eventRegistry = yield* EventRegistry.Service;
			const eventService = yield* Event.Service;
			const events = makeEvents(eventService);
			const global = yield* Global.Service;
			const mcp = yield* Mcp.Service;
			const mcpStore = yield* McpStore.Service;
			const credentials = yield* ModelCatalog.Credentials;
			const multimodalUsage = Option.getOrUndefined(yield* Effect.serviceOption(MultimodalUsage.Service));
			/*
			 * One load pass at a time, for the whole process.
			 *
			 * Two sessions can reach a turn boundary together and both find the same entry
			 * unloaded -- someone ran `plugin add` in a directory they share. Without this they
			 * both run a load pass and both swap the pool, so the work happens twice and the
			 * loser's result is discarded.
			 *
			 * Deliberately *not* the cross-process filesystem lock of the store: that one answers
			 * "two machines installing", this one answers "two fibers importing". It belongs to
			 * the load pass, and it is cheap because it is only ever taken when something moved.
			 */
			const loading = yield* Semaphore.make(1);
			const updated = (origin: Origin, id: string, status: "loaded" | "dropped") =>
				eventService.publish(EventList.PluginUpdated, {
					status,
					reference: origin.reference,
					id,
					...(origin.file === undefined ? {} : { file: origin.file }),
				});
			/** Project root to its view. The process view is `pool` itself. */
			const views = new Map<string, Ref.Ref<Pool>>();
			/** Created from the process view on first use; called under `loading`, so never twice. */
			const poolOf = Effect.fnUntraced(function* (root: string | undefined) {
				if (root === undefined) return pool;
				const existing = views.get(root);
				if (existing !== undefined) return existing;
				const created = yield* Ref.make(yield* Ref.get(pool));
				views.set(root, created);
				return created;
			});
			const everyView = (): ReadonlyArray<readonly [string | undefined, Ref.Ref<Pool>]> => [
				[undefined, pool],
				...views,
			];
			/**
			 * Every plugin some view runs, one per ID. Event types are process-wide, and two views
			 * holding two builds of one plugin register its namespace once.
			 */
			const union = Effect.fnUntraced(function* (target: Ref.Ref<Pool>, next: Pool) {
				const plugins = new Map<string, Plugin>();
				for (const [, ref] of everyView()) {
					for (const [id, plugin] of ref === target ? next.plugins : (yield* Ref.get(ref)).plugins) {
						plugins.set(id, plugin);
					}
				}
				return plugins;
			});
			const activate = Effect.fn("State.activatePlugins")(function* (target: Ref.Ref<Pool>, next: Pool) {
				const previous = yield* Ref.get(target);
				// Validation and the pool swap are one uninterruptible operation: a bad event definition
				// never becomes runnable, and the registry cannot describe a different pool than State holds.
				yield* eventRegistry.replace([...(yield* union(target, next)).values()]);
				yield* Ref.set(target, next);
				// One ephemeral notice per transition, published only after the swap lands so a
				// listener always reads the pool the notice describes. A changed module instance is
				// the load signal: it covers a new plugin, a superseding generation, and a
				// re-imported local file alike.
				for (const [id, origin] of next.origins) {
					if (next.plugins.get(id) === previous.plugins.get(id)) continue;
					yield* updated(origin, id, "loaded");
				}
				for (const [id, origin] of previous.origins) {
					if (next.origins.has(id)) continue;
					yield* updated(origin, id, "dropped");
				}
				return next;
			}, Effect.uninterruptible);
			// The boot set goes through the same shape; ephemeral means only a listener already
			// attached sees it.
			for (const [id, origin] of (yield* Ref.get(pool)).origins) {
				yield* updated(origin, id, "loaded");
			}
			const publishFailed = (
				cause: { readonly message: string },
				owner?: { readonly sessionId: SessionId; readonly threadId: ThreadSchema.ID },
			) =>
				eventService.publish(EventList.PluginUpdated, {
					status: "failed",
					error: cause.message,
					...("reference" in cause && typeof cause.reference === "string" ? { reference: cause.reference } : {}),
					...owner,
				});
			/** Settings and composed configuration for a thread's next request. */
			const configure = Effect.fnUntraced(function* (threadId: ThreadSchema.ID) {
				const thread = yield* threads.get(threadId);
				// A thread is only drained or configured once it exists; its session is gone with it.
				if (Option.isNone(thread)) return yield* Effect.die(`thread ${threadId} not found`);
				const sessionId: SessionId = thread.value.sessionId;
				// Read per request, not captured at creation, so `Session.link` takes effect at
				// the next one. A session with none discovers no project layer: there is no
				// fallback to the process's directory, which would hand it a stranger's project
				// (it is a long-running server; one process serves sessions in many projects, or
				// in none).
				const session = Option.getOrUndefined(yield* sessions.get(sessionId));
				const hostDir = session === undefined ? undefined : Option.getOrUndefined(session.hostDir);
				// The `agent` document survives restarts and is read once per request; runtime bindings,
				// set in this process, sit over it.
				const chosen = yield* documents.agent(threadId);
				const sessionOptions = {
					...(chosen.model === undefined ? {} : { provider: chosen.model.provider, model: chosen.model.id }),
					...(chosen.thinkingLevel === undefined ? {} : { thinkingLevel: chosen.thinkingLevel }),
					...(chosen.maxTurns === undefined ? {} : { maxTurns: chosen.maxTurns }),
					...Option.getOrElse(yield* runtime.get(sessionId), () => ({})),
				};
				// Not wrapped: a file the user can fix is more useful to a client as a settings
				// failure carrying its path and key than as an anonymous snapshot failure.
				const loadedSettings = yield* settings.load(hostDir);
				const bound = merge(options, sessionOptions);
				const selection =
					bound.provider !== undefined && bound.model !== undefined
						? { provider: bound.provider, id: bound.model }
						: yield* ModelCatalog.selected(loadedSettings, hostDir).pipe(
								Effect.provideService(ModelCatalog.Credentials, credentials),
								Effect.provideService(Settings.Service, settings),
							);
				if (selection === undefined) return yield* new Runner.NoModelError();
				const composed = compose(loadedSettings, selection, bound);
				const resolvedModel = yield* LLM.resolve({
					provider: composed.provider,
					model: composed.model,
					settings: composed.block,
					models: loadedSettings.models,
					broker: credentials.broker,
				});
				// The chosen level stays as written. What runs, is stamped on the message and is shown is
				// the nearest level this model supports, re-fitted whenever the model changes.
				const thinkingLevel = Model.clampThinkingLevel(resolvedModel, composed.thinkingLevel);
				return {
					sessionId,
					hostDir,
					loadedSettings,
					agent: chosen,
					configured: { ...composed, resolvedModel, thinkingLevel },
				};
			});
			return Service.of({
				reload: Effect.gen(function* () {
					// Swaps the module set of every view. Which of those a given session runs stays
					// that session's own question, answered by its config pass at the next turn.
					// A view that fails keeps its previous set; the others still swap. A broken user-layer
					// entry breaks every view the same way, and is one failure, reported once.
					const failures = new Map<string, { readonly message: string }>();
					for (const [root, target] of everyView()) {
						const rebuilt = yield* Ref.get(target).pipe(
							Effect.flatMap((current) => rebuild(root, current)),
							Effect.flatMap((next) => activate(target, next)),
							loading.withPermits(1),
							Effect.result,
						);
						if (rebuilt._tag === "Failure") failures.set(rebuilt.failure.message, rebuilt.failure);
					}
					for (const failure of failures.values()) {
						yield* Effect.logWarning(`plugin reload failed, keeping the previous set: ${failure.message}`);
						yield* publishFailed(failure);
					}
					const plugins = (yield* union(pool, yield* Ref.get(pool))).size;
					const [first] = failures.keys();
					return first === undefined ? { plugins } : { plugins, failure: first };
				}),
				configuration: Effect.fn("State.configuration")(function* (threadId: ThreadSchema.ID) {
					const { configured } = yield* configure(threadId);
					return {
						provider: configured.provider,
						model: configured.model,
						thinkingLevel: configured.thinkingLevel,
					} satisfies Configuration;
				}),
				snapshot: Effect.fn("State.snapshot")(function* (threadId: ThreadSchema.ID) {
					const { sessionId, hostDir, loadedSettings, agent, configured } = yield* configure(threadId);
					const owner = { sessionId, threadId };
					const {
						promptCustom,
						promptSystemAppend,
						provider: _provider,
						model: _model,
						thinkingLevel: _thinkingLevel,
						toolExecution: _toolExecution,
						maxTurns: _maxTurns,
						...rest
					} = configured.runtime;
					const { provider, model, resolvedModel, thinkingLevel, toolExecution } = configured;
					const maxTurns =
						configured.maxTurns === undefined || configured.maxTurns === -1 ? undefined : configured.maxTurns;
					const request = merge(resolveOptions(configured.block), rest);
					const sandbox = yield* SandboxIO.Current;
					const location = yield* Location.Service;

					const refs = references(loadedSettings);
					const failed = (cause: { readonly message: string }) =>
						new SnapshotError({ threadId, reason: cause.message, cause });

					// Follow the store: load an entry whose bytes are already here, and move to a
					// newer generation of one that is. Never a fetch -- `plugin install` stays the
					// verb that puts bytes on disk.
					const loaded = yield* Effect.gen(function* () {
						// Re-read inside the permit: whoever held it may have just done this exact
						// work, and adopting their result is the point.
						const root = yield* viewOf(hostDir);
						const target = yield* poolOf(root);
						const current = yield* Ref.get(target);
						const moved = yield* follow(refs, current, loadedSettings, root).pipe(
							Effect.tapError((cause) => publishFailed(cause, owner)),
						);
						if (Option.isNone(moved)) return current;
						return yield* activate(target, moved.value);
					}).pipe(loading.withPermits(1), Effect.mapError(failed));

					// The config pass: pure data over what is already loaded, so it runs every
					// turn.
					const chosen = yield* select(refs, loaded).pipe(Effect.mapError(failed));
					// An entry naming a module the pool does not hold is the one case the pass
					// cannot satisfy, so it is free to report -- which is what a watcher was
					// buying, minus the watcher. Reported once per snapshot that finds it.
					for (const reference of chosen.missing) {
						// Naming the file is most of the value: with several layers accumulating
						// entries, "which one of my settings files says this" is the question.
						const where = loadedSettings.declared.find((one) =>
							typeof one.entry === "string"
								? one.entry === reference
								: "package" in one.entry && one.entry.package === reference,
						);
						const error = `plugin ${reference} is configured but not loaded — run \`codework plugin install\`${
							where === undefined ? "" : ` (declared in ${where.file})`
						}`;
						yield* Effect.logWarning(error);
						yield* eventService.publish(EventList.PluginUpdated, {
							status: "failed",
							reference,
							error,
							...(where === undefined ? {} : { file: where.file }),
							...owner,
						});
					}

					// The files, then Project Settings and This Session, on the accounts this run already uses.
					const connections =
						credentials.broker === undefined
							? []
							: yield* credentials.broker.mcpConnections().pipe(Effect.orElseSucceed(() => []));
					const resolved = McpLayers.resolve(
						{
							servers: loadedSettings.mcp.servers,
							project: yield* mcpStore.project(location.project.id),
							session: yield* mcpStore.session(sessionId),
							connections,
						},
						yield* mcpStore.pins(threadId),
					);
					yield* mcpStore.pin(threadId, resolved.accounts);
					const effectiveSettings = {
						...loadedSettings,
						mcp: { ...loadedSettings.mcp, servers: resolved.servers },
					};

					const models = makeModels({
						sessionId,
						threadId,
						...(hostDir !== undefined ? { hostDir } : {}),
						declaredModels: loadedSettings.models,
						credentials,
						settings,
						...(multimodalUsage !== undefined ? { multimodalUsage } : {}),
					});

					const contributions = yield* setup(
						chosen.selection,
						{
							sessionId,
							threadId,
							sandbox,
							paths: global,
							location,
							settings: effectiveSettings,
							model: resolvedModel,
							models,
							events,
							config: {
								...(promptCustom === undefined ? {} : { promptCustom: resolver(promptCustom) }),
								...(promptSystemAppend === undefined
									? {}
									: { promptSystemAppend: resolver(promptSystemAppend) }),
							},
						},
						(servers) =>
							mcp.reconcile({
								sessionId,
								threadId,
								servers,
								// MCP servers run on the host, so only a host sandbox's directory exists for them.
								directory: sandbox.kind === "local" ? location.directory : undefined,
								space: {
									id: location.space.id,
									...(sandbox.kind === "local" ? { root: location.space.location } : {}),
								},
								hostDir,
								errors: loadedSettings.mcp.errors,
								loaded: agent.modelTools?.add,
							}),
						agent.modelTools,
					).pipe(Effect.mapError((cause) => new SnapshotError({ threadId, reason: cause.message, cause })));

					return {
						sessionId,
						threadId,
						sandbox,
						location,
						...contributions,
						prompt:
							agent.foundation === undefined
								? contributions.prompt
								: { ...contributions.prompt, foundation: agent.foundation },
						provider,
						model,
						resolvedModel,
						thinkingLevel,
						request,
						settings: configured.block,
						toolExecution,
						retry: loadedSettings.retry,
						...(maxTurns === undefined ? {} : { maxTurns }),
					} satisfies Snapshot;
				}),
			});
		}),
	);
};
