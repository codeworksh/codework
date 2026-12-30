import "./utils/env.ts";
import { Effect, Logger } from "effect";
import fs from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import * as Mcp from "../src/mcp/mcp.ts";
import { isMcpInputSchemaDeclarable } from "../src/mcp/schema.ts";
import * as McpSection from "../src/mcp/section.ts";
import { defaultPromptPlugin } from "../src/plugin/builtin/prompt/default.ts";
import type * as LLM from "../src/runner/llm.ts";
import { changes, scripted, stdio, toolSearch, waitFor, write } from "./fixtures/mcp/turns.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { pendingCall } from "./tools.fixture.ts";

it("mcp: a server that connects mid-run gets its summary in the mcpservers section at the next prompt, and leaves it once disconnected", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	// The server answers its handshake only once `hold` is gone, so the first request finds it connecting.
	const hold = join(dir.path, "hold");
	await fs.writeFile(hold, "held");
	await write(join(home, "mcp.json"), {
		mcpServers: {
			atlas: stdio(
				{ exposure: "deferred" },
				{ E2E_HOLD: hold, E2E_INSTRUCTIONS: "Tide tables for coastal towns.\nCall the echo tool to test." },
			),
		},
	});

	const model = scripted();
	let connected: Effect.Effect<unknown> = Effect.void;
	// The first request lets the server connect, and goes out once it has.
	const open: LLM.Open = (input, signal) =>
		Effect.andThen(
			model.requests.length === 0
				? Effect.andThen(
						Effect.promise(() => fs.rm(hold)),
						connected,
					)
				: Effect.void,
			model.open(input, signal),
		);

	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const mcp = yield* Mcp.Service;
		connected = waitFor(mcp.status(main.id), (all) => all.some((one) => one.state === "connected"));
		// The run's second request follows a search, with the server connected by then.
		model.turn(main.id, [pendingCall("toolsearch", { query: "echo" }, "search")]);
		yield* main.run("one");
		yield* main.wait();
		model.turn(main.id);
		yield* main.run("two");
		yield* main.wait();
		// Disconnected on request, it has nothing to search: the next prompt removes the section.
		yield* mcp.disconnect(main.id, "atlas");
		model.turn(main.id);
		yield* main.run("three");
		yield* main.wait();
		const last = model.requests.at(-1)!.context.messages;
		return {
			// Per request: how many system messages it carries.
			systems: model.requests.map(
				(request) => request.context.messages.filter((message) => message.role === "system").length,
			),
			changes: changes(last),
			mcpservers: last.flatMap((message) =>
				message.role === "system" && message.sections?.mcpservers !== undefined
					? [message.sections.mcpservers]
					: [],
			),
		};
	}).pipe(
		Effect.provide(
			Harness.layer({
				home,
				hostCwd: dir.path,
				database: ":memory:",
				plugins: [defaultPromptPlugin, ...toolSearch],
				llm: open,
			}),
		),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.systems).toEqual([1, 2, 3, 4]);
	expect(result.changes.map((change) => change.sections)).toEqual([
		["tools", "rules", "model", "cwd", "mcpservers"],
		[],
		["mcpservers"],
		["mcpservers"],
	]);
	expect(result.mcpservers.at(-1)).toBeNull();
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/mcp.section.json");
});

it("mcp: section summary skips heading lines ending in a colon when a line follows", () => {
	expect(
		McpSection.render([
			{
				name: "azure",
				description: undefined,
				instructions: "Azure MCP server usage rules:\n- Use azd for deployments.",
			},
			{ name: "solo", description: undefined, instructions: "Only a heading:" },
		]),
	).toBe(
		[
			"MCP servers whose tools are not declared to you. Load the tools of `toolsearch` servers with `toolsearch`.",
			"- mcp__azure (toolsearch): - Use azd for deployments.",
			"- mcp__solo (toolsearch): Only a heading:",
		].join("\n"),
	);
});

it("mcp: section truncation does not split UTF-16 surrogate pairs", () => {
	// 248 BMP chars + 1 emoji (2 UTF-16 code units = 250 total) + trailing text forces truncation at 249 code units,
	// right between the high and low surrogate of the emoji unless truncation is surrogate-safe.
	const description = `${"a".repeat(248)}🚀tail`;
	const rendered = McpSection.render([{ name: "emoji", description, instructions: undefined }]) ?? "";
	expect(rendered).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	expect(rendered).toContain(`${"a".repeat(248)}…`);
});

it("mcp: isMcpInputSchemaDeclarable handles $defs/definitions/patternProperties/dependentSchemas maps without false positives or false negatives", () => {
	expect(
		isMcpInputSchemaDeclarable({
			type: "object",
			$defs: {
				properties: { $ref: "#/$defs/Inner" },
				Inner: { type: "object", properties: { ok: { type: "string" } } },
			},
			definitions: {
				properties: { type: "object", $comment: "definition named properties" },
			},
			patternProperties: {
				properties: { $ref: "#/$defs/Inner" },
			},
			dependentSchemas: {
				properties: { $comment: "dependent schema named properties" },
			},
		}),
	).toBe(true);

	for (const defName of ["default", "const", "enum", "examples"]) {
		expect(
			isMcpInputSchemaDeclarable({
				type: "object",
				$defs: {
					[defName]: {
						type: "object",
						properties: { $vectorSearch: { type: "string" } },
					},
				},
			}),
		).toBe(false);
	}
});

it("mcp: warns independently when deferred and codemode unreachable exposures appear on different turns", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	await write(join(home, "mcp.json"), {
		mcpServers: {
			atlas: stdio({ exposure: "deferred" }),
		},
	});

	const warnings: string[] = [];
	const collector = Logger.make(({ logLevel, message }) => {
		if (logLevel === "Warn") warnings.push(String(message));
	});
	const model = scripted();

	await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		// Turn 1: deferred server without toolsearch -> warns for deferred.
		model.turn(main.id);
		yield* main.run("turn one");
		yield* main.wait();

		// Turn 2: add a codemode server -> must warn for codemode without re-warning deferred.
		yield* Effect.promise(() =>
			write(join(home, "mcp.json"), {
				mcpServers: {
					atlas: stdio({ exposure: "deferred" }),
					forge: stdio({ exposure: "codemode" }),
				},
			}),
		);
		model.turn(main.id);
		yield* main.run("turn two");
		yield* main.wait();
	}).pipe(
		Effect.provide(
			Harness.layer({
				home,
				hostCwd: dir.path,
				database: ":memory:",
				plugins: [defaultPromptPlugin],
				llm: model.open,
			}),
		),
		Effect.scoped,
		Effect.provide(Logger.layer([collector])),
		Effect.runPromise,
	);

	const unreachable = warnings.filter((line) => line.includes("are only reachable from"));
	expect(unreachable).toEqual([
		"MCP deferred tools are only reachable from the toolsearch tool, which is not active; they cannot be called.",
		"MCP codemode tools are only reachable from the codemode tool, which is not active; they cannot be called.",
	]);
});
