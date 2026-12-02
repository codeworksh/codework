import "./utils/env.ts";
import { Effect } from "effect";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import * as McpStore from "../src/mcp/store.ts";
import { defaultPromptPlugin } from "../src/plugin/builtin/prompt/default.ts";
import { connection, vault } from "./fixtures/mcp/broker.ts";
import { listen, raw } from "./fixtures/mcp/http.ts";
import { results, scripted, waitFor, write } from "./fixtures/mcp/turns.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { pendingCall } from "./tools.fixture.ts";

const model = { provider: "openai", id: "gpt-5.6-luna" } as const;

it("mcp: a connector runs on the run's account, keeps it until the run settles, and stops when its connection is turned off", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const project = join(dir.path, "project");
	await write(join(home, "mcp.json"), { mcpServers: {} });
	await write(join(project, ".codework", "mcp.json"), { mcpServers: { linear: { connector: "app.linear" } } });

	const linear = vault([]);
	const llm = scripted();
	const layer = Harness.layer({
		home,
		hostCwd: dir.path,
		database: ":memory:",
		plugins: [defaultPromptPlugin],
		llm: llm.open,
		broker: linear.broker,
	});
	const set = (uid: string, fields: { readonly isDefault?: boolean; readonly enabled?: boolean }) => {
		const index = linear.connections.findIndex((one) => one.uid === uid);
		const found = linear.connections[index];
		if (found !== undefined) linear.connections[index] = { ...found, ...fields };
	};

	// Which account each tool call reached the server with, from the bearer its session carried.
	const bearers = new Map<string, string>();
	const calls: Array<string> = [];
	let onCall: (count: number) => void = () => {};
	const remote = raw({
		script: (request, session) => {
			if (request !== "POST tools/call") return undefined;
			calls.push((bearers.get(session ?? "") ?? "none").replace("Bearer token:", ""));
			onCall(calls.length);
			return undefined;
		},
	});

	const result = await Effect.gen(function* () {
		const url = yield* listen((request, response) => {
			const session = request.headers["mcp-session-id"];
			if (typeof session === "string") bearers.set(session, String(request.headers.authorization));
			return remote.handler(request, response);
		});
		linear.connections.push(
			connection("app.linear/work", url.href, { isDefault: true, createdAt: 1, name: "Linear" }),
			connection("app.linear/side", url.href, { createdAt: 2, name: "Linear" }),
		);
		const session = yield* Session.create({ directory: project, hostDir: project, model });
		const main = session.main;
		const store = yield* McpStore.Service;
		const settled = (count: number) =>
			waitFor(results(main).pipe(Effect.orDie), (done) => Object.keys(done).length >= count);

		// Run 1: the Default.
		llm.turn(main.id, [pendingCall("mcp__linear__echo", {}, "one")]);
		yield* main.run("one");
		yield* settled(1);
		const declaredFirst = llm.declared().filter((name) => name.startsWith("mcp__linear__"));

		// Make Default between runs: the next run picks it up.
		set("app.linear/work", { isDefault: false });
		set("app.linear/side", { isDefault: true });
		// Run 2: Make Default back during its first call; its second turn stays on the account it started on.
		onCall = (count) => {
			if (count !== 2) return;
			set("app.linear/side", { isDefault: false });
			set("app.linear/work", { isDefault: true });
		};
		llm.turn(main.id, [pendingCall("mcp__linear__echo", {}, "two")], [pendingCall("mcp__linear__echo", {}, "three")]);
		yield* main.run("two");
		yield* settled(3);

		// Run 3: on the Default again. Turned off during the turn's first call, the second is refused.
		onCall = (count) => {
			if (count === 4) set("app.linear/work", { enabled: false });
		};
		llm.turn(main.id, [pendingCall("mcp__linear__echo", {}, "four"), pendingCall("mcp__linear__echo", {}, "five")]);
		yield* main.run("three");
		yield* settled(5);
		set("app.linear/work", { enabled: true });

		// Run 4: This Session switches Linear off; the model is not offered it.
		yield* store.setSession(session.id, { off: ["app.linear"], added: [], account: {} });
		llm.turn(main.id);
		yield* main.run("four");
		yield* waitFor(
			Effect.sync(() => llm.requests.length),
			(count) => count >= 9,
		);
		const declaredOff = llm.declared().filter((name) => name.startsWith("mcp__linear__"));

		return { declaredFirst, calls, results: yield* results(main), declaredOff };
	}).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise);

	expect(result.calls).toEqual(["app.linear/work", "app.linear/side", "app.linear/side", "app.linear/work"]);
	expect(result.results.five).toBe('MCP server "linear" is disabled.');
	expect(result.declaredOff).toEqual([]);
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.connector.runs.json",
	);
}, 60_000);
