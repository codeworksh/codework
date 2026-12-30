import "./utils/env.ts";
import { type Message, Transcript } from "@codeworksh/aikit";
import { Effect } from "effect";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import type { PluginRef } from "../src/plugin/catalog.ts";
import { defaultPromptPlugin } from "../src/plugin/builtin/prompt/default.ts";
import { bashPlugin } from "../src/plugin/builtin/tool/bash.ts";
import { immediateOpen, toolTurn } from "./fixtures/llm.ts";
import { withSettings } from "./fixtures/settings.ts";
import { pendingCall } from "./tools.fixture.ts";

/**
 * The shipped examples under `extras/`, exercised as a third party would use them: two packages
 * and two single-file scripts, loaded by path, each configured through its entry's `options`.
 * They are documentation, so they are loaded here rather than described — a broken example, or a
 * manifest that does not resolve, is a failing test. The packages are loaded as package
 * directories, through their own `package.json`, exactly as a settings entry naming a path would.
 */
const example = (name: string) => fileURLToPath(new URL(`../../../extras/${name}`, import.meta.url));

const run = (root: string, plugins: ReadonlyArray<PluginRef>, llm = immediateOpen()) => {
	const contexts: Message.Context[] = [];
	return Effect.gen(function* () {
		const { main: session } = yield* Session.create({ directory: root });
		yield* session.run("hello");
		return { contexts, path: yield* session.history() } as const;
	}).pipe(
		Effect.provide(
			Harness.layer({
				home: join(root, "home"),
				hostCwd: root,
				database: ":memory:",
				llm: (request, signal) => {
					contexts.push(request.context);
					return llm(request, signal);
				},
				plugins,
			}),
		),
		Effect.scoped,
		Effect.runPromise,
	);
};

const selection: ReadonlyArray<PluginRef> = [
	bashPlugin,
	example("codework-tool-proc"),
	example("codework-tool-image"),
	{ package: "@acme/codework-tool-image", options: { provider: "google", model: "gemini-nano-banana-3" } },
	example("plugins/local.ts"),
	{ package: example("plugins/local.ts"), options: { facts: { deploy: "vercel" } } },
	defaultPromptPlugin,
	example("codework-prompt-life"),
	// The README's second line: configure by the package name, not the path it was loaded from.
	{ package: "@acme/codework-prompt-life", options: { answer: 43 } },
	example("plugins/house-style.ts"),
	{ package: example("plugins/house-style.ts"), options: { rules: ["No `any` in TypeScript."] } },
];

describe("extras examples", () => {
	it("registers every example tool and composes the prompt into sections", () =>
		withSettings(async ({ root }) => {
			const { contexts } = await run(root, selection);
			const context = contexts[0];
			expect(context?.tools?.map((tool) => tool.name)).toEqual([
				"bash",
				"list_processes",
				"list_image_models",
				"generate_image",
				"project_fact",
			]);
			const prompt = context === undefined ? "" : Transcript.getCurrentSystemPrompt(context);
			// The prompt plugin was named after the tool plugins, so its index carries them.
			expect(prompt).toContain("- list_processes: List the processes running in the session's environment.");
			expect(prompt).toContain(
				"- list_image_models: List available image-generation models and their supported options.",
			);
			expect(prompt).toContain("- generate_image: Generate or edit images using a configured image-capable model.");
			expect(prompt).toContain("- project_fact: Look up a project convention: deploy.");
			// Each example read its own options block.
			expect(prompt).toContain("- The short version: 43.");
			expect(prompt).not.toContain("- The short version: 42.");
			// House style merged into the shared <rules>, after the built-in body's rules.
			const rules = prompt.slice(prompt.indexOf("<rules>"), prompt.indexOf("</rules>"));
			expect(rules).toContain("- No `any` in TypeScript.");
			expect(rules.indexOf("- Be concise in your responses")).toBeLessThan(
				rules.indexOf("- No `any` in TypeScript."),
			);
			// A custom section renders after the built-ins.
			expect(prompt.indexOf("</cwd>")).toBeLessThan(prompt.indexOf("<meaning_of_life>"));
		}));

	it("runs a single-file example tool through the loop", () =>
		withSettings(async ({ root }) => {
			const { path } = await run(
				root,
				selection,
				toolTurn(pendingCall("project_fact", { key: "deploy" }, "call_fact")),
			);
			expect(JSON.parse(path.find((item) => item.entry.type === "assistant")?.parts[0]?.data ?? "{}")).toMatchObject(
				{
					status: "completed",
					result: { content: [{ type: "text", text: "vercel" }] },
				},
			);
		}));
});
