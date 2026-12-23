import { readTopics, SyncChanged, syncTopics } from "@codeworksh/contract";
import { Bus, Codework, defineBackend, handle, type LineThread, Sync } from "@codeworksh/widget/backend";
import { AbsolutePath } from "@codeworksh/schema/common";
import { MessageID, SessionID, ThreadID } from "@codeworksh/schema/ids";
import { LiveDelta, QueuedPrompt, stopping, UNTITLED } from "@codeworksh/widget/codework";
import type { Event } from "@codeworksh/widget/event";
import { Deferred, Effect, Fiber, Option, Result, Schema, Stream } from "effect";

import {
	Cancel,
	type Cancelled,
	Change,
	Configure,
	Create,
	type Created,
	Follow,
	type FollowReply,
	Fork,
	type Forked,
	Info,
	Interrupt,
	Json,
	Page,
	Prompt,
	Relink,
	type Reply,
	SkillRequest,
	type SkillSnapshot,
	threadKey,
	topics,
	type ThreadRef,
	type Update,
	type Window,
} from "./schema.ts";

/** Why the last run failed, while no other has started. */
const failureOf = ({ runState, lastRun }: LineThread): Info["failure"] => {
	const error = lastRun?.error;
	if (runState !== "idle" || lastRun?.outcome !== "failed" || error === undefined) return undefined;
	if (error._tag === "failed") return { kind: error.error.type, message: error.error.message };
	if (error._tag === "runFailed") return { kind: error.reason, message: error.message };
	return undefined;
};

// Metadata follows the addressed thread; placement and project belong to its session.
const toInfo = (thread: LineThread): Info => {
	const failure = failureOf(thread);
	return {
		title: thread.title ?? UNTITLED,
		machineId: thread.machineId,
		spaceId: thread.spaceId,
		directory: thread.directory,
		...(thread.spaceKind === undefined ? {} : { spaceKind: thread.spaceKind }),
		...(thread.spaceStatus === undefined ? {} : { spaceStatus: thread.spaceStatus }),
		updated: thread.updatedAt,
		runState: thread.runState,
		stopping: stopping(thread),
		parked: thread.parked,
		project: thread.project,
		...(thread.hostDir === undefined ? {} : { hostDir: thread.hostDir }),
		...(thread.thinkingLevel === undefined ? {} : { thinkingLevel: thread.thinkingLevel }),
		...(thread.model === undefined ? {} : { model: thread.model }),
		...(failure === undefined ? {} : { failure }),
	};
};

const sameInfo = Schema.toEquivalence(Info);
const sameQueue = Schema.toEquivalence(Schema.Array(QueuedPrompt));

const decodeChanged = Schema.decodeUnknownOption(SyncChanged);
const decodeDelta = Schema.decodeUnknownOption(LiveDelta);

const describe = (error: { readonly _tag: string }) => {
	if (
		(error._tag === "Server.HostError" ||
			error._tag === "HostError" ||
			error._tag === "Worktree.WorktreeError" ||
			error._tag === "RelinkError") &&
		"message" in error
	) {
		return String(error.message);
	}
	if (error._tag === "SettingsError" && "detail" in error) return String(error.detail);
	switch (error._tag) {
		case "SessionNotFoundError":
			return "This session no longer exists.";
		case "ThreadNotFoundError":
			return "This thread no longer exists.";
		case "PromptConflictError":
			return "That message was already sent.";
		case "ForkError":
			return "The conversation cannot be forked at that message.";
		case "Location.DirectoryNotFoundError":
			return "That folder no longer exists.";
		case "Location.NotDirectoryError":
			return "That path is not a folder.";
		case "RpcClientError":
		case "Server.CodeworkUnavailable":
			return "The CodeWork server is not reachable.";
		case "SchemaError":
			return "The request contains an invalid path or identifier.";
		default:
			return error._tag.startsWith("Sandbox") ? "The sandbox could not start." : "The session could not start.";
	}
};

const decodePath = Schema.decodeEffect(AbsolutePath);
const decodeSessionId = Schema.decodeEffect(SessionID);
const decodeThreadId = Schema.decodeEffect(ThreadID);

const encodeReply = Schema.encodeEffect(Json.Reply);
const encodeCancelled = Schema.encodeEffect(Json.Cancelled);
const encodeCreated = Schema.encodeEffect(Json.Created);
const encodeForked = Schema.encodeEffect(Json.Forked);
const encodeSkillSnapshot = Schema.encodeEffect(Json.SkillSnapshot);
const encodeWindow = Schema.encodeEffect(Json.Window);
const encodeFollowReply = Schema.encodeEffect(Json.FollowReply);
const encodeUpdate = Schema.encodeEffect(Json.Update);

/**
 * Follows threads for their views over the app's synced copy: a follow opens the thread's sync,
 * pages read the copy (fetching below its floor), and the sync's notices and live deltas for the
 * thread are forwarded on its topic. Commands go to the machine the session is on. A follow that
 * names no thread is the session's main thread.
 */
export const session = defineBackend({
	package: "codework",
	run: Effect.gen(function* () {
		const bus = yield* Bus;
		const codework = yield* Codework;
		const sync = yield* Sync;
		const scope = yield* Effect.scope;

		/** Each followed thread by its {@link threadKey}: the thread it named, and its head as last published. */
		const open = new Map<
			string,
			{ readonly sessionId: string; readonly threadId: string; info: Info; queued: ReadonlyArray<QueuedPrompt> }
		>();
		const following = new Map<string, Deferred.Deferred<Reply>>();

		/** The RPC address: the concrete thread once known, else the request (`threadId` absent is the main thread). */
		const addressed = (ref: ThreadRef) => {
			const threadId = ref.threadId ?? open.get(threadKey(ref))?.threadId;
			return threadId === undefined
				? Effect.map(decodeSessionId(ref.sessionId), (sessionId) => ({ sessionId }))
				: Effect.all({ sessionId: decodeSessionId(ref.sessionId), threadId: decodeThreadId(threadId) });
		};

		const publish = Effect.fnUntraced(function* (key: string, update: Update, ephemeral = false) {
			const payload = yield* encodeUpdate(update).pipe(Effect.orDie);
			yield* bus.publish({ topic: topics.thread(key), payload, ...(ephemeral ? { ephemeral: true } : {}) });
		});

		/** The bus head now: a page read after it is followed by every update published past it. */
		const head = bus
			.subscribe({ topics: [] })
			.pipe(Stream.runHead, Effect.map(Option.match({ onNone: () => 0, onSome: (item) => item.seq ?? 0 })));

		/**
		 * The thread's head as app.db holds it, or which of session and thread is gone: deleted, or
		 * still missing once its machine's index has reached the head it had when asked.
		 */
		const arrival = (ref: ThreadRef) =>
			Effect.gen(function* () {
				const read = sync.line({ ...ref, limit: 0 }).pipe(Effect.result);
				let found = yield* read;
				// Not held yet: a row the machine wrote before now (a session just created) lands by the
				// time its index reaches the head; one still missing then does not exist.
				if (Result.isFailure(found) && found.failure.removed !== true) {
					yield* sync.settle(ref.sessionId);
					found = yield* read;
				}
				if (Result.isSuccess(found)) return Result.succeed(found.success);
				if (found.failure.removed === true || ref.threadId === undefined) return Result.fail("session" as const);
				const session = yield* sync.line({ sessionId: ref.sessionId, limit: 0 }).pipe(Effect.result);
				return Result.fail(Result.isSuccess(session) ? ("thread" as const) : ("session" as const));
			});

		/** Publishes the thread's info and queue where they changed since last published. */
		const refresh = (key: string) =>
			Effect.gen(function* () {
				const followed = open.get(key);
				if (followed === undefined) return;
				const line = yield* sync.line({ ...followed, limit: 0 }).pipe(Effect.option);
				if (Option.isNone(line)) return;
				const info = toInfo(line.value.thread);
				if (!sameInfo(followed.info, info)) {
					followed.info = info;
					yield* publish(key, { _tag: "Info", info });
				}
				if (!sameQueue(followed.queued, line.value.inbox)) {
					followed.queued = line.value.inbox;
					yield* publish(key, { _tag: "Queue", queued: line.value.inbox });
				}
			});

		/** Forwards a sync notice or delta for the followed thread as the updates its view applies. */
		const forward = Effect.fnUntraced(function* (key: string, event: Event) {
			const followed = open.get(key);
			if (followed === undefined) return;
			if (event.topic !== syncTopics.changed) {
				const delta = decodeDelta(event.payload);
				if (Option.isSome(delta)) {
					yield* bus.publish({
						topic: topics.thread(key),
						payload: { _tag: "Delta", delta: delta.value },
						ephemeral: true,
					});
				}
				return;
			}
			const notice = Option.getOrUndefined(decodeChanged(event.payload));
			if (notice === undefined) return;
			const detail = notice.threadId === followed.threadId;
			// Messages first, so a promoted prompt is in the conversation before it leaves the queue. A
			// draft is a checkpoint the next one replaces, so only settled messages are stored.
			if (detail && notice.entry.length > 0)
				for (const message of yield* sync.entries(notice.entry))
					yield* publish(key, { _tag: "Message", message }, message.state === "draft");
			// Filter strictly to notices that actually touch this followed thread or session (avoiding N×SQLite queries on unrelated thread changes).
			const affectsFollowed =
				detail ||
				notice.full ||
				notice.thread.includes(followed.threadId) ||
				notice.session.includes(followed.sessionId) ||
				notice.space.includes(followed.info.spaceId) ||
				notice.removed.includes(followed.sessionId);
			if (affectsFollowed) yield* refresh(key);
		});

		/** Opens the thread's sync, answers `ready` once its notices are followed, then forwards them. */
		const follow = (ref: ThreadRef, ready: Deferred.Deferred<Reply>) => {
			const key = threadKey(ref);
			return Effect.gen(function* () {
				const found = yield* arrival(ref);
				if (Result.isFailure(found)) {
					following.delete(key);
					return yield* Deferred.succeed(ready, {
						_tag: "Failed",
						message: `This ${found.failure} no longer exists.`,
					});
				}
				const target = { sessionId: ref.sessionId, threadId: found.success.thread.id };
				yield* Effect.acquireRelease(sync.open(target), () => sync.close(target));
				open.set(key, { ...target, info: toInfo(found.success.thread), queued: found.success.inbox });
				yield* bus
					.subscribe({ topics: readTopics.line(target.threadId) })
					.pipe(
						Stream.runForEach((item) =>
							"_tag" in item
								? refresh(key).pipe(Effect.andThen(Deferred.succeed(ready, { _tag: "Done" })))
								: forward(key, item),
						),
					);
			}).pipe(Effect.scoped);
		};

		/**
		 * Stops following a thread once no view has watched its topic for a while: a view watches
		 * from just after it follows until its frame closes, and a closed window stops watching too.
		 * Its detail stays in app.db, so the next follow resumes from its cursor.
		 */
		const release = (key: string, syncing: Fiber.Fiber<unknown, unknown>) =>
			bus.watchers(topics.thread(key)).pipe(
				// Long enough to cover a view between its follow and its subscription, or a quick reopen.
				Stream.debounce("30 seconds"),
				Stream.filter((count) => count === 0),
				Stream.runHead,
				Effect.andThen(
					Effect.sync(() => {
						following.delete(key);
						open.delete(key);
					}),
				),
				Effect.andThen(Fiber.interrupt(syncing)),
			);

		/** Shared page reader used by both `topics.page` and 1-RTT `topics.follow` with `limit`. */
		const readWindow = (ref: ThreadRef, limit: number, before?: number) =>
			Effect.gen(function* () {
				const followed = open.get(threadKey(ref));
				if (followed === undefined) {
					return { _tag: "Failed", message: "Follow the session before paging it." } satisfies Window;
				}
				const target = { sessionId: followed.sessionId, threadId: followed.threadId };
				const request = { ...target, limit, ...(before === undefined ? {} : { before }) };
				const seq = yield* head;
				return yield* Effect.gen(function* () {
					let line = yield* sync.line(request);
					let more = line.more;
					if (!more && line.floor !== null) {
						if (line.entries.length >= limit) more = true;
						else {
							const fetched = yield* sync
								.page({ ...target, limit: limit - line.entries.length })
								.pipe(Effect.orElseSucceed(() => ({ entries: 0, floor: null })));
							if (fetched.entries > 0) {
								line = yield* sync.line(request);
								more = true;
							}
						}
					}
					return {
						_tag: "Window",
						info: toInfo(line.thread),
						messages: line.entries,
						queued: line.inbox,
						seq,
						more,
					} satisfies Window;
				}).pipe(Effect.catch((error) => Effect.succeed<Window>({ _tag: "Failed", message: error.message })));
			});

		yield* handle(topics.follow, Follow, ({ limit, ...ref }) =>
			Effect.gen(function* () {
				const key = threadKey(ref);
				let ready = following.get(key);
				if (ready === undefined) {
					ready = yield* Deferred.make<Reply>();
					following.set(key, ready);
					const syncing = yield* Effect.forkIn(follow(ref, ready), scope);
					yield* Effect.forkIn(release(key, syncing), scope);
				}
				const result = yield* Deferred.await(ready);
				if (result._tag === "Failed" || limit === undefined) {
					return yield* encodeReply(result).pipe(Effect.orDie);
				}
				const window = yield* readWindow(ref, limit);
				const reply: FollowReply = { _tag: "Done", window };
				return yield* encodeFollowReply(reply).pipe(Effect.orDie);
			}),
		);

		// Read from app.db; below what it holds, older entries are fetched from the machine first.
		yield* handle(
			topics.page,
			Page,
			({ before, limit, ...ref }) =>
				readWindow(ref, limit, before).pipe(Effect.flatMap((window) => encodeWindow(window).pipe(Effect.orDie))),
			{ ephemeral: true },
		);

		/** Runs `use` against the CodeWork server of the machine the session is on. */
		const on = <A, E>(
			ref: ThreadRef,
			use: (
				client: typeof Codework.Service,
				target: { readonly sessionId: SessionID; readonly threadId?: ThreadID },
			) => Effect.Effect<A, E>,
		) =>
			Effect.all([sync.machine(ref.sessionId), addressed(ref)]).pipe(
				Effect.flatMap(([client, target]) => use(client, target)),
			);

		const prompt = ({ messageId, text, skills, delivery, ...ref }: Prompt) =>
			on(ref, (client, target) =>
				client("thread.prompt", {
					...target,
					text,
					id: MessageID.make(messageId),
					...(skills === undefined || skills.length === 0 ? {} : { skills }),
					...(delivery === undefined ? {} : { delivery }),
				}),
			);

		const answer = <E extends { readonly _tag: string }>(effect: Effect.Effect<unknown, E>) =>
			effect.pipe(
				Effect.as<Reply>({ _tag: "Done" }),
				Effect.catch((error) => Effect.succeed<Reply>({ _tag: "Failed", message: describe(error) })),
				Effect.flatMap((reply) => encodeReply(reply).pipe(Effect.orDie)),
			);

		yield* handle(topics.prompt, Prompt, (input) => answer(prompt(input)));

		// A folder anchors the session on the host and is where its tools run. A memory sandbox has
		// no folder to name its project after, so it is named here. A session opens on the machine
		// asked for, else the default one, and is claimed there so its first prompt follows it.
		yield* handle(
			topics.create,
			Create,
			({ place, hostDir, branch, baseRef, worktree, machineId, messageId, text, skills, model, thinkingLevel }) =>
				Effect.all([
					machineId === undefined ? Effect.succeed(codework) : sync.client(machineId),
					place._tag === "Folder"
						? Effect.all({
								directory: decodePath(place.path),
								hostDir: decodePath(hostDir ?? place.path),
							})
						: Effect.succeed({ sandbox: { driver: "memory" }, project: { name: "Memory" } }),
				]).pipe(
					Effect.flatMap(([client, where]) =>
						client("session.create", {
							...where,
							...(branch === undefined ? {} : { branch }),
							...(baseRef === undefined ? {} : { baseRef }),
							...(worktree === undefined ? {} : { worktree }),
							runtime: {
								...(model === undefined ? {} : { model }),
								...(thinkingLevel === undefined ? {} : { thinkingLevel }),
							},
						}),
					),
					Effect.tap((info) => sync.claim(info.session.id, machineId)),
					Effect.flatMap((info) =>
						prompt({
							sessionId: info.session.id,
							messageId,
							text,
							...(skills === undefined || skills.length === 0 ? {} : { skills }),
						}).pipe(Effect.as(info.session.id)),
					),
					Effect.map((sessionId): Created => ({ _tag: "Created", sessionId })),
					Effect.catch((error) => Effect.succeed<Created>({ _tag: "Failed", message: describe(error) })),
					Effect.flatMap((created) => encodeCreated(created).pipe(Effect.orDie)),
				),
		);

		// The thread's row moves with the change, so the notice that follows publishes the new info.
		yield* handle(topics.configure, Configure, ({ model, thinkingLevel, ...ref }) =>
			answer(
				on(ref, (client, target) =>
					client("thread.configure", {
						...target,
						runtime: {
							...(model === undefined ? {} : { model }),
							...(thinkingLevel === undefined ? {} : { thinkingLevel }),
						},
					}),
				),
			),
		);

		// A cancel that lost to promotion answers `Sent`: the prompt is in the conversation, and the
		// notice that follows shows it there.
		yield* handle(topics.cancel, Cancel, ({ messageId, ...ref }) =>
			on(ref, (client, target) => client("thread.cancel", { ...target, messageId: MessageID.make(messageId) })).pipe(
				Effect.map(({ cancelled }): Cancelled => (cancelled ? { _tag: "Cancelled" } : { _tag: "Sent" })),
				Effect.catch((error) => Effect.succeed<Cancelled>({ _tag: "Failed", message: describe(error) })),
				Effect.flatMap((reply) => encodeCancelled(reply).pipe(Effect.orDie)),
			),
		);

		yield* handle(topics.change, Change, ({ messageId, delivery, text, skills, ...ref }) =>
			on(ref, (client, target) =>
				client("thread.update", {
					...target,
					messageId: MessageID.make(messageId),
					...(delivery === undefined ? {} : { delivery }),
					...(text === undefined ? {} : { text }),
					...(skills === undefined ? {} : { skills }),
				}),
			).pipe(
				Effect.map(({ updated }): Reply =>
					updated ? { _tag: "Done" } : { _tag: "Failed", message: "That message was already sent." },
				),
				Effect.catch((error) => Effect.succeed<Reply>({ _tag: "Failed", message: describe(error) })),
				Effect.flatMap((reply) => encodeReply(reply).pipe(Effect.orDie)),
			),
		);

		// Answered once the fork's row is in app.db, so the view it opens finds the thread.
		yield* handle(topics.fork, Fork, ({ entryId, worktree, ...ref }) =>
			on(ref, (client, target) =>
				client("thread.fork", {
					...target,
					entryId,
					...(worktree === undefined ? {} : { worktree }),
				}),
			).pipe(
				Effect.tap(() => sync.settle(ref.sessionId)),
				Effect.map(({ thread }): Forked => ({ _tag: "Forked", threadId: thread.id })),
				Effect.catch((error) => Effect.succeed<Forked>({ _tag: "Failed", message: describe(error) })),
				Effect.flatMap((reply) => encodeForked(reply).pipe(Effect.orDie)),
			),
		);

		yield* handle(topics.relink, Relink, ({ directory, worktree, resumeParked, ...ref }) =>
			answer(
				on(ref, (client, target) =>
					client("session.relink", {
						...target,
						...(directory === undefined ? {} : { directory }),
						...(worktree === undefined ? {} : { worktree }),
					}).pipe(
						Effect.tap(() => sync.settle(ref.sessionId)),
						Effect.tap(() =>
							resumeParked !== true
								? Effect.void
								: client("thread.queue", target).pipe(
										Effect.flatMap(({ entries }) =>
											entries[0] === undefined
												? Effect.void
												: client("thread.update", {
														...target,
														messageId: MessageID.make(entries[0].id),
														delivery: "steer",
													}),
										),
										Effect.ignore,
									),
						),
					),
				),
			),
		);

		yield* handle(topics.skill, SkillRequest, ({ entryId, name, ...ref }) =>
			on(ref, (client, target) => client("thread.skill", { ...target, entryId, name })).pipe(
				Effect.map((result): SkillSnapshot =>
					result.text === undefined
						? { _tag: "Missing" }
						: {
								_tag: "Found",
								text: result.text,
								...(result.createdAt === undefined ? {} : { createdAt: result.createdAt }),
							},
				),
				Effect.catch((error) => Effect.succeed<SkillSnapshot>({ _tag: "Failed", message: describe(error) })),
				Effect.flatMap((reply) => encodeSkillSnapshot(reply).pipe(Effect.orDie)),
			),
		);

		yield* handle(topics.interrupt, Interrupt, (ref) =>
			answer(on(ref, (client, target) => client("thread.interrupt", target))),
		);
	}),
});
