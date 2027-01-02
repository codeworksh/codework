import { Cause, DateTime, Deferred, Duration, Effect, Exit, Fiber, Option, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";
import * as EventList from "../src/event/list.ts";
import * as SessionMessageSchema from "../src/session/message/schema.ts";
import * as SessionSchema from "../src/session/schema.ts";
import * as ThreadSchema from "../src/thread/schema.ts";
import * as Executor from "../src/tool/executor.ts";
import { NESTED_RECORD_LIMITS, NestedCallRecorder, boundArguments } from "../src/tool/nested.ts";
import { ToolProgress } from "../src/tool/progress.ts";
import * as Tool from "../src/tool/tool.ts";
import { pendingCall } from "./tools.fixture.ts";
import { it } from "./utils/effect.ts";

const ownerOptions = {
	sessionId: SessionSchema.ID.create(),
	threadId: ThreadSchema.ID.create(),
	messageId: SessionMessageSchema.ID.create(),
};

describe("nested tool calls — timeouts, races, interrupts, and teardown", () => {
	it.effect(
		"Effect.timeout on one nested call interrupts child, cleans up, records aborted, and lets parent continue",
		() =>
			Effect.gen(function* () {
				let slowFinalized = false;
				let slowAbortHookSawPartial = false;
				const settledEvents: Executor.NestedSettledEvent[] = [];

				const slowEntered = yield* Deferred.make<void>();
				const slow = Tool.register(
					Tool.make({
						name: "slow",
						description: "Sleeps forever",
						parameters: Schema.Struct({ tag: Schema.String }),
						success: Schema.String,
						subject: ({ tag }) => ({ tag }),
						handler: ({ tag }) =>
							Effect.gen(function* () {
								const progress = yield* ToolProgress;
								yield* progress.report({ content: [{ type: "text", text: `partial:${tag}` }] });
								yield* Deferred.succeed(slowEntered, undefined);
								return yield* Effect.sleep(Duration.seconds(30)).pipe(Effect.as("late"));
							}).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										slowFinalized = true;
									}),
								),
							),
					}),
				);
				const fast = Tool.register(
					Tool.make({
						name: "fast",
						description: "Returns quickly",
						parameters: Schema.Struct({ v: Schema.String }),
						success: Schema.String,
						handler: ({ v }) => Effect.succeed(`fast:${v}`),
					}),
				);
				const parent = Tool.register(
					Tool.make({
						name: "parent",
						description: "Times out slow child then calls fast child",
						parameters: Schema.Struct({}),
						success: Schema.Struct({ timedOut: Schema.Boolean, fastOut: Schema.String }),
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								const timed = yield* caller
									.execute("slow", { tag: "t1" })
									.pipe(Effect.timeoutOption(Duration.millis(500)));
								const second = yield* caller.execute("fast", { v: "after-timeout" });
								return {
									timedOut: Option.isNone(timed),
									fastOut: second.content[0]?.type === "text" ? second.content[0].text : "",
								};
							}),
					}),
				);

				const exec = Executor.make([
					{ tool: parent, hooks: {} },
					{
						tool: slow,
						hooks: {
							afterToolCall: ({ terminal }) => {
								if (
									terminal.status === "aborted" &&
									terminal.result.content[0]?.type === "text" &&
									terminal.result.content[0].text === "partial:t1"
								) {
									slowAbortHookSawPartial = true;
								}
							},
						},
					},
					{ tool: fast, hooks: {} },
				]);

				const fiber = yield* exec
					.handle(pendingCall("parent", {}, "tc_timeout"), {
						...ownerOptions,
						nested: {
							onSettled: (event) =>
								Effect.sync(() => {
									settledEvents.push(event);
								}),
						},
					})
					.pipe(Effect.forkChild);

				yield* Deferred.await(slowEntered);
				yield* TestClock.adjust(Duration.millis(500));
				const outcome = yield* Fiber.join(fiber);

				expect(outcome.status).toBe("completed");
				expect(outcome.result.details).toEqual({ timedOut: true, fastOut: '"fast:after-timeout"' });
				expect(slowFinalized).toBe(true);
				expect(slowAbortHookSawPartial).toBe(true);
				expect(settledEvents.map((e) => [e.callID, e.name, e.status, e.durationMs])).toEqual([
					["tc_timeout/1", "slow", "aborted", 500],
					["tc_timeout/2", "fast", "completed", 0],
				]);
				expect(outcome.result.nestedCalls).toEqual({
					calls: [
						{
							callID: "tc_timeout/1",
							parentCallId: "tc_timeout",
							name: "slow",
							arguments: { tag: "t1" },
							subject: { tag: "t1" },
							status: "aborted",
							durationMs: 500,
						},
						{
							callID: "tc_timeout/2",
							parentCallId: "tc_timeout",
							name: "fast",
							arguments: { v: "after-timeout" },
							status: "completed",
							durationMs: 0,
						},
					],
					complete: true,
				});
			}),
	);

	it.effect("Effect.race interrupts the losing nested child cleanly", () =>
		Effect.gen(function* () {
			let loserFinalized = false;
			const fast = Tool.register(
				Tool.make({
					name: "fast",
					description: "Wins the race",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () => Effect.sleep(Duration.millis(50)).pipe(Effect.as("winner")),
				}),
			);
			const slow = Tool.register(
				Tool.make({
					name: "slow",
					description: "Loses the race",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.sleep(Duration.seconds(10)).pipe(
							Effect.as("loser"),
							Effect.ensuring(
								Effect.sync(() => {
									loserFinalized = true;
								}),
							),
						),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "racer",
					description: "Races two children",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							const winner = yield* Effect.race(caller.execute("fast"), caller.execute("slow"));
							return winner.name;
						}),
				}),
			);

			const fiber = yield* Executor.make([parent, fast, slow])
				.handle(pendingCall("racer", {}, "tc_race"))
				.pipe(Effect.forkChild);
			yield* TestClock.adjust(Duration.millis(100));
			const outcome = yield* Fiber.join(fiber);

			expect(outcome.status).toBe("completed");
			expect(loserFinalized).toBe(true);
			expect(outcome.result.nestedCalls?.calls.map((c) => [c.name, c.status])).toEqual([
				["fast", "completed"],
				["slow", "aborted"],
			]);
		}),
	);

	it.effect("child self-interrupt returns aborted NestedToolResult without killing parent", () =>
		Effect.gen(function* () {
			const selfAbort = Tool.register(
				Tool.make({
					name: "self_abort",
					description: "Interrupts itself after partial output",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const progress = yield* ToolProgress;
							yield* progress.report({ content: [{ type: "text", text: "last-words" }] });
							return yield* Effect.interrupt;
						}),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "parent",
					description: "Handles child self-interrupt",
					parameters: Schema.Struct({}),
					success: Schema.Struct({ childStatus: Schema.String, childText: Schema.String }),
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							const res = yield* caller.execute("self_abort");
							return {
								childStatus: res.status,
								childText: res.content[0]?.type === "text" ? res.content[0].text : "",
							};
						}),
				}),
			);

			const outcome = yield* Executor.make([parent, selfAbort]).handle(pendingCall("parent", {}, "tc_self"));
			expect(outcome.status).toBe("completed");
			expect(outcome.result.details).toEqual({ childStatus: "aborted", childText: "last-words" });
			expect(outcome.result.nestedCalls?.calls).toEqual([
				{
					callID: "tc_self/1",
					parentCallId: "tc_self",
					name: "self_abort",
					arguments: {},
					status: "aborted",
					durationMs: 0,
				},
			]);
		}),
	);

	it.effect("tears down orphaned unawaited child fibers on parent return and bounds uninterruptible hangs", () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			let orphanFinalized = false;

			const leakable = Tool.register(
				Tool.make({
					name: "leakable",
					description: "Interruptible orphan",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Deferred.succeed(started, undefined).pipe(
							Effect.andThen(Effect.never),
							Effect.ensuring(
								Effect.sync(() => {
									orphanFinalized = true;
								}),
							),
						),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "leaker",
					description: "Forgets to await a nested child",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							yield* Effect.forkDetach(caller.execute("leakable"));
							yield* Deferred.await(started);
							return "returned-early";
						}),
				}),
			);

			const outcome = yield* Executor.make([parent, leakable]).handle(pendingCall("leaker", {}, "tc_orphan"));
			expect(outcome.status).toBe("completed");
			expect(orphanFinalized).toBe(true);
			expect(outcome.result.nestedCalls).toEqual({
				calls: [
					{
						callID: "tc_orphan/1",
						parentCallId: "tc_orphan",
						name: "leakable",
						arguments: {},
						status: "aborted",
						durationMs: 0,
					},
				],
				complete: true,
			});

			// Uninterruptible orphan hits ABORT_HOOK_GRACE (1s) instead of hanging parent forever and lands as unfinished.
			const hungStarted = yield* Deferred.make<void>();
			const releaseHung = yield* Deferred.make<void>();
			const uninterruptibleOrphan = Tool.register(
				Tool.make({
					name: "hung",
					description: "Refuses interruption until released",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.uninterruptible(
							Deferred.succeed(hungStarted, undefined).pipe(
								Effect.andThen(Deferred.await(releaseHung)),
								Effect.as("eventually"),
							),
						),
				}),
			);
			const hungParent = Tool.register(
				Tool.make({
					name: "hung_parent",
					description: "Leaks an uninterruptible child",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							yield* Effect.forkDetach(caller.execute("hung"));
							yield* Deferred.await(hungStarted);
							return "done";
						}),
				}),
			);

			const fiber = yield* Executor.make([hungParent, uninterruptibleOrphan])
				.handle(pendingCall("hung_parent", {}, "tc_hung"))
				.pipe(Effect.forkChild);
			yield* Deferred.await(hungStarted);
			yield* TestClock.adjust(Duration.seconds(1));
			yield* TestClock.adjust(Duration.seconds(1));
			const hungOutcome = yield* Fiber.join(fiber);

			expect(hungOutcome.status).toBe("completed");
			expect(hungOutcome.result.nestedCalls).toEqual({
				calls: [
					{
						callID: "tc_hung/1",
						parentCallId: "tc_hung",
						name: "hung",
						arguments: {},
						status: "unfinished",
					},
				],
				complete: false,
			});
			// Release background fiber cleanly before test exits.
			yield* Deferred.succeed(releaseHung, undefined);
		}),
	);

	it.effect("post-settle ToolCaller.execute fails safely without mutating nestedCalls or emitting events", () =>
		Effect.gen(function* () {
			let leakedCaller: Tool.IToolCaller | undefined;
			const events: string[] = [];
			const ping = Tool.register(
				Tool.make({
					name: "ping",
					description: "Ping",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () => Effect.succeed("pong"),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "capture",
					description: "Captures ToolCaller",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							leakedCaller = yield* Tool.ToolCaller;
							yield* leakedCaller.execute("ping");
							return "ok";
						}),
				}),
			);

			const outcome = yield* Executor.make([parent, ping]).handle(pendingCall("capture", {}, "tc_cap"), {
				nested: {
					onStarted: (e) => Effect.sync(() => void events.push(`start:${e.callID}`)),
					onSettled: (e) => Effect.sync(() => void events.push(`settle:${e.callID}`)),
				},
			});
			expect(outcome.result.nestedCalls?.calls).toHaveLength(1);
			expect(events).toEqual(["start:tc_cap/1", "settle:tc_cap/1"]);

			const late = yield* leakedCaller!.execute("ping");
			expect(late.isError).toBe(true);
			expect(late.status).toBe("error");
			expect(late.content[0]?.type === "text" && late.content[0].text).toContain("already settled");
			expect(events).toEqual(["start:tc_cap/1", "settle:tc_cap/1"]);
			expect(outcome.result.nestedCalls?.calls).toHaveLength(1);
		}),
	);

	it.effect("times out a stuck nested afterToolCall abort hook using ABORT_HOOK_GRACE", () =>
		Effect.gen(function* () {
			const childEntered = yield* Deferred.make<void>();
			const hookEntered = yield* Deferred.make<void>();
			let hookFinalized = false;

			const slow = Tool.register(
				Tool.make({
					name: "slow",
					description: "Waits forever",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () => Deferred.succeed(childEntered, undefined).pipe(Effect.andThen(Effect.never)),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "parent",
					description: "Calls slow",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							yield* caller.execute("slow");
							return "ok";
						}),
				}),
			);

			const exec = Executor.make([
				{ tool: parent, hooks: {} },
				{
					tool: slow,
					hooks: {
						afterToolCall: () =>
							Deferred.succeed(hookEntered, undefined).pipe(
								Effect.andThen(Effect.never),
								Effect.ensuring(
									Effect.sync(() => {
										hookFinalized = true;
									}),
								),
							),
					},
				},
			]);

			const fiber = yield* exec
				.handle(pendingCall("parent", {}, "tc_hook_abort"), ownerOptions)
				.pipe(Effect.forkChild);
			yield* Deferred.await(childEntered);
			const interrupt = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
			yield* Deferred.await(hookEntered);
			yield* TestClock.adjust(Duration.seconds(1));
			yield* Fiber.join(interrupt);
			const exit = yield* Fiber.await(fiber);

			expect(hookFinalized).toBe(true);
			expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
		}),
	);
});

describe("nested tool calls — sequential serialization and re-entrancy", () => {
	it.effect(
		"serializes concurrent sibling nested calls when sequential=true, excludes wait from durationMs, and allows grandchildren without deadlock",
		() =>
			Effect.gen(function* () {
				let active = 0;
				let maxParallel = 0;
				let maxSequential = 0;
				let mode: "parallel" | "sequential" = "parallel";

				const leaf = Tool.register(
					Tool.make({
						name: "leaf",
						description: "Sleeps 100ms",
						parameters: Schema.Struct({ n: Schema.Number }),
						success: Schema.Number,
						handler: ({ n }) =>
							Effect.gen(function* () {
								active++;
								if (mode === "parallel") maxParallel = Math.max(maxParallel, active);
								else maxSequential = Math.max(maxSequential, active);
								yield* Effect.sleep(Duration.millis(100));
								active--;
								return n;
							}),
					}),
				);
				const middle = Tool.register(
					Tool.make({
						name: "middle",
						description: "Calls grandchild leaf",
						parameters: Schema.Struct({}),
						success: Schema.String,
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								const res = yield* caller.execute("leaf", { n: 99 });
								return res.status;
							}),
					}),
				);
				const parent = Tool.register(
					Tool.make({
						name: "fanout",
						description: "Launches 3 concurrent siblings and a nested grandchild",
						parameters: Schema.Struct({}),
						success: Schema.String,
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								yield* Effect.all(
									[
										caller.execute("leaf", { n: 1 }),
										caller.execute("leaf", { n: 2 }),
										caller.execute("leaf", { n: 3 }),
									],
									{ concurrency: "unbounded" },
								);
								// Re-entrant call (child calls grandchild) must not deadlock when sequential=true.
								yield* caller.execute("middle");
								return "done";
							}),
					}),
				);

				const exec = Executor.make([parent, middle, leaf]);

				// Parallel mode: all 3 siblings overlap.
				mode = "parallel";
				const parallelFiber = yield* exec
					.handle(pendingCall("fanout", {}, "tc_par"), { sequential: false })
					.pipe(Effect.forkChild);
				yield* TestClock.adjust(Duration.millis(250));
				const parallelOutcome = yield* Fiber.join(parallelFiber);
				expect(parallelOutcome.status).toBe("completed");
				expect(maxParallel).toBe(3);

				// Sequential mode: siblings serialize (maxSequential === 1), each leaf durationMs === 100 (not 200/300), grandchild runs cleanly.
				mode = "sequential";
				const seqFiber = yield* exec
					.handle(pendingCall("fanout", {}, "tc_seq"), { sequential: true })
					.pipe(Effect.forkChild);
				yield* TestClock.adjust(Duration.millis(500));
				const seqOutcome = yield* Fiber.join(seqFiber);
				expect(seqOutcome.status).toBe("completed");
				expect(maxSequential).toBe(1);
				const leafRecords = (seqOutcome.result.nestedCalls?.calls ?? []).filter((c) => c.name === "leaf");
				expect(leafRecords.map((c) => [c.callID, c.durationMs])).toEqual([
					["tc_seq/1", 100],
					["tc_seq/2", 100],
					["tc_seq/3", 100],
					["tc_seq/4/1", 100],
				]);
			}),
	);

	it.effect("interrupting a sibling queued on the sequential semaphore emits no phantom started event or record", () =>
		Effect.gen(function* () {
			const firstStarted = yield* Deferred.make<void>();
			const releaseFirst = yield* Deferred.make<void>();
			const startedIds: string[] = [];

			const work = Tool.register(
				Tool.make({
					name: "work",
					description: "Blocks first call",
					parameters: Schema.Struct({ id: Schema.String }),
					success: Schema.String,
					handler: ({ id }) =>
						id === "first"
							? Deferred.succeed(firstStarted, undefined).pipe(
									Effect.andThen(Deferred.await(releaseFirst)),
									Effect.as("first"),
								)
							: Effect.succeed("second"),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "parent",
					description: "Queues second behind first and times out second",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							const first = yield* Effect.forkChild(caller.execute("work", { id: "first" }));
							yield* Deferred.await(firstStarted);
							// Second blocks on the semaphore and times out before acquiring it.
							const second = yield* caller
								.execute("work", { id: "second" })
								.pipe(Effect.timeoutOption(Duration.millis(50)));
							expect(Option.isNone(second)).toBe(true);
							yield* Deferred.succeed(releaseFirst, undefined);
							yield* Fiber.join(first);
							return "ok";
						}),
				}),
			);

			const fiber = yield* Executor.make([parent, work])
				.handle(pendingCall("parent", {}, "tc_queue"), {
					sequential: true,
					nested: {
						onStarted: (e) => Effect.sync(() => void startedIds.push(e.callID)),
					},
				})
				.pipe(Effect.forkChild);
			yield* Deferred.await(firstStarted);
			yield* TestClock.adjust(Duration.millis(100));
			const outcome = yield* Fiber.join(fiber);

			expect(outcome.status).toBe("completed");
			expect(startedIds).toEqual(["tc_queue/1"]);
			expect(outcome.result.nestedCalls?.calls.map((c) => c.callID)).toEqual(["tc_queue/1"]);
		}),
	);
});

describe("nested tool calls — recording caps, subject validation, and hook preservation", () => {
	it.effect("enforces NESTED_RECORD_LIMITS on records without ever blocking execution", () =>
		Effect.gen(function* () {
			let executed = 0;
			const counter = Tool.register(
				Tool.make({
					name: "counter",
					description: "Counts calls",
					parameters: Schema.Struct({ i: Schema.Number }),
					success: Schema.Number,
					handler: ({ i }) =>
						Effect.sync(() => {
							executed++;
							return i;
						}),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "many",
					description: "Runs 260 nested calls",
					parameters: Schema.Struct({}),
					success: Schema.Number,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							for (let i = 0; i < NESTED_RECORD_LIMITS.maxCalls + 4; i++) {
								const res = yield* caller.execute("counter", { i });
								expect(res.isError).toBe(false);
							}
							return executed;
						}),
				}),
			);

			const outcome = yield* Executor.make([parent, counter]).handle(pendingCall("many", {}, "tc_many"));
			expect(outcome.status).toBe("completed");
			// All 260 calls executed; recording capped at 256 with complete: false.
			expect(executed).toBe(NESTED_RECORD_LIMITS.maxCalls + 4);
			expect(outcome.result.nestedCalls?.calls).toHaveLength(NESTED_RECORD_LIMITS.maxCalls);
			expect(outcome.result.nestedCalls?.complete).toBe(false);
		}),
	);

	it.effect("caps total argument bytes at 32 KiB, per-call bytes at 8 KiB, and error text at 500 chars", () =>
		Effect.sync(() => {
			const recorder = new NestedCallRecorder();
			expect(recorder.snapshot()).toBeUndefined();

			// Six 7,000-byte calls: 32 KiB fits the first 4, last 2 get argumentsBytes.
			const chunk = { text: "x".repeat(7_000) };
			for (let i = 0; i < 6; i++) {
				const rec = recorder.start({
					callID: `c/${i + 1}`,
					parentCallId: "c",
					name: "t",
					bounded: boundArguments(chunk),
					startedAtMs: 10,
				});
				recorder.finish(rec, { status: "completed", finishedAtMs: 25 });
			}
			const big = recorder.start({
				callID: "c/7",
				parentCallId: "c",
				name: "t",
				bounded: boundArguments({ text: "y".repeat(NESTED_RECORD_LIMITS.maxArgumentBytesPerCall) }),
				subject: { path: "big.txt" },
				startedAtMs: 30,
			});
			recorder.finish(big, { status: "error", finishedAtMs: 50, errorText: "e".repeat(1_000) });

			const snap = recorder.snapshot()!;
			expect(snap.complete).toBe(false);
			expect(snap.calls.slice(0, 6).filter((c) => c.arguments !== undefined)).toHaveLength(4);
			expect(snap.calls.slice(0, 6).filter((c) => c.argumentsBytes !== undefined)).toHaveLength(2);
			expect(snap.calls[6]).toMatchObject({
				callID: "c/7",
				status: "error",
				subject: { path: "big.txt" },
				durationMs: 20,
			});
			expect(snap.calls[6]!.arguments).toBeUndefined();
			expect(snap.calls[6]!.argumentsBytes).toBeGreaterThan(NESTED_RECORD_LIMITS.maxArgumentBytesPerCall);
			expect(snap.calls[6]!.error).toHaveLength(NESTED_RECORD_LIMITS.maxErrorChars);
		}),
	);

	it.effect(
		"validates subject() bounds (1,024 chars), strict JSON, throws, mutation isolation, and skips model/invalid calls",
		() =>
			Effect.gen(function* () {
				let modelSubjectCalls = 0;
				const runWithSubject = (subject: (params: { path: string }) => Record<string, unknown>) =>
					Effect.gen(function* () {
						const target = Tool.register(
							Tool.make({
								name: "target",
								description: "Target",
								parameters: Schema.Struct({ path: Schema.String }),
								success: Schema.String,
								subject,
								handler: (params) => {
									// Mutating params inside handler must not corrupt already-computed subject.
									(params as { path: string }).path = "mutated-in-handler";
									return Effect.succeed("ok");
								},
							}),
						);
						const callerTool = Tool.register(
							Tool.make({
								name: "caller",
								description: "Caller",
								parameters: Schema.Struct({}),
								success: Schema.String,
								handler: () =>
									Effect.gen(function* () {
										const caller = yield* Tool.ToolCaller;
										const res = yield* caller.execute("target", { path: "orig.txt" });
										expect(res.isError).toBe(false);
										return "done";
									}),
							}),
						);
						const out = yield* Executor.make([callerTool, target]).handle(pendingCall("caller", {}, "tc_sub"));
						return out.result.nestedCalls!.calls[0]!;
					});

				// Exact 1,024 chars kept (`{"path":"..."}` has 11 wrapper chars) and handler mutation ignored.
				const exact = yield* runWithSubject(({ path }) => ({
					path: path === "orig.txt" ? "p".repeat(1024 - 11) : "wrong",
				}));
				expect(JSON.stringify(exact.subject).length).toBe(1024);

				// Multibyte CJK counts characters (1,024 chars, 3,050 UTF-8 bytes) → kept.
				const multibyte = yield* runWithSubject(() => ({ path: "漢".repeat(1013) }));
				expect(multibyte.subject).toEqual({ path: "漢".repeat(1013) });

				// 1,025 chars (including escaped newlines) → dropped whole.
				const tooLong = yield* runWithSubject(() => ({ path: "\n".repeat(507) }));
				expect(tooLong.subject).toBeUndefined();

				// Strips undefined properties as JSON does.
				const withUndefined = yield* runWithSubject(
					() => ({ path: "a.txt", lines: undefined }) as unknown as Record<string, unknown>,
				);
				expect(withUndefined.subject).toEqual({ path: "a.txt" });

				// Rejects throwing (Error and Object.create(null)), NaN, Infinity, cycle, sparse array, non-plain object.
				const cyclic: Record<string, unknown> = {};
				cyclic.self = cyclic;
				const badSubjects: Array<() => Record<string, unknown>> = [
					() => {
						throw new Error("boom");
					},
					() => {
						throw Object.create(null);
					},
					() => ({ n: Number.NaN }),
					() => ({ n: Number.POSITIVE_INFINITY }),
					() => cyclic,
					() => ({ arr: Array(3) }),
					() => [] as unknown as Record<string, unknown>,
					() => new Date() as unknown as Record<string, unknown>,
				];
				for (const bad of badSubjects) {
					const rec = yield* runWithSubject(bad);
					expect(rec.subject).toBeUndefined();
				}

				// Model-issued call and invalid-arg nested call never invoke subject().
				const counted = Tool.register(
					Tool.make({
						name: "counted",
						description: "Counts subject calls",
						parameters: Schema.Struct({ path: Schema.String }),
						success: Schema.String,
						subject: ({ path }) => {
							modelSubjectCalls++;
							return { path };
						},
						handler: () => Effect.succeed("ok"),
					}),
				);
				const badCaller = Tool.register(
					Tool.make({
						name: "bad_caller",
						description: "Passes invalid args",
						parameters: Schema.Struct({}),
						success: Schema.String,
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								const res = yield* caller.execute("counted", { path: 123 as unknown as string });
								expect(res.isError).toBe(true);
								return "ok";
							}),
					}),
				);
				const exec = Executor.make([counted, badCaller]);
				yield* exec.handle(pendingCall("counted", { path: "model.txt" }));
				yield* exec.handle(pendingCall("bad_caller", {}));
				expect(modelSubjectCalls).toBe(0);
			}),
	);

	it.effect(
		"sanitizes non-cloneable, non-object, NaN, and undefined-valued nested args so ToolNestedStarted always encodes cleanly",
		() =>
			Effect.gen(function* () {
				const startedEvents: Executor.NestedStartedEvent[] = [];
				const echo = Tool.register(
					Tool.make({
						name: "echo",
						description: "Echo",
						parameters: Schema.Struct({ text: Schema.optional(Schema.String) }),
						success: Schema.String,
						handler: ({ text }) => Effect.succeed(text ?? "empty"),
					}),
				);
				const parent = Tool.register(
					Tool.make({
						name: "weird_caller",
						description: "Sends tricky JS argument shapes",
						parameters: Schema.Struct({}),
						success: Schema.Array(Schema.Boolean),
						handler: () =>
							Effect.gen(function* () {
								const caller = yield* Tool.ToolCaller;
								const r1 = yield* caller.execute("echo", { text: "ok", extra: undefined });
								const r2 = yield* caller.execute("echo", { text: "ok", bad: () => {} });
								const r3 = yield* caller.execute("echo", null as unknown as Record<string, unknown>);
								const r4 = yield* caller.execute("echo", { bad: Number.NaN });
								return [r1.isError, r2.isError, r3.isError, r4.isError];
							}),
					}),
				);

				const outcome = yield* Executor.make([parent, echo]).handle(pendingCall("weird_caller", {}, "tc_weird"), {
					nested: {
						onStarted: (event) => Effect.sync(() => void startedEvents.push(event)),
					},
				});

				expect(outcome.status).toBe("completed");
				// r1 succeeds (undefined extra stripped), r2 fails DataCloneError safely, r3 fails non-object, r4 succeeds (Schema.Struct ignores extra key).
				expect(outcome.result.details).toEqual([false, true, true, false]);
				// Every single emitted event encodes strictly through EventList.ToolNestedStarted.data without EventEncodingError.
				const encodeStarted = Schema.encodeEffect(EventList.ToolNestedStarted.data);
				const now = yield* DateTime.now;
				for (const event of startedEvents) {
					yield* encodeStarted({
						timestamp: now,
						sessionId: ownerOptions.sessionId,
						threadId: ownerOptions.threadId,
						messageId: ownerOptions.messageId,
						...event,
					});
				}
			}),
	);

	it.effect("afterToolCall on parent sees nestedCalls and patching preserves nestedCalls", () =>
		Effect.gen(function* () {
			const child = Tool.register(
				Tool.make({
					name: "child",
					description: "Child",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () => Effect.succeed("c"),
				}),
			);
			const parent = Tool.register(
				Tool.make({
					name: "parent",
					description: "Parent",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							yield* caller.execute("child");
							return "p";
						}),
				}),
			);

			let seenByAfter = 0;
			const patched = yield* Executor.make([
				{
					tool: parent,
					hooks: {
						afterToolCall: ({ terminal }) => {
							seenByAfter = terminal.result.nestedCalls?.calls.length ?? 0;
							return { content: [{ type: "text", text: "patched" }], details: { ok: true }, isError: false };
						},
					},
				},
				{ tool: child, hooks: {} },
			]).handle(pendingCall("parent", {}, "tc_patch"), ownerOptions);

			expect(seenByAfter).toBe(1);
			expect(patched.status).toBe("completed");
			expect(patched.result.content).toEqual([{ type: "text", text: "patched" }]);
			expect(patched.result.nestedCalls?.calls).toHaveLength(1);

			// Even an invalid afterToolCall patch preserves nestedCalls on the error outcome.
			const invalidPatch = yield* Executor.make([
				{
					tool: parent,
					hooks: {
						afterToolCall: () => ({ content: [{ type: "video", url: "bad" }] as never }),
					},
				},
				{ tool: child, hooks: {} },
			]).handle(pendingCall("parent", {}, "tc_badpatch"), ownerOptions);

			expect(invalidPatch.status).toBe("error");
			expect(invalidPatch.result.nestedCalls?.calls).toHaveLength(1);
		}),
	);
});
