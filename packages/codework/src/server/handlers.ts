import { Model } from "@codeworksh/aikit";
import {
	Control,
	DaemonHost,
	Global,
	Event,
	EventList,
	EventRegistry,
	EventSchema,
	Mcp,
	McpBridge,
	McpConfig,
	McpLayers,
	McpStore,
	ModelCatalog,
	Project,
	PromptSchema,
	Sandbox,
	Session,
	SessionStore,
	Settings,
	SettingsFile,
	State,
	Store,
	Sync,
	TerminalManager,
	ThreadSchema,
	ThreadStore,
	Worktree,
} from "@codeworksh/harness/effect";
import { Machine } from "@codeworksh/schema/machine";
import { McpSchema } from "@codeworksh/schema/mcp";
import { DateTime, Effect, Option, Predicate, Queue, Schema, Stream } from "effect";
import { NodeServices } from "@effect/platform-node";
import * as MachineFile from "../machine/file.ts";
import * as MachineRelay from "../machine/relay.ts";
import * as Contract from "./contract.ts";
import {
	type HistoryEntry,
	type IndexItem,
	type LogSynced,
	type RuntimeConfig,
	type SandboxInfo,
	type SessionInfo,
	type LiveDelta,
	type QueuedPrompt,
	type ThreadInfo,
	type ThreadItem,
	type ThreadSummary,
	type UsageItem,
} from "./contract.ts";
import * as Envelope from "./envelope.ts";
import { type EncodingError, type EventEnvelope } from "./envelope.ts";
import * as Clones from "./clones.ts";
import * as ConnectorService from "../connector/service.ts";
import * as Door from "./door.ts";
import * as EventFeed from "./feed.ts";
import * as Host from "./host.ts";
import * as Identity from "./identity.ts";
import * as Iroh from "./iroh.ts";
import * as OAuth from "./oauth.ts";
import * as Pairing from "./pairing.ts";
import * as MessagePart from "./part.ts";
import * as Principal from "./principal.ts";
import * as Rows from "./rows.ts";

const isConnectError = Schema.is(Machine.ConnectError);

const toSandboxInfo = (info: Sandbox.Info): SandboxInfo => ({
	id: info.id,
	driver: info.driver,
	kind: info.kind,
	providerResourceId: info.providerResourceId,
	ownership: info.ownership,
	status: info.status,
	usage: info.usage,
	refCount: info.refCount,
	...(info.capabilities === undefined ? {} : { capabilities: info.capabilities }),
	createdAt: info.createdAt,
	updatedAt: info.updatedAt,
});

const toSessionInfo = (info: Session.Info): SessionInfo => ({
	id: info.id,
	spaceId: info.spaceId,
	slug: info.slug,
	directory: info.directory,
	...(info.hostDir === undefined ? {} : { hostDir: info.hostDir }),
	...(info.sandbox === undefined ? {} : { sandbox: toSandboxInfo(info.sandbox) }),
	...(info.project === undefined ? {} : { project: info.project }),
	...(info.tag === undefined ? {} : { tag: info.tag }),
	...(info.metadata === undefined ? {} : { metadata: info.metadata }),
	createdAt: info.createdAt,
	updatedAt: info.updatedAt,
	mainThreadId: info.mainThreadId,
});

const toThreadSummary = (info: Session.ThreadSummary): ThreadSummary => ({
	id: info.id,
	sessionId: info.sessionId,
	origin: info.origin,
	...(info.title === undefined ? {} : { title: info.title }),
	updatedAt: info.updatedAt,
	...(info.model === undefined ? {} : { model: info.model }),
	...(info.thinkingLevel === undefined ? {} : { thinkingLevel: info.thinkingLevel }),
	...(info.foundation === undefined ? {} : { foundation: info.foundation }),
	...(info.placement === undefined ? {} : { placement: info.placement }),
	usage: info.usage,
	runState: info.runState,
	...(info.runStateAt === undefined ? {} : { runStateAt: info.runStateAt }),
	...(info.lastRun === undefined ? {} : { lastRun: info.lastRun }),
	parked: info.parked,
	restarts: info.restarts,
	...(info.attempt === undefined ? {} : { attempt: info.attempt }),
	createdSeq: info.createdSeq,
	createdAt: info.createdAt,
});

const toThreadInfo = (info: Session.ThreadInfo): ThreadInfo => {
	const { sessionId: _, ...summary } = toThreadSummary(info);
	return { ...summary, session: toSessionInfo(info.session) };
};

const toIndexItem = (change: Sync.IndexChange): IndexItem => {
	switch (change._tag) {
		case "Session":
			return { _tag: "Session", session: toSessionInfo(change.session), rev: change.rev };
		case "Thread":
			return { _tag: "Thread", thread: toThreadSummary(change.thread), rev: change.rev };
		default:
			return change;
	}
};

const toUsageItem = (change: Sync.UsageChange): UsageItem => {
	if (change._tag === "Tally") {
		const { hour, threadId, sessionId, projectId, kind, name, count, rev } = change.tally;
		return { _tag: "Tally", hour, threadId, sessionId, projectId, kind, name, count, rev };
	}
	const row = change.usage;
	return {
		_tag: "Usage",
		hour: row.hour,
		threadId: row.threadId,
		sessionId: row.sessionId,
		projectId: row.projectId,
		provider: row.provider,
		model: row.model,
		thinking: row.thinking,
		requests: row.requests,
		tokens: {
			input: row.input,
			output: row.output,
			cacheRead: row.cacheRead,
			cacheWrite: row.cacheWrite,
			reasoning: row.reasoning,
		},
		cost: {
			total: row.cost,
			input: row.costInput,
			output: row.costOutput,
			cacheRead: row.costCacheRead,
			cacheWrite: row.costCacheWrite,
		},
		duration: row.duration,
		timed: row.timed,
		durations: row.durations,
		rev: row.rev,
	};
};

// Wire configs name only the keys they set, so `undefined` never reaches the harness under
// exactOptionalPropertyTypes. Creating takes choices only; `null` clears nothing there.
const runtimeInput = (runtime: RuntimeConfig | undefined): Session.RuntimeInput => ({
	...(runtime?.model == null ? {} : { model: runtime.model }),
	...(runtime?.thinkingLevel == null ? {} : { thinkingLevel: runtime.thinkingLevel }),
	...(runtime?.foundation == null ? {} : { foundation: runtime.foundation }),
});

// Assistant entry envelopes carry the provider and model that produced the reply.
const decodeReplyModel = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			provider: Schema.Struct({ id: Schema.String }),
			model: Schema.String,
		}),
	),
);
const replyModel = (data: string) =>
	Option.map(decodeReplyModel(data), (reply) => ({ provider: reply.provider.id, id: reply.model }));

// A failed reply's envelope keeps the provider's reason; it reads as the live failure does.
const decodeFailedReply = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			stopReason: Schema.Literal("error"),
			errorMessage: Schema.String,
			provider: Schema.Struct({ id: Schema.String }),
			model: Schema.String,
		}),
	),
);
const decodeStoredSkill = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ name: Schema.String, text: Schema.String })),
);

const replyError = (data: string) =>
	Option.map(decodeFailedReply(data), (reply) => `${reply.provider.id}/${reply.model}: ${reply.errorMessage}`);

/** A line entry for the wire; the harness's own entries (compactions, resets, notices) are left out. */
const toHistoryEntries = ({ entry, parts, size }: ThreadStore.HydratedEntry): ReadonlyArray<HistoryEntry> =>
	entry.type === "user" || entry.type === "assistant"
		? [
				{
					id: entry.id,
					threadId: entry.threadId,
					seq: entry.seq,
					role: entry.type,
					state: entry.state,
					createdAt: DateTime.toEpochMillis(entry.createdAt),
					updatedAt: DateTime.toEpochMillis(entry.updatedAt),
					// A part this schema does not render (a future aikit type) is skipped, not fatal.
					parts: parts.flatMap((part) => Option.toArray(MessagePart.decode(part.data))),
					size,
					...Option.match(entry.type === "assistant" ? replyModel(entry.data) : Option.none(), {
						onNone: () => ({}),
						onSome: (model) => ({ model }),
					}),
					...Option.match(entry.type === "assistant" ? replyError(entry.data) : Option.none(), {
						onNone: () => ({}),
						onSome: (error) => ({ error }),
					}),
				},
			]
		: [];

const toQueuedPrompt = (input: Extract<Sync.ThreadChange, { _tag: "Inbox" }>["prompt"]): QueuedPrompt => ({
	id: input.id,
	delivery: input.delivery,
	text: PromptSchema.Prompt.text(input.prompt),
	...(input.prompt.skills === undefined || input.prompt.skills.length === 0 ? {} : { skills: input.prompt.skills }),
	admittedSeq: input.admittedSeq,
	createdAt: DateTime.toEpochMillis(input.timeCreated),
});

const toThreadItems = (change: Sync.ThreadChange): ReadonlyArray<ThreadItem> =>
	change._tag === "Entry"
		? toHistoryEntries(change.entry).map((entry) => ({ _tag: "Entry", entry, rev: change.rev }))
		: [{ _tag: "Inbox", prompt: toQueuedPrompt(change.prompt), state: change.state, rev: change.rev }];

const deltaKinds: Partial<Record<string, LiveDelta["kind"]>> = {
	[EventList.LLMTextDelta.type]: "text",
	[EventList.LLMThinkingDelta.type]: "thinking",
};
const decodeDelta = Schema.decodeUnknownOption(
	Schema.Struct({ messageId: Schema.String, partIndex: Schema.Int, offset: Schema.Int, delta: Schema.String }),
);

/** A live text or thinking delta of the feed as a `thread.sync` item. */
const toDeltaItem = (envelope: EventEnvelope): ThreadItem | undefined => {
	const kind = deltaKinds[envelope.type];
	if (kind === undefined) return undefined;
	return Option.match(decodeDelta(envelope.data), {
		onNone: () => undefined,
		onSome: ({ messageId, partIndex, offset, delta }) => ({
			_tag: "Delta",
			delta: { entryId: messageId, partIndex, kind, offset, delta },
		}),
	});
};

/** The `Synced` of `index.sync` and `usage.sync`. */
const resynced = (head: Store.Head, reset: boolean) => ({
	_tag: "Synced" as const,
	storeId: head.id,
	rev: head.rev,
	boot: head.boot,
	...(reset ? { reset: true as const } : {}),
});

/** Bytes of entries a first `thread.sync` or a `thread.page` sends when the client names no budget. */
const defaultBudget = 1024 * 1024;

const threadInfo = (threadId: ThreadSchema.ID) => Session.threadInfo(threadId).pipe(Effect.map(toThreadInfo));

// RpcServer's request span has no level, so it is Debug and drops every Info span under it.
// Provisioning a sandbox is worth exporting, so it starts a trace of its own.
const exported = <A, E, R>(name: string, self: Effect.Effect<A, E, R>) =>
	self.pipe(Effect.withSpan(name, { level: "Info", root: true }));

const releaseOnFailure = (selection: Effect.Success<ReturnType<typeof Sandbox.resolve>> | undefined) =>
	selection?.created && selection.info !== undefined
		? Sandbox.stop(selection.info.id).pipe(Effect.catchCause(Effect.logError))
		: Effect.void;

/** A `session.log` item for the wire: a stored event as its envelope, or the replay marker. */
const toLogItem =
	(registry: Envelope.Registry) =>
	(item: Event.LogItem): Effect.Effect<EventEnvelope | LogSynced, EncodingError> =>
		Event.isSynced(item)
			? Effect.succeed(item)
			: Envelope.encode(item, registry).pipe(
					// Every stored type is a kernel durable one, which the registry always knows.
					Effect.catchTag("UnknownEventTypeError", Effect.die),
				);

export const layer = Contract.Api.toLayer(
	Effect.gen(function* () {
		const control = yield* Control.Service;
		const feed = yield* EventFeed.Service;
		const daemons = yield* DaemonHost.Service;
		const terminals = yield* TerminalManager.Service;
		const sessions = yield* SessionStore.Service;
		const threads = yield* ThreadStore.Service;
		const resolve = (ref: Control.ThreadRef) =>
			control.resolve(ref).pipe(Effect.map((thread) => ThreadSchema.ID.make(thread.id)));
		const state = yield* State.Service;
		const oauth = yield* OAuth.Service;
		const connectors = yield* ConnectorService.Service;
		const identity = yield* Identity.Service;
		const events = yield* Event.Service;
		const registry = yield* EventRegistry.Service;
		const mcp = yield* Mcp.Service;
		const mcpBridge = yield* McpBridge.Service;
		const host = yield* Host.Service;
		const clones = yield* Clones.Service;
		const store = yield* Store.Service;
		const global = yield* Global.Service;
		const pairing = yield* Pairing.Service;
		const iroh = yield* Iroh.Service;
		const connections = yield* Door.Connections;
		/** Forgets a device and ends its open connections; false when none has `id`. */
		const forget = (id: string) =>
			pairing
				.revoke(id)
				.pipe(Effect.tap(() => Effect.forEach(connections.device(id), connections.end, { discard: true })));
		const mcpControl = (operation: "connect" | "disconnect") =>
			Effect.fnUntraced(function* ({ server, ...ref }: Control.ThreadRef & { readonly server: string }) {
				return yield* mcp[operation](yield* resolve(ref), server);
			});

		const settings = yield* Settings.Service;
		const mcpStore = yield* McpStore.Service;
		/** The project's file is the one sessions in its main checkout read. */
		const settingsTarget = Effect.fnUntraced(function* (projectId: string | undefined, file: "settings" | "mcp") {
			if (projectId === undefined) return yield* settings.locate(undefined, file);
			const checkout = yield* Project.mainCheckout(projectId);
			if (checkout === undefined) return yield* new Project.ProjectCheckoutError({ projectId });
			return yield* settings.locate(checkout, file);
		});

		/** The files a project's or session's runs read, both soft layers and the vault, gathered for resolving. */
		const mcpInput = Effect.fnUntraced(function* (input: {
			readonly projectId?: string | undefined;
			readonly sessionId?: string | undefined;
			readonly directory?: string | undefined;
		}) {
			let projectId =
				input.projectId ?? (input.directory === undefined ? undefined : yield* mcpStore.projectAt(input.directory));
			if (input.projectId === undefined && input.directory !== undefined && projectId === undefined)
				return yield* new Project.ProjectNotFoundError({ projectId: input.directory });
			let mcp: { readonly servers: McpLayers.Input["servers"]; readonly errors: ReadonlyArray<string> };
			if (input.sessionId !== undefined) {
				const owner = yield* mcpStore.owner(input.sessionId);
				if (owner === undefined)
					return yield* new SessionStore.SessionNotFoundError({ sessionId: input.sessionId });
				projectId = owner.projectId;
				// The files as the session's own runs read them, from its host directory.
				mcp = (yield* settings.load(owner.hostDir)).mcp;
			} else {
				if (projectId === undefined) return yield* new Project.ProjectNotFoundError({ projectId: "" });
				const target = yield* settingsTarget(projectId, "mcp");
				mcp = yield* McpConfig.load({
					userDir: target.userDir,
					...(target.root === undefined ? {} : { root: target.root }),
				});
			}
			const layers: McpLayers.Input = {
				servers: mcp.servers,
				project: yield* mcpStore.project(projectId),
				session: input.sessionId === undefined ? undefined : yield* mcpStore.session(input.sessionId),
				connections: yield* connectors.mcpConnections().pipe(Effect.orElseSucceed(() => [])),
			};
			return { projectId, sessionId: input.sessionId, layers, errors: mcp.errors };
		});

		/** Project Settings, and This Session over it, as their rows and Add Connector offers. */
		const mcpView = Effect.fnUntraced(function* (gathered: Effect.Success<ReturnType<typeof mcpInput>>) {
			const { layers } = gathered;
			// A connector with no connection on this machine still shows its catalog name.
			const catalog = yield* connectors.catalog({}).pipe(
				Effect.map((all) => new Map(all.connectors.map((one) => [one.id, one.name]))),
				Effect.orElseSucceed(() => new Map<string, string>()),
			);
			const named = <A extends { readonly connector?: string | undefined; readonly title: string }>(one: A): A =>
				one.connector === undefined || layers.connections.some((conn) => conn.connectorId === one.connector)
					? one
					: { ...one, title: catalog.get(one.connector) ?? one.title };
			const view = (layer: McpLayers.Layer) => ({
				layer: layer === "project" ? layers.project : (layers.session ?? McpSchema.emptyLayer),
				rows: (layer === "project" ? McpLayers.projectRows(layers) : McpLayers.sessionRows(layers)).map(named),
				addable: McpLayers.addable(layers, layer).map(named),
			});
			return {
				projectId: gathered.projectId,
				project: view("project"),
				...(gathered.sessionId === undefined ? {} : { session: view("session") }),
				errors: gathered.errors,
			};
		});

		return Contract.Api.of({
			"server.info": Effect.fnUntraced(function* () {
				const head = yield* store.head;
				// Read per call, so a `codework machine register` made while the server runs shows without a
				// restart. An unreadable file reads as none: this is the health probe, and must still answer.
				const machine = yield* MachineFile.read(global.home).pipe(
					Effect.provide(NodeServices.layer),
					Effect.orElseSucceed(() => Option.none<MachineFile.Machine>()),
				);
				return {
					...identity,
					storeId: head.id,
					rev: head.rev,
					...(Option.isSome(machine) ? { machineId: machine.value.id } : {}),
					capabilities: { pty: yield* Sandbox.supportsPty() },
				};
			}),
			"index.sync": ({ after, boot }) =>
				Rows.resume(
					after,
					boot,
					(from, upto) =>
						Sync.index(from, upto, Rows.batch).pipe(
							Effect.map(({ items, next }) => ({
								items: items.map(toIndexItem),
								...(next === undefined ? {} : { next }),
							})),
						),
					resynced,
				),
			"usage.sync": ({ after, boot }) =>
				Rows.resume(
					after,
					boot,
					(from, upto) =>
						Sync.usage(from, upto, Rows.batch).pipe(
							Effect.map(({ items, next }) => ({
								items: items.map(toUsageItem),
								...(next === undefined ? {} : { next }),
							})),
						),
					resynced,
				),
			"auth.save": ({ credentials }) => oauth.save(credentials),
			"auth.status": ({ provider }) => oauth.status(provider),
			"auth.refresh": ({ provider }) => oauth.refresh(provider),
			"auth.logout": ({ provider }) => oauth.logout(provider),
			"session.create": Effect.fnUntraced(function* ({
				title,
				directory,
				hostDir,
				sandbox,
				runtime,
				project,
				branch,
				baseRef,
				worktree,
			}) {
				// Refused before anything is resolved, so no session starts on a half-cloned tree.
				if (hostDir !== undefined) yield* clones.guard(hostDir);
				if (sandbox === undefined && directory !== undefined) yield* clones.guard(directory);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.session.create", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				const handle = yield* Session.create({
					...(title === undefined ? {} : { title }),
					...(directory === undefined ? {} : { directory }),
					// Passed through as given, never defaulted to the server's own directory: a
					// session the client did not place has no project, which is a normal state.
					...(hostDir === undefined ? {} : { hostDir }),
					...(selected === undefined ? {} : { sandbox: selected }),
					...(project === undefined ? {} : { project }),
					...(branch === undefined ? {} : { branch }),
					...(baseRef === undefined ? {} : { baseRef }),
					...(worktree === undefined ? {} : { worktree }),
					...runtimeInput(runtime),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
				return toThreadInfo(yield* handle.main.info);
			}),
			"model.list": Effect.fnUntraced(function* ({ hostDir }) {
				const filter = hostDir === undefined ? {} : { hostDir };
				const settings = yield* Settings.Service;
				const loaded = yield* settings.load(hostDir);
				const providers = yield* ModelCatalog.available(filter);
				const chosen = yield* ModelCatalog.selected(loaded, hostDir);
				// Named from the whole catalog, so a default without credentials still reads as itself.
				const entry =
					chosen === undefined
						? undefined
						: (yield* ModelCatalog.effective(loaded.models, connectors))[chosen.provider]?.[chosen.id];
				return {
					providers: providers.flatMap((provider) => {
						const models = Object.values(provider.models);
						const first = models[0];
						return first === undefined
							? []
							: [
									{
										id: provider.id,
										name: first.provider.name,
										...(provider.icon !== undefined ? { icon: provider.icon } : {}),
										models: models.map((info) => ({
											id: info.id,
											name: info.name,
											thinkingLevels: Model.getSupportedThinkingLevels(info),
										})),
									},
								];
					}),
					...(chosen === undefined
						? {}
						: {
								default: {
									...chosen,
									thinkingLevel: loaded.model.thinkingLevel,
									...(entry === undefined ? {} : { name: entry.name, providerName: entry.provider.name }),
								},
							}),
				};
			}),
			"project.remote": Effect.fnUntraced(function* ({ projectId }) {
				const checkout = yield* Project.mainCheckout(projectId);
				const url = checkout === undefined ? undefined : yield* host.remote(checkout);
				return { url: url ?? null };
			}),
			"project.rename": Effect.fnUntraced(function* ({ projectId, name }) {
				const renamed = yield* Project.rename({ projectId, name });
				return { id: renamed.id, name: renamed.name };
			}),
			"settings.read": Effect.fnUntraced(function* ({ projectId, file }) {
				const target = yield* settingsTarget(projectId, file);
				const current = yield* SettingsFile.read(target.path);
				const problem = yield* Effect.flip(SettingsFile.check(target, current.source)).pipe(Effect.option);
				const parsed = SettingsFile.parse(current.source);
				// Below a project's file are the user's settings; below the user's, the defaults.
				const below =
					file !== "settings"
						? Option.none()
						: projectId === undefined
							? Option.some(Settings.defaults)
							: yield* settings.load(undefined).pipe(Effect.option);
				// The servers as sessions merge them, so a list drawn from this never disagrees with a run.
				const merged =
					file !== "mcp"
						? undefined
						: yield* McpConfig.load({
								userDir: target.userDir,
								...(target.root === undefined ? {} : { root: target.root }),
							});
				return {
					path: target.path,
					source: current.source,
					exists: current.exists,
					version: current.version,
					...("value" in parsed ? { value: parsed.value } : {}),
					...(Option.isSome(problem) ? { error: problem.value.detail } : {}),
					...(Option.isSome(below)
						? {
								inherited: {
									retry: below.value.retry,
									worktree: {
										directory: below.value.worktree.directory ?? global.worktrees,
										branchPrefix: below.value.worktree.branchPrefix,
										baseRef: below.value.worktree.baseRef,
										defaultMode: below.value.worktree.defaultMode,
									},
								},
							}
						: {}),
					...(merged === undefined
						? {}
						: {
								servers: merged.servers.map((server) => ({
									name: server.name,
									from: server.from,
									enabled: server.config.enabled !== false,
								})),
							}),
				};
			}),
			"settings.write": Effect.fnUntraced(function* ({ projectId, file, source, version }) {
				const target = yield* settingsTarget(projectId, file);
				return { version: yield* SettingsFile.replace(target, source, version) };
			}),
			"settings.set": Effect.fnUntraced(function* ({ projectId, file, at, value }) {
				const target = yield* settingsTarget(projectId, file);
				return { version: yield* SettingsFile.set(target, at, value) };
			}),
			"mcp.view": (input) => mcpInput(input).pipe(Effect.flatMap(mcpView)),
			"mcp.edit": Effect.fnUntraced(function* ({ projectId, sessionId, directory, edit }) {
				const gathered = yield* mcpInput(sessionId === undefined ? { projectId, directory } : { sessionId });
				const layer = sessionId === undefined ? "project" : "session";
				const next = McpLayers.edit(gathered.layers, layer, edit);
				if (typeof next === "string") return yield* new McpSchema.McpEditError({ message: next });
				if (sessionId === undefined) yield* mcpStore.setProject(gathered.projectId, next);
				else yield* mcpStore.setSession(sessionId, next);
				return yield* mcpView(
					yield* mcpInput(sessionId === undefined ? { projectId: gathered.projectId } : { sessionId }),
				);
			}),
			"mcp.bridge.attach": ({ name, exposure, timeout, description }) =>
				Stream.unwrap(
					Effect.gen(function* () {
						const connectionKey = yield* Principal.ConnectionKey;
						return mcpBridge.attach({
							name,
							connectionKey,
							...(exposure === undefined ? {} : { exposure }),
							...(timeout === undefined ? {} : { timeout }),
							...(description === undefined ? {} : { description }),
						});
					}),
				),
			"mcp.bridge.send": Effect.fnUntraced(function* ({ name, sessionId, message }) {
				const connectionKey = yield* Principal.ConnectionKey;
				return yield* mcpBridge.send({ name, connectionKey, sessionId, message });
			}),
			"plugin.reload": Effect.fnUntraced(function* () {
				return yield* state.reload;
			}),
			"session.link": Effect.fnUntraced(function* ({ sessionId, hostDir }) {
				const handle = yield* Session.link({ sessionId, hostDir: hostDir ?? null });
				return toSessionInfo(yield* handle.info);
			}),
			"session.relink": Effect.fnUntraced(function* ({ sessionId, threadId, sandbox, directory, worktree }) {
				if (sandbox === undefined && directory !== undefined) yield* clones.guard(directory);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.session.relink", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				const handle = yield* Session.relink({
					sessionId,
					...(threadId === undefined ? {} : { threadId }),
					...(selected === undefined ? {} : { sandbox: selected }),
					...(directory === undefined ? {} : { directory }),
					...(worktree === undefined ? {} : { worktree }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
				const thread = yield* handle.thread(threadId ?? ThreadSchema.MAIN);
				return toThreadInfo(yield* thread.info);
			}),
			"session.delete": Effect.fnUntraced(function* ({ sessionId }) {
				return { deleted: yield* Session.remove(sessionId) };
			}),
			"session.interrupt": Effect.fnUntraced(function* ({ sessionId }) {
				// Ack only: the wire answers "was there work to stop", and the caller
				// uses `thread.wait` when it needs cleanup to have finished.
				return { interrupted: yield* control.interruptSession(sessionId, { reason: "user" }) };
			}),
			"session.log": ({ sessionId, threadId, after, follow }) =>
				Stream.unwrap(
					Effect.gen(function* () {
						if (Option.isNone(yield* sessions.get(sessionId))) {
							return yield* new SessionStore.SessionNotFoundError({ sessionId });
						}
						return events
							.log({
								aggregateId: sessionId,
								follow: follow ?? false,
								...(after === undefined ? {} : { after }),
							})
							.pipe(
								Stream.filter(
									(item) =>
										threadId === undefined || Event.isSynced(item) || Envelope.ofThread(threadId)(item),
								),
								Stream.mapEffect(toLogItem(registry.get)),
							);
					}),
				),
			"thread.list": Effect.fnUntraced(function* ({ sessionId }) {
				const rows = yield* threads.list(sessionId);
				return yield* Effect.forEach(rows, (row) => threadInfo(ThreadSchema.ID.make(row.id)).pipe(Effect.orDie));
			}),
			"thread.info": Effect.fnUntraced(function* (ref) {
				return yield* threadInfo(yield* resolve(ref));
			}),
			"thread.configure": Effect.fnUntraced(function* ({ runtime, ...ref }) {
				const threadId = yield* resolve(ref);
				const change = {
					...(runtime.model === undefined ? {} : { model: runtime.model }),
					...(runtime.thinkingLevel === undefined ? {} : { thinkingLevel: runtime.thinkingLevel }),
					...(runtime.foundation === undefined ? {} : { foundation: runtime.foundation }),
				};
				if (Object.keys(change).length > 0) {
					yield* events.publish(EventList.ThreadConfigured, {
						sessionId: ref.sessionId,
						threadId,
						timestamp: yield* DateTime.now,
						change,
					});
				}
				return yield* threadInfo(threadId);
			}),
			"thread.fork": Effect.fnUntraced(function* ({ entryId, mode, worktree, ...ref }) {
				if (worktree !== undefined) {
					const found = yield* Session.get(ref.sessionId);
					if (Option.isNone(found)) {
						return yield* new SessionStore.SessionNotFoundError({ sessionId: ref.sessionId });
					}
					const target = yield* found.value.thread(ref.threadId ?? ThreadSchema.MAIN);
					const forked = yield* target.fork({
						entryId,
						...(mode === undefined ? {} : { mode }),
						worktree,
					});
					return {
						thread: toThreadInfo(yield* forked.thread.info),
						...(forked.text === undefined ? {} : { text: forked.text }),
					};
				}
				const forked = yield* threads.fork({
					threadId: yield* resolve(ref),
					entryId,
					...(mode === undefined ? {} : { mode }),
				});
				return {
					thread: yield* threadInfo(ThreadSchema.ID.make(forked.thread.id)),
					...(forked.text === undefined ? {} : { text: forked.text }),
				};
			}),
			"thread.history": Effect.fnUntraced(function* (ref) {
				return { entries: (yield* threads.line(yield* resolve(ref))).flatMap(toHistoryEntries) };
			}),
			"thread.queue": Effect.fnUntraced(function* (ref) {
				return { entries: (yield* control.pending(yield* resolve(ref))).map(toQueuedPrompt) };
			}),
			// The feed subscription is taken before the first read, so no delta after it is missed.
			"thread.sync": ({ after, budget, ...ref }) =>
				Stream.unwrap(
					Effect.gen(function* () {
						const threadId = yield* resolve(ref);
						const deltas = yield* feed.subscribe;
						const synced = (head: Store.Head, floor?: number): ThreadItem => ({
							_tag: "Synced",
							storeId: head.id,
							rev: head.rev,
							...(floor === undefined ? {} : { floor }),
						});
						const page = (from: Sync.Cursor, upto: number) =>
							Sync.thread(threadId, from, upto, Rows.batch).pipe(
								Effect.map(({ items, next }) => ({
									items: items.flatMap(toThreadItems),
									...(next === undefined ? {} : { next }),
								})),
							);
						const rows =
							after === undefined
								? Rows.watch(
										(head) =>
											Stream.fromEffect(Sync.open(threadId, budget ?? defaultBudget, Rows.batch)).pipe(
												Stream.flatMap(({ items, floor }) =>
													Stream.fromIterable([...items.flatMap(toThreadItems), synced(head, floor)]),
												),
											),
										page,
										synced,
									)
								: Rows.follow(after, page, synced);
						return rows.pipe(
							Stream.merge(
								deltas.pipe(
									Stream.filter(Envelope.ofThread(threadId)),
									Stream.map(toDeltaItem),
									Stream.filter(Predicate.isNotUndefined),
								),
							),
						);
					}),
				),
			"thread.page": Effect.fnUntraced(function* ({ before, limit, budget, ...ref }) {
				const entries = yield* threads.linePage({
					threadId: yield* resolve(ref),
					before,
					limit,
					budget: budget ?? defaultBudget,
				});
				return { entries: entries.toReversed().flatMap(toHistoryEntries) };
			}),
			"thread.prompt": Effect.fnUntraced(function* ({ text, skills, delivery, id, ...ref }) {
				const admitted = yield* control.prompt({
					...ref,
					prompt: PromptSchema.Prompt.fromText(text, skills),
					...(delivery === undefined ? {} : { delivery }),
					...(id === undefined ? {} : { id }),
				});
				return { threadId: admitted.threadId };
			}),
			"thread.interrupt": Effect.fnUntraced(function* (ref) {
				// Ack only: the wire answers "was there work to stop", and the caller
				// uses `thread.wait` when it needs cleanup to have finished.
				return { interrupted: yield* control.interrupt(yield* resolve(ref), { reason: "user" }) };
			}),
			"thread.cancel": Effect.fnUntraced(function* ({ messageId, ...ref }) {
				return { cancelled: yield* control.cancel(yield* resolve(ref), messageId) };
			}),
			"thread.update": Effect.fnUntraced(function* ({ messageId, delivery, text, skills, ...ref }) {
				const threadId = yield* resolve(ref);
				let prompt: PromptSchema.Prompt | undefined;
				if (text !== undefined && skills !== undefined) {
					prompt = PromptSchema.Prompt.fromText(text, skills);
				} else if (text !== undefined || skills !== undefined) {
					const current = (yield* control.pending(threadId)).find((item) => item.id === messageId);
					if (current === undefined) return { updated: false };
					const normalized = PromptSchema.normalizeSkills(skills ?? current.prompt.skills);
					prompt = PromptSchema.Prompt.make({
						parts: text !== undefined ? [{ type: "text", text }] : current.prompt.parts,
						...(normalized.length === 0 ? {} : { skills: normalized }),
					});
				}
				const updated = yield* control.update(threadId, messageId, {
					...(delivery === undefined ? {} : { delivery }),
					...(prompt === undefined ? {} : { prompt }),
				});
				return { updated };
			}),
			"thread.message": Effect.fnUntraced(function* ({ messageId, ...ref }) {
				// Scoped to the thread's line: an entry id is global, and a client should not learn
				// about conversations it did not ask for. An inherited prompt is in the thread's.
				const line = yield* threads.line(yield* resolve(ref));
				return { found: line.some(({ entry }) => entry.id === messageId) };
			}),
			"thread.skill": Effect.fnUntraced(function* ({ entryId, name, ...ref }) {
				const line = yield* threads.line(yield* resolve(ref));
				const found = line.find(({ entry }) => entry.id === entryId);
				if (found === undefined || found.entry.type !== "user") return {};
				for (const part of found.parts) {
					if (part.type !== "skill") continue;
					const parsed = decodeStoredSkill(part.data);
					if (Option.isSome(parsed) && parsed.value.name === name) {
						return { text: parsed.value.text, createdAt: DateTime.toEpochMillis(found.entry.createdAt) };
					}
				}
				return {};
			}),
			"thread.wait": Effect.fnUntraced(function* (ref) {
				yield* control.wait(yield* resolve(ref));
			}),
			"mcp.connect": mcpControl("connect"),
			"mcp.disconnect": mcpControl("disconnect"),
			"machine.info": () => MachineRelay.status(global.home).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
			"machine.rename": ({ givenName }) =>
				MachineRelay.rename(global.home, givenName).pipe(
					// The relay hears the new name now rather than on the next beat; a miss is retried then.
					Effect.tap(() =>
						iroh.homeRelayUrl.pipe(
							Effect.flatMap((irohRelayUrl) =>
								MachineRelay.heartbeat(global.home, {
									irohRelayUrl,
									onRevoked: connections.endAllActors,
								}),
							),
							Effect.provide(NodeServices.layer),
							Effect.ignore,
							Effect.forkDetach,
						),
					),
					Effect.provide(NodeServices.layer),
					Effect.orDie,
				),
			"machine.disconnect": () =>
				connections.endAllActors.pipe(
					Effect.andThen(MachineRelay.disconnect(global.home)),
					Effect.flatMap(({ revoked }) =>
						MachineRelay.status(global.home).pipe(Effect.map((status) => ({ status, revoked }))),
					),
					Effect.provide(NodeServices.layer),
					Effect.catchIf(
						(error) => !isConnectError(error),
						(error) =>
							Effect.fail(new Machine.ConnectError({ message: `Could not disconnect: ${String(error)}` })),
					),
				),
			"machine.connect": ({ challenge }) =>
				Stream.callback<Machine.ConnectEvent, Machine.ConnectError>((queue) =>
					MachineRelay.connect({
						home: global.home,
						challenge,
						onCode: (userCode) => Queue.offer(queue, { _tag: "Code", userCode }).pipe(Effect.asVoid),
					}).pipe(
						// Relay sees it online now rather than on the next beat; a miss is retried then.
						Effect.tap(() =>
							iroh.homeRelayUrl.pipe(
								Effect.flatMap((irohRelayUrl) =>
									MachineRelay.heartbeat(global.home, {
										irohRelayUrl,
										onRevoked: connections.endAllActors,
									}),
								),
								Effect.provide(NodeServices.layer),
								Effect.ignore,
								Effect.forkDetach,
							),
						),
						Effect.flatMap((connected) => Queue.offer(queue, { _tag: "Connected", connected })),
						Effect.andThen(Queue.end(queue)),
						Effect.provide([MachineRelay.Client.layer, NodeServices.layer]),
						Effect.catch((error) =>
							Queue.fail(
								queue,
								isConnectError(error)
									? error
									: new Machine.ConnectError({ message: `Could not connect: ${String(error)}` }),
							),
						),
						Effect.forkScoped,
					),
				),
			"device.pair": () =>
				Principal.local(
					Effect.gen(function* () {
						const issued = yield* pairing.code;
						const irohRelayUrl = yield* iroh.homeRelayUrl;
						return { ...issued, irohRelayUrl };
					}),
				),
			"device.list": () => Principal.local(pairing.list),
			"device.revoke": ({ id }) => Principal.local(Effect.map(forget(id), (applied) => ({ applied }))),
			"device.leave": () =>
				Effect.gen(function* () {
					const caller = yield* Principal.Current;
					if (caller.kind !== "device")
						return yield* new Principal.Forbidden({ message: "This computer has no pairing to leave" });
					yield* forget(caller.id);
				}),
			"host.info": () => Effect.succeed(host.info),
			"host.browse": ({ path }) => host.browse(path),
			"host.create": ({ name }) => host.create(name),
			"host.add": ({ path }) => host.add(path),
			"host.clone": (input) => clones.start(input),
			"host.clones": () => clones.stream,
			"host.cancel": ({ path }) => clones.cancel(path).pipe(Effect.map((applied) => ({ applied }))),
			"host.retry": ({ path }) => clones.retry(path).pipe(Effect.map((applied) => ({ applied }))),
			"host.discard": ({ path }) => clones.discard(path),
			"git.branches": Effect.fnUntraced(function* ({ directory, sandbox }) {
				if (sandbox === undefined) yield* clones.guard(directory);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.git.branches", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				return yield* Worktree.branches({
					directory,
					...(selected === undefined ? {} : { sandbox: selected }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
			}),
			"git.checkout": Effect.fnUntraced(function* ({ directory, branch, create, startPoint, sandbox }) {
				if (sandbox === undefined) yield* clones.guard(directory);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.git.checkout", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				return yield* Worktree.checkout({
					directory,
					branch,
					...(create === undefined ? {} : { create }),
					...(startPoint === undefined ? {} : { startPoint }),
					...(selected === undefined ? {} : { sandbox: selected }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
			}),
			"worktree.list": Effect.fnUntraced(function* ({ projectId, directory, sandbox }) {
				if (sandbox === undefined && directory !== undefined) yield* clones.guard(directory);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.worktree.list", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				return yield* Worktree.list({
					...(projectId === undefined ? {} : { projectId }),
					...(directory === undefined ? {} : { directory }),
					...(selected === undefined ? {} : { sandbox: selected }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
			}),
			"worktree.refresh": Effect.fnUntraced(function* ({ projectId, directory, sandbox }) {
				if (sandbox === undefined && directory !== undefined) yield* clones.guard(directory);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.worktree.refresh", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				return yield* Worktree.refresh({
					...(projectId === undefined ? {} : { projectId }),
					...(directory === undefined ? {} : { directory }),
					...(selected === undefined ? {} : { sandbox: selected }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
			}),
			"worktree.create": Effect.fnUntraced(function* ({
				directory,
				hostDir,
				baseRef,
				branch,
				name,
				startFromRemote,
				attachExisting,
				sandbox,
			}) {
				if (sandbox === undefined) yield* clones.guard(directory);
				if (hostDir !== undefined) yield* clones.guard(hostDir);
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.worktree.create", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				const created = yield* Worktree.create({
					directory,
					...(hostDir === undefined ? {} : { hostDir }),
					...(baseRef === undefined ? {} : { baseRef }),
					...(branch === undefined ? {} : { branch }),
					...(name === undefined ? {} : { name }),
					...(startFromRemote === undefined ? {} : { startFromRemote }),
					...(attachExisting === undefined ? {} : { attachExisting }),
					...(selected === undefined ? {} : { sandbox: selected }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
				return {
					spaceId: created.spaceId,
					projectId: created.projectId,
					directory: created.directory,
					name: created.name,
					...(created.branch === undefined ? {} : { branch: created.branch }),
					...(created.baseRef === undefined ? {} : { baseRef: created.baseRef }),
				};
			}),
			"worktree.remove": Effect.fnUntraced(function* ({ spaceId, directory, force, deleteBranch, sandbox }) {
				const selection =
					sandbox === undefined ? undefined : yield* exported("Server.worktree.remove", Sandbox.resolve(sandbox));
				const selected = selection?.info;
				return yield* Worktree.remove({
					...(spaceId === undefined ? {} : { spaceId }),
					...(directory === undefined ? {} : { directory }),
					...(force === undefined ? {} : { force }),
					...(deleteBranch === undefined ? {} : { deleteBranch }),
					...(selected === undefined ? {} : { sandbox: selected }),
				}).pipe(Effect.onError(() => releaseOnFailure(selection)));
			}),
			"github.status": () => host.status(),
			"github.lookup": ({ repository }) => host.lookup(repository),
			"sandbox.drivers": Effect.fnUntraced(function* () {
				const drivers = yield* Sandbox.drivers();
				return drivers.map(({ name, kind, capabilities }) => ({
					name,
					kind,
					capabilities: { pty: capabilities.pty === true },
				}));
			}),
			"sandbox.list": Effect.fnUntraced(function* () {
				return (yield* Sandbox.list()).map(toSandboxInfo);
			}),
			"sandbox.create": Effect.fnUntraced(function* ({ driver }) {
				return toSandboxInfo(yield* exported("Server.sandbox.create", Sandbox.create({ driver })));
			}),
			"sandbox.register": Effect.fnUntraced(function* ({ driver, providerResourceId }) {
				return toSandboxInfo(yield* Sandbox.register({ driver, providerResourceId }));
			}),
			"sandbox.stop": Effect.fnUntraced(function* ({ sandboxId }) {
				yield* Sandbox.stop(sandboxId);
			}),
			// Acquiring the feed subscription is the readiness barrier: `server.connected`
			// is only emitted once this client is registered, so a prompt admitted after
			// it cannot land in the gap.
			"event.subscribe": ({ threadId, types }) => {
				const only = types === undefined ? undefined : new Set(types);
				return Stream.unwrap(
					feed
						.filtered(
							{
								...(only === undefined ? {} : { types: only }),
								...(threadId === undefined ? {} : { threadId }),
							},
							only === undefined ? undefined : () => daemons.last(only),
						)
						.pipe(
							Effect.map((events) =>
								Stream.make({ id: EventSchema.ID.create(), type: Envelope.Connected.type, data: {} }).pipe(
									Stream.concat(events),
								),
							),
						),
				);
			},
			"connectors.catalog": (input) => connectors.catalog(input),
			"connections.list": (input) => connectors.list(input),
			"connections.get": ({ ref }) => connectors.get(ref),
			"connections.create": (input) => connectors.create(input),
			"connections.createCustom": (input) => connectors.createCustom(input),
			"connections.update": (input) => connectors.update(input),
			"connections.updateCustom": (input) => connectors.updateCustom(input),
			"connections.remove": ({ ref }) => connectors.remove(ref).pipe(Effect.map((removed) => ({ removed }))),
			"connections.setApiKey": ({ ref, apiKey }) => connectors.setApiKey(ref, apiKey),
			"connections.disconnect": ({ ref }) => connectors.disconnect(ref),
			"connections.oauth.start": (input) => connectors.oauthStart(input),
			"connections.oauth.finish": (input) => connectors.oauthFinish(input),
			"connections.oauth.deviceStart": (input) => connectors.deviceStart(input),
			"connections.oauth.devicePoll": ({ state }) => connectors.devicePoll(state),
			"daemon.call": (input) => daemons.call(input),
			"daemon.wake": ({ spaceId }) => daemons.wake(spaceId),
			"terminal.wake": ({ spaceId }) => terminals.wake(spaceId),
			"terminal.open": (input) => terminals.open(input),
			"terminal.list": ({ spaceId }) => terminals.list(spaceId),
			"terminal.attach": (input) => terminals.attach(input),
			"terminal.write": (input) => terminals.write(input),
			"terminal.resize": (input) => terminals.resize(input),
			"terminal.clear": ({ terminalId }) => terminals.clear(terminalId),
			"terminal.restart": (input) => terminals.restart(input),
			"terminal.close": ({ terminalId }) => terminals.close(terminalId).pipe(Effect.map((closed) => ({ closed }))),
		});
	}),
);
