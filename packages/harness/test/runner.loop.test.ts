import "./utils/env.ts";
import type { Plugin } from "../src/plugin/plugin.ts";
import * as Global from "../src/global.ts";
import { builtins as plugins } from "../src/plugin/builtin.ts";
import type { Info } from "../src/settings/schema.ts";
import * as Settings from "../src/settings/settings.ts";
import { createAssistantMessageEventStream, Message, Transcript } from "@codeworksh/aikit";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { describe, expect, it } from "vite-plus/test";
import * as Context from "../src/context/context.ts";
import * as Control from "../src/control.ts";
import * as Database from "../src/db/db.ts";
import { InboxRow } from "../src/db/schema.sql.ts";
import * as Store from "../src/db/store.ts";
import * as Event from "../src/event/event.ts";
import * as EventList from "../src/event/list.ts";
import * as EventRegistry from "../src/event/registry.ts";
import type { EventSchema } from "../src/event/schema.ts";
import * as RunnerExecute from "../src/runner/execute.ts";
import * as RunnerExecution from "../src/runner/execution.ts";
import * as Hooks from "../src/runner/hooks.ts";
import * as Inbox from "../src/inbox/inbox.ts";
import * as LLM from "../src/runner/llm.ts";
import * as Loop from "../src/runner/loop.ts";
import * as SandboxController from "../src/sandbox/control.ts";
import * as SandboxDriverRegistry from "../src/sandbox/registry.ts";
import * as SessionMessageSchema from "../src/session/message/schema.ts";
import * as PromptSchema from "../src/session/prompt/schema.ts";
import * as SessionProjector from "../src/session/projector.ts";
import * as Session from "../src/session/session.ts";
import * as SessionRuntime from "../src/session/runtime.ts";
import * as State from "../src/state/state.ts";
import type * as ThreadSchema from "../src/thread/schema.ts";
import * as Thread from "../src/thread/thread.ts";
import { pooled } from "./fixtures/pool.ts";
import * as Tool from "../src/tool/tool.ts";
import { assistant, immediateOpen, toolTurn } from "./fixtures/llm.ts";
import { pendingCall } from "./tools.fixture.ts";
import { seedSpace } from "./fixtures/space.ts";
import { testEffect } from "./utils/effect.ts";
import * as Mcp from "../src/mcp/mcp.ts";
import * as McpStore from "../src/mcp/store.ts";
import * as Process from "../src/sandbox/utils/process.ts";
import { named, credentials } from "./fixtures/model.ts";

const runtime = (
	options: {
		readonly open?: LLM.Open;
		readonly contexts?: Message.Context[];
		readonly state?: State.Options;
		readonly plugins?: ReadonlyArray<Plugin>;
		readonly settings?: Info;
		readonly hooks?: Hooks.Interface;
		/** Runs as each turn's snapshot loads settings: after the loop checks for pending input, before it promotes. */
		readonly beforeSettings?: { run: Effect.Effect<void> };
		/** Runs right before `ExecutionStarted` publishes (after the drain's runnable check). */
		readonly beforeExecutionStarted?: { run: Effect.Effect<void> };
		/** Runs right after `ExecutionStarted` commits (before `Effect.uninterruptible` exits). */
		readonly afterExecutionStarted?: { run: Effect.Effect<void> };
	} = {},
) => {
	const database = Database.layer(":memory:");
	const request = LLM.make(options.open ?? immediateOpen(options.contexts));
	const sandbox = SandboxController.layer({ hostCwd: "/" }).pipe(
		Layer.provideMerge(SandboxDriverRegistry.layer()),
		Layer.provideMerge(database),
	);
	const eventLayer =
		options.beforeExecutionStarted === undefined && options.afterExecutionStarted === undefined
			? Event.layer
			: Layer.effect(
					Event.Service,
					Effect.gen(function* () {
						const base = yield* Event.Service;
						return Event.Service.of({
							...base,
							publish: (definition, data, publishOptions) =>
								definition.type !== EventList.ExecutionStarted.type
									? base.publish(definition, data, publishOptions)
									: Effect.suspend(() => options.beforeExecutionStarted?.run ?? Effect.void).pipe(
											Effect.andThen(base.publish(definition, data, publishOptions)),
											Effect.tap(() =>
												Effect.suspend(() => options.afterExecutionStarted?.run ?? Effect.void),
											),
										),
						});
					}),
				).pipe(Layer.provide(Event.layer));
	return Control.layer.pipe(
		Layer.provideMerge(
			RunnerExecute.layer.pipe(
				Layer.provide(
					Loop.layer({ request }).pipe(
						Layer.provide(
							options.hooks === undefined ? Hooks.layer : Layer.succeed(Hooks.Service, options.hooks),
						),
					),
				),
			),
		),
		Layer.provideMerge(
			((seeded) => State.layer(options.state ?? {}, seeded.ref, seeded.references, seeded.follow, seeded.rebuild))(
				pooled(options.plugins ?? plugins),
			),
		),
		Layer.provideMerge(credentials),
		Layer.provideMerge(Mcp.layer({ hostCwd: "/", home: "/unused/home" }).pipe(Layer.provide(Process.host))),
		Layer.provideMerge(McpStore.layer),
		Layer.provideMerge(SessionRuntime.layer),
		Layer.provideMerge(
			Layer.succeed(Settings.Service, {
				load: () =>
					Effect.suspend(() => options.beforeSettings?.run ?? Effect.void).pipe(
						Effect.as(options.settings ?? named),
					),
				locate: () => Effect.die("unused"),
			}),
		),
		Layer.provideMerge(sandbox),
		Layer.provideMerge(Context.layer),
		Layer.provideMerge(SessionProjector.layer),
		Layer.provideMerge(Session.storeLayer),
		Layer.provideMerge(eventLayer),
		Layer.provideMerge(EventRegistry.layer()),
		Layer.provideMerge(database),
		Layer.provideMerge(Layer.succeed(Global.Service, Global.make({ home: "/unused/home" }))),
	);
};

/** Hooks that do nothing, except where overridden. */
const hooksOf = (overrides: Partial<Hooks.Interface>): Hooks.Interface => ({
	prepareNextTurn: (_turn, next) => Effect.succeed(next),
	prepareRequest: (request) => Effect.succeed(request),
	finishTurn: () => Effect.undefined,
	...overrides,
});

const inputsFor = (sql: SqlClient.SqlClient) =>
	SqlSchema.findAll({
		Request: Schema.String,
		Result: InboxRow,
		execute: (threadId) => sql`
			SELECT * FROM inbox WHERE thread_id = ${threadId} ORDER BY admitted_seq
		`,
	});

const delivered = Effect.fnUntraced(function* (threadId: string) {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* inputsFor(sql)(threadId);
	return rows.map((row) => ({ id: row.id, promotedSeq: Option.getOrNull(row.promotedSeq) }));
});

const seedSession = Effect.fnUntraced(function* () {
	const sessions = yield* Session.Service;
	const { spaceId, location } = yield* seedSpace({ location: process.cwd(), projectId: "p" });
	const { session, thread } = yield* sessions.create({
		spaceId,
		directory: location,
		title: "runner loop",
	});
	return { sessionId: session.id, threadId: thread.id };
});

const sessionOf = Effect.fnUntraced(function* (threadId: ThreadSchema.ID) {
	const threads = yield* Thread.Service;
	return Option.getOrThrow(yield* threads.get(threadId)).sessionId;
});

const admit = Effect.fnUntraced(function* (input: {
	readonly id: string;
	readonly threadId: ThreadSchema.ID;
	readonly delivery: "steer" | "followUp";
	readonly text?: string;
}) {
	const inputs = yield* Inbox.make;
	return yield* inputs.admit({
		id: SessionMessageSchema.ID.make(input.id),
		sessionId: yield* sessionOf(input.threadId),
		threadId: input.threadId,
		prompt: { parts: [{ type: "text", text: input.text ?? input.id }] },
		delivery: input.delivery,
	});
});

describe("runner loop — aikit input/output", () => {
	const contexts: Message.Context[] = [];
	const { effect: it } = testEffect(runtime({ contexts }));

	it(
		"places a follow-up older than a steer first, the two in the run's first request",
		Effect.gen(function* () {
			contexts.length = 0;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();

			yield* admit({ id: "msg_follow", threadId, delivery: "followUp" });
			yield* admit({ id: "msg_steer", threadId, delivery: "steer" });
			yield* execution.resume(threadId);

			const rows = yield* delivered(threadId);
			const bySeq = [...rows].sort((left, right) => (left.promotedSeq ?? 0) - (right.promotedSeq ?? 0));
			expect(bySeq.map((row) => row.id)).toEqual(["msg_follow", "msg_steer"]);
			expect((yield* threads.line(threadId)).map((item) => item.entry.type)).toEqual([
				"user",
				"user",
				"system",
				"assistant",
			]);
			expect(contexts.map((context) => context.messages.map((message) => message.role))).toEqual([
				["user", "user", "system"],
			]);
		}),
	);

	it(
		"does not promote an input twice and the leaf guard skips a settled reply",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_once", threadId, delivery: "steer" });

			yield* execution.resume(threadId);
			yield* execution.resume(threadId);

			// After session.created, prompt.admitted and execution.started.
			expect(yield* delivered(threadId)).toEqual([{ id: "msg_once", promotedSeq: 4 }]);
			expect((yield* threads.line(threadId)).map((item) => item.entry.type)).toEqual([
				"user",
				"system",
				"assistant",
			]);
		}),
	);

	it(
		"promotes all current steers with the oldest follow-up as one request, then follow-ups one per request",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_s1", threadId, delivery: "steer" });
			yield* admit({ id: "msg_f1", threadId, delivery: "followUp" });
			yield* admit({ id: "msg_s2", threadId, delivery: "steer" });
			yield* admit({ id: "msg_f2", threadId, delivery: "followUp" });
			yield* admit({ id: "msg_s3", threadId, delivery: "steer" });

			yield* execution.resume(threadId);

			const path = yield* threads.line(threadId);
			expect(path.map((item) => item.entry.type)).toEqual([
				"user",
				"user",
				"user",
				"user",
				"system",
				"assistant",
				"user",
				"assistant",
			]);
			expect(path.filter((item) => item.entry.type === "user").map((item) => item.entry.id)).toEqual([
				"msg_s1",
				"msg_f1",
				"msg_s2",
				"msg_s3",
				"msg_f2",
			]);
		}),
	);

	it(
		"fails the SandboxIO infrastructure envelope before the loop can start",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const sessions = yield* Session.Service;
			const sql = yield* SqlClient.SqlClient;
			// The space row records where the directory was; the mount finds it gone.
			const { spaceId, location } = yield* seedSpace({
				location: `/definitely-missing-${crypto.randomUUID()}`,
				projectId: "p",
			});
			const { session, thread } = yield* sessions.create({
				spaceId,
				directory: location,
				title: "missing sandbox cwd",
			});

			const exit = yield* execution.resume(thread.id).pipe(Effect.exit);
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) {
				const failure = Cause.findErrorOption(exit.cause);
				expect(Option.isSome(failure) && failure.value._tag).toBe("Runner.SandboxDirectoryNotFoundError");
			}
			const durable = yield* sql`SELECT type FROM event WHERE aggregate_id = ${session.id} ORDER BY seq`;
			// Only the run's own lifecycle: nothing of the loop.
			expect(durable).toEqual([
				{ type: "session.created.1" },
				{ type: "session.execution.started.1" },
				{ type: "session.execution.failed.1" },
			]);
		}),
	);
});

describe("runner loop — tool continuation and lifecycle gate", () => {
	const contexts: Message.Context[] = [];
	let snapshots = 0;
	const echo = Tool.register(
		Tool.make({
			name: "echo",
			description: "echoes text",
			parameters: Schema.Struct({ value: Schema.String }),
			success: Schema.String,
			encodeContent: (value: string) => [{ type: "text", text: value }],
			handler: ({ value }) => Effect.succeed(value),
		}),
	);
	let responseIndex = 0;
	const open: LLM.Open = (input) =>
		Effect.sync(() => {
			responseIndex += 1;
			contexts.push(input.context);
			const message =
				responseIndex === 1
					? assistant(input, responseIndex, {
							stopReason: "toolUse",
							parts: [
								{
									type: "toolCall",
									callID: "call_echo",
									name: "echo",
									arguments: { value: "hello" },
									status: "pending",
									time: { start: 1, end: 1 },
								},
							],
						})
					: assistant(input, responseIndex);
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: message });
			stream.push({
				type: "done",
				reason: responseIndex === 1 ? "toolUse" : "stop",
				message,
			});
			return stream;
		});
	const { effect: it } = testEffect(
		runtime({
			open,
			plugins: [
				...plugins,
				{
					id: "test.tool.echo",
					kind: "tool",
					setup: (ctx) => {
						snapshots += 1;
						ctx.plugin.tools.add(echo);
					},
				},
			],
		}),
	);

	it(
		"continues after toolUse with no steer, re-snapshots each turn, and never moves the assistant seq",
		Effect.gen(function* () {
			contexts.length = 0;
			snapshots = 0;
			responseIndex = 0;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const sql = yield* SqlClient.SqlClient;
			const { sessionId, threadId } = yield* seedSession();
			yield* admit({ id: "msg_tool", threadId, delivery: "steer" });

			yield* execution.resume(threadId);

			expect(contexts).toHaveLength(2);
			expect(snapshots).toBe(2);
			const second = contexts[1]!.messages.find((message) => message.role === "assistant");
			const firstTool =
				second?.role === "assistant" ? second.parts.find((part) => part.type === "toolCall") : undefined;
			expect(firstTool).toMatchObject({ callID: "call_echo", status: "completed" });

			const path = yield* threads.line(threadId);
			expect(path.map((item) => [item.entry.type, item.entry.state])).toEqual([
				["user", "committed"],
				["system", "committed"],
				["assistant", "committed"],
				["assistant", "committed"],
			]);
			const eventRows = (yield* sql`
				SELECT type, seq FROM event WHERE aggregate_id = ${sessionId} ORDER BY seq
			`) as ReadonlyArray<{ readonly type: string; readonly seq: number }>;
			const firstStarted = eventRows.find((row) => row.type === "session.llm.started.1")!;
			const firstEnded = eventRows.find((row) => row.type === "session.llm.ended.1")!;
			expect(path[2]!.entry.seq).toBe(firstStarted.seq);
			expect(path[2]!.entry.seq).toBeLessThan(firstEnded.seq);
			expect(path.filter((item) => item.entry.id === "assistant_1")).toHaveLength(1);
		}),
	);
});

describe("runner loop — crash healing", () => {
	const contexts: Message.Context[] = [];
	let snapshots = 0;
	const { effect: it } = testEffect(
		runtime({
			contexts,
			plugins: [
				...plugins,
				{
					id: "test.prompt.count",
					kind: "prompt",
					setup: () => {
						snapshots += 1;
					},
				},
			],
		}),
	);

	// The doorbell is only a hint: with nothing past the head there is no run, so nothing is touched.
	it(
		"runs nothing for a wake with no prompt past the head",
		Effect.gen(function* () {
			contexts.length = 0;
			snapshots = 0;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();
			const input: LLM.Input = {
				resolvedModel: yield* LLM.resolve({ provider: "openai", model: "gpt-6-luna" }),
				threadId,
				context: { messages: [] },
				provider: "openai",
				model: "gpt-6-luna",
			};
			const draft = assistant(input, 99, { parts: [] });
			yield* events.publish(EventList.LLMStarted, {
				timestamp: DateTime.makeUnsafe(1),
				sessionId,
				threadId,
				messageId: SessionMessageSchema.ID.from(draft.messageId),
				message: draft,
			});

			yield* execution.wake(threadId);
			while ((yield* execution.active).has(threadId)) yield* Effect.yieldNow;

			const path = yield* threads.line(threadId);
			expect(path.map((entry) => entry.entry.state)).toEqual(["draft"]);
			expect(contexts).toEqual([]);
			expect(snapshots).toBe(0);
		}),
	);
});

describe("runner loop — tool interruption", () => {
	let toolGate: Deferred.Deferred<string> | undefined;
	const blocking = Tool.register(
		Tool.make({
			name: "blocking",
			description: "waits until interrupted",
			parameters: Schema.Struct({ id: Schema.String }),
			success: Schema.String,
			handler: () =>
				toolGate === undefined ? Effect.die("tool gate was not initialized") : Deferred.await(toolGate),
		}),
	);
	const open: LLM.Open = (input) =>
		Effect.sync(() => {
			const call = (id: string): Message.ToolCallPendingPart => ({
				type: "toolCall",
				callID: id,
				name: "blocking",
				arguments: { id },
				status: "pending",
				time: { start: 1, end: 1 },
			});
			const message = assistant(input, 1, {
				stopReason: "toolUse",
				parts: [call("call_a"), call("call_b")],
			});
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
			return stream;
		});
	const { live: it } = testEffect(
		runtime({
			open,
			state: { toolExecution: "parallel" },
			plugins: [
				...plugins,
				{ id: "test.tool.blocking", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(blocking) },
			],
		}),
	);

	it(
		"settles every unfinished call as aborted and commits before rethrowing interrupt",
		Effect.gen(function* () {
			toolGate = yield* Deferred.make<string>();
			const execution = yield* RunnerExecution.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const sql = yield* SqlClient.SqlClient;
			const { sessionId, threadId } = yield* seedSession();
			yield* admit({ id: "msg_interrupt_tools", threadId, delivery: "steer" });

			const bothStarted = yield* Deferred.make<void>();
			let started = 0;
			yield* events.listen((event) =>
				event.type === "session.tool.started"
					? Effect.sync(() => {
							started += 1;
							if (started === 2) Deferred.doneUnsafe(bothStarted, Effect.void);
						})
					: Effect.void,
			);

			const running = yield* execution.resume(threadId).pipe(Effect.forkChild);
			yield* Deferred.await(bothStarted);
			const lifecycle: EventSchema.Payload[] = [];
			yield* events.listen((event) =>
				Effect.sync(() => {
					if (event.type === EventList.ExecutionInterrupted.type) lifecycle.push(event);
				}),
			);
			yield* execution.interrupt(threadId, "user", { awaitSettlement: true });
			const exit = yield* Fiber.await(running);
			expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
			// The reason is the caller's, not something inferred from the cause.
			const interrupted = lifecycle[0];
			expect(interrupted).toBeDefined();
			if (interrupted !== undefined && Schema.is(EventList.ExecutionInterrupted)(interrupted))
				expect(interrupted.data.reason).toBe("user");

			const path = yield* threads.line(threadId);
			expect(path.map((item) => item.entry.type)).toEqual(["user", "system", "assistant"]);
			expect(path[2]!.entry.state).toBe("committed");
			expect(path[2]!.parts.map((part) => Option.getOrThrow(part.status))).toEqual(["aborted", "aborted"]);
			for (const part of path[2]!.parts) {
				expect(JSON.parse(part.data)).toMatchObject({
					status: "aborted",
					result: { content: [{ type: "text", text: "Tool Execution Interrupted" }], isError: true },
				});
			}
			const durable = (yield* sql`
				SELECT type FROM event WHERE aggregate_id = ${sessionId} ORDER BY seq
			`) as ReadonlyArray<{ readonly type: string }>;
			expect(durable.map((row) => row.type)).toContain("session.turn.ended.1");
			expect(durable.map((row) => row.type)).not.toContain("session.llm.failed.1");
		}),
		{ timeout: 10_000 },
	);
});

describe("runner loop — provider interruption", () => {
	let responseIndex = 0;
	const open: LLM.Open = (input, signal) =>
		Effect.sync(() => {
			responseIndex += 1;
			const partial = assistant(input, responseIndex, { parts: [{ type: "text", text: "partial" }] });
			const events = createAssistantMessageEventStream();
			events.push({ type: "start", partial });
			events.push({ type: "text.delta", partIndex: 0, delta: "partial", partial });

			const fail = () => {
				const failed = assistant(input, responseIndex, {
					stopReason: "aborted",
					errorMessage: "Request was aborted",
					parts: [{ type: "text", text: "partial" }],
				});
				events.push({ type: "error", reason: "aborted", error: failed });
			};
			if (signal.aborted) fail();
			else signal.addEventListener("abort", fail, { once: true });
			return events;
		});
	const { live: it } = testEffect(runtime({ open }));

	it(
		"aborts the draft keeping what streamed, then propagates interruption",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_interrupted", threadId, delivery: "steer" });

			const streaming = yield* Deferred.make<void>();
			yield* events.listen((event) =>
				event.type === "session.llm.text.delta"
					? Deferred.succeed(streaming, undefined).pipe(Effect.asVoid)
					: Effect.void,
			);
			const waiting = yield* execution.resume(threadId).pipe(Effect.forkChild);
			yield* Deferred.await(streaming);

			yield* execution.interrupt(threadId);
			const exit = yield* Fiber.await(waiting);
			expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);

			const path = yield* threads.line(threadId);
			expect(path.map((item) => item.entry.type)).toEqual(["user", "system", "assistant"]);
			expect(path[2]!.entry.state).toBe("aborted");
			expect(JSON.parse(path[2]!.entry.data)).toMatchObject({ stopReason: "aborted" });
			expect(path[2]!.parts.map((part) => JSON.parse(part.data))).toEqual([{ type: "text", text: "partial" }]);
			expect(Array.from(yield* execution.active)).toEqual([]);
		}),
		{ timeout: 10_000 },
	);
});

describe("runner loop — provider failure", () => {
	const open: LLM.Open = (input) =>
		Effect.sync(() => {
			const failed = Object.assign(
				assistant(input, 1, {
					stopReason: "error",
					errorMessage: "provider failed",
					parts: [{ type: "text", text: "partial" }],
				}),
				{
					failure: {
						_tag: "Authentication",
						reason: "missing",
						message: "provider failed",
						retryable: false,
					} as const,
				},
			);
			const events = createAssistantMessageEventStream();
			events.push({ type: "start", partial: failed });
			events.push({ type: "error", reason: "error", error: failed });
			return events;
		});
	const { effect: it } = testEffect(runtime({ open }));

	it(
		"aborts a provider-failed assistant before failing the turn",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_failed", threadId, delivery: "steer" });

			const exit = yield* execution.resume(threadId).pipe(Effect.exit);
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) {
				const failure = Cause.findErrorOption(exit.cause);
				expect(Option.isSome(failure) && failure.value._tag).toBe("Runner.ProviderError");
				if (Option.isSome(failure) && failure.value._tag === "Runner.ProviderError") {
					expect(failure.value.reason._tag).toBe("Runner.ProviderAuthenticationError");
					expect(failure.value.message).toBe(`${named.model.provider}/${named.model.id}: provider failed`);
				}
			}

			const path = yield* threads.line(threadId);
			expect(path.map((item) => item.entry.type)).toEqual(["user", "system", "assistant"]);
			expect(path[2]!.entry.state).toBe("aborted");
			expect(path[2]!.parts.map((part) => JSON.parse(part.data))).toEqual([{ type: "text", text: "partial" }]);
			expect(JSON.parse(path[2]!.entry.data)).toMatchObject({
				stopReason: "error",
				errorMessage: "provider failed",
				failure: { _tag: "Authentication", reason: "missing", retryable: false },
			});
		}),
	);

	it(
		"publishes the busy period as started then failed, with the failure's category",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const events = yield* Event.Service;
			const lifecycle: EventSchema.Payload[] = [];
			yield* events.listen((event) =>
				Effect.sync(() => {
					if (event.type.startsWith("session.execution.")) lifecycle.push(event);
				}),
			);
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_failed_lifecycle", threadId, delivery: "steer" });

			yield* execution.resume(threadId).pipe(Effect.exit);

			expect(lifecycle.map((event) => event.type)).toEqual([
				EventList.ExecutionStarted.type,
				EventList.ExecutionFailed.type,
			]);
			const failed = lifecycle[1]!;
			expect(Schema.is(EventList.ExecutionFailed)(failed)).toBe(true);
			if (Schema.is(EventList.ExecutionFailed)(failed)) {
				expect(failed.data.error.type).toBe("provider-authentication-error");
				expect(failed.data.error.message).toContain("provider failed");
			}
		}),
	);
});

type Failure = { readonly _tag: string; readonly retryable: boolean; readonly retryAfterMs?: number };

/** Each call takes the next script entry: a failure (optionally after streaming text), else success. */
const scripted = (
	script: ReadonlyArray<{ readonly failure: Failure; readonly streamed?: string } | "ok">,
	contexts: Message.Context[] = [],
	models: string[] = [],
): LLM.Open => {
	let index = 0;
	return (input) =>
		Effect.sync(() => {
			index += 1;
			contexts.push(structuredClone(input.context));
			models.push(input.model);
			const step = script[index - 1] ?? "ok";
			const events = createAssistantMessageEventStream();
			if (step === "ok") {
				const message = assistant(input, index);
				events.push({ type: "start", partial: message });
				events.push({ type: "done", reason: "stop", message });
				return events;
			}
			const failed = Object.assign(
				assistant(input, index, {
					stopReason: "error",
					errorMessage: `${step.failure._tag} failure`,
					parts: step.streamed === undefined ? [] : [{ type: "text", text: step.streamed }],
				}),
				{ failure: { ...step.failure, message: `${step.failure._tag} failure` } },
			);
			events.push({ type: "start", partial: failed });
			if (step.streamed !== undefined) {
				events.push({ type: "text.delta", partIndex: 0, delta: step.streamed, partial: failed });
			}
			events.push({ type: "error", reason: "error", error: failed });
			return events;
		});
};

const settings = (retry: Partial<Info["retry"]>): Info => ({
	...named,
	retry: { ...named.retry, ...retry },
});

describe("runner loop — retry", () => {
	/** The turn's lifecycle as a client sees it, without timestamps or ids. */
	const journal = Effect.fnUntraced(function* () {
		const events = yield* Event.Service;
		const seen: Array<Record<string, unknown>> = [];
		yield* events.listen((event) =>
			Effect.sync(() => {
				if (!event.type.startsWith("session.")) return;
				if (event.type.startsWith("session.prompt.") || event.type.startsWith("session.execution.")) return;
				// A system entry's id is random.
				if (event.type === EventList.SystemChanged.type) return void seen.push({ type: event.type });
				const data = event.data as Record<string, unknown>;
				const picked = Object.fromEntries(
					["messageId", "attempt", "maxRetries", "delayMs", "success", "reason", "cause", "message"]
						.filter((key) => data[key] !== undefined && (key !== "message" || typeof data[key] === "string"))
						.map((key) => [key, data[key]]),
				);
				seen.push({ type: event.type, ...picked });
			}),
		);
		return seen;
	});

	const pathOf = Effect.fnUntraced(function* (threadId: ThreadSchema.ID) {
		const threads = yield* Thread.Service;
		return (yield* threads.line(threadId)).map((item) => ({
			id: item.entry.type === "system" ? "system" : item.entry.id,
			type: item.entry.type,
			state: item.entry.state,
			parts: item.parts.length,
		}));
	});

	describe("transient failures, then success", () => {
		const contexts: Message.Context[] = [];
		const open = scripted(
			[
				{ failure: { _tag: "Unavailable", retryable: true } },
				{ failure: { _tag: "Transport", retryable: true }, streamed: "half an answ" },
			],
			contexts,
		);
		const { live: it } = testEffect(runtime({ open, settings: settings({ baseDelayMs: 5, maxDelayMs: 8 }) }));

		it(
			"settles each failed draft, retries with backoff, and commits the third attempt",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const seen = yield* journal();
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_retry", threadId, delivery: "steer" });

				yield* execution.resume(threadId);

				const path = yield* pathOf(threadId);
				expect(path.map((entry) => entry.state)).toEqual([
					"committed",
					"committed",
					"aborted",
					"aborted",
					"committed",
				]);
				// Every attempt is sent the original context: the failed drafts and their partial text never leak in.
				expect(contexts).toHaveLength(3);
				expect(contexts[1]).toEqual(contexts[0]);
				expect(contexts[2]).toEqual(contexts[0]);
				yield* Effect.promise(() =>
					expect(`${JSON.stringify({ events: seen, path }, null, "\t")}\n`).toMatchFileSnapshot(
						"./__artifacts__/runner.retry.json",
					),
				);
			}),
		);
	});

	describe("interrupt during backoff", () => {
		const open = scripted([{ failure: { _tag: "RateLimit", retryable: true } }]);
		const { live: it } = testEffect(runtime({ open, settings: settings({ baseDelayMs: 60_000 }) }));

		it(
			"cancels the sleep without leaving a draft open",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const events = yield* Event.Service;
				const seen = yield* journal();
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_retry_interrupt", threadId, delivery: "steer" });

				const scheduled = yield* Deferred.make<void>();
				yield* events.listen((event) =>
					event.type === EventList.RetryScheduled.type
						? Deferred.succeed(scheduled, undefined).pipe(Effect.asVoid)
						: Effect.void,
				);
				const waiting = yield* execution.resume(threadId).pipe(Effect.forkChild);
				yield* Deferred.await(scheduled);
				yield* execution.interrupt(threadId);
				const exit = yield* Fiber.await(waiting);
				expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);

				expect((yield* pathOf(threadId)).map((entry) => entry.state)).toEqual([
					"committed",
					"committed",
					"aborted",
				]);
				expect(seen.slice(-2)).toEqual([
					{ type: EventList.RetryFinished.type, attempt: 1, success: false, message: "interrupted" },
					{ type: EventList.TurnAborted.type, cause: { _tag: "interrupted" } },
				]);
			}),
			{ timeout: 10_000 },
		);
	});

	describe("failures that are not retried", () => {
		const cases = [
			["a quota error, even when marked retryable", { _tag: "Quota", retryable: true }],
			["a retry-after longer than maxDelayMs", { _tag: "RateLimit", retryable: true, retryAfterMs: 120_000 }],
			["a non-retryable error", { _tag: "InvalidRequest", retryable: false }],
		] as const;
		for (const [name, failure] of cases) {
			const { live: it } = testEffect(
				runtime({ open: scripted([{ failure }]), settings: settings({ baseDelayMs: 1 }) }),
			);
			it(
				`fails the turn on ${name}`,
				Effect.gen(function* () {
					const execution = yield* RunnerExecution.Service;
					const seen = yield* journal();
					const { threadId } = yield* seedSession();
					yield* admit({ id: "msg_no_retry", threadId, delivery: "steer" });

					const exit = yield* execution.resume(threadId).pipe(Effect.exit);
					expect(Exit.isFailure(exit)).toBe(true);
					expect(seen.some((event) => String(event.type).startsWith("session.retry."))).toBe(false);
					expect((yield* pathOf(threadId)).map((entry) => entry.state)).toEqual([
						"committed",
						"committed",
						"aborted",
					]);
				}),
			);
		}
	});
});

/**
 * A provider that follows a script, one step per request: "fail" fails it the way a provider does,
 * "hang" streams until the run is interrupted; past the script every request answers. `during`
 * runs at the start of the next request, while the run is still working.
 */
const scriptedProvider = () => {
	const contexts: Message.Context[] = [];
	/** What each provider request does, in order; past the end every request answers. */
	const script: Array<"answer" | "fail" | "hang" | "tool"> = [];
	/** Runs at the start of the next request, while the run is still working. */
	const during = { run: Effect.void as Effect.Effect<void> };
	const answer = immediateOpen(contexts);
	const open: LLM.Open = (input, signal) => {
		const step = script.shift();
		const hook = during.run;
		during.run = Effect.void;
		if (step === undefined || step === "answer") return Effect.andThen(hook, answer(input, signal));
		return Effect.andThen(
			hook,
			Effect.sync(() => {
				contexts.push(input.context);
				const events = createAssistantMessageEventStream();
				if (step === "tool") {
					const call = assistant(input, 0, {
						messageId: `script_${contexts.length}`,
						stopReason: "toolUse",
						parts: [pendingCall("missing_tool", {}, `call_${contexts.length}`)],
					});
					events.push({ type: "start", partial: call });
					events.push({ type: "done", reason: "toolUse", message: call });
					return events;
				}
				if (step === "fail") {
					const failed = Object.assign(
						assistant(input, 0, {
							messageId: `script_${contexts.length}`,
							stopReason: "error",
							errorMessage: "provider failed",
						}),
						{
							failure: {
								_tag: "Authentication",
								reason: "missing",
								message: "provider failed",
								retryable: false,
							} as const,
						},
					);
					events.push({ type: "start", partial: failed });
					events.push({ type: "error", reason: "error", error: failed });
					return events;
				}
				// Streams until the run is interrupted.
				const partial = assistant(input, 0, {
					messageId: `script_${contexts.length}`,
					parts: [{ type: "text", text: "partial" }],
				});
				events.push({ type: "start", partial });
				events.push({ type: "text.delta", partIndex: 0, delta: "partial", partial });
				const abort = () =>
					events.push({
						type: "error",
						reason: "aborted",
						error: assistant(input, 0, {
							messageId: `script_${contexts.length}`,
							stopReason: "aborted",
							errorMessage: "Request was aborted",
						}),
					});
				if (signal.aborted) abort();
				else signal.addEventListener("abort", abort, { once: true });
				return events;
			}),
		);
	};
	const reset = Effect.sync(() => {
		contexts.length = 0;
		script.length = 0;
		during.run = Effect.void;
	});
	return { contexts, script, during, open, reset };
};

const texts = (context: Message.Context) =>
	context.messages.flatMap((message) =>
		message.role === "user" ? message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
	);

/** A user prompt as a client sends one: admitted, then the session woken. */
const send = (threadId: ThreadSchema.ID, id: string, delivery: "steer" | "followUp" = "steer") =>
	Effect.gen(function* () {
		const control = yield* Control.Service;
		yield* control.prompt({
			sessionId: yield* sessionOf(threadId),
			threadId,
			id: SessionMessageSchema.ID.make(id),
			prompt: PromptSchema.Prompt.fromText(id),
			delivery,
		});
	});

const settle = (threadId: ThreadSchema.ID) =>
	Effect.gen(function* () {
		const execution = yield* RunnerExecution.Service;
		yield* execution.awaitIdle(threadId);
	});

/** The busy periods' outcomes, in order. */
const outcomes = Effect.gen(function* () {
	const events = yield* Event.Service;
	const seen: string[] = [];
	yield* events.listen((event) =>
		Effect.sync(() => {
			if (event.type === EventList.ExecutionSucceeded.type) seen.push("succeeded");
			if (event.type === EventList.ExecutionFailed.type) seen.push("failed");
			if (event.type === EventList.ExecutionInterrupted.type) seen.push("interrupted");
		}),
	);
	return seen;
});

describe("runner loop — queued input", () => {
	const provider = scriptedProvider();
	const { contexts, script, during } = provider;
	const beforeSettings = { run: Effect.void as Effect.Effect<void> };
	const { effect: it } = testEffect(runtime({ open: provider.open, beforeSettings }));

	const reset = provider.reset.pipe(
		Effect.andThen(
			Effect.sync(() => {
				beforeSettings.run = Effect.void;
			}),
		),
	);

	/** Cancels `id` the first time a turn loads settings: inside the window between the pending check and promotion. */
	const cancelBeforePromotion = Effect.fnUntraced(function* (threadId: ThreadSchema.ID, id: string) {
		const services = yield* Effect.context<SqlClient.SqlClient | Store.Service | Event.Service>();
		beforeSettings.run = Effect.gen(function* () {
			beforeSettings.run = Effect.void;
			const inputs = yield* Inbox.make;
			yield* inputs.cancel(threadId, SessionMessageSchema.ID.make(id));
		}).pipe(Effect.provideContext(services));
	});

	it(
		"asks the model nothing when the only pending prompt is cancelled before promotion",
		Effect.gen(function* () {
			yield* reset;
			const threads = yield* Thread.Service;
			const inputs = yield* Inbox.make;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_withdrawn", threadId, delivery: "steer" });
			yield* cancelBeforePromotion(threadId, "msg_withdrawn");

			// A wake, as a prompt sends: a forced resume would answer regardless.
			const execution = yield* RunnerExecution.Service;
			yield* execution.wake(threadId);
			yield* settle(threadId);

			expect(seen).toEqual(["succeeded"]);
			expect(
				Option.getOrThrow(yield* inputs.find(SessionMessageSchema.ID.make("msg_withdrawn"))).cancelledSeq,
			).toBeDefined();
			expect(contexts).toEqual([]);
			expect(yield* threads.line(threadId)).toEqual([]);
		}),
	);

	it(
		"still runs a queued follow-up when the steer that started the run is cancelled before promotion",
		Effect.gen(function* () {
			yield* reset;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			yield* send(threadId, "A");
			yield* settle(threadId);

			yield* admit({ id: "B", threadId, delivery: "followUp" });
			yield* admit({ id: "S", threadId, delivery: "steer" });
			yield* cancelBeforePromotion(threadId, "S");
			const execution = yield* RunnerExecution.Service;
			yield* execution.wake(threadId);
			yield* settle(threadId);

			expect(seen).toEqual(["succeeded", "succeeded"]);
			expect(contexts.map(texts)).toEqual([["A"], ["A", "B"]]);
		}),
	);

	// A failed run does not start the next one: what was sent while it failed is parked, and the next
	// prompt places it: the steers and the oldest follow-up with that prompt, in admission order.
	it(
		"keeps prompts sent while a run fails queued until the next prompt places them",
		Effect.gen(function* () {
			yield* reset;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const services = yield* Effect.context<Control.Service | Thread.Service>();
			script.push("fail");
			during.run = Effect.all([send(threadId, "F1", "followUp"), send(threadId, "S1")]).pipe(
				Effect.asVoid,
				Effect.orDie,
				Effect.provideContext(services),
			);

			yield* send(threadId, "A");
			yield* settle(threadId);

			expect(seen).toEqual(["failed"]);
			expect(contexts.map(texts)).toEqual([["A"]]);

			yield* send(threadId, "N");
			yield* settle(threadId);

			expect(seen).toEqual(["failed", "succeeded"]);
			expect(contexts.map(texts).slice(1)).toEqual([["A", "F1", "S1", "N"]]);
		}),
	);

	// Asking for the steer lane wakes a parked prompt even when it already is a steer: "send now" runs it.
	it(
		"runs a parked steer asked for the steer lane again",
		Effect.gen(function* () {
			yield* reset;
			const control = yield* Control.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const services = yield* Effect.context<Control.Service | Thread.Service>();
			script.push("fail");
			during.run = send(threadId, "S1").pipe(Effect.asVoid, Effect.orDie, Effect.provideContext(services));

			yield* send(threadId, "A");
			yield* settle(threadId);
			expect(yield* control.update(threadId, SessionMessageSchema.ID.make("S1"), { delivery: "steer" })).toBe(true);
			yield* settle(threadId);

			expect(seen).toEqual(["failed", "succeeded"]);
			expect(contexts.map(texts)).toEqual([["A"], ["A", "S1"]]);
		}),
	);

	// A prompt accepted after a failure, whose host died before running it, runs on the next start as its
	// wake would have: the parked follow-up first, not another answer to the failed reply.
	it(
		"runs a prompt accepted after a failure on the next start as its wake would have",
		Effect.gen(function* () {
			yield* reset;
			const control = yield* Control.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const services = yield* Effect.context<Control.Service | Thread.Service>();
			script.push("fail");
			during.run = send(threadId, "F1", "followUp").pipe(
				Effect.asVoid,
				Effect.orDie,
				Effect.provideContext(services),
			);

			yield* send(threadId, "A");
			yield* settle(threadId);
			// Accepted, with no wake: the host died before its run.
			yield* admit({ id: "C", threadId, delivery: "followUp" });
			yield* control.resumeUnfinished;

			expect(seen).toEqual(["failed", "succeeded", "succeeded"]);
			expect(contexts.map(texts)).toEqual([["A"], ["A", "F1"], ["A", "F1", "C"]]);
		}),
	);

	// Two follow-ups parked behind a failure: a waking steer promotes the first with it; once that run
	// succeeds (`head` clears to 0), the second follow-up drains in its own run rather than staying parked.
	it(
		"unparks a second parked follow-up once the run woken by a steer succeeds",
		Effect.gen(function* () {
			yield* reset;
			const seen = yield* outcomes;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			const services = yield* Effect.context<Control.Service | Thread.Service>();
			script.push("fail");
			during.run = send(threadId, "F1", "followUp").pipe(
				Effect.andThen(send(threadId, "F2", "followUp")),
				Effect.asVoid,
				Effect.orDie,
				Effect.provideContext(services),
			);

			yield* send(threadId, "A");
			yield* settle(threadId);
			expect(seen).toEqual(["failed"]);
			expect(yield* threads.parked(threadId)).toBe(true);

			yield* send(threadId, "N");
			yield* settle(threadId);

			expect(seen).toEqual(["failed", "succeeded", "succeeded"]);
			expect(contexts.map(texts)).toEqual([["A"], ["A", "F1", "N"], ["A", "F1", "N", "F2"]]);
			expect(Option.getOrThrow(yield* threads.get(threadId)).head).toBe(0);
		}),
	);

	// A stop claims the wakes of what was sent during the run: it stays queued, and the next prompt
	// places it: the steers and the oldest follow-up with that prompt, in admission order.
	it(
		"keeps prompts sent before a stop queued until the next prompt places them",
		Effect.gen(function* () {
			yield* reset;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			script.push("hang");
			const streaming = yield* Deferred.make<void>();
			yield* events.listen((event) =>
				event.type === "session.llm.text.delta"
					? Deferred.succeed(streaming, undefined).pipe(Effect.asVoid)
					: Effect.void,
			);

			yield* send(threadId, "A");
			yield* Deferred.await(streaming);
			yield* send(threadId, "S1");
			yield* send(threadId, "F1", "followUp");
			yield* execution.interrupt(threadId, "user", { awaitSettlement: true });
			yield* settle(threadId);

			expect(seen).toEqual(["interrupted"]);
			expect((yield* delivered(threadId)).map((row) => [row.id, row.promotedSeq !== null])).toEqual([
				["A", true],
				["S1", false],
				["F1", false],
			]);

			yield* send(threadId, "N");
			yield* settle(threadId);

			expect(seen).toEqual(["interrupted", "succeeded"]);
			expect(contexts.map(texts).slice(1)).toEqual([["A", "S1", "F1", "N"]]);
		}),
	);
});

describe("runner loop — resume after restart", () => {
	const provider = scriptedProvider();
	const { contexts, script } = provider;
	// Live, with a short backoff: a resumed request whose attempt was carried waits out its retry first.
	const { live: it } = testEffect(runtime({ open: provider.open, settings: settings({ baseDelayMs: 1 }) }));

	/** Whether the next server start would resume the thread, and its restart count. */
	const stateOf = (threadId: ThreadSchema.ID) =>
		Effect.gen(function* () {
			const threads = yield* Thread.Service;
			const row = Option.getOrThrow(yield* threads.get(threadId));
			return { unfinished: yield* threads.resumable(threadId), restarts: row.restarts };
		});

	/** The thread's state each time a run starts, as it starts. */
	const atEachStart = (threadId: ThreadSchema.ID) =>
		Effect.gen(function* () {
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const seen: Array<{ unfinished: boolean; restarts: number }> = [];
			yield* events.listen((event) =>
				Schema.is(EventList.ExecutionStarted)(event) && event.data.threadId === threadId
					? stateOf(threadId).pipe(
							Effect.map((state) => {
								seen.push(state);
							}),
							Effect.orDie,
							Effect.provideService(Thread.Service, threads),
						)
					: Effect.void,
			);
			return seen;
		});

	/** Resolves once a request that streams until stopped is streaming. */
	const hanging = Effect.gen(function* () {
		const events = yield* Event.Service;
		const streaming = yield* Deferred.make<void>();
		yield* events.listen((event) =>
			Schema.is(EventList.LLMTextDelta)(event) && event.data.delta === "partial"
				? Deferred.succeed(streaming, undefined).pipe(Effect.asVoid)
				: Effect.void,
		);
		return Deferred.await(streaming);
	});

	/**
	 * What a process that died mid-reply leaves, once the next start swept it: the prompt in the
	 * conversation, the reply it was streaming still a draft, and the run interrupted by a crash.
	 */
	const crashedMidReply = Effect.fnUntraced(function* (threadId: ThreadSchema.ID, id: string) {
		const events = yield* Event.Service;
		const inputs = yield* Inbox.make;
		yield* admit({ id, threadId, delivery: "steer" });
		yield* inputs.promote(threadId, Number.MAX_SAFE_INTEGER, "postTools");
		const input: LLM.Input = {
			resolvedModel: yield* LLM.resolve({ provider: "openai", model: "gpt-6-luna" }),
			threadId,
			context: { messages: [] },
			provider: "openai",
			model: "gpt-6-luna",
		};
		const draft = assistant(input, 99, { parts: [{ type: "text", text: "half a reply" }] });
		yield* events.publish(EventList.LLMStarted, {
			timestamp: DateTime.makeUnsafe(1),
			sessionId: yield* sessionOf(threadId),
			threadId,
			messageId: SessionMessageSchema.ID.from(draft.messageId),
			message: draft,
		});
		yield* events.publish(EventList.ExecutionInterrupted, {
			timestamp: DateTime.makeUnsafe(2),
			sessionId: yield* sessionOf(threadId),
			threadId,
			reason: "crash",
		});
	});

	it(
		"does not resume a run the user stopped",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const streaming = yield* hanging;
			script.push("hang");
			yield* send(threadId, "A");
			yield* streaming;
			yield* send(threadId, "S1");
			yield* execution.interrupt(threadId, "user", { awaitSettlement: true });
			yield* settle(threadId);

			// The stop is the user's: what was queued behind it stays parked, not resumed.
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
			yield* control.resumeUnfinished;

			expect(seen).toEqual(["interrupted"]);
			expect(contexts.map(texts)).toEqual([["A"]]);
			expect((yield* delivered(threadId)).map((row) => [row.id, row.promotedSeq !== null])).toEqual([
				["A", true],
				["S1", false],
			]);
		}),
	);

	// A shutdown is no crash: the run resumes uncounted, and what was queued behind it runs too.
	it(
		"resumes a run a shutdown closed without counting a restart, and runs its queue",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const streaming = yield* hanging;
			script.push("hang");
			yield* send(threadId, "A");
			yield* streaming;
			yield* send(threadId, "S1");
			yield* send(threadId, "F1", "followUp");
			yield* execution.interrupt(threadId, "shutdown", { awaitSettlement: true });
			yield* settle(threadId);

			expect(yield* stateOf(threadId)).toEqual({ unfinished: true, restarts: 0 });
			const atStart = yield* atEachStart(threadId);
			yield* control.resumeUnfinished;

			// S1 and F1 are still queued as the resumed run starts; A is retried with no inbox boundary,
			// then A's run ends and S1 + F1 promote together at the next run's final boundary.
			expect(atStart).toEqual([
				{ unfinished: true, restarts: 0 },
				{ unfinished: true, restarts: 0 },
			]);
			expect(seen).toEqual(["interrupted", "succeeded", "succeeded"]);
			expect(contexts.map(texts).slice(1)).toEqual([["A"], ["A", "S1", "F1"]]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// The cut-off request is resent as it was; a follow-up queued behind it waits for the answer.
	it(
		"answers the reply a shutdown cut off before a queued follow-up goes in",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const execution = yield* RunnerExecution.Service;
			const { threadId } = yield* seedSession();
			const streaming = yield* hanging;
			script.push("hang");
			yield* send(threadId, "A");
			yield* streaming;
			yield* send(threadId, "B", "followUp");
			yield* execution.interrupt(threadId, "shutdown", { awaitSettlement: true });
			yield* settle(threadId);

			yield* control.resumeUnfinished;

			expect(contexts.map(texts).slice(1)).toEqual([["A"], ["A", "B"]]);
		}),
	);

	it(
		"resumes a run a crash cut off, counting one restart, and answers the prompt again",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			yield* crashedMidReply(threadId, "A");
			const atStart = yield* atEachStart(threadId);

			yield* control.resumeUnfinished;

			expect(atStart).toEqual([{ unfinished: false, restarts: 1 }]);
			expect(contexts.map(texts)).toEqual([["A"]]);
			const path = yield* threads.line(threadId);
			expect(path.map((entry) => [entry.entry.type, entry.entry.state])).toEqual([
				["user", "committed"],
				["assistant", "aborted"],
				["system", "committed"],
				["assistant", "committed"],
			]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// Whatever wakes a cut-off thread first resumes it: a prompt that gets there before recovery does must
	// not make the restart go uncounted, or a host dying in that run is never bounded by the limit.
	it(
		"counts the restart when a prompt reaches a cut-off thread before recovery does",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const { threadId } = yield* seedSession();
			const resumed: Array<boolean> = [];
			yield* events.listen((event) =>
				Schema.is(EventList.ExecutionStarted)(event)
					? Effect.sync(() => {
							resumed.push(event.data.resumed);
						})
					: Effect.void,
			);
			yield* crashedMidReply(threadId, "A");
			const atStart = yield* atEachStart(threadId);

			yield* send(threadId, "B");
			yield* settle(threadId);
			yield* control.resumeUnfinished;

			expect(atStart).toEqual([
				{ unfinished: true, restarts: 1 },
				{ unfinished: true, restarts: 0 },
			]);
			expect(resumed).toEqual([true, false]);
			expect(contexts.map(texts)).toEqual([["A"], ["A", "B"]]);
		}),
	);

	it(
		"ends a run at the restart limit when a prompt reaches it before recovery does",
		Effect.gen(function* () {
			yield* provider.reset;
			const sql = yield* SqlClient.SqlClient;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			yield* crashedMidReply(threadId, "A");
			yield* sql`UPDATE thread SET restarts = ${Control.RESTART_LIMIT}, rev = (SELECT rev FROM store) WHERE id = ${threadId}`;

			yield* send(threadId, "B");
			yield* settle(threadId);

			// The cut-off run ends as a crashloop, and the prompt that woke it is parked with its queue.
			expect(contexts).toEqual([]);
			expect(Option.getOrThrow(yield* threads.get(threadId)).runError).toMatchObject(
				Option.some({ _tag: "runFailed", reason: "crashloop" }),
			);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// The user stopped the cut-off run before anything resumed it: the stop ended the run, and a wake
	// must find nothing to resume rather than force another turn.
	it(
		"runs nothing when a session recovery chose was stopped before its run began",
		Effect.gen(function* () {
			yield* provider.reset;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const { threadId } = yield* seedSession();
			yield* crashedMidReply(threadId, "A");
			yield* events.publish(EventList.ExecutionInterrupted, {
				timestamp: yield* DateTime.now,
				sessionId: yield* sessionOf(threadId),
				threadId,
				reason: "user",
			});

			yield* execution.wake(threadId);
			yield* settle(threadId);

			expect(contexts).toEqual([]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	it(
		"ends a run at the restart limit visibly, and its next prompt runs it again",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const sql = yield* SqlClient.SqlClient;
			const { threadId } = yield* seedSession();
			const failures: Array<EventList.RunFailed["data"]> = [];
			yield* events.listen((event) =>
				Schema.is(EventList.RunFailed)(event)
					? Effect.sync(() => {
							failures.push(event.data);
						})
					: Effect.void,
			);
			yield* crashedMidReply(threadId, "A");
			yield* sql`UPDATE thread SET restarts = ${Control.RESTART_LIMIT}, rev = (SELECT rev FROM store) WHERE id = ${threadId}`;

			yield* control.resumeUnfinished;

			expect(contexts).toEqual([]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
			expect(failures.map((failure) => [failure.reason, failure.message])).toEqual([
				["crashloop", `The run was interrupted ${Control.RESTART_LIMIT} times in a row; it is not resumed again`],
			]);
			const [, healed] = yield* threads.line(threadId);
			expect(healed!.entry.state).toBe("aborted");
			expect(healed!.parts.map((part) => JSON.parse(part.data).text)).toEqual(["half a reply"]);

			yield* send(threadId, "B");
			yield* settle(threadId);

			expect(contexts.map(texts)).toEqual([["A", "B"]]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// The run's own terminal is its end: a stop that lands while `run.failed` commits must not end it twice
	// as interrupted, which would make the thread resumable and run its parked queue on the next start.
	it(
		"ends a run once when a stop lands while its run.failed commits",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const sql = yield* SqlClient.SqlClient;
			const { threadId } = yield* seedSession();
			const terminals: Array<string> = [];
			yield* events.listen((event) =>
				event.type === EventList.RunFailed.type
					? execution
							.interrupt(threadId, "user")
							.pipe(Effect.andThen(Effect.sync(() => terminals.push(event.type))))
					: event.type.startsWith("session.execution.") && event.type !== EventList.ExecutionStarted.type
						? Effect.sync(() => terminals.push(event.type))
						: Effect.void,
			);
			yield* crashedMidReply(threadId, "A");
			yield* admit({ id: "Q", threadId, delivery: "followUp" });
			yield* sql`UPDATE thread SET restarts = ${Control.RESTART_LIMIT}, rev = (SELECT rev FROM store) WHERE id = ${threadId}`;

			// The stop interrupts the recovery it joined.
			yield* Effect.exit(control.resumeUnfinished);
			yield* settle(threadId);

			// The sweep's crash, then the abandoned run's own end, and nothing after it.
			expect(terminals).toEqual(["session.execution.interrupted", "session.run.failed"]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// The stop lands after the run's success but before its drain returns: it is still the user's, so a prompt
	// sent as the run ended is parked rather than left to run on the next start.
	it(
		"parks a prompt sent as its run succeeds when a stop lands before the drain returns",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const sessionId = yield* sessionOf(threadId);
			let stopped = false;
			yield* events.listen((event) =>
				event.type === EventList.ExecutionSucceeded.type && !stopped
					? Effect.sync(() => (stopped = true)).pipe(
							Effect.andThen(
								control.prompt({
									sessionId,
									threadId,
									id: SessionMessageSchema.ID.make("Q"),
									prompt: PromptSchema.Prompt.fromText("Q"),
									delivery: "followUp",
								}),
							),
							Effect.andThen(execution.interrupt(threadId, "user")),
							Effect.orDie,
							Effect.asVoid,
						)
					: Effect.void,
			);

			yield* send(threadId, "A");
			yield* settle(threadId);
			yield* control.resumeUnfinished;

			expect(seen).toEqual(["succeeded", "interrupted"]);
			expect(contexts.map(texts)).toEqual([["A"]]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
			expect((yield* delivered(threadId)).map((row) => [row.id, row.promotedSeq])).toEqual([
				["A", expect.any(Number)],
				["Q", null],
			]);
		}),
	);

	// The drain is gone and its `settled` hook is running: a stop finds nothing to interrupt, yet a prompt sent
	// in that window would otherwise run on its own at the next start. The stop is decided from durable state.
	it(
		"parks a prompt sent while a failed run settles when the stop finds no drain to interrupt",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			const services = yield* Effect.context<Control.Service | Thread.Service>();
			const stopped: boolean[] = [];
			yield* events.listen((event) =>
				event.type === EventList.ExecutionFailed.type
					? send(threadId, "Q", "followUp").pipe(
							Effect.andThen(control.interrupt(threadId, { reason: "user" })),
							Effect.map((accepted) => void stopped.push(accepted)),
							Effect.orDie,
							Effect.provideContext(services),
						)
					: Effect.void,
			);
			script.push("fail");

			yield* send(threadId, "A");
			yield* settle(threadId);
			yield* control.resumeUnfinished;

			// No drain was left to interrupt: the stop is recorded against the runnable prompt instead.
			expect(stopped).toEqual([true]);
			expect(seen).toEqual(["failed", "interrupted"]);
			expect(contexts.map(texts)).toEqual([["A"]]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// A stop after `run.failed` ends nothing: the run row keeps the failure, and the stop only parks what was
	// sent in between.
	it(
		"keeps a run's failure when a stop after its run.failed parks a prompt sent in between",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const sql = yield* SqlClient.SqlClient;
			const { threadId } = yield* seedSession();
			const services = yield* Effect.context<Control.Service | Thread.Service>();
			let failedSeq = 0;
			yield* events.listen((event) =>
				event.type === EventList.RunFailed.type
					? Effect.sync(() => (failedSeq = event.durable?.seq ?? 0)).pipe(
							Effect.andThen(send(threadId, "Q", "followUp")),
							Effect.andThen(execution.interrupt(threadId, "user")),
							Effect.asVoid,
							Effect.orDie,
							Effect.provideContext(services),
						)
					: Effect.void,
			);
			yield* crashedMidReply(threadId, "A");
			yield* sql`UPDATE thread SET restarts = ${Control.RESTART_LIMIT}, rev = (SELECT rev FROM store) WHERE id = ${threadId}`;

			yield* Effect.exit(control.resumeUnfinished);
			yield* settle(threadId);

			const [row] = yield* sql<{
				runOutcome: string;
				runError: string;
				head: number;
			}>`SELECT run_outcome, run_error, head FROM thread WHERE id = ${threadId}`;
			expect(row!.runOutcome).toBe("failed");
			expect(JSON.parse(row!.runError)).toMatchObject({ _tag: "runFailed", reason: "crashloop" });
			expect(row!.head).toBeGreaterThan(failedSeq);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
			expect(contexts).toEqual([]);
		}),
	);

	// A thread a crash cut off, stopped before a drain opened a run: nothing is runnable, but the stop must
	// still stand, or the next start resumes the run the user stopped.
	it(
		"keeps a stop that lands before the run opened on a thread a crash cut off",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			yield* crashedMidReply(threadId, "A");

			yield* execution.wake(threadId);
			expect(yield* execution.interrupt(threadId, "user")).toBe(true);
			yield* settle(threadId);
			yield* control.resumeUnfinished;

			expect(contexts).toEqual([]);
			expect(seen).toEqual(["interrupted", "interrupted"]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// A shutdown that reaches a run the user already asked to stop must not end it as a shutdown, or the
	// next start resumes what the user stopped.
	it(
		"ends a run asked to stop as stopped when a shutdown interrupts it",
		Effect.gen(function* () {
			yield* provider.reset;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			const base = { sessionId: yield* sessionOf(threadId), threadId };
			const streaming = yield* hanging;
			script.push("hang");
			yield* send(threadId, "A");
			yield* streaming;
			yield* events.publish(EventList.ExecutionStopping, { ...base, timestamp: yield* DateTime.now });

			// A shutdown end published against the stop's record rolls back.
			const lost = yield* Effect.exit(
				events.publish(EventList.ExecutionInterrupted, {
					...base,
					timestamp: yield* DateTime.now,
					reason: "shutdown",
				}),
			);
			expect(Exit.isFailure(lost)).toBe(true);
			yield* execution.interrupt(threadId, "shutdown", { awaitSettlement: true });

			expect(Option.getOrThrow(yield* threads.get(threadId)).runError).toEqual(
				Option.some({ _tag: "interrupted", reason: "user" }),
			);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
		}),
	);

	// The stop is accepted before the drain opened its run: it is still the user's, so what woke the drain
	// is parked rather than left to run on the next start.
	it(
		"parks a prompt whose drain a stop interrupted before its run opened",
		Effect.gen(function* () {
			yield* provider.reset;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();

			yield* send(threadId, "A");
			expect(yield* execution.interrupt(threadId, "user")).toBe(true);
			yield* settle(threadId);

			expect(contexts).toEqual([]);
			expect(seen).toEqual(["interrupted"]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
			expect((yield* delivered(threadId)).map((row) => [row.id, row.promotedSeq])).toEqual([["A", null]]);
		}),
	);

	// A run that makes progress has not crash-looped, so its count starts over mid-run.
	it(
		"starts the restart count over once a turn commits, while the run goes on",
		Effect.gen(function* () {
			yield* provider.reset;
			const sql = yield* SqlClient.SqlClient;
			const execution = yield* RunnerExecution.Service;
			const seen = yield* outcomes;
			const { threadId } = yield* seedSession();
			yield* sql`UPDATE thread SET restarts = 3, rev = (SELECT rev FROM store) WHERE id = ${threadId}`;
			const streaming = yield* hanging;
			script.push("tool", "hang");

			yield* send(threadId, "A");
			yield* streaming;

			// Still inside the same run (no ExecutionSucceeded yet), yet TurnEnded already reset restarts.
			expect(seen).toEqual([]);
			expect(yield* stateOf(threadId)).toEqual({ unfinished: false, restarts: 0 });
			yield* execution.interrupt(threadId, "user", { awaitSettlement: true });
		}),
	);

	// A user stop (`ExecutionStopping`) that lands while an open run is publishing `ExecutionSucceeded`
	// must keep `head` at the stop position so a queued follow-up stays parked rather than unparking.
	it(
		"keeps a follow-up parked when ExecutionStopping lands just before ExecutionSucceeded",
		Effect.gen(function* () {
			yield* provider.reset;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			yield* events.publish(EventList.ExecutionStarted, {
				timestamp: yield* DateTime.now,
				sessionId,
				threadId,
				resumed: false,
			});
			yield* admit({ id: "B", threadId, delivery: "followUp" });
			const stopping = yield* events.publish(EventList.ExecutionStopping, {
				timestamp: yield* DateTime.now,
				sessionId,
				threadId,
			});
			yield* events.publish(EventList.ExecutionSucceeded, {
				timestamp: yield* DateTime.now,
				sessionId,
				threadId,
			});

			const row = Option.getOrThrow(yield* threads.get(threadId));
			expect(row.head).toBe(stopping.durable?.seq);
			expect(yield* threads.runnable(threadId)).toBe(false);
			expect(yield* threads.parked(threadId)).toBe(true);
		}),
	);
});

describe("runner loop — cancel and unfinished replies", () => {
	const provider = scriptedProvider();
	const { effect: it } = testEffect(runtime({ open: provider.open }));

	// A shutdown cut off the reply to A while B waited. Cancelling B must not drop A's unfinished
	// reply: the next start still resumes the thread.
	it(
		"keeps a thread unfinished when cancelling the last queued prompt leaves a reply cut off",
		Effect.gen(function* () {
			yield* provider.reset;
			const control = yield* Control.Service;
			const execution = yield* RunnerExecution.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();
			const streaming = yield* Deferred.make<void>();
			yield* events.listen((event) =>
				Schema.is(EventList.LLMTextDelta)(event) && event.data.delta === "partial"
					? Deferred.succeed(streaming, undefined).pipe(Effect.asVoid)
					: Effect.void,
			);
			provider.script.push("hang");
			yield* send(threadId, "A");
			yield* Deferred.await(streaming);
			yield* send(threadId, "B", "followUp");
			yield* execution.interrupt(threadId, "shutdown", { awaitSettlement: true });
			yield* settle(threadId);

			yield* control.cancel(threadId, SessionMessageSchema.ID.make("B"));

			expect(yield* threads.resumable(threadId)).toBe(true);
		}),
	);
});

describe("runner loop — lifecycle hooks", () => {
	const echo = Tool.register(
		Tool.make({
			name: "echo",
			description: "echoes text",
			parameters: Schema.Struct({ value: Schema.String }),
			success: Schema.String,
			encodeContent: (value: string) => [{ type: "text", text: value }],
			handler: ({ value }) => Effect.succeed(value),
		}),
	);
	const late = Tool.register(
		Tool.make({
			name: "echo_late",
			description: "declared from the second snapshot on",
			parameters: Schema.Struct({ value: Schema.String }),
			success: Schema.String,
			encodeContent: (value: string) => [{ type: "text", text: value }],
			handler: ({ value }) => Effect.succeed(value),
		}),
	);
	const echoCall = {
		type: "toolCall" as const,
		callID: "call_echo",
		name: "echo",
		arguments: { value: "hello" },
		status: "pending" as const,
		time: { start: 1, end: 1 },
	};
	/** A fresh tool turn per test, since it counts its own requests. */
	const recording = (contexts: Message.Context[]): LLM.Open => {
		const next = toolTurn(echoCall);
		return (input, signal) => {
			contexts.push(input.context);
			return next(input, signal);
		};
	};
	const toolNames = (context: Message.Context) =>
		(context.tools ?? []).map((tool) => tool.name).filter((name) => name.startsWith("echo"));

	describe("a tool-use chain", () => {
		const contexts: Message.Context[] = [];
		const calls: Array<Record<string, unknown>> = [];
		let snapshots = 0;
		const hooks: Hooks.Interface = {
			prepareNextTurn: (turn, next) =>
				Effect.sync(() => {
					calls.push({
						hook: "prepareNextTurn",
						completed: turn.reason,
						tools: next.tools.defs.map((def) => def.name).filter((name) => name.startsWith("echo")),
					});
					return next;
				}),
			prepareRequest: (request, attempt) =>
				Effect.sync(() => {
					calls.push({ hook: "prepareRequest", retry: attempt.retry });
					return request;
				}),
			finishTurn: (turn) =>
				Effect.sync(() => {
					calls.push({ hook: "finishTurn", reason: turn.reason });
					return undefined;
				}),
		};
		const { effect: it } = testEffect(
			runtime({
				open: recording(contexts),
				hooks,
				plugins: [
					...plugins,
					{
						id: "test.tool.echo",
						kind: "tool",
						setup: (ctx) => {
							snapshots += 1;
							ctx.plugin.tools.add(echo);
							// A tool the plugin only declares from the second snapshot on.
							if (snapshots > 1) ctx.plugin.tools.add(late);
						},
					},
				],
			}),
		);

		it(
			"snapshots before each turn, so a tool declared mid-chain reaches the next request",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_chain", threadId, delivery: "steer" });

				yield* execution.resume(threadId);

				expect(snapshots).toBe(2);
				expect(contexts.map(toolNames)).toEqual([["echo"], ["echo", "echo_late"]]);
				yield* Effect.promise(() =>
					expect(
						`${JSON.stringify({ calls, requestTools: contexts.map(toolNames) }, null, "\t")}\n`,
					).toMatchFileSnapshot("./__artifacts__/runner.hooks.json"),
				);
			}),
		);
	});

	describe("pending input", () => {
		const seen: Array<ReadonlyArray<string>> = [];
		const { effect: it } = testEffect(
			runtime({
				open: recording([]),
				hooks: hooksOf({
					finishTurn: (turn) =>
						Effect.sync(() => {
							seen.push(turn.pending.map((item) => `${item.delivery}:${item.id}`));
							return undefined;
						}),
				}),
				plugins: [...plugins, { id: "test.tool.echo", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(echo) }],
			}),
		);

		it(
			"shows the queued steers and the oldest follow-up, without promoting them",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_first", threadId, delivery: "steer" });
				yield* admit({ id: "msg_later", threadId, delivery: "followUp" });
				yield* admit({ id: "msg_next", threadId, delivery: "followUp" });

				yield* execution.resume(threadId);

				// Turn 1 (the steer and the first follow-up; toolUse), turn 2 (stop), turn 3 (second follow-up).
				expect(seen).toEqual([["followUp:msg_next"], ["followUp:msg_next"], []]);
			}),
		);
	});

	describe("finishTurn end", () => {
		const contexts: Message.Context[] = [];
		let prepared = 0;
		/** Runs as the hook ends a run. */
		const ending = { run: Effect.void as Effect.Effect<void> };
		const { effect: it } = testEffect(
			runtime({
				open: recording(contexts),
				hooks: hooksOf({
					finishTurn: (turn) =>
						turn.reason === "toolUse" ? ending.run.pipe(Effect.as("end" as const)) : Effect.undefined,
					prepareNextTurn: (_turn, next) => Effect.sync(() => ((prepared += 1), next)),
				}),
				plugins: [...plugins, { id: "test.tool.echo", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(echo) }],
			}),
		);

		// Level-triggered: the drain ends with a prompt still runnable, so it drains again with no new bell.
		it(
			"ends the run after the committed turn, and what is queued starts the next run without a new prompt",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const seen = yield* outcomes;
				const { threadId } = yield* seedSession();
				const services = yield* Effect.context<Effect.Services<ReturnType<typeof admit>>>();
				ending.run = admit({ id: "msg_queued", threadId, delivery: "followUp" }).pipe(
					Effect.asVoid,
					Effect.provideContext(services),
				);
				yield* admit({ id: "msg_first", threadId, delivery: "steer" });

				yield* execution.resume(threadId);

				expect(prepared).toBe(0);
				expect(seen).toEqual(["succeeded", "succeeded"]);
				// The next run places the follow-up where it lands, after the tool results.
				expect(contexts.map((context) => context.messages.map((message) => message.role))).toEqual([
					["user", "system"],
					["user", "system", "assistant", "user"],
				]);
				expect(contexts.map(texts)).toEqual([["msg_first"], ["msg_first", "msg_queued"]]);
				const rows = yield* delivered(threadId);
				expect(rows.find((row) => row.id === "msg_queued")?.promotedSeq).not.toBeNull();
			}),
		);
	});

	describe("a steer landing while a resume loads", () => {
		const contexts: Message.Context[] = [];
		const gate: { run: Effect.Effect<void> } = { run: Effect.void };
		const { effect: it } = testEffect(
			runtime({
				open: recording(contexts),
				beforeSettings: gate,
				hooks: hooksOf({ finishTurn: (turn) => Effect.succeed(turn.reason === "toolUse" ? "end" : undefined) }),
				plugins: [...plugins, { id: "test.tool.echo", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(echo) }],
			}),
		);

		it(
			"joins the reply being answered, ahead of the queued follow-up",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_first", threadId, delivery: "steer" });
				yield* execution.resume(threadId);
				// Queued with no wake: the explicit resume below finds it behind the unanswered tool results.
				yield* admit({ id: "msg_queued", threadId, delivery: "followUp" });

				const services = yield* Effect.context<Effect.Services<ReturnType<typeof admit>>>();
				gate.run = admit({ id: "msg_late", threadId, delivery: "steer" }).pipe(
					Effect.andThen(
						Effect.sync(() => {
							gate.run = Effect.void;
						}),
					),
					Effect.provideContext(services),
				);
				yield* execution.resume(threadId);

				expect(contexts.map(texts)).toEqual([
					["msg_first"],
					["msg_first", "msg_late"],
					["msg_first", "msg_late", "msg_queued"],
				]);
			}),
		);
	});

	describe("finishTurn continue", () => {
		const contexts: Message.Context[] = [];
		const completed: string[] = [];
		const { effect: it } = testEffect(
			runtime({
				contexts,
				hooks: hooksOf({
					finishTurn: () => Effect.succeed("continue"),
					prepareNextTurn: (turn, next) => Effect.sync(() => (completed.push(turn.reason), next)),
				}),
			}),
		);

		it(
			"sends nothing after a finished reply when nothing was appended",
			Effect.gen(function* () {
				contexts.length = 0;
				completed.length = 0;
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_done", threadId, delivery: "steer" });

				yield* execution.resume(threadId);

				// The decision was honoured (another turn was scheduled) and the leaf guard sent nothing.
				expect(completed).toEqual(["stop"]);
				expect(contexts).toHaveLength(1);
			}),
		);
	});

	describe("finishTurn continue after a tool batch", () => {
		const contexts: Message.Context[] = [];
		const completed: string[] = [];
		const { effect: it } = testEffect(
			runtime({
				open: recording(contexts),
				hooks: hooksOf({
					finishTurn: () => Effect.succeed("continue"),
					prepareNextTurn: (turn, next) => Effect.sync(() => (completed.push(turn.reason), next)),
				}),
				plugins: [...plugins, { id: "test.tool.echo", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(echo) }],
			}),
		);

		it(
			"is met by the tool-result request and adds none of its own",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_tool", threadId, delivery: "steer" });

				yield* execution.resume(threadId);

				expect(completed).toEqual(["toolUse", "stop"]);
				expect(contexts).toHaveLength(2);
			}),
		);
	});

	describe("prepareNextTurn", () => {
		const contexts: Message.Context[] = [];
		const during: { run: Effect.Effect<void> } = { run: Effect.void };
		const { effect: it } = testEffect(
			runtime({
				open: recording(contexts),
				hooks: hooksOf({
					prepareNextTurn: (_turn, next) =>
						during.run.pipe(Effect.as({ ...next, prompt: { ...next.prompt, foundation: "replaced" } })),
				}),
				plugins: [...plugins, { id: "test.tool.echo", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(echo) }],
			}),
		);

		it(
			"its snapshot reaches the next request, with a steer queued while it ran",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_first", threadId, delivery: "steer" });
				const services = yield* Effect.context<Effect.Services<ReturnType<typeof admit>>>();
				during.run = admit({ id: "msg_during", threadId, delivery: "steer" }).pipe(
					Effect.andThen(
						Effect.sync(() => {
							during.run = Effect.void;
						}),
					),
					Effect.provideContext(services),
				);

				yield* execution.resume(threadId);

				expect(contexts.map((context) => context.systemPrompt === "replaced")).toEqual([false, true]);
				expect(contexts.map(texts)).toEqual([["msg_first"], ["msg_first", "msg_during"]]);
			}),
		);
	});

	describe("prepareRequest and queued input", () => {
		const contexts: Message.Context[] = [];
		const seen: Array<ReadonlyArray<string>> = [];
		const during: { run: Effect.Effect<void> } = { run: Effect.void };
		const { effect: it } = testEffect(
			runtime({
				open: recording(contexts),
				hooks: hooksOf({
					prepareRequest: (request) =>
						Effect.sync(() => seen.push(texts(request.context))).pipe(
							Effect.andThen(during.run),
							Effect.as(request),
						),
				}),
				plugins: [...plugins, { id: "test.tool.echo", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(echo) }],
			}),
		);

		it(
			"sees promoted input, and a steer queued while it runs waits for the next turn",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_first", threadId, delivery: "steer" });
				const services = yield* Effect.context<Effect.Services<ReturnType<typeof admit>>>();
				during.run = admit({ id: "msg_during", threadId, delivery: "steer" }).pipe(
					Effect.andThen(
						Effect.sync(() => {
							during.run = Effect.void;
						}),
					),
					Effect.provideContext(services),
				);

				yield* execution.resume(threadId);

				expect(seen).toEqual([["msg_first"], ["msg_first", "msg_during"]]);
				expect(contexts.map(texts)).toEqual(seen);
			}),
		);
	});

	describe("prepareRequest on a retry", () => {
		const models: string[] = [];
		const attempts: Array<{ readonly retry: number; readonly failed?: string }> = [];
		const open = scripted([{ failure: { _tag: "Unavailable", retryable: true } }], [], models);
		const { live: it } = testEffect(
			runtime({
				open,
				settings: settings({ baseDelayMs: 5, maxDelayMs: 8 }),
				hooks: hooksOf({
					prepareRequest: (request, attempt) =>
						Effect.sync(() => {
							attempts.push(attempt);
							return attempt.retry > 0 ? { ...request, model: "routed-model" } : request;
						}),
				}),
			}),
		);

		it(
			"sees the retry number and failure, and its replacement model reaches the request",
			Effect.gen(function* () {
				const execution = yield* RunnerExecution.Service;
				const { threadId } = yield* seedSession();
				yield* admit({ id: "msg_route", threadId, delivery: "steer" });

				yield* execution.resume(threadId);

				expect(attempts).toMatchObject([
					{ retry: 0 },
					{ retry: 1, failed: expect.stringContaining("Unavailable failure") },
				]);
				expect(models[1]).toBe("routed-model");
				expect(models[0]).not.toBe("routed-model");
			}),
		);
	});
});

describe("runner loop — tool exposure", () => {
	const tool = (name: string, exposure?: Tool.ToolExposure) =>
		Tool.register(
			Tool.make({
				name,
				description: `${name} tool`,
				promptSnippet: `${name} snippet`,
				promptGuidelines: [`${name} guideline`],
				...(exposure === undefined ? {} : { exposure }),
				parameters: Schema.Struct({ value: Schema.String }),
				success: Schema.String,
				encodeContent: (value: string) => [{ type: "text", text: value }],
				handler: ({ value }) => Effect.succeed(value),
			}),
		);
	const contexts: Message.Context[] = [];
	const next = toolTurn({
		type: "toolCall",
		callID: "call_deferred",
		name: "x_deferred",
		arguments: { value: "hello" },
		status: "pending",
		time: { start: 1, end: 1 },
	});
	const { effect: it } = testEffect(
		runtime({
			open: (input, signal) => {
				contexts.push(input.context);
				return next(input, signal);
			},
			plugins: [
				...plugins,
				{
					id: "test.tool.exposure",
					kind: "tool",
					setup: (ctx) => {
						ctx.plugin.tools.add(tool("x_direct"));
						ctx.plugin.tools.add(tool("x_model", "model"));
						ctx.plugin.tools.add(tool("x_codemode", "codemode"));
						ctx.plugin.tools.add(tool("x_deferred", "deferred"));
						ctx.plugin.tools.add(tool("x_hidden", "hidden"));
						// Overrides the built-in, so the bash file-ops rule must go with it.
						ctx.plugin.tools.add(tool("bash", "hidden"));
					},
				},
			],
		}),
	);

	it(
		"declares only direct and model tools, in the request and the prompt, and refuses the rest",
		Effect.gen(function* () {
			const execution = yield* RunnerExecution.Service;
			const { threadId } = yield* seedSession();
			yield* admit({ id: "msg_exposure", threadId, delivery: "steer" });

			yield* execution.resume(threadId);

			expect(contexts).toHaveLength(2);
			const section = (name: string) =>
				new RegExp(`<${name}>\\n([\\s\\S]*?)\\n</${name}>`).exec(
					Transcript.getCurrentSystemPrompt(contexts[0]!),
				)?.[1];
			const reply = contexts[1]!.messages.find((message) => message.role === "assistant");
			const call = reply?.role === "assistant" ? reply.parts.find((part) => part.type === "toolCall") : undefined;
			const result = {
				requestTools: contexts.map((context) => (context.tools ?? []).map((tool) => tool.name)),
				tools: section("tools"),
				rules: section("rules"),
				deferredCall: call,
			};
			expect(result.requestTools[0]).toContain("x_model");
			expect(result.requestTools[0]).not.toContain("bash");
			yield* Effect.promise(() =>
				expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
					"./__artifacts__/tools.exposure.json",
				),
			);
		}),
	);
});

describe("runner loop — backoff crash startup accounting and snapshot shutdown", () => {
	const provider = scriptedProvider();
	const { contexts } = provider;
	const gate: { run: Effect.Effect<void> } = { run: Effect.void };
	const { live: it } = testEffect(
		runtime({ open: provider.open, settings: settings({ baseDelayMs: 1 }), beforeSettings: gate }),
	);

	it(
		"counts startup crashes toward restartLimit after a retry-backoff crash instead of crashlooping forever",
		Effect.gen(function* () {
			yield* provider.reset;
			gate.run = Effect.void;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const inputs = yield* Inbox.make;
			const { threadId } = yield* seedSession();
			const sessionId = yield* sessionOf(threadId);

			// Seed a thread sleeping in retry backoff: attempt=2, no open draft, run_state='running'.
			yield* admit({ id: "msg_backoff", threadId, delivery: "steer" });
			yield* inputs.promote(threadId, Number.MAX_SAFE_INTEGER, "postTools");
			yield* events.publish(EventList.ExecutionStarted, {
				timestamp: DateTime.makeUnsafe(1),
				sessionId,
				threadId,
				resumed: false,
			});
			yield* events.publish(EventList.RetryScheduled, {
				timestamp: DateTime.makeUnsafe(2),
				sessionId,
				threadId,
				attempt: 1,
				maxRetries: 3,
				delayMs: 60_000,
				message: "transient failure",
			});

			// Initial crash while asleep in retry backoff stays uncounted (`asleepOf` is true).
			yield* control.sweep;
			const afterBackoffCrash = Option.getOrThrow(yield* threads.get(threadId));
			expect(afterBackoffCrash.restarts).toBe(0);
			expect(afterBackoffCrash.attempt).toEqual(Option.some(2));

			// Subsequent crashes during resume startup (`state.snapshot`, while run_state='starting')
			// must count toward restartLimit even though attempt=2 and no draft is open.
			for (let crash = 1; crash <= Control.RESTART_LIMIT; crash++) {
				const enteredSnapshot = yield* Deferred.make<void>();
				let loadCount = 0;
				gate.run = Effect.suspend(() => {
					loadCount += 1;
					// 1st settings.load is execute.ts restartLimit check; 2nd is inside state.snapshot.
					if (loadCount < 2) return Effect.void;
					return Deferred.succeed(enteredSnapshot, undefined).pipe(Effect.andThen(Effect.never));
				});

				yield* execution.wake(threadId);
				yield* Deferred.await(enteredSnapshot);
				yield* execution.interrupt(threadId, "crash", { awaitSettlement: true });
				yield* settle(threadId);

				const row = Option.getOrThrow(yield* threads.get(threadId));
				expect(row.restarts).toBe(crash);
				expect(row.attempt).toEqual(Option.some(2));
			}

			// At restartLimit, recovery abandons the thread visibly as `crashloop` without calling the model.
			gate.run = Effect.void;
			yield* control.resumeUnfinished;
			const finalRow = Option.getOrThrow(yield* threads.get(threadId));
			expect(finalRow.runError).toMatchObject(Option.some({ _tag: "runFailed", reason: "crashloop" }));
			expect(finalRow.restarts).toBe(0);
			expect(finalRow.attempt).toEqual(Option.none());
			expect(yield* threads.resumable(threadId)).toBe(false);
			expect(contexts).toEqual([]);
		}),
	);

	it(
		"preserves an open carried draft on clean shutdown during state.snapshot, while a user stop settles it",
		Effect.gen(function* () {
			yield* provider.reset;
			gate.run = Effect.void;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const inputs = yield* Inbox.make;
			const { threadId } = yield* seedSession();
			const sessionId = yield* sessionOf(threadId);

			// Seed a streaming request cut off by a host crash: attempt=1 and an open draft remain on disk.
			yield* admit({ id: "msg_snap_shutdown", threadId, delivery: "steer" });
			yield* inputs.promote(threadId, Number.MAX_SAFE_INTEGER, "postTools");
			yield* threads.setAttempt(threadId, 1);
			const input: LLM.Input = {
				resolvedModel: yield* LLM.resolve({ provider: "openai", model: "gpt-6-luna" }),
				threadId,
				context: { messages: [] },
				provider: "openai",
				model: "gpt-6-luna",
			};
			const draft = assistant(input, 101, { parts: [{ type: "text", text: "partial stream" }] });
			yield* events.publish(EventList.LLMStarted, {
				timestamp: DateTime.makeUnsafe(1),
				sessionId,
				threadId,
				messageId: SessionMessageSchema.ID.from(draft.messageId),
				message: draft,
			});
			yield* events.publish(EventList.ExecutionInterrupted, {
				timestamp: DateTime.makeUnsafe(2),
				sessionId,
				threadId,
				reason: "crash",
			});
			expect(Option.isSome(yield* threads.draft(threadId))).toBe(true);
			expect(Option.getOrThrow(yield* threads.get(threadId)).attempt).toEqual(Option.some(1));

			// Clean shutdown during state.snapshot on resume must keep the carried draft intact.
			const enteredSnapshot = yield* Deferred.make<void>();
			let loadCount = 0;
			gate.run = Effect.suspend(() => {
				loadCount += 1;
				if (loadCount < 2) return Effect.void;
				return Deferred.succeed(enteredSnapshot, undefined).pipe(Effect.andThen(Effect.never));
			});
			yield* execution.wake(threadId);
			yield* Deferred.await(enteredSnapshot);
			yield* execution.interrupt(threadId, "shutdown", { awaitSettlement: true });
			yield* settle(threadId);

			expect(Option.isSome(yield* threads.draft(threadId))).toBe(true);
			expect(Option.getOrThrow(yield* threads.get(threadId)).attempt).toEqual(Option.some(1));

			// An explicit user stop during state.snapshot settles the carried draft.
			const enteredForStop = yield* Deferred.make<void>();
			loadCount = 0;
			gate.run = Effect.suspend(() => {
				loadCount += 1;
				if (loadCount < 2) return Effect.void;
				return Deferred.succeed(enteredForStop, undefined).pipe(Effect.andThen(Effect.never));
			});
			yield* execution.wake(threadId);
			yield* Deferred.await(enteredForStop);
			expect(yield* control.interrupt(threadId, { reason: "user", awaitSettlement: true })).toBe(true);
			yield* settle(threadId);

			gate.run = Effect.void;
			expect(Option.isNone(yield* threads.draft(threadId))).toBe(true);
			expect(yield* threads.resumable(threadId)).toBe(false);
		}),
	);
});

describe("runner loop — stop position races", () => {
	const provider = scriptedProvider();
	const { contexts, script } = provider;
	const beforeStart = { run: Effect.void as Effect.Effect<void> };
	const afterStart = { run: Effect.void as Effect.Effect<void> };
	const { live: it } = testEffect(
		runtime({
			open: provider.open,
			beforeExecutionStarted: beforeStart,
			afterExecutionStarted: afterStart,
		}),
	);

	// Ordering 1: forced resume paused after its runnable check and before `execution.started` commits;
	// user stops it (`ExecutionStopping` commits first); `execution.started` rolls back with `RunStaleError`,
	// and sweeping + resuming as after a kill does not open or resume the run.
	it(
		"stops a forced resume between its runnable check and execution.started (stopping commits first)",
		Effect.gen(function* () {
			yield* provider.reset;
			beforeStart.run = Effect.void;
			afterStart.run = Effect.void;
			const control = yield* Control.Service;
			const threads = yield* Thread.Service;
			const sql = yield* SqlClient.SqlClient;
			const { sessionId, threadId } = yield* seedSession();

			const reachedStart = yield* Deferred.make<void>();
			const releaseStart = yield* Deferred.make<void>();
			beforeStart.run = Deferred.succeed(reachedStart, undefined).pipe(Effect.andThen(Deferred.await(releaseStart)));

			const resuming = yield* Effect.forkChild(control.resume(threadId));
			yield* Deferred.await(reachedStart);

			// Stop lands while the drain is inside uninterruptible `publishLifecycle(ExecutionStarted)` before SQLite.
			expect(yield* control.interrupt(threadId, { reason: "user" })).toBe(true);
			beforeStart.run = Effect.void;
			yield* Deferred.succeed(releaseStart, undefined);

			// Even before `settled`, sweep + resumeUnfinished sees no open or unfinished run.
			yield* control.sweep;
			yield* Fiber.join(resuming).pipe(Effect.exit);
			yield* control.resumeUnfinished;

			const row = Option.getOrThrow(yield* threads.get(threadId));
			expect(row.runState).toBe("idle");
			expect(row.stopSeq).toBeGreaterThan(0);
			expect(yield* threads.resumable(threadId)).toBe(false);
			expect(contexts).toEqual([]);
			const started = yield* sql<{ type: string }>`
				SELECT type FROM event WHERE aggregate_id = ${sessionId} AND type = 'session.execution.started.1'
			`;
			expect(started).toEqual([]);
		}),
	);

	// Ordering 2: forced resume commits `execution.started` just before `execution.stopping` lands,
	// then the host is killed before `settled`; `sweep` compares `stop_seq >= run_started_seq`, ends it as `user`,
	// and `resumeUnfinished` does not resume it.
	it(
		"sweeps a forced resume as user when execution.started commits just before execution.stopping and host dies",
		Effect.gen(function* () {
			yield* provider.reset;
			beforeStart.run = Effect.void;
			afterStart.run = Effect.void;
			const control = yield* Control.Service;
			const threads = yield* Thread.Service;
			const { threadId } = yield* seedSession();

			const committedStart = yield* Deferred.make<void>();
			const holdBeforeExit = yield* Deferred.make<void>();
			afterStart.run = Deferred.succeed(committedStart, undefined).pipe(
				Effect.andThen(Deferred.await(holdBeforeExit)),
			);

			const resuming = yield* Effect.forkChild(control.resume(threadId));
			yield* Deferred.await(committedStart);

			// Stop commits `ExecutionStopping` while the drain is still inside uninterruptible start (`settled` hasn't run).
			expect(yield* control.interrupt(threadId, { reason: "user" })).toBe(true);
			const beforeSweep = Option.getOrThrow(yield* threads.get(threadId));
			expect(beforeSweep.runState).toBe("starting");
			expect(beforeSweep.stopSeq).toBeGreaterThan(beforeSweep.runStartedSeq);
			expect(Thread.stopping(beforeSweep)).toBe(true);

			// Simulate SIGKILL before `settled`: run `control.sweep` immediately against the open row.
			yield* control.sweep;
			const swept = Option.getOrThrow(yield* threads.get(threadId));
			expect(swept.runState).toBe("idle");
			expect(Option.getOrUndefined(swept.runOutcome)).toBe("interrupted");
			expect(Option.getOrUndefined(swept.runError)).toEqual({ _tag: "interrupted", reason: "user" });
			expect(yield* threads.resumable(threadId)).toBe(false);

			afterStart.run = Effect.void;
			yield* Deferred.succeed(holdBeforeExit, undefined);
			yield* Fiber.join(resuming).pipe(Effect.exit);
			yield* control.resumeUnfinished;

			expect(contexts).toEqual([]);
		}),
	);

	// Stopping a prompt drain before `execution.started` parks the pre-stop prompt durably, and a brand-new
	// prompt sent immediately after `control.interrupt` returns is NOT swallowed by `settled`.
	it(
		"parks a pre-stop prompt before execution.started without swallowing a prompt sent right after stop returns",
		Effect.gen(function* () {
			yield* provider.reset;
			beforeStart.run = Effect.void;
			afterStart.run = Effect.void;
			const control = yield* Control.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			const reachedStart = yield* Deferred.make<void>();
			const releaseStart = yield* Deferred.make<void>();
			beforeStart.run = Deferred.succeed(reachedStart, undefined).pipe(Effect.andThen(Deferred.await(releaseStart)));

			yield* control.prompt({
				sessionId,
				threadId,
				id: SessionMessageSchema.ID.make("P1"),
				prompt: PromptSchema.Prompt.fromText("P1"),
			});
			yield* Deferred.await(reachedStart);

			// Stop returns without awaiting settlement: `P1` is already parked durably by `ExecutionStopping`.
			expect(yield* control.interrupt(threadId, { reason: "user" })).toBe(true);
			expect(yield* threads.parked(threadId)).toBe(true);
			expect(yield* threads.resumable(threadId)).toBe(false);

			// Immediately send `P2` before `settled` runs; releasing the paused drain must NOT swallow `P2`.
			beforeStart.run = Effect.void;
			yield* control.prompt({
				sessionId,
				threadId,
				id: SessionMessageSchema.ID.make("P2"),
				prompt: PromptSchema.Prompt.fromText("P2"),
			});
			yield* Deferred.succeed(releaseStart, undefined);
			yield* control.wait(threadId);

			// Both `P1` (parked, promoted with `P2`) and `P2` were answered by the successor run.
			expect(contexts).toHaveLength(1);
			expect(contexts[0]!.messages.filter((m) => m.role === "user")).toHaveLength(2);
			expect(yield* threads.parked(threadId)).toBe(false);
		}),
	);

	// Stopping a crashed run before its recovery drain opens `execution.started` closes the cut-off row
	// atomically (`restarts = 0`, `threads.open` empty), and a subsequent new run that crashes still resumes.
	it(
		"closes an idle crashed run atomically on ExecutionStopping and still resumes a later run that crashes",
		Effect.gen(function* () {
			yield* provider.reset;
			beforeStart.run = Effect.void;
			afterStart.run = Effect.void;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			// Seed a crashed run (`restarts = 1`).
			yield* events.publish(EventList.ExecutionStarted, {
				timestamp: yield* DateTime.now,
				sessionId,
				threadId,
				resumed: false,
			});
			yield* events.publish(EventList.ExecutionInterrupted, {
				timestamp: yield* DateTime.now,
				sessionId,
				threadId,
				reason: "crash",
			});
			expect(Option.getOrThrow(yield* threads.get(threadId)).restarts).toBe(1);

			const reachedStart = yield* Deferred.make<void>();
			const releaseStart = yield* Deferred.make<void>();
			beforeStart.run = Deferred.succeed(reachedStart, undefined).pipe(Effect.andThen(Deferred.await(releaseStart)));

			const resuming = yield* Effect.forkChild(control.resumeUnfinished);
			yield* Deferred.await(reachedStart);

			expect(yield* control.interrupt(threadId, { reason: "user" })).toBe(true);
			// Immediately after `control.interrupt` returns (before `settled` or `sweep`): cut-off row is closed, `open` is empty.
			const stopped = Option.getOrThrow(yield* threads.get(threadId));
			expect(stopped.runState).toBe("idle");
			expect(Option.getOrUndefined(stopped.runError)).toEqual({ _tag: "interrupted", reason: "user" });
			expect(stopped.restarts).toBe(0);
			expect((yield* threads.open).map((r) => r.id)).not.toContain(threadId);
			expect(yield* threads.resumable(threadId)).toBe(false);

			beforeStart.run = Effect.void;
			yield* Deferred.succeed(releaseStart, undefined);
			yield* Fiber.join(resuming);
			expect(contexts).toEqual([]);

			// Now start a legitimate new run AFTER the stop and simulate a crash mid-run: `run_started_seq > stop_seq`,
			// so `sweep` must end it as `crash` (not `user`) and `resumeUnfinished` must resume and answer it.
			const committedNew = yield* Deferred.make<void>();
			const holdNew = yield* Deferred.make<void>();
			afterStart.run = Deferred.succeed(committedNew, undefined).pipe(Effect.andThen(Deferred.await(holdNew)));

			yield* control.prompt({
				sessionId,
				threadId,
				id: SessionMessageSchema.ID.make("AfterStop"),
				prompt: PromptSchema.Prompt.fromText("AfterStop"),
			});
			yield* Deferred.await(committedNew);

			const opened = Option.getOrThrow(yield* threads.get(threadId));
			expect(opened.runStartedSeq).toBeGreaterThan(opened.stopSeq);
			expect(Thread.stopping(opened)).toBe(false);

			// Sweep as crash (before `settled`), interrupt the simulated-dead drain so `runner.run` never runs,
			// then verify `resumeUnfinished` resumes and answers `AfterStop`.
			afterStart.run = Effect.void;
			yield* control.sweep;
			expect(Option.getOrUndefined(Option.getOrThrow(yield* threads.get(threadId)).runError)).toEqual({
				_tag: "interrupted",
				reason: "crash",
			});
			const execution = yield* RunnerExecution.Service;
			const stoppingDead = yield* Effect.forkChild(
				execution.interrupt(threadId, "crash", { awaitSettlement: true }),
			);
			yield* Deferred.succeed(holdNew, undefined);
			yield* Fiber.join(stoppingDead);
			expect(contexts).toEqual([]);
			yield* control.resumeUnfinished;

			expect(contexts).toHaveLength(1);
			expect(yield* threads.resumable(threadId)).toBe(false);
		}),
	);

	// A user stop arriving while a host `shutdown` is unwinding upgrades the stop to `user`, so the run is not resumed.
	it(
		"upgrades an in-flight shutdown interruption to a user stop",
		Effect.gen(function* () {
			yield* provider.reset;
			beforeStart.run = Effect.void;
			afterStart.run = Effect.void;
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			const streaming = yield* Deferred.make<void>();
			yield* events.listen((event) =>
				Schema.is(EventList.LLMTextDelta)(event)
					? Deferred.succeed(streaming, undefined).pipe(Effect.asVoid)
					: Effect.void,
			);
			script.push("hang");
			yield* control.prompt({
				sessionId,
				threadId,
				id: SessionMessageSchema.ID.make("H"),
				prompt: PromptSchema.Prompt.fromText("H"),
			});
			yield* Deferred.await(streaming);

			// Host begins shutdown, and before it settles, user explicitly stops the thread.
			expect(yield* control.interrupt(threadId, { reason: "shutdown" })).toBe(true);
			expect(yield* control.interrupt(threadId, { reason: "user", awaitSettlement: true })).toBe(true);
			yield* control.wait(threadId);

			const row = Option.getOrThrow(yield* threads.get(threadId));
			expect(Option.getOrUndefined(row.runError)).toEqual({ _tag: "interrupted", reason: "user" });
			expect(yield* threads.resumable(threadId)).toBe(false);
		}),
	);
});

describe("runner loop — turn limit, durable truncation, and tool-batch crash resume", () => {
	const okResult = Schema.Struct({ ok: Schema.String });
	const tagParams = Schema.Struct({ tag: Schema.String });

	it("enforces maxTurns across restarts, supports -1 override and null clear, and inherits on fork", async () => {
		let calls = 0;
		const open: LLM.Open = (input) =>
			Effect.sync(() => {
				calls += 1;
				const stream = createAssistantMessageEventStream();
				if (calls <= 2 || calls === 4 || calls === 6) {
					const reply = assistant(input, calls, {
						stopReason: "toolUse",
						parts: [pendingCall("noop", { tag: `t${calls}` }, `c_${calls}`)],
					});
					stream.push({ type: "start", partial: reply });
					stream.push({ type: "done", reason: "toolUse", message: reply });
					return stream;
				}
				const reply = assistant(input, calls, {
					stopReason: "stop",
					parts: [{ type: "text", text: `done-${calls}` }],
				});
				stream.push({ type: "start", partial: reply });
				stream.push({ type: "done", reason: "stop", message: reply });
				return stream;
			});

		const noopPlugin: Plugin = {
			id: "test.noop",
			kind: "tool",
			setup: (ctx) => {
				ctx.plugin.tools.add(
					Tool.register(
						Tool.make({
							name: "noop",
							description: "Noop tool",
							parameters: tagParams,
							success: okResult,
							handler: ({ tag }) => Effect.succeed({ ok: tag }),
						}),
					),
				);
			},
		};

		const settingsWithLimit: Info = { ...named, maxTurns: 1 };
		await Effect.gen(function* () {
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			// 1. Settings maxTurns=1 stops after 1 tool-calling turn (calls === 1, no 2nd LLM call).
			yield* control.run({
				sessionId,
				threadId,
				prompt: PromptSchema.Prompt.fromText("hit limit"),
				delivery: "followUp",
			});
			expect(calls).toBe(1);
			const hit = Option.getOrThrow(yield* threads.get(threadId));
			expect(Option.getOrUndefined(hit.runError)).toMatchObject({ _tag: "runFailed", reason: "turn_limit" });
			expect(hit.turns).toBe(0);

			// 2. Thread override maxTurns=-1 disables inherited settings limit, and fork inherits it.
			yield* events.publish(EventList.ThreadConfigured, {
				sessionId,
				threadId,
				timestamp: yield* DateTime.now,
				change: { maxTurns: -1 },
			});
			yield* control.run({
				sessionId,
				threadId,
				prompt: PromptSchema.Prompt.fromText("unlimited"),
				delivery: "followUp",
			});
			expect(calls).toBe(3); // turn 2 (toolUse) + turn 3 (stop)
			expect(Option.getOrUndefined(Option.getOrThrow(yield* threads.get(threadId)).runOutcome)).toBe("succeeded");

			// Fork cut at latest committed entry inherits maxTurns: -1.
			const leaf = (yield* threads.line(threadId)).findLast((item) => item.entry.state === "committed")!;
			const forked = yield* threads.fork({ threadId, entryId: leaf.entry.id });
			const forkedId = forked.thread.id;
			yield* control.run({
				sessionId,
				threadId: forkedId,
				prompt: PromptSchema.Prompt.fromText("forked unlimited"),
				delivery: "followUp",
			});
			expect(calls).toBe(5); // turn 4 (toolUse) + turn 5 (stop)
			expect(Option.getOrUndefined(Option.getOrThrow(yield* threads.get(forkedId)).runOutcome)).toBe("succeeded");

			// 3. Clearing maxTurns with null reverts to settings maxTurns=1.
			yield* events.publish(EventList.ThreadConfigured, {
				sessionId,
				threadId: forkedId,
				timestamp: yield* DateTime.now,
				change: { maxTurns: null },
			});
			yield* control.run({
				sessionId,
				threadId: forkedId,
				prompt: PromptSchema.Prompt.fromText("back to settings"),
				delivery: "followUp",
			});
			expect(calls).toBe(6);
			expect(Option.getOrUndefined(Option.getOrThrow(yield* threads.get(forkedId)).runError)).toMatchObject({
				_tag: "runFailed",
				reason: "turn_limit",
			});
		}).pipe(
			Effect.scoped,
			Effect.provide(runtime({ open, plugins: [noopPlugin], settings: settingsWithLimit })),
			Effect.runPromise,
		);
	});

	it("resumes pending and replay-safe tools on recovery, respects policy flip to unsafe, and rejects ToolStarted after ExecutionStopping", async () => {
		let safePolicy: Tool.ToolReplay = "safe";
		const execCounts = new Map<string, number>();
		let pauseCall: string | undefined;
		let entered = Deferred.makeUnsafe<void>();
		let release = Deferred.makeUnsafe<void>();

		const testPlugin: Plugin = {
			id: "test.replay",
			kind: "tool",
			setup: (ctx) => {
				ctx.plugin.tools.add(
					Tool.register(
						Tool.make({
							name: "safe_tool",
							description: "Replay-safe tool",
							replay: safePolicy,
							parameters: tagParams,
							success: okResult,
							handler: (params, toolCtx) =>
								Effect.gen(function* () {
									execCounts.set(toolCtx.callID, (execCounts.get(toolCtx.callID) ?? 0) + 1);
									if (pauseCall === toolCtx.callID) {
										pauseCall = undefined;
										yield* Deferred.succeed(entered, undefined);
										yield* Deferred.await(release);
									}
									return { ok: params.tag };
								}),
						}),
					),
				);
				ctx.plugin.tools.add(
					Tool.register(
						Tool.make({
							name: "unsafe_tool",
							description: "Unsafe tool",
							replay: "unsafe",
							parameters: tagParams,
							success: okResult,
							handler: (params, toolCtx) =>
								Effect.gen(function* () {
									execCounts.set(toolCtx.callID, (execCounts.get(toolCtx.callID) ?? 0) + 1);
									if (pauseCall === toolCtx.callID) {
										pauseCall = undefined;
										yield* Deferred.succeed(entered, undefined);
										yield* Deferred.await(release);
									}
									return { ok: params.tag };
								}),
						}),
					),
				);
			},
		};

		let step = 0;
		const open: LLM.Open = (input) =>
			Effect.sync(() => {
				step += 1;
				const stream = createAssistantMessageEventStream();
				if (step === 1) {
					const reply = assistant(input, step, {
						stopReason: "toolUse",
						parts: [
							pendingCall("safe_tool", { tag: "a" }, "safe_1"),
							pendingCall("unsafe_tool", { tag: "b" }, "unsafe_pending"),
						],
					});
					stream.push({ type: "start", partial: reply });
					stream.push({ type: "done", reason: "toolUse", message: reply });
					return stream;
				}
				if (step === 3) {
					const reply = assistant(input, step, {
						stopReason: "toolUse",
						parts: [pendingCall("safe_tool", { tag: "c" }, "safe_flip")],
					});
					stream.push({ type: "start", partial: reply });
					stream.push({ type: "done", reason: "toolUse", message: reply });
					return stream;
				}
				const reply = assistant(input, step, {
					stopReason: "stop",
					parts: [{ type: "text", text: `ok-${step}` }],
				});
				stream.push({ type: "start", partial: reply });
				stream.push({ type: "done", reason: "stop", message: reply });
				return stream;
			});

		await Effect.gen(function* () {
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			// 1. Clean shutdown mid safe_tool leaves draft open (no abort, restarts=0); resume replays safe_1 and runs pending unsafe_pending.
			pauseCall = "safe_1";
			yield* control.prompt({
				sessionId,
				threadId,
				prompt: PromptSchema.Prompt.fromText("first"),
				delivery: "followUp",
			});
			yield* Deferred.await(entered);
			expect(yield* control.interrupt(threadId, { reason: "shutdown", awaitSettlement: true })).toBe(true);
			// Draft must still be open after clean shutdown!
			const openDraft = yield* threads.draft(threadId);
			expect(Option.isSome(openDraft)).toBe(true);
			expect(
				openDraft
					.pipe(Option.map((d) => d.parts.map((p) => Option.getOrUndefined(p.status))))
					.pipe(Option.getOrUndefined),
			).toEqual(["running", "pending"]);
			expect(Option.getOrThrow(yield* threads.get(threadId)).restarts).toBe(0);

			yield* control.resumeUnfinished;
			expect(execCounts.get("safe_1")).toBe(2); // replayed!
			expect(execCounts.get("unsafe_pending")).toBe(1); // ran once!
			const afterFirst = (yield* threads.line(threadId)).find(
				(e) => e.entry.id === openDraft.pipe(Option.getOrThrow).entry.id,
			)!;
			expect(afterFirst.parts.map((p) => Option.getOrUndefined(p.status))).toEqual(["completed", "completed"]);

			// 2. Policy flip to unsafe before resume aborts previously-safe running call instead of replaying it.
			entered = Deferred.makeUnsafe<void>();
			release = Deferred.makeUnsafe<void>();
			pauseCall = "safe_flip";
			yield* control.prompt({
				sessionId,
				threadId,
				prompt: PromptSchema.Prompt.fromText("second"),
				delivery: "followUp",
			});
			yield* Deferred.await(entered);
			expect(yield* control.interrupt(threadId, { reason: "shutdown", awaitSettlement: true })).toBe(true);
			const flipDraft = Option.getOrThrow(yield* threads.draft(threadId));
			safePolicy = "unsafe";
			yield* control.resumeUnfinished;
			expect(execCounts.get("safe_flip")).toBe(1); // NOT replayed after policy flipped to unsafe!
			const afterFlip = (yield* threads.line(threadId)).find((e) => e.entry.id === flipDraft.entry.id)!;
			expect(afterFlip.parts.map((p) => Option.getOrUndefined(p.status))).toEqual(["aborted"]);

			// 3. ToolStarted rolls back with RunStoppingError when thread is stopping.
			const stopDraftId = SessionMessageSchema.ID.create();
			yield* events.publish(EventList.ExecutionStarted, {
				sessionId,
				threadId,
				timestamp: yield* DateTime.now,
				resumed: false,
			});
			yield* events.publish(EventList.LLMStarted, {
				sessionId,
				threadId,
				timestamp: yield* DateTime.now,
				messageId: stopDraftId,
				message: assistant(
					{
						context: { systemPrompt: "", messages: [], tools: [] },
						provider: "openai",
						model: "gpt-5.6-luna",
						thinkingLevel: "medium",
					} as unknown as LLM.Input,
					99,
					{
						messageId: stopDraftId,
						stopReason: "toolUse",
						parts: [pendingCall("unsafe_tool", { tag: "x" }, "blocked_call")],
					},
				),
			});
			yield* events.publish(EventList.ExecutionStopping, {
				sessionId,
				threadId,
				timestamp: yield* DateTime.now,
			});
			const defect = yield* events
				.publish(EventList.ToolStarted, {
					sessionId,
					threadId,
					timestamp: yield* DateTime.now,
					messageId: stopDraftId,
					callID: "blocked_call",
					name: "unsafe_tool",
					arguments: { tag: "x" },
					replay: "unsafe",
				})
				.pipe(Effect.exit);
			expect(Exit.isFailure(defect)).toBe(true);
			expect(
				Schema.is(Thread.RunStoppingError)(Cause.squash(Exit.isFailure(defect) ? defect.cause : Cause.empty)),
			).toBe(true);
		}).pipe(Effect.scoped, Effect.provide(runtime({ open, plugins: [testPlugin] })), Effect.runPromise);
	});

	it("healing an old stopped tool-calling draft does not charge thread.turns to a fresh run", async () => {
		const entered = Deferred.makeUnsafe<void>();
		const release = Deferred.makeUnsafe<void>();
		let pauseFirst = true;

		const testPlugin: Plugin = {
			id: "test.healed.turns",
			kind: "tool",
			setup: (ctx) => {
				ctx.plugin.tools.add(
					Tool.register(
						Tool.make({
							name: "work",
							description: "tool for healed draft turn-count test",
							parameters: tagParams,
							success: okResult,
							handler: ({ tag }) =>
								Effect.gen(function* () {
									if (pauseFirst) {
										pauseFirst = false;
										yield* Deferred.succeed(entered, undefined);
										yield* Deferred.await(release);
									}
									return { ok: tag };
								}),
						}),
					),
				);
			},
		};

		let llmCalls = 0;
		const open: LLM.Open = (input) =>
			Effect.sync(() => {
				llmCalls += 1;
				const stream = createAssistantMessageEventStream();
				const reply = assistant(input, llmCalls, {
					stopReason: "toolUse",
					parts: [pendingCall("work", { tag: `t${llmCalls}` }, `call_${llmCalls}`)],
				});
				stream.push({ type: "start", partial: reply });
				stream.push({ type: "done", reason: "toolUse", message: reply });
				return stream;
			});

		await Effect.gen(function* () {
			const control = yield* Control.Service;
			const events = yield* Event.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession();

			// 1. Run 1 enters a tool call, shuts down cleanly (leaving the draft open), then the user
			//    stops the cut-off idle thread so stop_seq and head advance past the open draft.
			yield* control.prompt({
				sessionId,
				threadId,
				prompt: PromptSchema.Prompt.fromText("stopped run"),
				delivery: "followUp",
			});
			yield* Deferred.await(entered);
			expect(yield* control.interrupt(threadId, { reason: "shutdown", awaitSettlement: true })).toBe(true);
			const oldDraft = Option.getOrThrow(yield* threads.draft(threadId));
			expect(yield* control.interrupt(threadId, { reason: "user" })).toBe(true);
			expect(Option.isSome(yield* threads.draft(threadId))).toBe(true);

			// 2. Configure maxTurns = 2 and start a fresh run for a new prompt.
			//    Healing Run 1's old draft must not spend one of Run 2's 2 turns.
			yield* events.publish(EventList.ThreadConfigured, {
				sessionId,
				threadId,
				timestamp: yield* DateTime.now,
				change: { maxTurns: 2 },
			});
			yield* control.run({
				sessionId,
				threadId,
				prompt: PromptSchema.Prompt.fromText("fresh run"),
				delivery: "followUp",
			});

			// Run 1 made 1 LLM call; Run 2 must get its full 2 tool-calling turns before hitting turn_limit.
			expect(llmCalls).toBe(3);
			const healed = (yield* threads.line(threadId)).find((e) => e.entry.id === oldDraft.entry.id)!;
			expect(healed.entry.state).toBe("committed");
			expect(healed.parts.map((p) => Option.getOrUndefined(p.status))).toEqual(["aborted"]);
			const row = Option.getOrThrow(yield* threads.get(threadId));
			expect(Option.getOrUndefined(row.runError)).toMatchObject({ _tag: "runFailed", reason: "turn_limit" });
			expect(row.turns).toBe(0);
		}).pipe(Effect.scoped, Effect.provide(runtime({ open, plugins: [testPlugin] })), Effect.runPromise);
	});
});
