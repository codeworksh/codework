/* @effect-diagnostics nodeBuiltinImport:off -- the E2E suite runs real CodeWork and app servers in temp dirs. */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, it } from "vite-plus/test";
import { LOCAL_SERVER } from "@codeworksh/contract";
import { AbsolutePath } from "@codeworksh/schema/common";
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
		readonly paneId: string | null;
		readonly tabId: string | null;
		readonly machineId: string | null;
		readonly readOnly: boolean;
		readonly project: { readonly id: string; readonly name: string } | null;
		readonly spaceId: string | null;
		readonly spaceKind: string | null;
		readonly spaceStatus: string | null;
		readonly directory: string | null;
		readonly hostDir: string | null;
		readonly model: { readonly provider: string; readonly id: string } | null;
		readonly thinkingLevel: string | null;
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
		"session.relink",
		"session.prompt",
		"session.read",
		"session.wait",
		"session.draft",
		"session.stop",
		"thread.fork",
		"git.branches",
		"git.checkout",
		"worktree.list",
		"worktree.create",
		"worktree.remove",
		"worktree.refresh",
		"terminal.list",
		"terminal.create",
		"terminal.write",
		"terminal.read",
		"terminal.restart",
		"terminal.close",
	]) {
		expect(hostCommands).toContain(expected);
		expect(commandTool.description).toContain(expected);
	}

	// 2. Human starts Session A on host; ui://self has handoff: null.
	const createdA = await server.run((rpc) =>
		Effect.gen(function* () {
			const created = yield* rpc["session.create"]({
				directory: cwHome,
				project: { name: "Alpha" },
				title: "Session A",
			});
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

it("UI MCP session.create inherits caller context and refuses silent Memory fallback", async () => {
	const cwHome = tempDir("uimcp-create-cw");
	const appHome = tempDir("uimcp-create-app");
	const mainDir = join(cwHome, "main");
	const subDir = join(mainDir, "sub");
	const otherDir = join(cwHome, "other");
	const noHostDir = join(cwHome, "nohost");
	mkdirSync(subDir, { recursive: true });
	mkdirSync(otherDir, { recursive: true });
	mkdirSync(noHostDir, { recursive: true });

	const server = await codework(cwHome, await freePort());
	const desk = await app(appHome, { CODEWORK_HOME_DIR: cwHome });
	await desk.run((rpc) => rpc["uiMcp.setEnabled"]({ enabled: true }));
	const status = await desk.run((rpc) => rpc["uiMcp.setHttpEnabled"]({ enabled: true }));
	const url = status.url!;
	const token = status.token!;

	// 1. Schema documents memory opt-in and desktop://self includes placement/runtime fields.
	const commandsReply = await mcpCall(url, token, "resources/read", { uri: "desktop://commands" });
	const commands = JSON.parse(commandsReply.result!.contents![0]!.text) as Array<{
		readonly id: string;
		readonly args: Record<string, string>;
	}>;
	const createSpec = commands.find((c) => c.id === "session.create")!;
	expect(createSpec.args.memory).toContain("explicitly");
	expect(createSpec.args.model).toContain("caller");

	// 2. Unbound caller omitting placement is refused and creates no session.
	const unboundMissing = await runCommand(url, token, "session.create", { title: "Unbound" });
	expect(unboundMissing).toMatchObject({ ok: false, why: "failed" });
	const unboundConflict = await runCommand(url, token, "session.create", {
		memory: true,
		directory: mainDir,
	});
	expect(unboundConflict).toMatchObject({ ok: false, why: "failed" });
	const unboundMissingProject = await runCommand(url, token, "session.create", {
		projectId: "proj-does-not-exist",
	});
	expect(unboundMissingProject).toMatchObject({ ok: false, why: "unsupported" });
	const badThinking = await runCommand(url, token, "session.create", {
		directory: mainDir,
		thinkingLevel: "galaxy",
	});
	expect(badThinking).toMatchObject({ ok: false, why: "failed" });

	// 3. Seed Main session (with subdir + hostDir + model + thinkingLevel), Other project, and host-less local session.
	const parentModel = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" };
	const overrideModel = { provider: "anthropic", id: "claude-sonnet-4" };
	const main = await server.run((rpc) =>
		rpc["session.create"]({
			directory: subDir,
			hostDir: AbsolutePath.make(mainDir),
			project: { name: "Main" },
			title: "Main Session",
			runtime: { model: parentModel, thinkingLevel: "high" },
		}),
	);
	const other = await server.run((rpc) =>
		rpc["session.create"]({
			directory: otherDir,
			hostDir: AbsolutePath.make(otherDir),
			project: { name: "Other" },
			title: "Other Session",
		}),
	);
	const noHost = await server.run((rpc) =>
		rpc["session.create"]({
			directory: noHostDir,
			project: { name: "NoHost" },
			title: "NoHost Session",
		}),
	);
	await synced(appHome, LOCAL_SERVER, server);

	const mainCaller = { sessionId: main.session.id, threadId: main.id };
	const selfMain = await readSelf(url, token, main.session.id, main.id);
	expect(selfMain.project?.name).toBe("Main");
	expect(selfMain.directory).toBe(subDir);
	expect(selfMain.hostDir).toBe(mainDir);
	expect(selfMain.model).toEqual(parentModel);
	expect(selfMain.thinkingLevel).toBe("high");

	// 4. Inherit directory, hostDir, project, model, and thinkingLevel when omitted.
	const inherited = await runCommand(url, token, "session.create", { title: "Inherited" }, mainCaller);
	expect(inherited).toMatchObject({
		ok: true,
		machineId: LOCAL_SERVER,
		project: { name: "Main" },
		directory: subDir,
		hostDir: mainDir,
		sandbox: "local",
		model: parentModel,
		thinkingLevel: "high",
	});

	// 5. Explicit directory + model + thinkingLevel overrides without mixing caller's project.
	const overridden = await runCommand(
		url,
		token,
		"session.create",
		{ title: "Overridden", directory: otherDir, model: overrideModel, thinkingLevel: "low" },
		mainCaller,
	);
	expect(overridden).toMatchObject({
		ok: true,
		project: { name: "Other" },
		directory: otherDir,
		hostDir: otherDir,
		sandbox: "local",
		model: overrideModel,
		thinkingLevel: "low",
	});

	// 6. Explicit projectId resolves to that project's primary local space and still inherits model/thinkingLevel.
	const otherProjectId = other.session.project!.id;
	const byProject = await runCommand(
		url,
		token,
		"session.create",
		{ title: "ByProject", projectId: otherProjectId },
		mainCaller,
	);
	expect(byProject).toMatchObject({
		ok: true,
		project: { id: otherProjectId, name: "Other" },
		directory: otherDir,
		hostDir: otherDir,
		sandbox: "local",
		model: parentModel,
		thinkingLevel: "high",
	});

	// 7. Cross-machine target without directory/projectId cannot inherit caller's local path.
	const crossMachine = await runCommand(
		url,
		token,
		"session.create",
		{ title: "CrossMachine", machineId: "remote-box" },
		mainCaller,
	);
	expect(crossMachine).toMatchObject({ ok: false, why: "failed" });

	// 8. Local host session without hostDir inherits directory without fabricating hostDir.
	const fromNoHost = await runCommand(
		url,
		token,
		"session.create",
		{ title: "FromNoHost" },
		{ sessionId: noHost.session.id, threadId: noHost.id },
	);
	expect(fromNoHost).toMatchObject({
		ok: true,
		project: { name: "NoHost" },
		directory: noHostDir,
		hostDir: null,
		sandbox: "local",
	});

	// 9. Explicit memory: true succeeds and inherits model/thinkingLevel; spawning from it without placement is refused.
	const mem = await runCommand(url, token, "session.create", { title: "Scratch", memory: true }, mainCaller);
	expect(mem).toMatchObject({
		ok: true,
		project: { name: "Memory" },
		sandbox: "memory",
		model: parentModel,
		thinkingLevel: "high",
	});
	const memProjectId = (mem.project as { readonly id: string }).id;
	await synced(appHome, LOCAL_SERVER, server);

	const fromMem = await runCommand(
		url,
		token,
		"session.create",
		{ title: "FromMem" },
		{ sessionId: mem.sessionId as string, threadId: mem.threadId as string },
	);
	expect(fromMem).toMatchObject({ ok: false, why: "failed" });

	// 10. projectId with no local host space (e.g. Memory project) is refused instead of falling back.
	const memByProject = await runCommand(
		url,
		token,
		"session.create",
		{ title: "MemByProject", projectId: memProjectId },
		mainCaller,
	);
	expect(memByProject).toMatchObject({ ok: false, why: "unsupported" });

	const memoryProjects = query(appHome, "SELECT id, name FROM project WHERE name = 'Memory'");
	expect(memoryProjects).toHaveLength(1);

	const normalize = normalizer([cwHome, appHome]);
	const pickCreate = (r: Record<string, unknown>) => ({
		ok: r.ok,
		why: r.why,
		detail: r.detail,
		machineId: r.machineId,
		project: r.project,
		directory: r.directory,
		hostDir: r.hostDir,
		sandbox: r.sandbox,
		model: r.model,
		thinkingLevel: r.thinkingLevel,
	});
	await snapshot(
		"uimcp.create",
		normalize({
			selfMain,
			unboundMissing: pickCreate(unboundMissing),
			unboundConflict: pickCreate(unboundConflict),
			unboundMissingProject: pickCreate(unboundMissingProject),
			badThinking: pickCreate(badThinking),
			inherited: pickCreate(inherited),
			overridden: pickCreate(overridden),
			byProject: pickCreate(byProject),
			crossMachine: pickCreate(crossMachine),
			fromNoHost: pickCreate(fromNoHost),
			mem: pickCreate(mem),
			fromMem: pickCreate(fromMem),
			memByProject: {
				ok: memByProject.ok,
				why: memByProject.why,
				hasNoLocalDetail: String(memByProject.detail).includes("no local host directory"),
			},
			memoryProjectCount: memoryProjects.length,
		}),
	);
}, 45_000);

it("UI MCP exposes git & worktree APIs for creating, forking, relinking, and managing worktrees", async () => {
	const cwHome = tempDir("uimcp-wt-cw");
	const appHome = tempDir("uimcp-wt-app");
	const repoDir = join(cwHome, "repo");
	mkdirSync(repoDir, { recursive: true });

	const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
		execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
	git(["init", "-b", "main"]);
	git(["config", "user.email", "test@codework.sh"]);
	git(["config", "user.name", "CodeWork Test"]);
	writeFileSync(join(repoDir, "README.md"), "main\n");
	git(["add", "README.md"]);
	git(["commit", "-m", "main commit"]);
	const mainSha = git(["rev-parse", "HEAD"]);

	git(["checkout", "-b", "canary"]);
	writeFileSync(join(repoDir, "canary.txt"), "from canary\n");
	git(["add", "canary.txt"]);
	git(["commit", "-m", "canary commit"]);
	const canarySha = git(["rev-parse", "HEAD"]);
	git(["checkout", "main"]);
	expect(canarySha).not.toBe(mainSha);

	const server = await codework(cwHome, await freePort());
	const desk = await app(appHome, { CODEWORK_HOME_DIR: cwHome });
	await desk.run((rpc) => rpc["uiMcp.setEnabled"]({ enabled: true }));
	const status = await desk.run((rpc) => rpc["uiMcp.setHttpEnabled"]({ enabled: true }));
	const url = status.url!;
	const token = status.token!;

	// 1. Refuse combining memory: true with worktree.
	const memWorktree = await runCommand(url, token, "session.create", {
		memory: true,
		worktree: { baseRef: "canary" },
	});
	expect(memWorktree).toMatchObject({ ok: false, why: "failed" });

	// 2. Seed a primary session on repoDir to act as the caller agent.
	const primary = await server.run((rpc) =>
		Effect.gen(function* () {
			const created = yield* rpc["session.create"]({
				directory: repoDir,
				hostDir: AbsolutePath.make(repoDir),
				project: { name: "Repo" },
				title: "Main Repo Session",
			});
			yield* rpc["thread.prompt"]({ sessionId: created.session.id, text: "seed" });
			yield* rpc["thread.wait"]({ sessionId: created.session.id });
			return created;
		}),
	);
	await synced(appHome, LOCAL_SERVER, server);
	const caller = { sessionId: primary.session.id, threadId: primary.id };

	// 3. git.branches inherits caller's repo and lists both main & canary.
	const branches = await runCommand(url, token, "git.branches", {}, caller);
	expect(branches).toMatchObject({ ok: true, isRepo: true, current: "main" });
	const branchNames = (branches.branches as ReadonlyArray<{ readonly name: string }>).map((b) => b.name);
	expect(branchNames).toEqual(expect.arrayContaining(["main", "canary"]));

	// 4. session.create with worktree forked from canary (object form).
	const createdWt = await runCommand(
		url,
		token,
		"session.create",
		{
			title: "Canary Feature",
			worktree: { baseRef: "canary", branch: "canary-feature" },
			prompt: "confirm worktree",
			wait: true,
			timeout: 15,
		},
		caller,
	);
	expect(createdWt).toMatchObject({
		ok: true,
		spaceKind: "linked",
		spaceStatus: "active",
		hostDir: repoDir,
		runState: "idle",
		outcome: "succeeded",
	});
	const wtDir = createdWt.directory as string;
	expect(wtDir).not.toBe(repoDir);
	expect(git(["rev-parse", "--abbrev-ref", "HEAD"], wtDir)).toBe("codework/canary-feature");
	expect(git(["rev-parse", "HEAD"], wtDir)).toBe(canarySha);

	// 5. desktop://self inside the worktree session reports spaceKind: "linked" and hostDir: repoDir.
	const wtSessionId = createdWt.sessionId as string;
	const wtThreadId = createdWt.threadId as string;
	const selfWt = await readSelf(url, token, wtSessionId, wtThreadId);
	expect(selfWt).toMatchObject({
		sessionId: wtSessionId,
		threadId: wtThreadId,
		spaceKind: "linked",
		spaceStatus: "active",
		directory: wtDir,
		hostDir: repoDir,
	});

	// 6. Shorthand `{ worktree: true, baseRef: "canary" }` called FROM inside wtSession anchors cleanly to hostDir.
	const createdShorthand = await runCommand(
		url,
		token,
		"session.create",
		{
			title: "Shorthand Canary",
			worktree: true,
			baseRef: "canary",
			branch: "shorthand-canary",
		},
		{ sessionId: wtSessionId, threadId: wtThreadId },
	);
	expect(createdShorthand).toMatchObject({
		ok: true,
		spaceKind: "linked",
		hostDir: repoDir,
	});
	const shortDir = createdShorthand.directory as string;
	expect(git(["rev-parse", "--abbrev-ref", "HEAD"], shortDir)).toBe("codework/shorthand-canary");
	expect(git(["rev-parse", "HEAD"], shortDir)).toBe(canarySha);

	// 7. thread.fork into a fresh worktree off canary updates thread placement and desktop://self.
	const forked = await runCommand(
		url,
		token,
		"thread.fork",
		{
			sessionId: primary.session.id,
			worktree: { baseRef: "canary", branch: "forked-canary" },
		},
		caller,
	);
	expect(forked.ok).toBe(true);
	const forkedDir = forked.directory as string;
	expect(forkedDir).not.toBe(repoDir);
	expect(git(["rev-parse", "--abbrev-ref", "HEAD"], forkedDir)).toBe("codework/forked-canary");
	expect(git(["rev-parse", "HEAD"], forkedDir)).toBe(canarySha);
	const selfForked = await readSelf(url, token, primary.session.id, forked.threadId as string);
	expect(selfForked).toMatchObject({
		spaceKind: "linked",
		directory: forkedDir,
		hostDir: repoDir,
	});

	// 8. worktree.create, worktree.list, worktree.refresh, and worktree.remove (dirty guard + force).
	const standalone = await runCommand(
		url,
		token,
		"worktree.create",
		{ baseRef: "canary", branch: "standalone-wt" },
		caller,
	);
	expect(standalone).toMatchObject({ ok: true, branch: "codework/standalone-wt" });
	const standaloneDir = standalone.directory as string;
	const standaloneSpaceId = standalone.spaceId as string;

	const listed = await runCommand(url, token, "worktree.list", {}, caller);
	expect(listed.ok).toBe(true);
	const listedBranches = (listed.worktrees as ReadonlyArray<{ readonly branch?: string }>).map((w) => w.branch);
	expect(listedBranches).toEqual(
		expect.arrayContaining([
			"main",
			"codework/canary-feature",
			"codework/shorthand-canary",
			"codework/forked-canary",
			"codework/standalone-wt",
		]),
	);

	// Dirty worktree refuses non-forced remove with forceRequired: true, then removes on force: true.
	writeFileSync(join(standaloneDir, "untracked.txt"), "dirty\n");
	const refusedRemove = await runCommand(url, token, "worktree.remove", { spaceId: standaloneSpaceId }, caller);
	expect(refusedRemove).toMatchObject({ ok: false, why: "failed", forceRequired: true });
	const forcedRemove = await runCommand(
		url,
		token,
		"worktree.remove",
		{ spaceId: standaloneSpaceId, force: true, deleteBranch: true },
		caller,
	);
	expect(forcedRemove).toMatchObject({ ok: true, removed: true });

	const refreshed = await runCommand(url, token, "worktree.refresh", {}, caller);
	expect(refreshed.ok).toBe(true);

	// 9. session.relink: back to main checkout, then to a new worktree off canary.
	const relinkMain = await runCommand(
		url,
		token,
		"session.relink",
		{ sessionId: wtSessionId, useMainCheckout: true },
		caller,
	);
	expect(relinkMain).toMatchObject({ ok: true, sessionId: wtSessionId, directory: repoDir });

	const relinkWt = await runCommand(
		url,
		token,
		"session.relink",
		{ sessionId: wtSessionId, worktree: { baseRef: "canary", branch: "relinked-canary" } },
		caller,
	);
	expect(relinkWt.ok).toBe(true);
	const relinkedDir = relinkWt.directory as string;
	expect(git(["rev-parse", "--abbrev-ref", "HEAD"], relinkedDir)).toBe("codework/relinked-canary");
	expect(git(["rev-parse", "HEAD"], relinkedDir)).toBe(canarySha);

	// 10. git.checkout switches the main checkout branch cleanly.
	const checkedOut = await runCommand(url, token, "git.checkout", { branch: "canary" }, caller);
	expect(checkedOut).toMatchObject({ ok: true, branch: "canary" });
	const branchesAfter = await runCommand(url, token, "git.branches", {}, caller);
	expect(branchesAfter).toMatchObject({ ok: true, current: "canary" });

	const normalize = normalizer([cwHome, appHome]);
	await snapshot(
		"uimcp.worktrees",
		normalize({
			branchNames: [...branchNames].sort(),
			memWorktree,
			createdWt: {
				ok: createdWt.ok,
				spaceKind: createdWt.spaceKind,
				spaceStatus: createdWt.spaceStatus,
				hostDir: createdWt.hostDir,
				branch: git(["rev-parse", "--abbrev-ref", "HEAD"], wtDir),
				matchesCanary: git(["rev-parse", "HEAD"], wtDir) === canarySha,
			},
			selfWt: {
				spaceKind: selfWt.spaceKind,
				spaceStatus: selfWt.spaceStatus,
				directoryIsWorktree: selfWt.directory !== repoDir,
				hostDir: selfWt.hostDir,
			},
			createdShorthand: {
				ok: createdShorthand.ok,
				spaceKind: createdShorthand.spaceKind,
				branch: git(["rev-parse", "--abbrev-ref", "HEAD"], shortDir),
				matchesCanary: git(["rev-parse", "HEAD"], shortDir) === canarySha,
			},
			forked: {
				ok: forked.ok,
				spaceKind: selfForked.spaceKind,
				branch: git(["rev-parse", "--abbrev-ref", "HEAD"], forkedDir),
				matchesCanary: git(["rev-parse", "HEAD"], forkedDir) === canarySha,
			},
			refusedRemove: {
				ok: refusedRemove.ok,
				why: refusedRemove.why,
				forceRequired: refusedRemove.forceRequired,
			},
			forcedRemove,
			relinkMain: { ok: relinkMain.ok, directory: relinkMain.directory },
			relinkWt: {
				ok: relinkWt.ok,
				branch: git(["rev-parse", "--abbrev-ref", "HEAD"], relinkedDir),
				matchesCanary: git(["rev-parse", "HEAD"], relinkedDir) === canarySha,
			},
			checkedOut: { ok: checkedOut.ok, branch: checkedOut.branch, currentAfter: branchesAfter.current },
		}),
	);
}, 60_000);

it("Desktop Control defaults ON on fresh install and drives terminal.list/create/write/read/restart/close via host VT", async () => {
	const cwHome = tempDir("uimcp-term-cw");
	const appHome = tempDir("uimcp-term-app");
	const server = await codework(cwHome, await freePort());

	const desk = await app(appHome, { CODEWORK_HOME_DIR: cwHome });

	// Fresh install: Desktop Control master switch defaults ON, loopback HTTP defaults OFF.
	const initial = await desk.run((rpc) => rpc["uiMcp.status"](undefined));
	expect(initial.enabled).toBe(true);
	expect(initial.httpEnabled).toBe(false);
	expect(initial.running).toBe(false);

	const httpStatus = await desk.run((rpc) => rpc["uiMcp.setHttpEnabled"]({ enabled: true }));
	expect(httpStatus.running).toBe(true);
	const url = httpStatus.url!;
	const token = httpStatus.token!;

	const initReply = await mcpCall(url, token, "initialize", {
		protocolVersion: "2025-03-26",
		capabilities: {},
		clientInfo: { name: "uimcp-terminal-test", version: "1.0.0" },
	});
	const serverName = (initReply.result as { readonly serverInfo?: { readonly name?: string } })?.serverInfo?.name;
	expect(serverName).toBe("codework-desktop");

	const created = await server.run((rpc) =>
		rpc["session.create"]({
			directory: cwHome,
			project: { name: "TerminalProj" },
			title: "Terminal Session",
		}),
	);
	await synced(appHome, LOCAL_SERVER, server);
	const caller = { sessionId: created.session.id, threadId: created.id };

	const listed0 = await runCommand(url, token, "terminal.list", {}, caller);
	expect(listed0).toMatchObject({ ok: true, capability: { supported: true }, terminals: [] });

	// Create a terminal with an initial command and verify host libghostty-vt plain text output.
	const createdTerm = await runCommand(
		url,
		token,
		"terminal.create",
		{ command: "printf 'HELLO_FROM_CREATE\\n'", show: false, waitMs: 5000 },
		caller,
	);
	expect(createdTerm.ok).toBe(true);
	const termId = (createdTerm.terminal as { readonly id: string }).id;
	expect(String(createdTerm.output ?? "")).toContain("HELLO_FROM_CREATE");

	// Write a second command and verify settled output in one call.
	const written = await runCommand(
		url,
		token,
		"terminal.write",
		{ terminalId: termId, data: "printf 'STEP_TWO_42\\n'", enter: true, waitMs: 5000 },
		caller,
	);
	expect(written.ok).toBe(true);
	expect(String(written.output ?? "")).toContain("STEP_TWO_42");

	// Read plain text directly from host VT buffer (no ANSI escapes).
	const readBack = await runCommand(url, token, "terminal.read", { terminalId: termId, tailLines: 50 }, caller);
	expect(readBack.ok).toBe(true);
	const readText = String(readBack.text ?? "");
	expect(readText).toContain("HELLO_FROM_CREATE");
	expect(readText).toContain("STEP_TWO_42");
	expect(readText).not.toContain("\u001b[");

	const listed1 = await runCommand(url, token, "terminal.list", {}, caller);
	expect((listed1.terminals as Array<{ readonly label: string }>).map((t) => t.label)).toEqual(["Terminal 1"]);

	// Restart in place and confirm old output is cleared and new shell works.
	const restarted = await runCommand(url, token, "terminal.restart", { terminalId: termId }, caller);
	expect(restarted.ok).toBe(true);
	const afterRestartWrite = await runCommand(
		url,
		token,
		"terminal.write",
		{ terminalId: termId, data: "printf 'AFTER_RESTART_OK\\n'", enter: true, waitMs: 5000 },
		caller,
	);
	expect(String(afterRestartWrite.output ?? "")).toContain("AFTER_RESTART_OK");

	// Close terminal and confirm list is empty again.
	const closed = await runCommand(url, token, "terminal.close", { terminalId: termId }, caller);
	expect(closed).toMatchObject({ ok: true, terminalId: termId, closed: true });
	const listed2 = await runCommand(url, token, "terminal.list", {}, caller);
	expect(listed2).toMatchObject({ ok: true, terminals: [] });

	await snapshot("uimcp.terminal", {
		freshInstall: {
			enabled: initial.enabled,
			httpEnabled: initial.httpEnabled,
			running: initial.running,
		},
		serverName,
		listedLabels: (listed1.terminals as Array<{ readonly label: string }>).map((t) => t.label),
		sawCreateOutput: String(createdTerm.output ?? "").includes("HELLO_FROM_CREATE"),
		sawWriteOutput: String(written.output ?? "").includes("STEP_TWO_42"),
		readPlainHasNoAnsi: !readText.includes("\u001b["),
		sawRestartOutput: String(afterRestartWrite.output ?? "").includes("AFTER_RESTART_OK"),
		closed: closed.closed,
		remainingAfterClose: (listed2.terminals as Array<unknown>).length,
	});
}, 60_000);
