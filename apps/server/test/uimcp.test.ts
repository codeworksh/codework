/* @effect-diagnostics nodeBuiltinImport:off -- the E2E suite runs real CodeWork and app servers in temp dirs. */
import { Effect } from "effect";
import { afterEach, expect, it } from "vite-plus/test";
import { LOCAL_SERVER } from "@codeworksh/contract";
import { SessionID } from "@codeworksh/schema/ids";
import {
	app,
	cleanup,
	codework,
	freePort,
	normalizer,
	query,
	snapshot,
	stop,
	synced,
	tempDir,
} from "./fixtures/apps.ts";

afterEach(cleanup);

interface McpReply {
	readonly result?: {
		readonly tools?: ReadonlyArray<{ readonly name: string; readonly description: string }>;
		readonly contents?: ReadonlyArray<{ readonly text: string }>;
		readonly content?: ReadonlyArray<{ readonly text: string }>;
		readonly isError?: boolean;
	};
	readonly error?: { readonly code: number; readonly message: string };
}

const mcpCall = async (
	url: string,
	token: string,
	method: string,
	params: Record<string, unknown>,
	extraHeaders: Record<string, string> = {},
) => {
	const res = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
			...extraHeaders,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as McpReply;
};

const readSelf = async (url: string, token: string, sessionId?: string, threadId?: string) => {
	const headers: Record<string, string> = {};
	if (sessionId !== undefined) headers["x-codework-session-id"] = sessionId;
	if (threadId !== undefined) headers["x-codework-thread-id"] = threadId;
	const reply = await mcpCall(url, token, "resources/read", { uri: "ui://self" }, headers);
	expect(reply.error).toBeUndefined();
	return JSON.parse(reply.result!.contents![0]!.text) as {
		readonly sessionId: string | null;
		readonly threadId: string | null;
		readonly handoff: {
			readonly sessionId: string;
			readonly threadId: string | null;
			readonly title: string;
			readonly hop: number;
		} | null;
	};
};

const runCommand = async (
	url: string,
	token: string,
	id: string,
	args: Record<string, unknown>,
	caller?: { readonly sessionId: string; readonly threadId?: string },
) => {
	const headers: Record<string, string> = {};
	if (caller?.sessionId !== undefined) headers["x-codework-session-id"] = caller.sessionId;
	if (caller?.threadId !== undefined) headers["x-codework-thread-id"] = caller.threadId;
	const reply = await mcpCall(url, token, "tools/call", { name: "command", arguments: { id, args } }, headers);
	expect(reply.error).toBeUndefined();
	return JSON.parse(reply.result!.content![0]!.text) as Record<string, unknown>;
};

it("app-layer UI MCP handoff, wait, read, restart durability, human hop reset, cap, and kv pruning", async () => {
	const cwHome = tempDir("uimcp-cw");
	const appHome = tempDir("uimcp-app");
	const server = await codework(cwHome, await freePort());

	// Start app server pointed at the local CodeWork fixture home so LOCAL_SERVER talks directly to it.
	let desk = await app(appHome, { CODEWORK_HOME_DIR: cwHome });
	const enableHttp = async () => {
		await desk.run((rpc) => rpc["uiMcp.setEnabled"]({ enabled: true }));
		const status = await desk.run((rpc) => rpc["uiMcp.setHttpEnabled"]({ enabled: true }));
		expect(status.running).toBe(true);
		expect(status.url).not.toBeNull();
		expect(status.token).not.toBeNull();
		return { url: status.url!, token: status.token! };
	};
	let { url, token } = await enableHttp();

	// 1. Verify tools/list and ui://commands expose ALL host commands.
	const toolsReply = await mcpCall(url, token, "tools/list", {});
	const commandTool = toolsReply.result!.tools!.find((t) => t.name === "command")!;
	const commandsReply = await mcpCall(url, token, "resources/read", { uri: "ui://commands" });
	const hostCommands = (JSON.parse(commandsReply.result!.contents![0]!.text) as Array<{ id: string }>).map(
		(c) => c.id,
	);
	for (const expected of [
		"models.list",
		"session.configure",
		"session.create",
		"session.prompt",
		"session.read",
		"session.wait",
		"session.draft",
		"session.stop",
		"thread.fork",
	]) {
		expect(hostCommands).toContain(expected);
		expect(commandTool.description).toContain(expected);
	}

	// 2. Human starts Session A on host; ui://self has handoff: null.
	const createdA = await server.run((rpc) =>
		Effect.gen(function* () {
			const created = yield* rpc["session.create"]({ directory: cwHome, title: "Session A" });
			yield* rpc["thread.prompt"]({ sessionId: created.session.id, text: "start A" });
			yield* rpc["thread.wait"]({ sessionId: created.session.id });
			return created;
		}),
	);
	const sesA = createdA.session.id;
	const thrA = createdA.id;
	await synced(appHome, LOCAL_SERVER, server);

	const selfA0 = await readSelf(url, token, sesA, thrA);
	expect(selfA0.handoff).toBeNull();

	// 3. Session A creates Session B with wait: true and gets B's reply in one call.
	const createB = await runCommand(
		url,
		token,
		"session.create",
		{ directory: cwHome, title: "Session B", prompt: "check git commits", wait: true, timeout: 15 },
		{ sessionId: sesA, threadId: thrA },
	);
	expect(createB).toMatchObject({
		ok: true,
		runState: "idle",
		outcome: "succeeded",
		reply: "reply to check git commits",
	});
	const sesB = createB.sessionId as string;
	const thrB = createB.threadId as string;
	await synced(appHome, LOCAL_SERVER, server);

	// 4. Session B inspects ui://self and sees Session A's handoff identity.
	const selfB1 = await readSelf(url, token, sesB, thrB);
	expect(selfB1.handoff).toEqual({
		sessionId: sesA,
		threadId: thrA,
		title: "Session A",
		hop: 1,
	});

	// 5. Session B uses its handoff info to prompt Session A back (wait: true).
	const promptBack = await runCommand(
		url,
		token,
		"session.prompt",
		{
			sessionId: selfB1.handoff!.sessionId,
			threadId: selfB1.handoff!.threadId,
			text: "last 3 commits ready",
			wait: true,
			timeout: 15,
		},
		{ sessionId: sesB, threadId: thrB },
	);
	expect(promptBack).toMatchObject({
		ok: true,
		sessionId: sesA,
		threadId: thrA,
		runState: "idle",
		outcome: "succeeded",
		reply: "reply to last 3 commits ready",
		provenance: { fromSessionId: sesB, fromThreadId: thrB, fromTitle: "Session B", hop: 2 },
	});
	await synced(appHome, LOCAL_SERVER, server);

	// 6. Session A reads and waits on Session B.
	const readB = await runCommand(url, token, "session.read", { sessionId: sesB, limit: 4 }, { sessionId: sesA });
	expect(readB).toMatchObject({
		ok: true,
		sessionId: sesB,
		threadId: thrB,
		runState: "idle",
		outcome: "succeeded",
		lastReply: "reply to check git commits",
	});
	const waitB = await runCommand(url, token, "session.wait", { sessionId: sesB, timeout: 10 }, { sessionId: sesA });
	expect(waitB).toMatchObject({
		ok: true,
		sessionId: sesB,
		threadId: thrB,
		runState: "idle",
		outcome: "succeeded",
		reply: "reply to check git commits",
	});

	// 7. Restart app server — Session B's handoff survives in app.db (no in-memory handoffHops).
	await stop(desk.proc);
	desk = await app(appHome, { CODEWORK_HOME_DIR: cwHome });
	({ url, token } = await enableHttp());
	const selfBAfterRestart = await readSelf(url, token, sesB, thrB);
	expect(selfBAfterRestart.handoff).toEqual({
		sessionId: sesA,
		threadId: thrA,
		title: "Session A",
		hop: 1,
	});

	// 8. Human sends a direct prompt to Session B -> handoff clears and hop resets to 0
	//    (even when Session B was never opened in a Desktop tab / mirrored into app.db's entry table).
	await server.run((rpc) =>
		Effect.gen(function* () {
			yield* rpc["thread.prompt"]({ sessionId: SessionID.make(sesB), text: "human takes over" });
			yield* rpc["thread.wait"]({ sessionId: SessionID.make(sesB) });
		}),
	);
	const selfBAfterHuman = await readSelf(url, token, sesB, thrB);
	expect(selfBAfterHuman.handoff).toBeNull();

	// 9. Hop cap (5): chaining 5 hops succeeds, 6th fails BEFORE creating an orphaned session.
	let prev = { sessionId: sesB, threadId: thrB };
	for (let hop = 1; hop <= 5; hop++) {
		const next = await runCommand(url, token, "session.create", { directory: cwHome, title: `Chain ${hop}` }, prev);
		expect(next.ok).toBe(true);
		const selfNext = await readSelf(url, token, next.sessionId as string, next.threadId as string);
		expect(selfNext.handoff?.hop).toBe(hop);
		prev = { sessionId: next.sessionId as string, threadId: next.threadId as string };
	}
	const countBeforeCap = (await server.run((rpc) => rpc["thread.list"]({}))).length;
	const capped = await runCommand(url, token, "session.create", { directory: cwHome, title: "Too Deep" }, prev);
	expect(capped).toMatchObject({ ok: false, why: "failed" });
	expect(String(capped.detail)).toContain("hop cap (5) exceeded");
	const countAfterCap = (await server.run((rpc) => rpc["thread.list"]({}))).length;
	expect(countAfterCap).toBe(countBeforeCap);

	// 10. session.wait timeout on a held run, then session.stop.
	const held = await runCommand(url, token, "session.create", { directory: cwHome, prompt: "hold" });
	const heldId = held.sessionId as string;
	const timedOut = await runCommand(url, token, "session.wait", { sessionId: heldId, timeout: 1 });
	expect(timedOut).toMatchObject({ ok: false, why: "timeout", sessionId: heldId, runState: "running" });
	const stopped = await runCommand(url, token, "session.stop", { sessionId: heldId });
	expect(stopped.ok).toBe(true);
	await server.run((rpc) => rpc["thread.wait"]({ sessionId: SessionID.make(heldId) }));

	// 11. Deleting Session B prunes its handoff/* kv rows in app.db.
	const kvBeforeDelete = query(appHome, "SELECT key FROM kv WHERE package = 'codework' AND key LIKE 'handoff/%'").map(
		(r) => String(r.key),
	);
	expect(kvBeforeDelete).toContain(`handoff/session/${sesB}`);
	await server.run((rpc) => rpc["session.delete"]({ sessionId: SessionID.make(sesB) }));
	await synced(appHome, LOCAL_SERVER, server);
	const kvAfterDelete = query(appHome, "SELECT key FROM kv WHERE package = 'codework' AND key LIKE 'handoff/%'").map(
		(r) => String(r.key),
	);
	expect(kvAfterDelete).not.toContain(`handoff/session/${sesB}`);

	const normalize = normalizer([cwHome, appHome]);
	await snapshot(
		"uimcp.handoff",
		normalize({
			hostCommands,
			selfA0,
			createB: {
				ok: createB.ok,
				runState: createB.runState,
				outcome: createB.outcome,
				reply: createB.reply,
			},
			selfB1,
			promptBack: {
				ok: promptBack.ok,
				runState: promptBack.runState,
				outcome: promptBack.outcome,
				reply: promptBack.reply,
				hop: (promptBack.provenance as { hop: number }).hop,
			},
			readB: {
				ok: readB.ok,
				runState: readB.runState,
				outcome: readB.outcome,
				lastReply: readB.lastReply,
				messageCount: (readB.messages as unknown[]).length,
			},
			waitB: {
				ok: waitB.ok,
				runState: waitB.runState,
				outcome: waitB.outcome,
				reply: waitB.reply,
			},
			selfBAfterRestart,
			selfBAfterHuman,
			capped: { ok: capped.ok, why: capped.why, detail: capped.detail },
			orphanedSessionCreated: countAfterCap !== countBeforeCap,
			timedOut: { ok: timedOut.ok, why: timedOut.why, runState: timedOut.runState },
			prunedSessionHandoff: !kvAfterDelete.includes(`handoff/session/${sesB}`),
		}),
	);
}, 45_000);
