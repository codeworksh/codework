import "./utils/env.ts";
import { Deferred, Effect, Fiber, Logger } from "effect";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vite-plus/test";
import * as Document from "../src/document/document.ts";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import * as Event from "../src/event/event.ts";
import * as EventList from "../src/event/list.ts";
import * as Mcp from "../src/mcp/mcp.ts";
import * as McpOAuth from "../src/mcp/oauth.ts";
import { defaultPromptPlugin } from "../src/plugin/builtin/prompt/default.ts";
import { TOOL_SEARCH_NAME, toolSearchPlugin } from "../src/plugin/builtin/tool/toolsearch.ts";
import { define } from "../src/plugin/plugin.ts";
import { listen, raw } from "./fixtures/mcp/http.ts";
import {
	alive,
	changes,
	elapsed,
	results,
	scripted,
	startedPids,
	statusEvents,
	stdio,
	toolSearch,
	waitFor,
	write,
} from "./fixtures/mcp/turns.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { pendingCall } from "./tools.fixture.ts";

const git = (cwd: string, ...args: string[]) =>
	promisify(execFile)("git", ["-c", "commit.gpgsign=false", ...args], { cwd }).then(() => undefined);

it("mcp: state per thread, no retry of a failed server, connect and disconnect, every exposure registered", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	// A worktree of the same project: a thread can move there, and it is another place.
	const elsewhere = join(dir.path, "elsewhere");
	await fs.mkdir(work, { recursive: true });
	await git(work, "init", "-q", "-b", "main");
	await git(
		work,
		"-c",
		"user.email=test@codework.sh",
		"-c",
		"user.name=Test",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"init",
	);
	await git(work, "worktree", "add", "-q", "--detach", elsewhere);
	const gate = join(dir.path, "gate");
	const starts = join(dir.path, "starts");
	await fs.writeFile(gate, "closed");

	await write(join(home, "mcp.json"), {
		mcpServers: {
			e2e: stdio({ toolExposure: { args: "deferred", fail: "codemode", secret: "hidden" } }),
			gated: stdio(
				{ exposure: "direct", toolExposure: { "*": "hidden", pid: "direct" } },
				{
					E2E_GATE: gate,
					E2E_STARTS: starts,
				},
			),
			off: stdio({ enabled: false }),
		},
	});

	// Only the forked thread runs `extra`: MCP config may differ per thread.
	let forkId: string | undefined;
	let siblingId: string | undefined;
	const perThread = define({
		id: "test.mcp.per-thread",
		kind: "mcp",
		setup: (ctx) => {
			if (ctx.threadId === forkId) ctx.plugin.mcp.set("extra", stdio({ exposure: "deferred" }));
		},
	});
	const registered: Record<string, Array<{ readonly name: string; readonly exposure: string }>> = {};
	const observer = define({
		id: "test.mcp.registered",
		kind: "tool",
		setup: (ctx) => {
			registered[ctx.threadId] = ctx.plugin.tools
				.list()
				.filter((def) => def.name.startsWith("mcp__"))
				.map((def) => ({ name: def.name, exposure: def.exposure ?? "direct" }));
		},
	});

	const model = scripted();
	const startCount = () => startedPids(starts).then((pids) => pids.length);
	/** The gated server's processes still running, once the closed ones had time to exit. */
	const running = (expected: number) =>
		waitFor(
			Effect.promise(() => startedPids(starts)).pipe(Effect.map((pids) => pids.filter(alive))),
			(pids) => pids.length === expected,
		);

	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const label = (threadId: string) =>
			threadId === main.id ? "main" : threadId === forkId ? "fork" : threadId === siblingId ? "sibling" : threadId;
		const seen = yield* statusEvents(label);
		const mcp = yield* Mcp.Service;
		const status = (threadId: string) =>
			mcp.status(threadId as typeof main.id).pipe(
				Effect.map((all) =>
					Object.fromEntries(
						all.map((one) => [
							one.server,
							{
								state: one.state,
								...(one.error === undefined ? {} : { error: one.error }),
								tools: one.tools,
							},
						]),
					),
				),
			);
		const stateOf = (threadId: string, server: string) =>
			status(threadId).pipe(Effect.map((all) => all[server]?.state));
		const declared = model.declared;

		// Turn one: codemode, hidden and unloaded deferred tools are registered but not offered.
		model.turn(
			main.id,
			[
				pendingCall("mcp__e2e__pid", {}, "main-pid"),
				pendingCall("mcp__e2e__fail", {}, "codemode"),
				pendingCall("mcp__e2e__secret", {}, "hidden"),
				pendingCall("mcp__e2e__args", { word: "abc" }, "deferred-unloaded"),
			],
			[pendingCall(TOOL_SEARCH_NAME, { query: "arguments as received" }, "search")],
			[pendingCall("mcp__e2e__args", { word: "abc" }, "deferred-loaded")],
		);
		yield* main.run("one");
		const firstDeclared = (model.requests[0]?.context.tools ?? []).map((tool) => tool.name);

		// A second thread at another placement, with its own config: its own servers and processes.
		const line = yield* main.history();
		const forked = yield* main.fork({ entryId: line.at(-1)!.entry.id });
		forkId = forked.thread.id;
		const fork = forked.thread;
		yield* Session.relink({ sessionId: session.id, threadId: fork.id, directory: elsewhere });
		// A sibling stays where main is, so it shares main's instances.
		const sibling = (yield* main.fork({ entryId: line.at(-1)!.entry.id })).thread;
		siblingId = sibling.id;
		model.turn(sibling.id, [pendingCall("mcp__e2e__pid", {}, "sibling-pid")]);
		model.turn(main.id, [pendingCall("mcp__e2e__pid", {}, "main-pid-2")]);
		model.turn(fork.id, [pendingCall("mcp__e2e__pid", {}, "fork-pid")]);
		yield* Effect.all([main.run("two"), fork.run("two, forked"), sibling.run("two, sibling")], {
			concurrency: "unbounded",
		});
		const mainStatus = yield* status(main.id);
		// `extra` is deferred, so the fork's turn need not wait for it: wait here, and let a turn register it.
		yield* waitFor(stateOf(fork.id, "extra"), (state) => state === "connected");
		yield* fork.run("two, again");
		const forkStatus = yield* status(fork.id);
		const forkRegistered = registered[fork.id];

		// The failed server stays failed across turns, even once it could start: nothing retries it.
		yield* main.run("three");
		yield* Effect.promise(() => fs.rm(gate));
		yield* main.run("four");
		const failedAfterTurns = yield* stateOf(main.id, "gated");
		const startsWhileFailed = yield* Effect.promise(startCount);

		// An explicit connect recovers it, and its tools are offered from the next turn.
		const connected = yield* mcp.connect(main.id, "gated");
		model.turn(main.id, [pendingCall("mcp__gated__pid", {}, "gated-pid")]);
		yield* main.run("five");
		const declaredAfterConnect = declared();

		// Disconnect closes it and keeps it closed: no tools, no restart by later turns.
		const disconnected = yield* mcp.disconnect(main.id, "gated");
		yield* main.run("six");
		const declaredAfterDisconnect = declared();
		const stillDisconnected = yield* stateOf(main.id, "gated");
		const startsAfterDisconnect = yield* Effect.promise(startCount);

		// A connection that drops is reported as disconnected, and the next call reconnects.
		model.turn(main.id, [pendingCall("mcp__e2e__bye", {}, "bye")]);
		yield* main.run("seven");
		yield* waitFor(stateOf(main.id, "e2e"), (state) => state === "disconnected");
		model.turn(main.id, [
			pendingCall("mcp__e2e__echo", { text: "back" }, "echo-after-drop"),
			pendingCall("mcp__e2e__pid", {}, "pid-before-restart"),
		]);
		yield* main.run("eight");

		// Connect on a connected server restarts it.
		const restarted = yield* mcp.connect(main.id, "e2e");
		model.turn(main.id, [pendingCall("mcp__e2e__pid", {}, "pid-after-restart")]);
		yield* main.run("nine");

		// Concurrent connect and disconnect run one after the other: the last one wins, and no
		// process outlives a disconnect.
		const race = Effect.fnUntraced(function* (first: "connect" | "disconnect", second: "connect" | "disconnect") {
			const finished: string[] = [];
			const run = (operation: "connect" | "disconnect") =>
				mcp[operation](main.id, "gated").pipe(Effect.tap(() => Effect.sync(() => finished.push(operation))));
			yield* Effect.all([run(first), run(second)], { concurrency: "unbounded" });
			const state = yield* stateOf(main.id, "gated");
			return { finished, state, running: (yield* running(state === "connected" ? 1 : 0)).length };
		});
		const connectThenDisconnect = yield* race("connect", "disconnect");
		const disconnectThenConnect = yield* race("disconnect", "connect");
		const startsAfterRaces = yield* Effect.promise(startCount);

		const unknown = yield* Effect.flip(mcp.connect(main.id, "nope"));
		const outcome = {
			firstDeclared,
			registeredMain: registered[main.id],
			forkRegistered,
			mainStatus,
			forkStatus,
			failedAfterTurns,
			startsWhileFailed,
			connected,
			declaredAfterConnect,
			disconnected,
			declaredAfterDisconnect,
			stillDisconnected,
			startsAfterDisconnect,
			calls: { main: yield* results(main), fork: yield* results(fork), sibling: yield* results(sibling) },
			changes: changes(model.requests.at(-1)?.context.messages ?? []),
			loaded: (yield* Document.Service.use((documents) => documents.agent(main.id))).modelTools,
			restarted,
			connectThenDisconnect,
			disconnectThenConnect,
			startsAfterRaces,
			unknown: { tag: unknown._tag, message: unknown.message },
			events: seen.read(),
		};

		// Deleting the session closes its servers and reports nothing more to its threads.
		const eventCount = () => Object.values(seen.read()).flatMap((byServer) => Object.values(byServer).flat()).length;
		const eventsBeforeDelete = eventCount();
		yield* Session.remove(session.id);
		const deleted = {
			running: (yield* running(0)).length,
			status: yield* status(main.id),
			events: eventCount() - eventsBeforeDelete,
		};
		return { ...outcome, deleted };
	}).pipe(
		Effect.provide(
			Harness.layer({
				home,
				hostCwd: dir.path,
				database: ":memory:",
				plugins: [perThread, observer, defaultPromptPlugin, ...toolSearch],
				llm: model.open,
			}),
		),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.firstDeclared).toContain("mcp__e2e__pid");
	for (const name of ["mcp__e2e__args", "mcp__e2e__fail", "mcp__e2e__secret"])
		expect(result.firstDeclared).not.toContain(name);
	expect(result.calls.main["main-pid"]).toMatch(/^\d+$/);
	expect(result.calls.fork["fork-pid"]).toMatch(/^\d+$/);
	// A thread placed elsewhere runs its own process.
	expect(result.calls.fork["fork-pid"]).not.toBe(result.calls.main["main-pid-2"]);
	expect(result.calls.sibling["sibling-pid"]).toBe(result.calls.main["main-pid-2"]);
	expect(result.calls.main["main-pid-2"]).toBe(result.calls.main["main-pid"]);
	expect(result.mainStatus.extra).toBeUndefined();
	expect(result.forkStatus.extra?.state).toBe("connected");
	expect(result.failedAfterTurns).toBe("failed");
	// One start for each thread's first turn; turns three and four never retried.
	expect(result.startsWhileFailed).toBe(2);
	expect(result.connected.state).toBe("connected");
	expect(result.declaredAfterConnect).toContain("mcp__gated__pid");
	expect(result.declaredAfterDisconnect).not.toContain("mcp__gated__pid");
	expect(result.stillDisconnected).toBe("disconnected");
	expect(result.startsAfterDisconnect).toBe(3);
	expect(result.calls.main["pid-after-restart"]).not.toBe(result.calls.main["pid-before-restart"]);
	expect(result.connectThenDisconnect).toEqual({
		finished: ["connect", "disconnect"],
		state: "disconnected",
		running: 0,
	});
	expect(result.disconnectThenConnect).toEqual({
		finished: ["disconnect", "connect"],
		state: "connected",
		running: 1,
	});
	expect(result.deleted).toEqual({ running: 0, status: {}, events: 0 });

	const pids = [
		...new Set([
			result.calls.main["main-pid"],
			result.calls.fork["fork-pid"],
			result.calls.main["gated-pid"],
			result.calls.main["pid-before-restart"],
			result.calls.main["pid-after-restart"],
		]),
	];
	let serialized = JSON.stringify(result).replaceAll(dir.path, "<tmp>").replaceAll(process.execPath, "<node>");
	pids.forEach((pid, index) => {
		serialized = serialized.replaceAll(`"${pid}"`, `"<process-${index + 1}>"`);
	});
	const artifact = JSON.parse(
		serialized.replaceAll(forkId ?? "\0", "<fork>").replaceAll(siblingId ?? "\0", "<sibling>"),
	);
	await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/mcp.thread.json");
}, 60_000);

it("mcp: a loaded deferred tool's server is awaited up front, and its name stays loaded while the server is away", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	// The first start waits while `hold` exists, so the first turn finds it still connecting.
	const hold = join(dir.path, "hold");
	await fs.writeFile(hold, "held");
	const configure = (delay: string) =>
		write(join(home, "mcp.json"), {
			mcpServers: { slow: stdio({ exposure: "deferred" }, { E2E_HOLD: hold, E2E_DELAY: delay }) },
		});
	await configure("0");

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const mcp = yield* Mcp.Service;
		const stateOf = mcp.status(main.id).pipe(Effect.map((all) => all.find((one) => one.server === "slow")?.state));

		// Nothing loaded: the turn does not wait for a server with only deferred tools.
		yield* main.run("one");
		const notAwaited = yield* stateOf;
		yield* Effect.promise(() => fs.rm(hold));
		yield* waitFor(stateOf, (state) => state === "connected");

		model.turn(main.id, [pendingCall(TOOL_SEARCH_NAME, { query: "echo text greeting" }, "search")]);
		yield* main.run("two");

		// A config change restarts the server; the loaded tool makes the turn wait for it.
		yield* Effect.promise(() => configure("500"));
		model.turn(main.id, [pendingCall("mcp__slow__echo", { text: "awaited" }, "awaited")]);
		yield* main.run("three");
		const awaitedChanges = changes(model.requests.at(-1)?.context.messages ?? []);

		// While the server is away its loaded tool is withdrawn, and declared again once it is back.
		yield* mcp.disconnect(main.id, "slow");
		yield* main.run("four");
		const whileAway = changes(model.requests.at(-1)?.context.messages ?? []);
		const loadedWhileAway = (yield* Document.Service.use((documents) => documents.agent(main.id))).modelTools;
		yield* mcp.connect(main.id, "slow");
		yield* main.run("five");
		const back = changes(model.requests.at(-1)?.context.messages ?? []);
		return { notAwaited, awaitedChanges, whileAway, loadedWhileAway, back, calls: yield* results(main) };
	}).pipe(
		Effect.provide(
			Harness.layer({
				home,
				hostCwd: dir.path,
				database: ":memory:",
				plugins: [defaultPromptPlugin, ...toolSearch],
				llm: model.open,
			}),
		),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.notAwaited).toBe("connecting");
	expect(result.calls.awaited).toBe("hello: awaited");
	expect(result.loadedWhileAway?.add).toContain("mcp__slow__echo");
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.thread.loaded.json",
	);
}, 60_000);

it("mcp: a thread resumed in a new process awaits the server of a tool it loaded, which stays declared", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	const database = join(dir.path, "sessions.db");
	await fs.mkdir(work, { recursive: true });
	// Slow to start, so a turn that did not wait for it would find it still connecting.
	await write(join(home, "mcp.json"), {
		mcpServers: { docs: stdio({ exposure: "deferred" }, { E2E_DELAY: "500" }) },
	});
	const runtime = (llm: ReturnType<typeof scripted>) =>
		Harness.layer({
			home,
			hostCwd: dir.path,
			database,
			plugins: [defaultPromptPlugin, ...toolSearch],
			llm: llm.open,
		});
	const loaded = (threadId: Session.ThreadHandle["id"]) =>
		Document.Service.use((documents) => documents.agent(threadId)).pipe(Effect.map((agent) => agent.modelTools));

	const before = scripted();
	const first = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		before.turn(
			main.id,
			[pendingCall(TOOL_SEARCH_NAME, { query: "echo text greeting" }, "search")],
			[pendingCall("mcp__docs__echo", { text: "first" }, "first")],
		);
		yield* main.run("one");
		return { sessionId: session.id, calls: yield* results(main), loaded: yield* loaded(main.id) };
	}).pipe(Effect.provide(runtime(before)), Effect.scoped, Effect.runPromise);

	const after = scripted(before.requests.length);
	const second = await Effect.gen(function* () {
		const main = yield* Session.attach({ sessionId: first.sessionId });
		// Called in the first request, without searching again.
		after.turn(main.id, [pendingCall("mcp__docs__echo", { text: "again" }, "again")]);
		yield* main.run("two");
		return {
			// Loaded tools are declared in the transcript; the first request's carries only the first run's change.
			changes: changes(after.requests[0]?.context.messages ?? []),
			calls: yield* results(main),
			loaded: yield* loaded(main.id),
		};
	}).pipe(Effect.provide(runtime(after)), Effect.scoped, Effect.runPromise);

	expect(first.calls.first).toBe("hello: first");
	expect(first.loaded?.add).toContain("mcp__docs__echo");
	// The prompt and the loaded tools stay declared by the first run's system entries; nothing is declared again.
	expect(second.changes).toEqual([
		{ sections: ["tools", "rules", "model", "cwd", "mcpservers"], added: [], removed: [] },
		{ sections: [], added: ["mcp__docs__echo", "mcp__docs__big"], removed: [] },
	]);
	expect(second.calls.again).toBe("hello: again");
	const { sessionId: _sessionId, ...firstRun } = first;
	await expect(`${JSON.stringify({ first: firstRun, second }, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.thread.resumed.json",
	);
}, 60_000);

it("mcp: a server refusing the connection needs sign-in, and a new credential reconnects it once", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	const remote = raw({ unauthorized: true });

	const model = scripted();
	const result = await Effect.gen(function* () {
		const url = yield* listen(remote.handler);
		yield* Effect.promise(() => write(join(home, "mcp.json"), { mcpServers: { remote: { url: url.href } } }));
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const seen = yield* statusEvents((threadId) => (threadId === main.id ? "main" : threadId));
		const mcp = yield* Mcp.Service;
		const attempts = () => remote.seen.filter((request) => request === "POST /mcp").length;

		yield* main.run("one");
		const first = { status: yield* mcp.status(main.id), attempts: attempts() };
		// Nothing changed: the turn does not try again.
		yield* main.run("two");
		const unchanged = attempts();
		// A sign-in, in this process or another, stores a credential: the next turn reconnects once.
		yield* McpOAuth.store(home).update("remote", McpOAuth.key({ name: "remote", url: url.href }), (state) => ({
			...state,
			tokens: { access_token: "e2e-token", token_type: "Bearer" },
		}));
		yield* main.run("three");
		const afterSignIn = attempts();
		yield* main.run("four");
		return { first, unchanged, afterSignIn, settled: attempts(), events: seen.read() };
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
		Effect.runPromise,
	);

	expect(result.first.status[0]?.state).toBe("authenticate");
	expect(result.unchanged).toBe(result.first.attempts);
	expect(result.afterSignIn).toBeGreaterThan(result.unchanged);
	expect(result.settled).toBe(result.afterSignIn);
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.thread.authenticate.json",
	);
}, 60_000);

it("mcp: an instance that idles out tells the threads still using it", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	await write(join(home, "mcp.json"), { mcpServers: { idle: stdio() } });

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const seen = yield* statusEvents((threadId) => (threadId === main.id ? "main" : threadId));
		const mcp = yield* Mcp.Service;
		const stateOf = mcp.status(main.id).pipe(Effect.map((all) => all[0]?.state));
		// The turn's drain ends with it; nothing holds the instance after that.
		yield* main.run("one");
		const afterTurn = yield* stateOf;
		const idled = yield* waitFor(stateOf, (state) => state === "disconnected");
		const events = yield* waitFor(
			Effect.sync(() => seen.read()),
			(read) => read.main?.idle?.at(-1)?.state === "disconnected",
		);
		// Connect does not revive it; the thread's next turn does.
		const connect = yield* Effect.flip(mcp.connect(main.id, "idle"));
		return { afterTurn, idled, events, connect: { tag: connect._tag, message: connect.message } };
	}).pipe(
		Effect.provide(
			Harness.layer({
				home,
				hostCwd: dir.path,
				database: ":memory:",
				plugins: [defaultPromptPlugin],
				llm: model.open,
				mcpIdleTimeout: "500 millis",
			}),
		),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.afterTurn).toBe("connected");
	expect(result.idled).toBe("disconnected");
	expect(result.events.main?.idle?.at(-1)?.state).toBe("disconnected");
	expect(result.connect.message).toContain("was closed while idle");
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/mcp.thread.idle.json");
}, 60_000);

it("mcp: toolsearch turns itself on while deferred tools exist, unless settings turn it off", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	const hold = join(dir.path, "hold");
	await fs.writeFile(hold, "held");
	const settings = (entry?: { readonly enabled: boolean }) =>
		write(join(home, "settings.jsonc"), {
			plugins: entry === undefined ? [] : [{ plugin: toolSearchPlugin.id, ...entry }],
		});
	const servers = (mcpServers: Record<string, unknown>) => write(join(home, "mcp.json"), { mcpServers });
	await settings();
	await servers({});

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const mcp = yield* Mcp.Service;
		const stateOf = mcp.status(main.id).pipe(Effect.map((all) => all.find((one) => one.server === "lazy")?.state));
		const offered = (prompt: string) =>
			main.run(prompt).pipe(Effect.map(() => model.declared().includes(TOOL_SEARCH_NAME)));

		const nothingDeferred = yield* offered("one");
		// A server configured with deferred tools turns toolsearch on before it connects.
		yield* Effect.promise(() => servers({ lazy: stdio({ exposure: "deferred" }, { E2E_HOLD: hold }) }));
		const whileConnecting = yield* offered("two");
		yield* Effect.promise(() => settings({ enabled: false }));
		const disabledWhileConnecting = yield* offered("three");
		const connectingState = yield* stateOf;
		yield* Effect.promise(() => settings());
		yield* Effect.promise(() => fs.rm(hold));
		yield* waitFor(stateOf, (state) => state === "connected");
		const deferredRegistered = yield* offered("four");
		yield* Effect.promise(() => settings({ enabled: false }));
		const disabled = yield* offered("five");
		yield* Effect.promise(() => Promise.all([settings({ enabled: true }), servers({})]));
		const enabledWithNothingDeferred = yield* offered("six");
		yield* Effect.promise(() => settings());
		const entryRemoved = yield* offered("seven");
		return {
			nothingDeferred,
			whileConnecting,
			disabledWhileConnecting,
			connectingState,
			deferredRegistered,
			disabled,
			enabledWithNothingDeferred,
			entryRemoved,
		};
	}).pipe(
		Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result).toEqual({
		nothingDeferred: false,
		whileConnecting: true,
		disabledWhileConnecting: false,
		connectingState: "connecting",
		deferredRegistered: true,
		disabled: false,
		enabledWithNothingDeferred: true,
		entryRemoved: false,
	});
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.toolsearch.activation.json",
	);
}, 60_000);

it("mcp: toolsearch stays declared, with the same tools, while a deferred-only server fails and disconnects", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	// Held at first, then the gate makes it exit: connecting, then failed.
	const hold = join(dir.path, "hold");
	const gate = join(dir.path, "gate");
	await fs.writeFile(hold, "held");
	await fs.writeFile(gate, "closed");
	await write(join(home, "mcp.json"), {
		mcpServers: { flaky: stdio({ exposure: "deferred" }, { E2E_HOLD: hold, E2E_GATE: gate }) },
	});

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const mcp = yield* Mcp.Service;
		const stateOf = mcp.status(main.id).pipe(Effect.map((all) => all.find((one) => one.server === "flaky")?.state));
		const states: Array<string | undefined> = [];

		yield* main.run("one");
		states.push(yield* stateOf);
		yield* Effect.promise(() => fs.rm(hold));
		yield* waitFor(stateOf, (state) => state === "failed");
		// A search finds nothing to wait for on a failed server, and the request after it keeps the tools.
		model.turn(main.id, [pendingCall(TOOL_SEARCH_NAME, { query: "echo text greeting" }, "search")]);
		yield* main.run("two");
		states.push(yield* stateOf);
		yield* mcp.disconnect(main.id, "flaky");
		yield* main.run("three");
		states.push(yield* stateOf);
		return {
			states,
			requests: model.requests.map((request) => (request.context.tools ?? []).map((tool) => tool.name)),
			calls: yield* results(main),
		};
	}).pipe(
		Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.states).toEqual(["connecting", "failed", "disconnected"]);
	expect(result.requests).toHaveLength(4);
	for (const tools of result.requests) expect(tools).toEqual(result.requests[0]);
	expect(result.requests[0]).toContain(TOOL_SEARCH_NAME);
	expect(result.calls.search).toBe("No matching tools found.");
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.toolsearch.stable.json",
	);
}, 60_000);

it("mcp: toolsearch waits for a connecting server and finds its deferred tools, which the next request offers", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	const hold = join(dir.path, "hold");
	await fs.writeFile(hold, "held");
	await write(join(home, "mcp.json"), {
		mcpServers: { slow: stdio({ exposure: "deferred" }, { E2E_HOLD: hold }) },
	});

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const mcp = yield* Mcp.Service;
		const events = yield* Event.Service;
		const stateOf = mcp.status(main.id).pipe(Effect.map((all) => all.find((one) => one.server === "slow")?.state));
		const searching = yield* Deferred.make<void>();
		yield* events.listen((event) =>
			event.type === EventList.ToolStarted.type &&
			(event as unknown as EventList.ToolStarted).data.name === TOOL_SEARCH_NAME
				? Deferred.succeed(searching, undefined)
				: Effect.void,
		);
		// The hold is released only once the search is running, so it is waiting on the server.
		const released = yield* Deferred.await(searching).pipe(
			Effect.andThen(Effect.sleep("200 millis")),
			Effect.andThen(stateOf),
			Effect.tap(() => Effect.promise(() => fs.rm(hold))),
			Effect.forkChild,
		);

		model.turn(
			main.id,
			[pendingCall(TOOL_SEARCH_NAME, { query: "echo text greeting" }, "search")],
			[pendingCall("mcp__slow__echo", { text: "found" }, "echo")],
		);
		yield* main.run("one");
		const [first, second] = model.requests;
		return {
			stateWhenReleased: yield* Fiber.join(released),
			firstDeclared: (first?.context.tools ?? []).map((tool) => tool.name),
			secondChanges: changes(second?.context.messages ?? []),
			calls: yield* results(main),
			loaded: (yield* Document.Service.use((documents) => documents.agent(main.id))).modelTools,
		};
	}).pipe(
		Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.stateWhenReleased).toBe("connecting");
	expect(result.firstDeclared).toContain(TOOL_SEARCH_NAME);
	expect(result.firstDeclared).not.toContain("mcp__slow__echo");
	expect(result.calls.search).toContain("mcp__slow__echo");
	expect(result.secondChanges.at(-1)?.added).toContain("mcp__slow__echo");
	expect(result.calls.echo).toBe("hello: found");
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.toolsearch.connecting.json",
	);
}, 60_000);

it("mcp: toolsearch stops waiting for a server that never answers, at the startup wait or an interrupt", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	// Never released: the server stays connecting for the whole test.
	const hold = join(dir.path, "hold");
	await fs.writeFile(hold, "held");
	await write(join(home, "mcp.json"), {
		mcpServers: { stuck: stdio({ exposure: "deferred" }, { E2E_HOLD: hold }) },
	});

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		const mcp = yield* Mcp.Service;
		const events = yield* Event.Service;
		const stateOf = mcp.status(main.id).pipe(Effect.map((all) => all.find((one) => one.server === "stuck")?.state));
		const searching = yield* Deferred.make<void>();
		yield* events.listen((event) =>
			event.type === EventList.ToolStarted.type &&
			(event as unknown as EventList.ToolStarted).data.name === TOOL_SEARCH_NAME
				? Deferred.succeed(searching, undefined)
				: Effect.void,
		);
		// Interrupted while it waits: the call ends with the turn, long before the startup wait.
		model.turn(main.id, [pendingCall(TOOL_SEARCH_NAME, { query: "echo text greeting" }, "interrupted")]);
		const interrupter = yield* Deferred.await(searching).pipe(
			Effect.andThen(Effect.sleep("200 millis")),
			Effect.andThen(main.interrupt()),
			Effect.forkChild,
		);
		const interruptedAfter = yield* elapsed(main.run("one").pipe(Effect.exit));
		const interrupted = yield* Fiber.join(interrupter);

		// Left alone, the wait gives up after the startup wait and searches what there is.
		model.clear(main.id);
		model.turn(main.id, [pendingCall(TOOL_SEARCH_NAME, { query: "echo text greeting" }, "bounded")]);
		const boundedAfter = yield* elapsed(main.run("two"));
		return {
			interrupted,
			interruptedQuickly: interruptedAfter < 5_000,
			boundedWaited: boundedAfter >= 9_000 && boundedAfter < 20_000,
			calls: yield* results(main),
			stillConnecting: yield* stateOf,
		};
	}).pipe(
		Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.interrupted).toBe(true);
	expect(result.interruptedQuickly).toBe(true);
	expect(result.boundedWaited).toBe(true);
	expect(result.calls.bounded).toBe("No matching tools found.");
	expect(result.stillConnecting).toBe("connecting");
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.toolsearch.bounded.json",
	);
}, 60_000);

it("mcp: toolsearch matches a server's description and instructions, not only its tools", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	// The same tools on every server, and the plain one first: only namespace text tells them apart.
	await write(join(home, "mcp.json"), {
		mcpServers: {
			plain: stdio({ exposure: "deferred" }),
			billing: stdio({ exposure: "deferred" }, { E2E_INSTRUCTIONS: "Handles invoices." }),
			forecast: stdio({ exposure: "deferred", description: "Weather for any city." }),
		},
	});

	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		model.turn(main.id, [
			pendingCall(TOOL_SEARCH_NAME, { query: "weather echo", limit: 1 }, "described"),
			pendingCall(TOOL_SEARCH_NAME, { query: "invoices echo", limit: 1 }, "instructed"),
		]);
		yield* main.run("one");
		return {
			calls: yield* results(main),
			loaded: (yield* Document.Service.use((documents) => documents.agent(main.id))).modelTools,
		};
	}).pipe(
		Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
		Effect.scoped,
		Effect.runPromise,
	);

	expect(result.calls.described).toContain("mcp__forecast__echo");
	expect(result.calls.instructed).toContain("mcp__billing__echo");
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
		"./__artifacts__/mcp.toolsearch.namespace.json",
	);
}, 60_000);

it("mcp: unreachable deferred and codemode tools warn once per thread, and stay quiet while toolsearch is active", async () => {
	const formatMessage = (message: unknown) =>
		Array.isArray(message) ? message.map(String).join(" ") : String(message);
	const runCase = async (options: {
		readonly mcpServers: Record<string, unknown>;
		readonly plugins?: ReadonlyArray<Record<string, unknown>>;
	}) => {
		await using dir = await tmpdir();
		const home = join(dir.path, "home");
		const work = join(dir.path, "work");
		await fs.mkdir(work, { recursive: true });
		await write(join(home, "mcp.json"), { mcpServers: options.mcpServers });
		if (options.plugins !== undefined) await write(join(home, "settings.jsonc"), { plugins: options.plugins });
		const warnings: string[] = [];
		const collector = Logger.make(({ logLevel, message }) => {
			if (logLevel === "Warn") warnings.push(formatMessage(message));
		});
		const model = scripted();
		const declared = await Effect.gen(function* () {
			const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
			const main = session.main;
			yield* main.run("one");
			yield* main.run("two");
			return {
				toolsearch: model.declared().includes(TOOL_SEARCH_NAME),
				mcpservers: model.requests.some((request) =>
					request.context.messages.some(
						(message) => message.role === "system" && message.sections?.mcpservers !== undefined,
					),
				),
			};
		}).pipe(
			Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
			Effect.scoped,
			Effect.provide(Logger.layer([collector])),
			Effect.runPromise,
		);
		return {
			...declared,
			warnings: warnings.filter((line) => line.includes("only reachable from")),
		};
	};

	const deferredWithoutToolsearch = await runCase({
		mcpServers: { lazy: stdio({ exposure: "deferred" }) },
		plugins: [{ plugin: toolSearchPlugin.id, enabled: false }],
	});
	const deferredWithToolsearch = await runCase({
		mcpServers: { lazy: stdio({ exposure: "deferred" }) },
	});
	const deferredAndCodemode = await runCase({
		mcpServers: {
			lazy: stdio({ exposure: "deferred" }),
			scripted: stdio({ exposure: "codemode" }),
		},
		plugins: [{ plugin: toolSearchPlugin.id, enabled: false }],
	});
	const codemodeOnly = await runCase({
		mcpServers: { scripted: stdio({ exposure: "codemode" }) },
	});

	expect(deferredWithoutToolsearch).toEqual({
		toolsearch: false,
		mcpservers: false,
		warnings: [
			"MCP deferred tools are only reachable from the toolsearch tool, which is not active; they cannot be called.",
		],
	});
	expect(deferredWithToolsearch).toEqual({
		toolsearch: true,
		mcpservers: true,
		warnings: [],
	});
	expect(deferredAndCodemode).toEqual({
		toolsearch: false,
		mcpservers: false,
		warnings: [
			"MCP deferred and codemode tools are only reachable from the toolsearch and codemode tools, which are not active; they cannot be called.",
		],
	});
	expect(codemodeOnly).toEqual({
		toolsearch: false,
		mcpservers: false,
		warnings: [
			"MCP codemode tools are only reachable from the codemode tool, which is not active; they cannot be called.",
		],
	});

	await expect(
		`${JSON.stringify(
			{
				deferredWithoutToolsearch,
				deferredWithToolsearch,
				deferredAndCodemode,
				codemodeOnly,
			},
			null,
			"\t",
		)}\n`,
	).toMatchFileSnapshot("./__artifacts__/mcp.unreachable.json");
}, 60_000);

it("mcp: undeclarable tool input schemas are filtered from declaration and search with a once-per-thread warning", async () => {
	await using dir = await tmpdir();
	const home = join(dir.path, "home");
	const work = join(dir.path, "work");
	await fs.mkdir(work, { recursive: true });
	await write(join(home, "mcp.json"), {
		mcpServers: {
			direct: stdio({ toolExposure: { secret: "hidden" } }, { MCP_MALFORMED: "undeclarable" }, "malformed.mjs"),
			lazy: stdio(
				{ exposure: "deferred", toolExposure: { secret: "hidden" } },
				{ MCP_MALFORMED: "undeclarable" },
				"malformed.mjs",
			),
		},
	});

	const warnings: string[] = [];
	const collector = Logger.make(({ logLevel, message }) => {
		if (logLevel === "Warn") warnings.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
	});
	const model = scripted();
	const result = await Effect.gen(function* () {
		const session = yield* Session.create({ directory: work, model: { provider: "openai", id: "gpt-5.6-luna" } });
		const main = session.main;
		model.turn(
			main.id,
			[
				pendingCall("mcp__direct__echo", { "a.b-c_1": "ok" }, "echo"),
				pendingCall(TOOL_SEARCH_NAME, { query: "vector query defs longprop echo", limit: 10 }, "search"),
			],
			[pendingCall("mcp__lazy__echo", { "a.b-c_1": "deferred-ok" }, "lazy-echo")],
		);
		yield* main.run("one");
		const firstDeclared = (model.requests[0]?.context.tools ?? [])
			.map((tool) => tool.name)
			.filter((name) => name.startsWith("mcp__"));
		// Second prompt on the same thread must not repeat the undeclarable warnings.
		yield* main.run("two");
		const secondDeclared = model.declared().filter((name) => name.startsWith("mcp__"));
		return {
			firstDeclared,
			secondDeclared,
			loaded: (yield* Document.Service.use((documents) => documents.agent(main.id))).modelTools,
			calls: yield* results(main),
			warnings: warnings.filter((line) => line.includes("property names providers reject")).sort(),
		};
	}).pipe(
		Effect.provide(Harness.layer({ home, hostCwd: dir.path, database: ":memory:", llm: model.open })),
		Effect.scoped,
		Effect.provide(Logger.layer([collector])),
		Effect.runPromise,
	);

	expect(result.firstDeclared).toEqual(["mcp__direct__echo"]);
	expect(result.secondDeclared).toEqual(["mcp__direct__echo"]);
	expect(result.loaded?.add).toEqual(["mcp__lazy__echo"]);
	expect(result.calls.echo).toBe("echo");
	expect(result.calls["lazy-echo"]).toBe("echo");
	expect(result.warnings).toEqual([
		'MCP server "direct": skipped "vector", "query", "defs", "longprop" (input schema has property names providers reject).',
		'MCP server "lazy": skipped "vector", "query", "defs", "longprop" (input schema has property names providers reject).',
	]);
	await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/mcp.undeclarable.json");
}, 60_000);
