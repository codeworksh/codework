import { type Message, Transcript } from "@codeworksh/aikit";
import "./utils/env.ts";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { join } from "node:path";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import * as Event from "../src/event/event.ts";
import { defaultPromptPlugin } from "../src/plugin/builtin/prompt/default.ts";
import { define, Section } from "../src/plugin/index.ts";
import * as Thread from "../src/thread/thread.ts";
import { immediateOpen } from "./fixtures/llm.ts";
import { withSettings } from "./fixtures/settings.ts";

const Mode = Section.define("mode");

/** A section's text only where the test sets it; the rest depend on the machine. */
const shown = (sections: Message.SystemMessage["sections"]) =>
	Object.fromEntries(
		Object.entries(sections ?? {}).map(([name, value]) => [name, name === Mode.name || value === null ? value : "…"]),
	);

/** What each request carried: its roles, and the section patch of every system message in it. */
const request = (context: Message.Context) => ({
	roles: context.messages.map((message) => message.role),
	declared: context.messages.flatMap((message) => (message.role === "system" ? [shown(message.sections)] : [])),
	mode: /<mode>\n([\s\S]*?)\n<\/mode>/.exec(Transcript.getCurrentSystemPrompt(context))?.[1] ?? null,
});

/** The developer messages a model with in-place system messages gets: the head, then each update. */
const inPlace = (context: Message.Context) => {
	const prompt = Transcript.resolveTranscriptPrompt(context, true);
	const updates = context.messages
		.filter((message): message is Message.SystemMessage => message.role === "system")
		.slice(prompt.foldedSystemMessages)
		.map(Transcript.renderSystemPromptUpdate);
	return [prompt.systemPrompt, ...updates];
};

const isPrefix = (head: ReadonlyArray<string>, whole: ReadonlyArray<string>) =>
	head.every((value, index) => whole[index] === value);

describe("prompt sections across prompts", () => {
	it("declares every section once, then only what changed, through resume and fork", () =>
		withSettings(async ({ root }) => {
			const contexts: Message.Context[] = [];
			// One open for both runtimes: its reply ids count on across them.
			const open = immediateOpen(contexts);
			const state: { mode: string | undefined } = { mode: "Plan only." };
			const runtime = () =>
				Harness.layer({
					home: join(root, "home"),
					hostCwd: root,
					database: join(root, "sessions.db"),
					llm: open,
					plugins: [
						defaultPromptPlugin,
						define({
							id: "acme.prompt.mode",
							kind: "prompt",
							setup: (ctx) => {
								if (state.mode !== undefined) ctx.plugin.prompt.sections.append(Mode, state.mode);
							},
						}),
					],
				});
			const types = (history: ReadonlyArray<{ readonly entry: { readonly type: string } }>) =>
				history.map(({ entry }) => entry.type);

			const sessionId = await Effect.runPromise(
				Effect.gen(function* () {
					const { id, main } = yield* Session.create({ directory: root });
					yield* main.run("one");
					state.mode = "Build allowed.";
					yield* main.run("two");
					state.mode = undefined;
					yield* main.run("three");
					yield* main.run("four");
					return id;
				}).pipe(Effect.provide(runtime()), Effect.scoped),
			);

			const threads = await Effect.runPromise(
				Effect.gen(function* () {
					const main = yield* Session.attach({ sessionId });
					// Resumed in a new process with nothing changed: the transcript already declares it all.
					yield* main.run("five");
					// A removed section added again is declared again.
					state.mode = "Plan again.";
					yield* main.run("six");
					state.mode = undefined;
					const history = yield* main.history();
					// Cut after the first reply, whose transcript still has the plan-only section.
					const firstReply = history.find(({ entry }) => entry.type === "assistant")!;
					const { thread: fork } = yield* main.fork({ entryId: firstReply.entry.id });
					yield* fork.run("seven");
					return { main: types(yield* main.history()), fork: types(yield* fork.history()) };
				}).pipe(Effect.provide(runtime()), Effect.scoped),
			);

			const requests = contexts.map(request);
			// Each request extends the one before it, so a model taking changes in place keeps its prefix.
			const prefixKept = contexts
				.slice(1, 6)
				.map((context, index) => isPrefix(inPlace(contexts[index]!), inPlace(context)));
			expect(prefixKept).toEqual([true, true, true, true, true]);
			expect(requests.map(({ mode }) => mode)).toEqual([
				"Plan only.",
				"Build allowed.",
				null,
				null,
				null,
				"Plan again.",
				null,
			]);
			await expect(JSON.stringify({ requests, prefixKept, threads }, null, "\t")).toMatchFileSnapshot(
				"./__artifacts__/prompt.changes.json",
			);
		}));

	it("names the model before <cwd> and patches only <model> on a mid-session model switch", () =>
		withSettings(async ({ root }) => {
			const contexts: Message.Context[] = [];
			const observedPluginModels: Array<{ readonly provider: string; readonly id: string }> = [];
			const open = immediateOpen(contexts);
			const runtime = Harness.layer({
				home: join(root, "home"),
				hostCwd: root,
				database: ":memory:",
				llm: open,
				plugins: [
					defaultPromptPlugin,
					define({
						id: "acme.prompt.observe-model",
						kind: "prompt",
						setup: (ctx) => {
							observedPluginModels.push({ provider: ctx.model.provider.id, id: ctx.model.id });
						},
					}),
				],
			});

			await Effect.runPromise(
				Effect.gen(function* () {
					const { main } = yield* Session.create({ directory: root });
					yield* main.run("first");
					yield* main.configure({ model: { provider: "anthropic", id: "claude-sonnet-4-6" } });
					yield* main.run("second");
					yield* main.run("third");
				}).pipe(Effect.provide(runtime), Effect.scoped),
			);

			const describeRequest = (context: Message.Context) => {
				const systems = context.messages.filter((m): m is Message.SystemMessage => m.role === "system");
				return {
					initialOrder: Object.keys(systems[0]?.sections ?? {}),
					patches: systems.map((msg) =>
						Object.fromEntries(
							Object.entries(msg.sections ?? {}).map(([name, value]) => [
								name,
								name === "model" || value === null ? value : "…",
							]),
						),
					),
					activeModel:
						/<model>\n([\s\S]*?)\n<\/model>/.exec(Transcript.getCurrentSystemPrompt(context))?.[1] ?? null,
				};
			};

			const requests = contexts.map(describeRequest);
			const prefixKept = contexts
				.slice(1)
				.map((context, index) => isPrefix(inPlace(contexts[index]!), inPlace(context)));

			expect(observedPluginModels).toEqual([
				{ provider: "openai", id: "gpt-5.6-luna" },
				{ provider: "anthropic", id: "claude-sonnet-4-6" },
				{ provider: "anthropic", id: "claude-sonnet-4-6" },
			]);
			expect(requests[0]?.initialOrder).toEqual(["tools", "rules", "model", "cwd"]);
			// Second request patches ONLY `<model>`; third request sends no new system entry.
			expect(requests[1]?.patches).toHaveLength(2);
			expect(requests[1]?.patches[1]).toEqual({
				model: "<model>\nYou are powered by the model Claude Sonnet 4.6 (id: claude-sonnet-4-6, provider: anthropic).\n</model>",
			});
			expect(requests[2]?.patches).toHaveLength(2);
			expect(prefixKept).toEqual([true, true]);
			await expect(
				`${JSON.stringify({ observedPluginModels, requests, prefixKept }, null, "\t")}\n`,
			).toMatchFileSnapshot("./__artifacts__/prompt.model.switch.json");
		}));

	it("plans minimal patches for out-of-order section updates and restores canonical order after compaction and reset", () =>
		withSettings(async ({ root }) => {
			const Alpha = Section.define("alpha");
			const Beta = Section.define("beta");
			const Gamma = Section.define("gamma");
			const contexts: Message.Context[] = [];
			const open = immediateOpen(contexts);
			let registered: ReadonlyArray<readonly [Section.Section, string]> = [
				[Alpha, "A1"],
				[Beta, "B1"],
			];

			const runtime = Harness.layer({
				home: join(root, "home"),
				hostCwd: root,
				database: ":memory:",
				llm: open,
				plugins: [
					defaultPromptPlugin,
					define({
						id: "acme.prompt.dynamic",
						kind: "prompt",
						setup: (ctx) => {
							for (const [section, text] of registered) ctx.plugin.prompt.sections.append(section, text);
						},
					}),
				],
			});

			await Effect.runPromise(
				Effect.gen(function* () {
					const threads = yield* Thread.Service;
					const events = yield* Event.Service;
					const { id: sessionId, main } = yield* Session.create({ directory: root });
					const appendBoundary = (input: {
						readonly id: string;
						readonly type: "compaction" | "reset";
						readonly data: string;
					}) =>
						Effect.gen(function* () {
							const seq = (yield* events.latestSequence(sessionId)) + 1;
							yield* events.advance(sessionId, seq);
							yield* threads.append({ threadId: main.id, seq, ...input });
						});

					// 1. Baseline: alpha, beta
					yield* main.run("turn 1");
					// 2. Order-only swap: beta, alpha -> no system message emitted
					registered = [
						[Beta, "B1"],
						[Alpha, "A1"],
					];
					yield* main.run("turn 2");
					// 3. New section registered before existing ones -> single-section patch, appended after beta
					registered = [
						[Gamma, "G1"],
						[Alpha, "A1"],
						[Beta, "B1"],
					];
					yield* main.run("turn 3");
					const keptAnchor = (yield* main.history()).findLast(({ entry }) => entry.type === "user")!.entry.id;
					// 4. Remove alpha -> single null patch
					registered = [
						[Gamma, "G1"],
						[Beta, "B1"],
					];
					yield* main.run("turn 4");
					// 5. Re-add alpha before beta -> single-section patch, appended after gamma
					registered = [
						[Gamma, "G1"],
						[Alpha, "A1"],
						[Beta, "B1"],
					];
					yield* main.run("turn 5");
					// 6. Compaction keeping turns 3..5 (including pre-compaction system deltas) -> full canonical baseline
					yield* appendBoundary({
						id: "compact_1",
						type: "compaction",
						data: JSON.stringify({ summary: "Earlier turns.", firstKeptEntryId: keptAnchor, tokensBefore: 100 }),
					});
					yield* main.run("turn 6");
					// 7. Unchanged turn after compaction -> no system message emitted
					yield* main.run("turn 7");
					// 8. Reset -> full canonical baseline again
					yield* appendBoundary({
						id: "reset_1",
						type: "reset",
						data: JSON.stringify({ handoff: "Start over." }),
					});
					yield* main.run("turn 8");
				}).pipe(Effect.provide(runtime), Effect.scoped),
			);

			const customNames = new Set<string>([Alpha.name, Beta.name, Gamma.name]);
			const summarize = (context: Message.Context) => {
				const systems = context.messages.filter((m): m is Message.SystemMessage => m.role === "system");
				return {
					systemCount: systems.length,
					lastPatch:
						systems.at(-1)?.sections === undefined
							? null
							: Object.fromEntries(
									Object.entries(systems.at(-1)!.sections!).map(([name, value]) => [
										name,
										customNames.has(name) || value === null ? value : "…",
									]),
								),
					shownOrder: Object.keys(Transcript.getCurrentSections(context.messages)),
				};
			};

			const steps = contexts.map(summarize);
			// Turn 2 (order-only swap) emitted no system entry.
			expect(steps[1]?.systemCount).toBe(1);
			// Turn 3 (new section before existing) patched only gamma, preserving alpha/beta order.
			expect(steps[2]?.lastPatch).toEqual({ gamma: "<gamma>\nG1\n</gamma>" });
			expect(steps[2]?.shownOrder).toEqual(["tools", "rules", "model", "cwd", "alpha", "beta", "gamma"]);
			// Turn 4 removed alpha; Turn 5 re-added only alpha (appended after gamma).
			expect(steps[3]?.lastPatch).toEqual({ alpha: null });
			expect(steps[4]?.lastPatch).toEqual({ alpha: "<alpha>\nA1\n</alpha>" });
			expect(steps[4]?.shownOrder).toEqual(["tools", "rules", "model", "cwd", "beta", "gamma", "alpha"]);
			// Turn 6 after compaction restored canonical order in one full baseline; Turn 7 sent nothing.
			expect(steps[5]?.systemCount).toBe(1);
			expect(steps[5]?.shownOrder).toEqual(["tools", "rules", "model", "cwd", "gamma", "alpha", "beta"]);
			expect(steps[6]?.systemCount).toBe(1);
			// Turn 8 after reset restored canonical order in one full baseline.
			expect(steps[7]?.systemCount).toBe(1);
			expect(steps[7]?.shownOrder).toEqual(["tools", "rules", "model", "cwd", "gamma", "alpha", "beta"]);

			await expect(`${JSON.stringify(steps, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/prompt.order.json",
			);
		}));
});
