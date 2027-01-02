import "./utils/env.ts";
import { Message } from "@codeworksh/aikit";
import { DateTime, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect } from "vite-plus/test";
import * as Context from "../src/context/context.ts";
import * as Control from "../src/control.ts";
import * as Database from "../src/db/db.ts";
import * as Document from "../src/document/document.ts";
import * as Event from "../src/event/event.ts";
import * as EventList from "../src/event/list.ts";
import * as EventRegistry from "../src/event/registry.ts";
import * as Global from "../src/global.ts";
import * as Inbox from "../src/inbox/inbox.ts";
import * as Mcp from "../src/mcp/mcp.ts";
import * as McpStore from "../src/mcp/store.ts";
import { builtins } from "../src/plugin/builtin.ts";
import type { Plugin } from "../src/plugin/plugin.ts";
import * as Hooks from "../src/runner/hooks.ts";
import * as LLM from "../src/runner/llm.ts";
import * as Loop from "../src/runner/loop.ts";
import * as RunnerExecute from "../src/runner/execute.ts";
import * as RunnerExecution from "../src/runner/execution.ts";
import * as SandboxController from "../src/sandbox/control.ts";
import * as SandboxDriverRegistry from "../src/sandbox/registry.ts";
import * as Process from "../src/sandbox/utils/process.ts";
import * as SessionMessageSchema from "../src/session/message/schema.ts";
import * as SessionProjector from "../src/session/projector.ts";
import * as SessionRuntime from "../src/session/runtime.ts";
import * as SessionSchema from "../src/session/schema.ts";
import * as Session from "../src/session/session.ts";
import * as Settings from "../src/settings/settings.ts";
import * as State from "../src/state/state.ts";
import type * as ThreadSchema from "../src/thread/schema.ts";
import * as Thread from "../src/thread/thread.ts";
import { ToolProgress } from "../src/tool/progress.ts";
import * as Tool from "../src/tool/tool.ts";
import { toolTurn } from "./fixtures/llm.ts";
import { credentials, named } from "./fixtures/model.ts";
import { pooled } from "./fixtures/pool.ts";
import { seedSpace } from "./fixtures/space.ts";
import { testEffect } from "./utils/effect.ts";

const workdirs: string[] = [];
const makeWorkdir = () => {
	const dir = mkdtempSync(join(tmpdir(), "codework-nested-e2e-"));
	workdirs.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of workdirs) rmSync(dir, { recursive: true, force: true });
});

const runtime = (options: {
	readonly open: LLM.Open;
	readonly plugins: ReadonlyArray<Plugin>;
	readonly state?: State.Options;
}) => {
	const database = Database.layer(":memory:");
	const request = LLM.make(options.open);
	const sandbox = SandboxController.layer({ hostCwd: "/" }).pipe(
		Layer.provideMerge(SandboxDriverRegistry.layer()),
		Layer.provideMerge(database),
	);
	return Control.layer.pipe(
		Layer.provideMerge(
			RunnerExecute.layer.pipe(Layer.provide(Loop.layer({ request }).pipe(Layer.provide(Hooks.layer)))),
		),
		Layer.provideMerge(
			((seeded) => State.layer(options.state ?? {}, seeded.ref, seeded.references, seeded.follow, seeded.rebuild))(
				pooled(options.plugins),
			),
		),
		Layer.provideMerge(credentials),
		Layer.provideMerge(Mcp.layer({ hostCwd: "/", home: "/unused/home" }).pipe(Layer.provide(Process.host))),
		Layer.provideMerge(McpStore.layer),
		Layer.provideMerge(SessionRuntime.layer),
		Layer.provideMerge(
			Layer.succeed(Settings.Service, {
				load: () => Effect.succeed(named),
				locate: () => Effect.die("unused"),
			}),
		),
		Layer.provideMerge(sandbox),
		Layer.provideMerge(Context.layer),
		Layer.provideMerge(SessionProjector.layer),
		Layer.provideMerge(Session.storeLayer),
		Layer.provideMerge(Event.layer),
		Layer.provideMerge(EventRegistry.layer()),
		Layer.provideMerge(database),
		Layer.provideMerge(Layer.succeed(Global.Service, Global.make({ home: "/unused/home" }))),
	);
};

const seedSession = Effect.fnUntraced(function* (directory: string) {
	const sessions = yield* Session.Service;
	const { spaceId, location } = yield* seedSpace({ location: directory, projectId: "p" });
	const { session, thread } = yield* sessions.create({
		spaceId,
		directory: location,
		title: "nested tool calls",
	});
	return { sessionId: session.id, threadId: thread.id };
});

const admit = Effect.fnUntraced(function* (input: {
	readonly id: string;
	readonly sessionId: SessionSchema.ID;
	readonly threadId: ThreadSchema.ID;
	readonly text: string;
}) {
	const inputs = yield* Inbox.make;
	return yield* inputs.admit({
		id: SessionMessageSchema.ID.make(input.id),
		sessionId: input.sessionId,
		threadId: input.threadId,
		prompt: { parts: [{ type: "text", text: input.text }] },
		delivery: "steer",
	});
});

describe("runner loop — nested tool calls E2E", () => {
	const dir = makeWorkdir();
	const contexts: Message.Context[] = [];
	const hookTrace: Array<Record<string, unknown>> = [];
	let parentAfterSawNestedCalls: number | undefined;

	const nestedPlugin: Plugin = {
		id: "test.tool.nested",
		kind: "tool",
		setup: (ctx) => {
			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "codemode_helper",
						label: "Codemode Helper",
						description: "Callable only from other tools",
						exposure: "codemode",
						parameters: Schema.Struct({ path: Schema.String }),
						success: Schema.String,
						encodeContent: (value: string) => [{ type: "text", text: value }],
						subject: ({ path }) => ({ path, kind: "helper" }),
						handler: ({ path }) =>
							Effect.gen(function* () {
								const progress = yield* ToolProgress;
								yield* progress.report({ content: [{ type: "text", text: `reading ${path}` }] });
								const caller = yield* Tool.ToolCaller;
								const readRes = yield* caller.execute("read", { path });
								return `helper:${readRes.isError ? "err" : "ok"}`;
							}),
					}),
				),
				{
					beforeToolCall: (call) => {
						hookTrace.push({
							hook: "before",
							toolName: call.toolName,
							callID: call.callID,
							caller: call.caller,
							parentCallId: call.parentCallId,
							rootCallId: call.rootCallId,
						});
					},
					afterToolCall: (call) => {
						hookTrace.push({
							hook: "after",
							toolName: call.toolName,
							callID: call.callID,
							caller: call.caller,
							parentCallId: call.parentCallId,
							rootCallId: call.rootCallId,
							status: call.terminal.status,
						});
						return { content: [{ type: "text", text: "helper-rewritten-by-hook" }] };
					},
				},
			);

			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "blocked_tool",
						description: "Blocked by beforeToolCall",
						parameters: Schema.Struct({ target: Schema.String }),
						success: Schema.String,
						subject: ({ target }) => ({ target }),
						handler: () => Effect.succeed("should-not-run"),
					}),
				),
				{
					beforeToolCall: (call) => {
						hookTrace.push({
							hook: "before",
							toolName: call.toolName,
							callID: call.callID,
							caller: call.caller,
							parentCallId: call.parentCallId,
							rootCallId: call.rootCallId,
						});
						return { block: true, reason: "Denied by policy" };
					},
					afterToolCall: () => {
						hookTrace.push({ hook: "after-should-not-run", toolName: "blocked_tool" });
					},
				},
			);

			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "model_only_tool",
						description: "Only callable by the model",
						exposure: "model",
						parameters: Schema.Struct({}),
						success: Schema.String,
						handler: () => Effect.succeed("model-only"),
					}),
				),
			);

			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "hidden_tool",
						description: "Hidden from model and tools",
						exposure: "hidden",
						parameters: Schema.Struct({}),
						success: Schema.String,
						handler: () => Effect.succeed("hidden"),
					}),
				),
			);

			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "withheld_direct",
						description: "Direct tool withheld from model via modelTools.remove",
						parameters: Schema.Struct({ note: Schema.String }),
						success: Schema.String,
						encodeContent: (value: string) => [{ type: "text", text: value }],
						handler: ({ note }) => Effect.succeed(`withheld:${note}`),
					}),
				),
			);

			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "orchestrate",
						label: "Orchestrate",
						description: "Runs multiple nested tool calls",
						parameters: Schema.Struct({}),
						success: Schema.Record(Schema.String, Schema.Unknown),
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								const largeContent = "line\n".repeat(2_000); // 10,000 bytes (> 8 KiB)
								const wrote = yield* caller.execute("write", { path: "large.txt", content: largeContent });
								const helperProgress: string[] = [];
								const helped = yield* caller.execute(
									"codemode_helper",
									{ path: "large.txt" },
									{
										onProgress: (partial) =>
											Effect.sync(() => {
												const first = partial.content?.[0];
												if (first?.type === "text") helperProgress.push(first.text);
											}),
									},
								);
								const blocked = yield* caller.execute("blocked_tool", { target: "secret" });
								const modelOnly = yield* caller.execute("model_only_tool");
								const hidden = yield* caller.execute("hidden_tool");
								const withheld = yield* caller.execute("withheld_direct", { note: "ok" });
								const missing = yield* caller.execute("does_not_exist");
								return {
									wroteOk: !wrote.isError,
									helpedText: helped.content[0]?.type === "text" ? helped.content[0].text : "",
									helperProgress,
									blockedError: blocked.isError,
									modelOnlyText: modelOnly.content[0]?.type === "text" ? modelOnly.content[0].text : "",
									hiddenError: hidden.isError,
									withheldText: withheld.content[0]?.type === "text" ? withheld.content[0].text : "",
									missingError: missing.isError,
								};
							}),
					}),
				),
				{
					beforeToolCall: (call) => {
						hookTrace.push({
							hook: "before",
							toolName: call.toolName,
							callID: call.callID,
							caller: call.caller,
							parentCallId: call.parentCallId,
							rootCallId: call.rootCallId,
						});
					},
					afterToolCall: (call) => {
						parentAfterSawNestedCalls = call.terminal.result.nestedCalls?.calls.length;
						hookTrace.push({
							hook: "after",
							toolName: call.toolName,
							callID: call.callID,
							caller: call.caller,
							nestedCount: call.terminal.result.nestedCalls?.calls.length,
						});
					},
				},
			);
		},
	};

	const turn = toolTurn(
		{
			type: "toolCall",
			callID: "tc_withheld",
			name: "withheld_direct",
			arguments: { note: "from-model" },
			status: "pending",
			time: { start: 1, end: 1 },
		},
		{
			type: "toolCall",
			callID: "tc_orch",
			name: "orchestrate",
			arguments: {},
			status: "pending",
			time: { start: 1, end: 1 },
		},
	);

	const { effect: it } = testEffect(
		runtime({
			open: (input, signal) => {
				contexts.push(input.context);
				return turn(input, signal);
			},
			plugins: [...builtins, nestedPlugin],
			state: { toolExecution: "sequential" },
		}),
	);

	it(
		"executes nested calls across exposures and levels, streams ephemeral events, persists bounded nestedCalls, and writes zero nested SQLite rows",
		Effect.gen(function* () {
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const sql = yield* SqlClient.SqlClient;
			const { sessionId, threadId } = yield* seedSession(dir);

			// Withhold `withheld_direct` from the model via `modelTools.remove` (like codemode-only mode).
			yield* events.publish(EventList.ThreadConfigured, {
				timestamp: yield* DateTime.now,
				sessionId,
				threadId,
				change: { modelTools: { remove: ["withheld_direct"] } },
			});
			const agent = yield* (yield* Document.Service).agent(threadId);
			expect(agent.modelTools?.remove).toEqual(["withheld_direct"]);

			const liveNested: Array<Record<string, unknown>> = [];
			yield* events.listen((event) =>
				Effect.sync(() => {
					if (Schema.is(EventList.ToolNestedStarted)(event)) {
						liveNested.push({
							type: event.type,
							callID: event.data.callID,
							parentCallId: event.data.parentCallId,
							rootCallId: event.data.rootCallId,
							name: event.data.name,
							...(event.data.label === undefined ? {} : { label: event.data.label }),
							...(event.data.arguments === undefined ? {} : { arguments: event.data.arguments }),
							...(event.data.argumentsBytes === undefined ? {} : { argumentsBytes: event.data.argumentsBytes }),
							...(event.data.subject === undefined ? {} : { subject: event.data.subject }),
						});
					} else if (Schema.is(EventList.ToolNestedProgress)(event)) {
						liveNested.push({
							type: event.type,
							callID: event.data.callID,
							parentCallId: event.data.parentCallId,
							rootCallId: event.data.rootCallId,
							partial: event.data.partial,
						});
					} else if (Schema.is(EventList.ToolNestedSettled)(event)) {
						liveNested.push({
							type: event.type,
							callID: event.data.callID,
							parentCallId: event.data.parentCallId,
							rootCallId: event.data.rootCallId,
							name: event.data.name,
							status: event.data.status,
							isError: event.data.isError,
							durationMs: event.data.durationMs,
							...(event.data.subject === undefined ? {} : { subject: event.data.subject }),
							...(event.data.error === undefined ? {} : { error: event.data.error }),
						});
					}
				}),
			);

			yield* admit({ id: "msg_nested", sessionId, threadId, text: "run orchestrate" });
			yield* execution.resume(threadId);

			const line = yield* threads.line(threadId);
			const assistantWithTools = line.find(
				(item) => item.entry.type === "assistant" && item.parts.some((p) => p.type === "toolCall"),
			)!;
			const toolParts = assistantWithTools.parts
				.filter((p) => p.type === "toolCall")
				.map((p) => JSON.parse(p.data) as Message.ToolCallTerminalPart);

			const durableEventTypes = (
				(yield* sql`SELECT type FROM event WHERE aggregate_id = ${sessionId} ORDER BY seq`) as ReadonlyArray<{
					readonly type: string;
				}>
			).map((row) => row.type);

			const offeredNames = (contexts[0]!.tools ?? []).map((t) => t.name);
			expect(offeredNames).toContain("orchestrate");
			expect(offeredNames).toContain("model_only_tool");
			expect(offeredNames).not.toContain("codemode_helper");
			expect(offeredNames).not.toContain("hidden_tool");
			// Zero nested events written to durable SQLite log.
			expect(durableEventTypes.filter((t) => t.includes("nested"))).toEqual([]);
			expect(parentAfterSawNestedCalls).toBe(8);

			const withheldPart = toolParts.find((p) => p.callID === "tc_withheld")!;
			const orchPart = toolParts.find((p) => p.callID === "tc_orch")!;

			const artifact = {
				withheldModelCall: {
					status: withheldPart.status,
					details: withheldPart.result.details,
				},
				orchestrateResult: orchPart.result.details,
				nestedCalls: orchPart.result.nestedCalls,
				liveNested,
				hookTrace,
				durableToolEvents: durableEventTypes.filter((t) => t.includes("tool")),
				storedToolPartCallIds: toolParts.map((p) => p.callID),
			};

			yield* Effect.promise(() =>
				expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
					"./__artifacts__/runner.nested.json",
				),
			);
		}),
	);
});

describe("runner loop — user-stop interruption of nested calls E2E", () => {
	const dir = makeWorkdir();
	const childEntered = Deferred.makeUnsafe<void>();
	let childFinalized = false;
	let parentAbortHookSawNested: Message.NestedToolCalls | undefined;
	let childAbortHookCalled = false;

	const interruptPlugin: Plugin = {
		id: "test.tool.nested_interrupt",
		kind: "tool",
		setup: (ctx) => {
			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "step_ok",
						description: "Completes quickly",
						parameters: Schema.Struct({ id: Schema.String }),
						success: Schema.String,
						subject: ({ id }) => ({ id }),
						handler: ({ id }) => Effect.succeed(`ok:${id}`),
					}),
				),
			);
			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "slow_child",
						description: "Blocks until interrupted",
						parameters: Schema.Struct({ tag: Schema.String }),
						success: Schema.String,
						subject: ({ tag }) => ({ tag }),
						handler: ({ tag }) =>
							Effect.gen(function* () {
								const progress = yield* ToolProgress;
								yield* progress.report({ content: [{ type: "text", text: `running:${tag}` }] });
								yield* Deferred.succeed(childEntered, undefined);
								return yield* Effect.never;
							}).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										childFinalized = true;
									}),
								),
							),
					}),
				),
				{
					afterToolCall: ({ terminal }) => {
						if (terminal.status === "aborted") childAbortHookCalled = true;
					},
				},
			);
			ctx.plugin.tools.add(
				Tool.register(
					Tool.make({
						name: "run_with_slow_child",
						description: "Runs a quick child then a slow child",
						parameters: Schema.Struct({}),
						success: Schema.String,
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								yield* caller.execute("step_ok", { id: "first" });
								yield* caller.execute("slow_child", { tag: "second" });
								return "never-reached";
							}),
					}),
				),
				{
					afterToolCall: ({ terminal }) => {
						if (terminal.status === "aborted") {
							parentAbortHookSawNested = terminal.result.nestedCalls;
						}
					},
				},
			);
		},
	};

	const { effect: it } = testEffect(
		runtime({
			open: toolTurn({
				type: "toolCall",
				callID: "tc_parent_abort",
				name: "run_with_slow_child",
				arguments: {},
				status: "pending",
				time: { start: 1, end: 1 },
			}),
			plugins: [...builtins, interruptPlugin],
		}),
	);

	it(
		"interrupts in-flight nested child on user stop, runs cleanup and hooks, and preserves partial nestedCalls on abortedPart",
		Effect.gen(function* () {
			const events = yield* Event.Service;
			const execution = yield* RunnerExecution.Service;
			const threads = yield* Thread.Service;
			const { sessionId, threadId } = yield* seedSession(dir);

			const settledNested: Array<{ callID: string; name: string; status: string; subject?: unknown }> = [];
			yield* events.listen((event) =>
				Effect.sync(() => {
					if (Schema.is(EventList.ToolNestedSettled)(event)) {
						settledNested.push({
							callID: event.data.callID,
							name: event.data.name,
							status: event.data.status,
							...(event.data.subject === undefined ? {} : { subject: event.data.subject }),
						});
					}
				}),
			);

			yield* admit({ id: "msg_abort", sessionId, threadId, text: "start slow nested" });
			const runFiber = yield* execution.resume(threadId).pipe(Effect.forkChild);
			yield* Deferred.await(childEntered);
			yield* execution.interrupt(threadId, "user", { awaitSettlement: true });
			yield* Fiber.await(runFiber);

			expect(childFinalized).toBe(true);
			expect(childAbortHookCalled).toBe(true);
			expect(settledNested).toEqual([
				{ callID: "tc_parent_abort/1", name: "step_ok", status: "completed", subject: { id: "first" } },
				{ callID: "tc_parent_abort/2", name: "slow_child", status: "aborted", subject: { tag: "second" } },
			]);
			expect(parentAbortHookSawNested).toEqual({
				calls: [
					{
						callID: "tc_parent_abort/1",
						parentCallId: "tc_parent_abort",
						name: "step_ok",
						arguments: { id: "first" },
						subject: { id: "first" },
						status: "completed",
						durationMs: 0,
					},
					{
						callID: "tc_parent_abort/2",
						parentCallId: "tc_parent_abort",
						name: "slow_child",
						arguments: { tag: "second" },
						subject: { tag: "second" },
						status: "aborted",
						durationMs: 0,
					},
				],
				complete: true,
			});

			const line = yield* threads.line(threadId);
			const assistant = line.find((item) => item.entry.type === "assistant")!;
			const storedPart = JSON.parse(
				assistant.parts.find((p) => p.type === "toolCall")!.data,
			) as Message.ToolCallAbortedPart;
			expect(storedPart.status).toBe("aborted");
			expect(storedPart.result.content).toEqual([{ type: "text", text: "Tool Execution Interrupted" }]);
			expect(storedPart.result.nestedCalls).toEqual(parentAbortHookSawNested);
		}),
	);
});
