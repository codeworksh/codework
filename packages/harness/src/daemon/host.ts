/**
 * Runs space daemons: one instance of each builtin daemon per space, started on the first drain
 * that mounts the space and stopped after the space has been idle.
 *
 * Attribution: a thread's session events belong to a space from its drain's `space.mount.attached`
 * to its `space.mount.detached`. Those, and the mount events themselves, go to the space's daemons
 * in publish order.
 *
 * Reads never wake a sandbox. A daemon borrows the sandbox's I/O only while a drain holds it; when
 * the last drain of a space lets go with work still pending, the host keeps the sandbox borrowable
 * for one handover window, taken while that drain's lease is still held.
 */
import type { Daemon } from "@codeworksh/plugin/plugin";
import { SqlClient } from "effect/sql";
import {
	Cause,
	Clock,
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Queue,
	Schema,
	Scope,
} from "effect";
import * as Event from "../event/event.ts";
import * as EventList from "../event/list.ts";
import { EventSchema } from "../event/schema.ts";
import * as SandboxController from "../sandbox/control.ts";
import type { SandboxMountError, SandboxWakeError } from "../sandbox/errors.ts";
import { SandboxInstance } from "../sandbox/instance.ts";
import { SandboxIO } from "../sandbox/io.ts";
import * as Work from "./work.ts";
import { Detached, BudgetExceeded } from "@codeworksh/plugin/plugin/daemon";
import { DaemonCallError } from "@codeworksh/schema/daemon";

export { DaemonCallError };

export type WakeError = DaemonCallError | SandboxWakeError | SandboxMountError;

/** A daemon's `start` ran past its deadline; it is left out until the next mount. */
class DaemonStartTimeout extends Schema.TaggedError<DaemonStartTimeout>()("DaemonStartTimeout", {
	daemon: Schema.String,
}) {}

export interface CallInput {
	readonly plugin: string;
	readonly spaceId: string;
	readonly method: string;
	readonly input?: unknown;
}

export interface Interface {
	/** Call a running daemon's method; never starts an instance and never wakes a sandbox. */
	readonly call: (input: CallInput) => Effect.Effect<unknown, DaemonCallError>;
	/** Wake a space's sandbox if needed, ensure daemons are ready, and open a browse hold. */
	readonly wake: (spaceId: string) => Effect.Effect<void, WakeError>;
	/** The last event of each of `types` every space daemon published, for a client that subscribes now. */
	readonly last: (types: ReadonlySet<string>) => ReadonlyArray<EventSchema.Payload>;
	/** Immediately stop any running daemon instance for `spaceId` (e.g. before removing a worktree). */
	readonly stopSpace: (spaceId: string) => Effect.Effect<void>;
	/** Mark every running daemon's background work for `spaceId` so status updates immediately (e.g. after branch checkout). */
	readonly refreshSpace: (spaceId: string) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/daemon/host/Service") {}

export interface Options {
	readonly daemons: ReadonlyArray<Daemon.DaemonPlugin>;
	/** A space with no drain for this long stops its daemons. Default: 60 minutes. */
	readonly idleTimeout?: Duration.Input;
	/** How long a sandbox stays borrowable after its last drain let go with work pending. Default: 30 seconds. */
	readonly handover?: Duration.Input;
	/** How long a woken sandbox stays borrowable between interactive daemon calls. Default: 5 minutes. */
	readonly browseHoldDuration?: Duration.Input;
}

type Handler = (event: EventSchema.Payload) => Effect.Effect<void>;
type MethodHandler = (input: unknown) => Effect.Effect<unknown, Error | { readonly _tag: string }>;

interface Running {
	readonly daemon: Daemon.DaemonPlugin;
	readonly queue: Queue.Queue<EventSchema.Payload>;
	readonly handlers: Map<string, Array<Handler>>;
	readonly methods: Map<string, MethodHandler>;
	readonly works: Array<Work.Work>;
	started: boolean;
	/** Whether its start succeeded, once it is over. */
	readonly ready: Deferred.Deferred<boolean>;
	/** Events offered and not yet handled. */
	pending: number;
}

interface BrowseHold {
	readonly gen: number;
	readonly scope: Scope.Closeable;
	timerSeq: number;
	timer: Fiber.Fiber<void> | undefined;
}

interface Instance {
	readonly spaceId: string;
	readonly scope: Scope.Closeable;
	readonly plugins: Map<string, Running>;
	space: Daemon.SpaceInfo | undefined;
	env: SandboxInstance.ID | undefined;
	idle: Fiber.Fiber<void> | undefined;
	browseHold: BrowseHold | undefined;
}

const isDetached = Schema.is(Detached);

const POSIX_ERRNO = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "EEXIST", "ENOTEMPTY", "EINVAL"]);
const TRANSPORT_ERRNO = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EPIPE",
	"ENOTFOUND",
	"EHOSTUNREACH",
	"UND_ERR_SOCKET",
	"ERR_NETWORK",
]);
const DEAD_TRANSPORT_PATTERN =
	/sandbox.*(?:not running|not started|stopped|archived|offline|gone|unavailable|destroyed|deleted)|is the sandbox started|failed to resolve container ip|no ip address found|toolbox.*(?:not running|unavailable|stopped|failed)|failed to proxy|bad gateway|service unavailable|socket hang up|502|503|504|fetch failed|ECONNRESET|ECONNREFUSED/i;

const DEAD_TRANSPORT_NAMES = new Set([
	"DaytonaConnectionError",
	"DaytonaConnectionTimeoutError",
	"DaytonaBadGatewayError",
	"DaytonaServiceUnavailableError",
	"DaytonaGoneError",
	"DaytonaTimeoutError",
]);

/** Heuristic for a remote provider VM auto-stopping mid-call while a browseHold is open. */
const isDeadRemoteTransport = (cause: unknown): boolean => {
	let current: unknown = cause;
	for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
		if (typeof current === "object") {
			const record = current as Record<string, unknown>;
			if (typeof record.code === "string") {
				if (POSIX_ERRNO.has(record.code)) return false;
				if (TRANSPORT_ERRNO.has(record.code)) return true;
			}
			if (typeof record.name === "string" && DEAD_TRANSPORT_NAMES.has(record.name)) return true;
			const status =
				typeof record.statusCode === "number"
					? record.statusCode
					: typeof record.status === "number"
						? record.status
						: undefined;
			if (status === 502 || status === 503 || status === 504 || status === 410) return true;
			if (
				(record.source === "DAYTONA_PROXY" || record.source === "DAYTONA_API") &&
				status !== undefined &&
				status >= 400
			) {
				return true;
			}
			const text =
				current instanceof Error
					? current.message
					: typeof record.message === "string"
						? record.message
						: undefined;
			if (text !== undefined && DEAD_TRANSPORT_PATTERN.test(text)) return true;
			current = record.cause;
		} else if (typeof current === "string") {
			return DEAD_TRANSPORT_PATTERN.test(current);
		} else {
			break;
		}
	}
	return false;
};

const formatErrorMessage = (error: unknown, depth = 0): string => {
	if (depth > 6) return String(error);
	if (error instanceof Error && error.message !== "") return error.message;
	if (typeof error === "object" && error !== null) {
		const record = error as Record<string, unknown>;
		if (typeof record.message === "string" && record.message !== "") return record.message;
		if (record.cause !== undefined) return formatErrorMessage(record.cause, depth + 1);
	}
	return String(error);
};

const errorCodeOf = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;

const threadOf = (event: EventSchema.Payload): string | undefined => {
	const data: unknown = event.data;
	return typeof data === "object" && data !== null && "threadId" in data && typeof data.threadId === "string"
		? data.threadId
		: undefined;
};

export const layer = (options: Options) =>
	Layer.effect(
		Service,
		Effect.gen(function* () {
			const events = yield* Event.Service;
			const controller = yield* SandboxController.Controller;
			const sql = yield* SqlClient.SqlClient;
			const root = yield* Effect.scope;
			const idleTimeout = Duration.fromInputUnsafe(options.idleTimeout ?? "60 minutes");
			const handover = Duration.fromInputUnsafe(options.handover ?? "30 seconds");
			const browseHoldDuration = Duration.fromInputUnsafe(options.browseHoldDuration ?? "5 minutes");

			const instances = new Map<string, Instance>();
			const wakes = new Map<string, Deferred.Deferred<void, WakeError>>();
			let nextHoldGen = 0;
			/** The space each running thread's events belong to. */
			const threads = new Map<string, string>();
			/**
			 * Last published event per `spaceId \0 type`: `space_state`, read once here and written through on
			 * each publish, kept in memory because a subscriber reads it in the same step it registers.
			 */
			const lastEvents = new Map<string, EventSchema.Payload>();
			const definitions = new Map(
				options.daemons.flatMap((daemon) =>
					(daemon.events ?? []).map((definition) => [definition.type, definition]),
				),
			);
			const stored = yield* sql<{ spaceId: string; type: string; id: string; data: string }>`
				SELECT space_id, type, id, data FROM space_state
			`.pipe(Effect.orDie);
			for (const row of stored) {
				// A daemon no longer loaded, or one whose events changed shape, starts over at its next publish.
				const definition = definitions.get(row.type);
				if (definition === undefined) continue;
				const data = yield* Schema.decodeEffect(Schema.fromJsonString(definition.data))(row.data).pipe(
					Effect.option,
				);
				if (Option.isSome(data))
					lastEvents.set(`${row.spaceId}\0${row.type}`, {
						id: EventSchema.ID.make(row.id),
						type: row.type,
						data: data.value,
					});
			}

			const closeBrowseHold = (instance: Instance, expected?: BrowseHold): Effect.Effect<void> => {
				const hold = instance.browseHold;
				if (hold === undefined) return Effect.void;
				if (expected !== undefined && hold !== expected) return Effect.void;
				instance.browseHold = undefined;
				return Scope.close(hold.scope, Exit.void);
			};

			const armBrowseTimer = (instance: Instance, hold: BrowseHold, seq: number) =>
				Effect.sleep(browseHoldDuration).pipe(
					Effect.andThen(
						Effect.suspend(() =>
							instance.browseHold === hold && hold.timerSeq === seq
								? closeBrowseHold(instance, hold)
								: Effect.void,
						),
					),
					Effect.forkIn(hold.scope),
				);

			const openBrowseHold = (instance: Instance, env: SandboxInstance.ID) =>
				Effect.gen(function* () {
					yield* closeBrowseHold(instance);
					if (env === SandboxInstance.ID.local || instances.get(instance.spaceId) !== instance) return;
					const scope = Scope.forkUnsafe(instance.scope, "sequential");
					const revoked = Deferred.makeUnsafe<void>();
					let revokedNow = false;
					const hold: BrowseHold = { gen: ++nextHoldGen, scope, timerSeq: 0, timer: undefined };
					const taken = yield* controller
						.hold(env, {
							// Runs synchronously inside SandboxController.stop()'s gate when holds.delete(env) executes.
							onRevoke: () => {
								revokedNow = true;
								if (instance.browseHold === hold) instance.browseHold = undefined;
								Deferred.doneUnsafe(revoked, Effect.void);
							},
						})
						.pipe(
							Scope.provide(scope),
							Effect.as(true),
							Effect.catchCause(() => Effect.succeed(false)),
						);
					if (!taken || revokedNow || instances.get(instance.spaceId) !== instance) {
						return yield* Scope.close(scope, Exit.void);
					}
					yield* Effect.addFinalizer(() => Effect.sync(() => Deferred.doneUnsafe(revoked, Effect.void))).pipe(
						Scope.provide(scope),
					);
					yield* Deferred.await(revoked).pipe(
						Effect.andThen(Scope.close(scope, Exit.void)),
						Effect.forkIn(instance.scope),
					);
					// Arm the expiry timer BEFORE publishing `instance.browseHold` so concurrent `renewBrowseHold`
					// calls never observe `timer === undefined`.
					const seq = ++hold.timerSeq;
					hold.timer = yield* armBrowseTimer(instance, hold, seq);
					if (revokedNow || instances.get(instance.spaceId) !== instance) {
						return yield* Scope.close(scope, Exit.void);
					}
					instance.browseHold = hold;
				});

			const renewBrowseHold = (instance: Instance) =>
				Effect.gen(function* () {
					const hold = instance.browseHold;
					if (hold === undefined || instance.env === undefined) return;
					if (!(yield* controller.held(instance.env))) {
						yield* closeBrowseHold(instance, hold);
						return;
					}
					if (instance.browseHold !== hold) return;
					const prevTimer = hold.timer;
					hold.timer = undefined;
					const mySeq = ++hold.timerSeq;
					if (prevTimer !== undefined) yield* Fiber.interrupt(prevTimer);
					if (instance.browseHold !== hold || hold.timerSeq !== mySeq) return;
					if (!(yield* controller.held(instance.env))) {
						yield* closeBrowseHold(instance, hold);
						return;
					}
					const nextTimer = yield* armBrowseTimer(instance, hold, mySeq);
					if (instance.browseHold !== hold || hold.timerSeq !== mySeq) {
						yield* Fiber.interrupt(nextTimer);
						return;
					}
					hold.timer = nextTimer;
				});

			const singleFlightWake = (spaceId: string, run: Effect.Effect<void, WakeError>) =>
				Effect.suspend(() => {
					const existing = wakes.get(spaceId);
					if (existing !== undefined) return Deferred.await(existing);
					const deferred = Deferred.makeUnsafe<void, WakeError>();
					wakes.set(spaceId, deferred);
					const work = run.pipe(
						Effect.onExit((exit) =>
							Effect.uninterruptible(
								Effect.sync(() => {
									if (wakes.get(spaceId) === deferred) wakes.delete(spaceId);
								}).pipe(Effect.andThen(Deferred.done(deferred, exit))),
							),
						),
					);
					return Effect.forkIn(work, root).pipe(Effect.andThen(Deferred.await(deferred)));
				});

			const readable = (instance: Instance) =>
				instance.env === undefined ? Effect.succeed(false) : controller.held(instance.env);

			const io = (instance: Instance, space: Daemon.SpaceInfo, env: SandboxInstance.ID): Daemon.SpaceIO => ({
				attached: controller.held(env),
				use: (use, useOptions) => {
					const budget = Duration.fromInputUnsafe(useOptions?.budget ?? "20 seconds");
					const detachHold = () =>
						closeBrowseHold(instance).pipe(
							Effect.andThen(Effect.fail(new Detached({ spaceId: instance.spaceId }))),
						);
					return Effect.gen(function* () {
						const context = yield* Layer.build(controller.borrow(env, { cwd: space.location })).pipe(
							Effect.catchTag("SandboxNotHeldError", () =>
								instance.browseHold !== undefined
									? detachHold()
									: Effect.fail(new Detached({ spaceId: instance.spaceId })),
							),
							Effect.catchTags({
								SandboxUnavailError: (error) =>
									instance.browseHold !== undefined ? detachHold() : Effect.die(error),
								SandboxProviderError: (error) =>
									instance.browseHold !== undefined ? detachHold() : Effect.die(error),
								SandboxNotFoundError: Effect.die,
								SandboxDriverNotRegisteredError: Effect.die,
								SandboxRemovedError: Effect.die,
							}),
						);
						return yield* use({
							fs: Context.get(context, SandboxIO.FileSystem),
							shell: Context.get(context, SandboxIO.Shell),
						}).pipe(
							Effect.catchIf(
								(error) => env !== SandboxInstance.ID.local && isDeadRemoteTransport(error),
								() => detachHold(),
							),
						);
					}).pipe(
						Effect.scoped,
						Effect.timeoutOrElse({
							duration: budget,
							orElse: () =>
								Effect.fail(new BudgetExceeded({ spaceId: instance.spaceId, budget: Duration.format(budget) })),
						}),
					);
				},
			});

			const context = (
				instance: Instance,
				running: Running,
				space: Daemon.SpaceInfo,
				env: SandboxInstance.ID,
				/** The daemon's own scope: a start that fails closes it, and its work with it. */
				scope: Scope.Scope,
			) => {
				const ctx: Daemon.SpaceContext = {
					plugin: { id: running.daemon.id, options: {} },
					space,
					io: io(instance, space, env),
					events: {
						on: (definitions, handler) =>
							Effect.gen(function* () {
								const types = (Array.isArray(definitions) ? definitions : [definitions]).map(
									(definition: EventSchema.Definition) => definition.type,
								);
								const entry = handler as Handler;
								for (const type of types)
									running.handlers.set(type, [...(running.handlers.get(type) ?? []), entry]);
								yield* Effect.addFinalizer(() =>
									Effect.sync(() => {
										for (const type of types)
											running.handlers.set(
												type,
												(running.handlers.get(type) ?? []).filter((item) => item !== entry),
											);
									}),
								);
							}),
						publish: (definition, data) =>
							Effect.gen(function* () {
								const observedAt = yield* Clock.currentTimeMillis;
								const full = { ...data, spaceId: instance.spaceId, observedAt };
								// Checked before it reaches the bus: an event the feed cannot encode disconnects every client.
								const encoded = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(definition.data))(
									full,
								).pipe(
									Effect.option,
									Effect.tap((encoded) =>
										Option.isNone(encoded)
											? Effect.logWarning(
													`daemon ${running.daemon.id} published an invalid ${definition.type}`,
												)
											: Effect.void,
									),
								);
								if (Option.isNone(encoded)) return;
								// Kept before it publishes, so a client subscribing meanwhile gets it from the replay if
								// not live; a copy received twice is the same value. A space removed meanwhile keeps none.
								const id = EventSchema.ID.create();
								yield* sql`
									INSERT INTO space_state (space_id, type, id, data)
									SELECT ${instance.spaceId}, ${definition.type}, ${id}, ${encoded.value}
									WHERE EXISTS (SELECT 1 FROM space WHERE id = ${instance.spaceId})
									ON CONFLICT (space_id, type) DO UPDATE SET id = excluded.id, data = excluded.data
								`.pipe(
									Effect.catchCause((cause) =>
										Effect.logWarning(`daemon ${running.daemon.id} could not keep ${definition.type}`, cause),
									),
								);
								lastEvents.set(`${instance.spaceId}\0${definition.type}`, {
									id,
									type: definition.type,
									data: full,
								});
								yield* events
									.publish(definition, full as never, { id })
									.pipe(
										Effect.catchCause((cause) =>
											Effect.logWarning(
												`daemon ${running.daemon.id} could not publish ${definition.type}`,
												cause,
											),
										),
									);
							}),
					},
					work: (name, run) =>
						Effect.gen(function* () {
							const work = yield* Work.make({
								name: `${running.daemon.id}/${name}`,
								scope,
								readable: readable(instance),
								run,
							});
							running.works.push(work);
							yield* Effect.addFinalizer(() =>
								Effect.sync(() => {
									const index = running.works.indexOf(work);
									if (index !== -1) running.works.splice(index, 1);
								}),
							);
							return { mark: work.mark };
						}),
					handle: (method, handler) =>
						Effect.gen(function* () {
							running.methods.set(method, handler as MethodHandler);
							yield* Effect.addFinalizer(() => Effect.sync(() => running.methods.delete(method)));
						}),
				};
				return ctx;
			};

			const handle = (running: Running, event: EventSchema.Payload) =>
				Effect.forEach(running.handlers.get(event.type) ?? [], (handler) =>
					handler(event).pipe(
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning(`daemon ${running.daemon.id} failed on ${event.type}`, cause),
						),
					),
				).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							running.pending -= 1;
						}),
					),
				);

			/** The space's folder and env, read once per instance. */
			const resolve = (instance: Instance) =>
				Effect.gen(function* () {
					if (instance.space !== undefined && instance.env !== undefined)
						return Option.some({ space: instance.space, env: instance.env });
					const rows = yield* sql<{ id: string; projectId: string; location: string; env: string | null }>`
						SELECT id, project_id, location, env FROM space WHERE id = ${instance.spaceId} AND status = 'active'
					`;
					const row = rows[0];
					if (row === undefined) return Option.none();
					const env = SandboxInstance.ID.make(row.env ?? SandboxInstance.ID.local);
					const driver =
						env === SandboxInstance.ID.local
							? undefined
							: (yield* controller.get(env)).pipe(
									Option.map((info) => info.driver),
									Option.getOrElse(() => "unknown"),
								);
					instance.env = env;
					instance.space = {
						id: row.id,
						projectId: row.projectId,
						location: row.location,
						placement: driver === undefined ? { kind: "local" } : { kind: "remote", driver },
					};
					return Option.some({ space: instance.space, env });
				}).pipe(Effect.orDie);

			/**
			 * Starts one daemon in its own scope under the instance's. One that does not start (no space,
			 * a failed or hung `start`) is taken out with its queue, so the next mount tries again.
			 */
			const startDaemon = (instance: Instance, running: Running) =>
				Effect.gen(function* () {
					const scope = Scope.forkUnsafe(instance.scope, "sequential");
					const started = yield* Effect.gen(function* () {
						const found = yield* resolve(instance);
						if (Option.isNone(found)) return false;
						yield* running.daemon
							.start(context(instance, running, found.value.space, found.value.env, scope) as never)
							.pipe(
								Scope.provide(scope),
								Effect.timeoutOrElse({
									duration: "30 seconds",
									orElse: () => Effect.fail(new DaemonStartTimeout({ daemon: running.daemon.id })),
								}),
							);
						return true;
					}).pipe(
						Effect.catchCause((cause) =>
							Effect.logWarning(
								`daemon ${running.daemon.id} failed to start in space ${instance.spaceId}`,
								cause,
							).pipe(Effect.as(false)),
						),
					);
					if (!started) {
						if (instance.plugins.get(running.daemon.id) === running) instance.plugins.delete(running.daemon.id);
						yield* Deferred.succeed(running.ready, false);
						yield* Queue.shutdown(running.queue);
						return yield* Scope.close(scope, Exit.void);
					}
					running.started = true;
					yield* Deferred.succeed(running.ready, true);
					yield* Queue.take(running.queue).pipe(
						Effect.flatMap((event) => handle(running, event)),
						Effect.forever,
						Effect.forkIn(scope),
					);
				});

			/** The space's instance, created synchronously so two first mounts cannot make two. */
			const ensure = (spaceId: string) =>
				Effect.gen(function* () {
					let instance = instances.get(spaceId);
					if (instance === undefined) {
						instance = {
							spaceId,
							scope: Scope.forkUnsafe(root, "parallel"),
							plugins: new Map(),
							space: undefined,
							env: undefined,
							idle: undefined,
							browseHold: undefined,
						};
						instances.set(spaceId, instance);
					}
					const target = instance;
					for (const daemon of options.daemons) {
						if (target.plugins.has(daemon.id)) continue;
						const queue = yield* Queue.unbounded<EventSchema.Payload>();
						// Checked again: making the queue yielded, and another mount or stopSpace may have raced.
						if (instances.get(spaceId) !== target || target.plugins.has(daemon.id)) {
							yield* Queue.shutdown(queue);
							if (instances.get(spaceId) !== target) break;
							continue;
						}
						const running: Running = {
							daemon,
							queue,
							handlers: new Map(),
							methods: new Map(),
							works: [],
							started: false,
							ready: Deferred.makeUnsafe<boolean>(),
							pending: 0,
						};
						target.plugins.set(daemon.id, running);
						const fiber = yield* startDaemon(target, running).pipe(Effect.forkIn(target.scope));
						// If `target.scope` was closed concurrently, `forkIn` returns an already-interrupted
						// fiber whose body never runs — settle `ready` so `wake` / `startForCall` never hang.
						fiber.addObserver((exit) => {
							if (Exit.isFailure(exit)) {
								if (target.plugins.get(running.daemon.id) === running) {
									target.plugins.delete(running.daemon.id);
								}
								Deferred.doneUnsafe(running.ready, Effect.succeed(false));
							}
						});
					}
					return target;
				});

			const deliver = (instance: Instance, event: EventSchema.Payload) =>
				Effect.forEach(
					instance.plugins.values(),
					(running) => {
						// Before its handlers exist, everything is queued; after, only what it subscribed to.
						if (running.started && !running.handlers.has(event.type)) return Effect.void;
						running.pending += 1;
						return Queue.offer(running.queue, event).pipe(Effect.asVoid);
					},
					{ discard: true },
				);

			const settled = (instance: Instance) =>
				Effect.gen(function* () {
					for (const running of instance.plugins.values()) {
						if (running.pending > 0) return false;
						for (const work of running.works) if (!(yield* work.settled)) return false;
					}
					return true;
				});

			const stop = (instance: Instance) =>
				Effect.gen(function* () {
					// Its last events stay: a client subscribing later still sees how the space was, and how long ago.
					if (instances.get(instance.spaceId) === instance) instances.delete(instance.spaceId);
					const idle = instance.idle;
					instance.idle = undefined;
					if (idle !== undefined) yield* Fiber.interrupt(idle);
					yield* closeBrowseHold(instance);
					yield* Scope.close(instance.scope, Exit.void);
				});

			const occupied = (spaceId: string) => [...threads.values()].includes(spaceId);

			const scheduleIdle = (instance: Instance): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (instances.get(instance.spaceId) !== instance) return;
					if (instance.idle !== undefined) {
						const prev = instance.idle;
						instance.idle = undefined;
						yield* Fiber.interrupt(prev);
					}
					if (instances.get(instance.spaceId) !== instance) return;
					instance.idle = yield* Effect.sleep(idleTimeout).pipe(
						Effect.andThen(
							Effect.suspend(() => {
								instance.idle = undefined;
								if (instances.get(instance.spaceId) !== instance || occupied(instance.spaceId)) {
									return Effect.void;
								}
								// Pending work finishes first: it is waited for another idle period.
								// Fork `stop` in `root` so closing `instance.scope` does not self-deadlock this fiber.
								return settled(instance).pipe(
									Effect.flatMap((done) =>
										done ? stop(instance).pipe(Effect.forkIn(root), Effect.asVoid) : scheduleIdle(instance),
									),
								);
							}),
						),
						Effect.forkIn(instance.scope),
					);
				});

			/**
			 * Keeps the sandbox borrowable after the drain lets go, while work is pending. Taken here,
			 * inside the publish of `detached`, while that drain's lease is still held.
			 */
			const openHandover = (instance: Instance) =>
				Effect.gen(function* () {
					const found = yield* resolve(instance);
					if (Option.isNone(found) || found.value.env === SandboxInstance.ID.local) return;
					const env = found.value.env;
					const scope = yield* Scope.fork(root, "sequential");
					const taken = yield* controller.hold(env).pipe(
						Scope.provide(scope),
						Effect.as(true),
						Effect.catchCause(() => Effect.succeed(false)),
					);
					if (!taken) return yield* Scope.close(scope, Exit.void);
					yield* Effect.gen(function* () {
						yield* Effect.sleep("50 millis");
						while (!(yield* settled(instance))) yield* Effect.sleep("100 millis");
					}).pipe(
						Effect.timeoutOrElse({ duration: handover, orElse: () => Effect.void }),
						Effect.ensuring(Scope.close(scope, Exit.void)),
						Effect.forkIn(root),
					);
				});

			const onEvent = (event: EventSchema.Payload): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (event.type === EventList.SpaceMountAttached.type) {
						const data = event.data as EventList.SpaceMountAttached["data"];
						threads.set(data.threadId, data.spaceId);
						const instance = yield* ensure(data.spaceId);
						// Active run lease takes over from any browseHold.
						yield* closeBrowseHold(instance);
						if (instance.idle !== undefined) {
							yield* Fiber.interrupt(instance.idle);
							instance.idle = undefined;
						}
						yield* deliver(instance, event);
						for (const running of instance.plugins.values()) for (const work of running.works) yield* work.wake;
						return;
					}
					if (event.type === EventList.SpaceMountDetached.type) {
						const data = event.data as EventList.SpaceMountDetached["data"];
						const instance = instances.get(data.spaceId);
						threads.delete(data.threadId);
						if (instance === undefined) return;
						yield* deliver(instance, event);
						if (!occupied(data.spaceId)) {
							yield* openHandover(instance);
							yield* scheduleIdle(instance);
						}
						return;
					}
					const threadId = threadOf(event);
					if (threadId === undefined) return;
					const spaceId = threads.get(threadId);
					if (spaceId === undefined) return;
					const instance = instances.get(spaceId);
					if (instance !== undefined) yield* deliver(instance, event);
				}).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.void
							: Effect.logWarning("space daemon host failed on an event", cause),
					),
				);

			const unlisten = yield* events.listen(onEvent);
			yield* Effect.addFinalizer(() => unlisten);

			/** A space on this machine: reading it wakes nothing, so a call may start its daemons. */
			const local = (spaceId: string) =>
				sql<{ env: string | null }>`SELECT env FROM space WHERE id = ${spaceId} AND status = 'active'`.pipe(
					Effect.map(([row]) => row !== undefined && (row.env === null || row.env === SandboxInstance.ID.local)),
					Effect.orDie,
				);

			/** Starts a local space's daemons for a call, and stops them again once no run or call uses them. */
			const startForCall = (spaceId: string, plugin: string) =>
				Effect.gen(function* () {
					const instance = yield* ensure(spaceId);
					if (!occupied(spaceId)) yield* scheduleIdle(instance);
					const running = instance.plugins.get(plugin);
					if (running !== undefined) yield* Deferred.await(running.ready);
					return instance.plugins.get(plugin);
				});

			const awaitAllDaemons = (instance: Instance) =>
				Effect.forEach([...instance.plugins.values()], (running) => Deferred.await(running.ready), {
					discard: true,
				});

			const wake: Interface["wake"] = (spaceId) =>
				singleFlightWake(
					spaceId,
					Effect.gen(function* () {
						const rows = yield* sql<{ env: string | null }>`
							SELECT env FROM space WHERE id = ${spaceId} AND status = 'active'
						`.pipe(Effect.orDie);
						const row = rows[0];
						if (row === undefined) {
							return yield* new DaemonCallError({
								reason: "unavailable",
								message: `Space ${spaceId} is not active`,
							});
						}
						const env = SandboxInstance.ID.make(row.env ?? SandboxInstance.ID.local);
						if (env === SandboxInstance.ID.local) {
							const instance = yield* ensure(spaceId);
							if (!occupied(spaceId)) yield* scheduleIdle(instance);
							yield* awaitAllDaemons(instance);
							return;
						}
						const existing = instances.get(spaceId);
						if (existing !== undefined) yield* closeBrowseHold(existing);
						if (!(yield* controller.held(env))) {
							yield* controller.wake(env);
						}
						yield* controller.withMount(
							env,
							Effect.gen(function* () {
								const instance = yield* ensure(spaceId);
								yield* awaitAllDaemons(instance);
								for (const running of instance.plugins.values()) {
									for (const work of running.works) yield* work.wake;
								}
								yield* openBrowseHold(instance, env);
								if (!occupied(spaceId)) yield* scheduleIdle(instance);
							}),
						);
					}),
				);

			const call: Interface["call"] = (input) =>
				Effect.gen(function* () {
					let running = instances.get(input.spaceId)?.plugins.get(input.plugin);
					if ((running === undefined || !running.started) && (yield* local(input.spaceId)))
						running = yield* startForCall(input.spaceId, input.plugin);
					if (running === undefined || !running.started) {
						return yield* new DaemonCallError({
							reason: "unavailable",
							message: `No ${input.plugin} daemon is running in space ${input.spaceId}`,
						});
					}
					const method = running.daemon.methods?.[input.method];
					const handler = running.methods.get(input.method);
					if (method === undefined || handler === undefined) {
						return yield* new DaemonCallError({
							reason: "method_not_found",
							message: `The ${input.plugin} daemon has no method ${input.method}`,
						});
					}
					const decoded = yield* Schema.decodeEffect(method.input)(input.input ?? {}).pipe(
						Effect.mapError((error) => new DaemonCallError({ reason: "invalid_input", message: String(error) })),
					);
					const output = yield* handler(decoded).pipe(
						Effect.catchCause((cause) => {
							if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
							const error: unknown = Cause.squash(cause);
							if (isDetached(error))
								return Effect.fail(
									new DaemonCallError({
										reason: "detached",
										message: `Space ${input.spaceId} is not mounted`,
									}),
								);
							const code = errorCodeOf(error);
							return Effect.fail(
								new DaemonCallError({
									reason: "failed",
									...(code === undefined ? {} : { code }),
									message: formatErrorMessage(error),
								}),
							);
						}),
					);
					const encoded = yield* Schema.encodeUnknownEffect(method.output)(output).pipe(
						Effect.mapError((error) => new DaemonCallError({ reason: "invalid_output", message: String(error) })),
					);
					const instance = instances.get(input.spaceId);
					if (instance?.browseHold !== undefined) yield* renewBrowseHold(instance);
					return encoded;
				});

			const last: Interface["last"] = (types) => [...lastEvents.values()].filter((event) => types.has(event.type));

			const stopSpace: Interface["stopSpace"] = Effect.fn("DaemonHost.stopSpace")(function* (spaceId: string) {
				const instance = instances.get(spaceId);
				if (instance === undefined) return;
				if (instance.idle !== undefined) {
					yield* Fiber.interrupt(instance.idle);
					instance.idle = undefined;
				}
				yield* stop(instance);
			});

			const refreshSpace: Interface["refreshSpace"] = Effect.fn("DaemonHost.refreshSpace")(function* (
				spaceId: string,
			) {
				const instance = instances.get(spaceId);
				if (instance === undefined) return;
				for (const running of instance.plugins.values()) {
					for (const work of running.works) yield* work.mark;
				}
			});

			return Service.of({ call, wake, last, stopSpace, refreshSpace });
		}),
	);
