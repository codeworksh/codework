import "./utils/env.ts";
import { createAssistantMessageEventStream, Transcript } from "@codeworksh/aikit";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Sandbox from "../src/effect/sandbox.ts";
import * as Session from "../src/effect/session.ts";
import * as Event from "../src/event/event.ts";
import * as EventList from "../src/event/list.ts";
import * as LLM from "../src/runner/llm.ts";
import { defaults } from "../src/settings/schema.ts";
import * as Tool from "../src/tool/tool.ts";
import { defaultPromptPlugin } from "../src/plugin/builtin/prompt/default.ts";
import { assistant } from "./fixtures/llm.ts";
import { testModel } from "./fixtures/model.ts";
import { withSettings } from "./fixtures/settings.ts";

const file = (dir: string, thinkingLevel: string) =>
	writeFile(
		join(dir, "settings.jsonc"),
		JSON.stringify({ model: { ...testModel, thinkingLevel, options: { headers: { revision: thinkingLevel } } } }),
	);

const terminal = (input: LLM.Input, index: number, tool = false) => {
	const message = assistant(
		input,
		index,
		tool
			? {
					stopReason: "toolUse",
					parts: [
						{
							type: "toolCall",
							callID: "wait",
							name: "wait",
							arguments: {},
							status: "pending",
							time: { start: 1, end: 1 },
						},
					],
				}
			: {},
	);
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: tool ? "toolUse" : "stop", message });
	return stream;
};

describe("settings at turn boundaries", () => {
	it("pins settings through a blocked request, and applies an edit made during a tool batch at the next turn", () =>
		withSettings(async ({ root, custom, local }) => {
			await file(custom, "low");
			// This belongs to the session directory, not host startup, and must not be loaded.
			await file(local, "max");
			const inputs: LLM.Input[] = [];
			await Effect.runPromise(
				Effect.gen(function* () {
					const requestEntered = yield* Deferred.make<void>();
					const requestRelease = yield* Deferred.make<void>();
					const toolEntered = yield* Deferred.make<void>();
					const toolRelease = yield* Deferred.make<void>();
					const wait = Tool.register(
						Tool.make({
							name: "wait",
							description: "Wait for test",
							parameters: Schema.Struct({}),
							success: Schema.String,
							encodeContent: (text: string) => [{ type: "text", text }],
							handler: () =>
								Deferred.succeed(toolEntered, undefined).pipe(
									Effect.andThen(Deferred.await(toolRelease)),
									Effect.as("ready"),
								),
						}),
					);
					const open: LLM.Open = Effect.fn(function* (input) {
						inputs.push(input);
						const index = inputs.length;
						if (index === 1) {
							yield* Deferred.succeed(requestEntered, undefined);
							yield* Deferred.await(requestRelease);
						}
						return terminal(input, index, index === 1);
					});
					yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });
						yield* handle.prompt("first");
						yield* Deferred.await(requestEntered);
						yield* Effect.promise(() => file(custom, "medium"));
						yield* Deferred.succeed(requestRelease, undefined);
						yield* Deferred.await(toolEntered);
						yield* Effect.promise(() => file(custom, "high"));
						yield* handle.prompt({ text: "steer", delivery: "steer" });
						yield* handle.prompt({ text: "later", delivery: "followUp" });
						yield* Deferred.succeed(toolRelease, undefined);
						yield* handle.wait();
						// The "medium" edit landed while request 1 was blocked; the request already built stays "low".
						// The "high" edit landed during the tool batch, so the continuation turn reads it.
						expect(inputs.map((input) => input.thinkingLevel)).toEqual(["low", "high", "high"]);
						expect(inputs.map((input) => input.options?.headers?.revision)).toEqual(["low", "high", "high"]);
						expect(Transcript.getCurrentSystemPrompt(inputs[1]!.context)).toBe(
							Transcript.getCurrentSystemPrompt(inputs[0]!.context),
						);
						yield* Effect.promise(() => file(custom, "off"));
						yield* handle.run("idle steer");
						expect(inputs.at(-1)?.thinkingLevel).toBe("off");
						// A virtual sandbox uses the same host settings, without any virtual settings file.
						const sandbox = yield* Sandbox.create({ driver: "memory" });
						const { main: virtual } = yield* Session.create({ sandbox });
						yield* virtual.run("virtual");
						expect(inputs.at(-1)?.thinkingLevel).toBe("off");
					}).pipe(
						Effect.provide(
							Harness.layer({
								home: join(root, "home"),
								hostCwd: root,
								database: ":memory:",
								userConfigDir: custom,
								llm: open,
								plugins: [
									{ id: "test.tool.wait", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(wait) },
									defaultPromptPlugin,
								],
							}),
						),
						Effect.scoped,
					);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("pins parallel tool execution for the running batch and refreshes it at the next turn", () =>
		withSettings(async ({ root, custom }) => {
			const configure = (toolExecution: string) =>
				writeFile(
					join(custom, "settings.jsonc"),
					JSON.stringify({
						model: {
							...testModel,
							toolExecution: "sequential",
							providerOptions: { openai: { "*": { toolExecution } } },
						},
					}),
				);
			await configure("parallel");
			await Effect.runPromise(
				Effect.gen(function* () {
					const gates = [yield* Deferred.make<void>()];
					const starts = [0, 0, 0];
					const trace: string[] = [];
					let request = 0;
					const pair = Tool.register(
						Tool.make({
							name: "pair",
							description: "Check tool scheduling",
							parameters: Schema.Struct({ batch: Schema.Number }),
							success: Schema.String,
							encodeContent: (text: string) => [{ type: "text", text }],
							handler: ({ batch }) =>
								Effect.gen(function* () {
									starts[batch] = (starts[batch] ?? 0) + 1;
									trace.push(`${batch}:start`);
									if (batch === 0 && starts[batch] === 1) yield* Effect.promise(() => configure("sequential"));
									const gate = gates[batch];
									if (gate !== undefined) {
										// Only the batch that started parallel has a gate: a sequential scheduler would deadlock
										// here, since both calls must enter before either finishes.
										if (starts[batch] === 2) yield* Deferred.succeed(gate, undefined);
										yield* Deferred.await(gate);
									}
									yield* Effect.yieldNow;
									trace.push(`${batch}:end`);
									return "ready";
								}),
						}),
					);
					const open: LLM.Open = (input) =>
						Effect.sync(() => {
							request += 1;
							const batch = request === 1 ? 0 : request === 2 ? 1 : request === 4 ? 2 : undefined;
							if (batch === undefined) return terminal(input, request);
							const message = assistant(input, request, {
								stopReason: "toolUse",
								parts: [0, 1].map((id) => ({
									type: "toolCall" as const,
									callID: `pair-${batch}-${id}`,
									name: "pair",
									arguments: { batch },
									status: "pending" as const,
									time: { start: 1, end: 1 },
								})),
							});
							const stream = createAssistantMessageEventStream();
							stream.push({ type: "start", partial: message });
							stream.push({ type: "done", reason: "toolUse", message });
							return stream;
						});
					yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });
						yield* handle.run("parallel, including continuation");
						yield* handle.run("fresh sequential");
						expect(starts).toEqual([2, 2, 2]);
						// Batch 0 ran parallel through the edit made inside it; the next turn and the next
						// exchange read the edited file and run sequentially.
						for (const batch of [1, 2]) {
							expect(trace.filter((item) => item.startsWith(`${batch}:`))).toEqual([
								`${batch}:start`,
								`${batch}:end`,
								`${batch}:start`,
								`${batch}:end`,
							]);
						}
					}).pipe(
						Effect.provide(
							Harness.layer({
								home: join(root, "home"),
								hostCwd: root,
								database: ":memory:",
								userConfigDir: custom,
								llm: open,
								plugins: [
									{ id: "test.tool.pair", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(pair) },
									defaultPromptPlugin,
								],
							}),
						),
						Effect.scoped,
					);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("captures fresh settings after interruption and resume", () =>
		withSettings(async ({ root, custom }) => {
			await file(custom, "low");
			const inputs: LLM.Input[] = [];
			await Effect.runPromise(
				Effect.gen(function* () {
					const entered = yield* Deferred.make<void>();
					const open: LLM.Open = (input, signal) =>
						Effect.sync(() => {
							inputs.push(input);
							if (inputs.length > 1) return terminal(input, inputs.length);
							const stream = createAssistantMessageEventStream();
							stream.push({ type: "start", partial: assistant(input, 1) });
							const abort = () =>
								stream.push({
									type: "error",
									reason: "aborted",
									error: assistant(input, 1, { stopReason: "aborted", errorMessage: "Interrupted" }),
								});
							if (signal.aborted) abort();
							else signal.addEventListener("abort", abort, { once: true });
							return stream;
						});
					yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });
						const events = yield* Event.Service;
						yield* events.listen((event) =>
							event.type === "session.llm.started"
								? Deferred.succeed(entered, undefined).pipe(Effect.asVoid)
								: Effect.void,
						);
						const running = yield* handle.run("first").pipe(Effect.forkScoped);
						yield* Deferred.await(entered);
						yield* handle.interrupt();
						yield* Fiber.join(running);
						expect(yield* handle.active).toBe(false);
						yield* Effect.promise(() => file(custom, "high"));
						yield* handle.resume();
						expect(inputs.map((input) => input.thinkingLevel)).toEqual(["low", "high"]);
					}).pipe(
						Effect.provide(
							Harness.layer({
								home: join(root, "home"),
								hostCwd: root,
								database: ":memory:",
								userConfigDir: custom,
								llm: open,
							}),
						),
						Effect.scoped,
					);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("fails the next exchange with the settings path and key when a file breaks mid-session", () =>
		withSettings(async ({ root, custom }) => {
			await file(custom, "low");
			const inputs: LLM.Input[] = [];
			const failures: EventList.ExecutionFailed[] = [];
			const open: LLM.Open = (input) => Effect.sync(() => (inputs.push(input), terminal(input, inputs.length)));
			await Effect.runPromise(
				Effect.gen(function* () {
					const { main: handle } = yield* Session.create({ directory: root });
					const events = yield* Event.Service;
					yield* events.listen((event) =>
						Effect.sync(() => {
							if (Schema.is(EventList.ExecutionFailed)(event)) failures.push(event);
						}),
					);
					yield* handle.run("first");
					// The file is read again at the next capture, so an edit that breaks it surfaces
					// there rather than at construction.
					yield* Effect.promise(() =>
						writeFile(
							join(custom, "settings.jsonc"),
							JSON.stringify({ model: { ...testModel, options: { timeoutMs: "wrong" } } }),
						),
					);
					yield* handle.run("second");
				}).pipe(
					Effect.provide(
						Harness.layer({
							home: join(root, "home"),
							hostCwd: root,
							database: ":memory:",
							userConfigDir: custom,
							llm: open,
						}),
					),
					Effect.scoped,
				),
			);
			// One exchange ran; the second never reached the provider.
			expect(inputs).toHaveLength(1);
			// The diagnosis survives to the client as a settings failure carrying the file and the
			// key, rather than an anonymous snapshot failure with an empty message.
			expect(failures).toHaveLength(1);
			expect(failures[0]?.data.error.type).toBe("settings-error");
			expect(failures[0]?.data.error.message).toContain(join(custom, "settings.jsonc"));
			expect(failures[0]?.data.error.message).toContain("model.options.timeoutMs");
		}));

	it("applies a session binding change at the next turn, not inside the running one", () =>
		withSettings(async ({ root, custom }) => {
			await file(custom, "low");
			const inputs: LLM.Input[] = [];
			await Effect.runPromise(
				Effect.gen(function* () {
					const toolEntered = yield* Deferred.make<void>();
					const toolRelease = yield* Deferred.make<void>();
					const wait = Tool.register(
						Tool.make({
							name: "wait",
							description: "Wait for test",
							parameters: Schema.Struct({}),
							success: Schema.String,
							encodeContent: (text: string) => [{ type: "text", text }],
							handler: () =>
								Deferred.succeed(toolEntered, undefined).pipe(
									Effect.andThen(Deferred.await(toolRelease)),
									Effect.as("ready"),
								),
						}),
					);
					const open: LLM.Open = (input) =>
						Effect.sync(() => {
							inputs.push(input);
							return terminal(input, inputs.length, inputs.length === 1);
						});
					yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });
						yield* handle.prompt("first");
						yield* Deferred.await(toolEntered);
						// A binding set during a tool batch must not disturb the turn already running.
						yield* Session.attach({ sessionId: handle.sessionId, thinkingLevel: "max" });
						yield* Deferred.succeed(toolRelease, undefined);
						yield* handle.wait();
						expect(inputs.map((input) => input.thinkingLevel)).toEqual(["low", "max"]);
						yield* handle.run("second");
						// A binding outranks the file.
						expect(inputs.at(-1)?.thinkingLevel).toBe("max");
					}).pipe(
						Effect.provide(
							Harness.layer({
								home: join(root, "home"),
								hostCwd: root,
								database: ":memory:",
								userConfigDir: custom,
								llm: open,
								plugins: [
									{ id: "test.tool.wait", kind: "tool", setup: (ctx) => ctx.plugin.tools.add(wait) },
									defaultPromptPlugin,
								],
							}),
						),
						Effect.scoped,
					);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("rereads files on restart and keeps the session's chosen thinking level", () =>
		withSettings(async ({ root, custom }) => {
			await file(custom, "low");
			const inputs: LLM.Input[] = [];
			const open: LLM.Open = (input) =>
				Effect.sync(() => {
					inputs.push(input);
					return terminal(input, inputs.length);
				});
			const database = join(root, "sessions.db");
			const runtime = () =>
				Harness.layer({ home: join(root, "home"), hostCwd: root, database, userConfigDir: custom, llm: open });
			await Effect.runPromise(
				Effect.gen(function* () {
					const sessionId = yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });
						// A chosen thinking level is saved with the session; the file is read afresh.
						yield* Session.attach({ sessionId: handle.sessionId, thinkingLevel: "max" });
						yield* handle.run("first");
						expect(inputs.at(-1)?.thinkingLevel).toBe("max");
						return handle.sessionId;
					}).pipe(Effect.provide(runtime()), Effect.scoped);

					yield* Effect.promise(() => file(custom, "medium"));

					yield* Effect.gen(function* () {
						const handle = yield* Session.attach({ sessionId });
						yield* handle.run("second");
						// The choice outlives the old process and still outranks the file, which is read again.
						expect(inputs.at(-1)?.thinkingLevel).toBe("max");
						expect(inputs.at(-1)?.options?.headers?.revision).toBe("medium");
					}).pipe(Effect.provide(runtime()), Effect.scoped);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("keeps turn failure behavior for an unselectable model and picks up a corrected selection", () =>
		withSettings(async ({ root, custom }) => {
			const select = (provider: string, id: string) =>
				writeFile(join(custom, "settings.jsonc"), JSON.stringify({ model: { provider, id } }));
			await select("openai", "no-such-model");
			const inputs: LLM.Input[] = [];
			const open: LLM.Open = (input, signal) => {
				inputs.push(input);
				return input.model === "no-such-model"
					? LLM.open(input, signal)
					: Effect.sync(() => terminal(input, inputs.length));
			};
			await Effect.runPromise(
				Effect.gen(function* () {
					yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });
						yield* handle.run("first");
						// Lookup fails before promotion; the admitted prompt remains queued.
						expect(yield* handle.history()).toEqual([]);
						expect(inputs).toHaveLength(0);

						yield* Effect.promise(() => select("openai", "gpt-5.6-luna"));
						yield* handle.resume();
						expect(inputs.at(-1)?.model).toBe("gpt-5.6-luna");
						const answered = yield* handle.history();
						expect(answered.filter(({ entry }) => entry.type === "user")).toHaveLength(1);
						expect(answered.at(-1)?.entry.type).toBe("assistant");
						expect(answered.at(-1)?.entry.state).toBe("committed");
					}).pipe(
						Effect.provide(
							Harness.layer({
								home: join(root, "home"),
								hostCwd: root,
								database: ":memory:",
								userConfigDir: custom,
								llm: open,
							}),
						),
						Effect.scoped,
					);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("tracks a settings file edited forward and reverted across successive runs", () =>
		withSettings(async ({ root, custom }) => {
			const write = (model: object) =>
				writeFile(join(custom, "settings.jsonc"), JSON.stringify({ model: { ...testModel, ...model } }));
			// A carries a header and a retry count that B does not mention at all.
			const A = { thinkingLevel: "low", options: { maxRetries: 7, headers: { only: "a" } } };
			const B = { thinkingLevel: "high", options: { headers: { shared: "b" } } };
			const inputs: LLM.Input[] = [];
			await write(A);
			await Effect.runPromise(
				Effect.gen(function* () {
					const open: LLM.Open = (input) =>
						Effect.sync(() => {
							inputs.push(input);
							return terminal(input, inputs.length);
						});
					yield* Effect.gen(function* () {
						const { main: handle } = yield* Session.create({ directory: root });

						yield* handle.run("with A");
						expect(inputs.at(-1)?.thinkingLevel).toBe("low");
						expect(inputs.at(-1)?.options?.headers).toEqual({ only: "a" });
						expect(inputs.at(-1)?.options?.maxRetries).toBe(7);

						yield* Effect.promise(() => write(B));
						yield* handle.run("with B");
						expect(inputs.at(-1)?.thinkingLevel).toBe("high");
						// A's header and retry count are gone, not merged forward. B names no
						// `maxRetries`, so it falls back to the default — read from `defaults`
						// rather than restated, which goes stale whenever a default is retuned.
						expect(inputs.at(-1)?.options?.headers).toEqual({ shared: "b" });
						expect(inputs.at(-1)?.options?.maxRetries).toBe(defaults.model.options?.maxRetries);

						yield* Effect.promise(() => write(A));
						yield* handle.run("back to A");
						expect(inputs.at(-1)?.thinkingLevel).toBe("low");
						// And B leaves nothing behind on the way back.
						expect(inputs.at(-1)?.options?.headers).toEqual({ only: "a" });
						expect(inputs.at(-1)?.options?.maxRetries).toBe(7);
					}).pipe(
						Effect.provide(
							Harness.layer({
								home: join(root, "home"),
								hostCwd: root,
								database: ":memory:",
								userConfigDir: custom,
								llm: open,
							}),
						),
						Effect.scoped,
					);
				}).pipe(Effect.scoped, Effect.timeout("10 seconds")),
			);
		}));

	it("clamps the thinking level to the selected model and persists the clamped one", () =>
		withSettings(async ({ root, custom }) => {
			const inputs: Array<LLM.Input & { readonly reasoning: string | undefined }> = [];
			const open: LLM.Open = (input, signal) =>
				Effect.sync(() => {
					inputs.push({ ...input, reasoning: LLM.runtimeOptions(input, input.resolvedModel, signal).reasoning });
					return terminal(input, inputs.length);
				});
			const select = (model: object) => writeFile(join(custom, "settings.jsonc"), JSON.stringify({ model }));
			const cases = [
				// A model without reasoning runs the default "high" at "off".
				{ provider: "openrouter", id: "meta-llama/llama-3.3-70b-instruct" },
				// Nearest supported level, upward first: "minimal" is null on gpt-5.4.
				{ provider: "openai", id: "gpt-5.4", thinkingLevel: "minimal" },
				// Then downward: gpt-5.4 maps no "max".
				{ provider: "openai", id: "gpt-5.4", thinkingLevel: "max" },
				// A supported level is left alone.
				{ provider: "openai", id: "gpt-5.6-luna", thinkingLevel: "max" },
			];
			await Effect.runPromise(
				Effect.gen(function* () {
					const { main: handle } = yield* Session.create({ directory: root });
					const rows: Array<Record<string, unknown>> = [];
					for (const [index, item] of cases.entries()) {
						yield* Effect.promise(() => select(item));
						yield* handle.run(`turn ${index}`);
						const persisted = (yield* handle.history()).at(-1)?.entry;
						const envelope: { readonly thinkingLevel?: string } = JSON.parse(persisted?.data ?? "{}");
						rows.push({
							requested: item.thinkingLevel ?? defaults.model.thinkingLevel,
							model: `${item.provider}/${item.id}`,
							configuration: (yield* Session.configuration(handle.id)).thinkingLevel,
							request: {
								reasoning: inputs.at(-1)?.reasoning ?? null,
								thinkingLevel: inputs.at(-1)?.thinkingLevel,
							},
							persisted: persisted?.type === "assistant" ? envelope.thinkingLevel : persisted?.type,
						});
					}
					// A session's own choice is clamped the same way, and re-fitted on a model change.
					yield* Session.attach({ sessionId: handle.sessionId, thinkingLevel: "max" });
					yield* Effect.promise(() => select({ provider: "openrouter", id: "meta-llama/llama-3.3-70b-instruct" }));
					const chosenOff = (yield* Session.configuration(handle.id)).thinkingLevel;
					yield* Effect.promise(() => select({ provider: "openai", id: "gpt-5.6-luna" }));
					const chosenMax = (yield* Session.configuration(handle.id)).thinkingLevel;
					rows.push({
						chosen: "max",
						models: {
							"openrouter/meta-llama/llama-3.3-70b-instruct": chosenOff,
							"openai/gpt-5.6-luna": chosenMax,
						},
					});
					yield* Effect.promise(() =>
						expect(JSON.stringify(rows, null, "\t")).toMatchFileSnapshot(
							"./__artifacts__/settings.thinking.json",
						),
					);
				}).pipe(
					Effect.provide(
						Harness.layer({
							home: join(root, "home"),
							hostCwd: root,
							database: ":memory:",
							userConfigDir: custom,
							llm: open,
						}),
					),
					Effect.scoped,
					Effect.timeout("10 seconds"),
				),
			);
		}));
});
