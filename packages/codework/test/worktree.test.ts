/* @effect-diagnostics nodeBuiltinImport:off -- E2E CLI & RPC server worktree tests run real git and spawn real codework processes. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AbsolutePath } from "@codeworksh/schema/common";
import { Effect } from "effect";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Client from "../src/server/client.ts";
import { models, runCli, serveCli, streaming, writeSettings } from "./fixtures/cli.ts";

const GIT_ENV = {
	GIT_AUTHOR_NAME: "CodeWork CLI Test",
	GIT_AUTHOR_EMAIL: "cli@codework.sh",
	GIT_COMMITTER_NAME: "CodeWork CLI Test",
	GIT_COMMITTER_EMAIL: "cli@codework.sh",
};

const git = (cwd: string, args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, ...GIT_ENV },
	}).trim();

const makeRepo = (prefix: string) => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	const home = path.join(root, "home");
	const repo = AbsolutePath.make(path.join(root, "repo"));
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(repo, { recursive: true });
	git(repo, ["init", "--initial-branch=main"]);
	fs.writeFileSync(path.join(repo, "README.md"), "# cli test\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "initial"]);
	return { root, home, repo };
};

describe("CLI & RPC server worktrees E2E", () => {
	it("drives worktree RPCs, settings.read inherited.worktree, CLI worktree subcommands, and run/relink/fork", async () => {
		const { home, repo } = makeRepo("codework-cli-wt-");
		const fake = await streaming((_body, response) => {
			response.send({ role: "assistant", content: "ok" });
			response.finish("stop");
		});
		writeSettings(home, fake.url);

		const env = { ...process.env, CODEWORK_MODELS_FILE: models };
		const server = await serveCli(["--home", home, "--user-config-dir", home], { cwd: repo, env });

		// 1. RPC: git.branches, git.checkout, settings.read (inherited.worktree), worktree.create/list/refresh/remove
		const rpcResults = await Effect.runPromise(
			Effect.gen(function* () {
				const rpc = yield* Client.make;

				const settingsRead = yield* rpc["settings.read"]({ file: "settings" });
				expect(settingsRead.inherited?.worktree?.branchPrefix).toBe("codework");
				expect(settingsRead.inherited?.worktree?.baseRef).toBe("default");
				expect(settingsRead.inherited?.worktree?.directory).toContain(path.join(home, "worktrees"));

				const branches = yield* rpc["git.branches"]({ directory: repo });
				expect(branches.isRepo).toBe(true);
				expect(branches.current).toBe("main");

				const switched = yield* rpc["git.checkout"]({
					directory: repo,
					branch: "rpc-branch",
					create: true,
					startPoint: "main",
				});
				expect(switched.branch).toBe("rpc-branch");
				yield* rpc["git.checkout"]({ directory: repo, branch: "main" });

				const created = yield* rpc["worktree.create"]({
					directory: repo,
					hostDir: repo,
					name: "rpc-wt",
					baseRef: "main",
				});
				expect(created.branch).toBe("codework/rpc-wt");

				const listed = yield* rpc["worktree.list"]({ directory: repo });
				expect(listed.length).toBe(2);

				const refreshed = yield* rpc["worktree.refresh"]({ directory: repo });
				expect(refreshed.spaces.length).toBe(2);

				const removed = yield* rpc["worktree.remove"]({
					spaceId: created.spaceId,
					deleteBranch: true,
				});
				expect(removed.removed).toBe(true);
				return {
					branchPrefix: settingsRead.inherited?.worktree?.branchPrefix,
					switched: switched.branch,
					createdBranch: created.branch,
					listedCount: listed.length,
					removed: removed.removed,
				};
			}).pipe(Effect.scoped, Effect.provide(Client.layer({ url: server.url, token: server.token }))),
		);

		// 2. CLI: `codework worktree create / list / refresh / remove`
		const baseArgs = ["--home", home, "--user-config-dir", home];
		const cliCreate = await runCli(
			[...baseArgs, "worktree", "create", "--name", "cli-wt", "--base", "main", "--json"],
			{ cwd: repo, env },
		);
		expect(cliCreate.status).toBe(0);
		const createdJson = JSON.parse(cliCreate.stdout) as { spaceId: string; directory: string; branch: string };
		expect(createdJson.branch).toBe("codework/cli-wt");

		const cliList = await runCli([...baseArgs, "worktree", "list", "--json"], { cwd: repo, env });
		expect(cliList.status).toBe(0);
		const listJson = JSON.parse(cliList.stdout) as Array<{ location: string; branch?: string }>;
		expect(listJson.some((e) => e.location === createdJson.directory && e.branch === "codework/cli-wt")).toBe(true);

		const cliRemove = await runCli(
			[...baseArgs, "worktree", "remove", createdJson.spaceId, "--delete-branch", "--json"],
			{ cwd: repo, env },
		);
		expect(cliRemove.status).toBe(0);
		expect(JSON.parse(cliRemove.stdout)).toEqual({ removed: true });

		// 3. CLI: `codework run -w --base main --worktree-name run-server-wt` (--server mode)
		const runServer = await runCli(
			[
				"--home",
				home,
				"run",
				"--server",
				server.url,
				"-w",
				"--base",
				"main",
				"--worktree-name",
				"run-server-wt",
				"say hi",
			],
			{ cwd: repo, env },
		);
		expect(runServer.status, runServer.stderr).toBe(0);
		expect(runServer.stdout.trim()).toBe("ok");
		expect(runServer.stderr).toContain("run-server-wt");

		// Extract session ID from header and test `session relink --worktree` via CLI
		const sesMatch = /(ses_[a-zA-Z0-9_-]+)/.exec(runServer.stderr);
		expect(sesMatch).not.toBeNull();
		const sessionId = sesMatch![1]!;

		const relinkRes = await runCli(
			[
				...baseArgs,
				"session",
				"relink",
				sessionId,
				"-w",
				"--base",
				"main",
				"--worktree-name",
				"relinked-wt",
				"--json",
			],
			{ cwd: repo, env },
		);
		expect(relinkRes.status).toBe(0);
		const relinkedJson = JSON.parse(relinkRes.stdout) as { session: { directory: string; hostDir?: string } };
		expect(relinkedJson.session.directory).toContain("relinked-wt");
		expect(relinkedJson.session.hostDir).toBe(repo);

		// 4. CLI: invalid flag combinations fail cleanly with exit 1
		const baseAlone = await runCli([...baseArgs, "run", "--base", "main", "hi"], { cwd: repo, env });
		expect(baseAlone.status).toBe(1);
		expect(baseAlone.stderr).toContain("--base requires either --branch or --worktree");

		const wtWithSession = await runCli([...baseArgs, "run", "-s", sessionId, "-w", "hi"], { cwd: repo, env });
		expect(wtWithSession.status).toBe(1);

		await server.stop();

		// 5. CLI: `codework run` in-process (no --server) with Option 1 (`--branch`) and Option 2 (`-w`)
		const runInProcBranch = await runCli([...baseArgs, "run", "--branch", "inproc-opt1", "--base", "main", "hello"], {
			cwd: repo,
			env,
		});
		expect(runInProcBranch.status).toBe(0);
		expect(git(repo, ["branch", "--show-current"])).toBe("inproc-opt1");

		const runInProcWt = await runCli(
			[...baseArgs, "run", "-w", "--base", "main", "--worktree-name", "inproc-wt", "hello"],
			{ cwd: repo, env },
		);
		expect(runInProcWt.status).toBe(0);
		expect(runInProcWt.stderr).toContain("inproc-wt");

		await expect(
			`${JSON.stringify(
				{
					rpcResults,
					cliCreatedBranch: createdJson.branch,
					relinkedAnchored: relinkedJson.session.hostDir === repo,
					inProcBranchSwitched: git(repo, ["branch", "--show-current"]) === "inproc-opt1",
				},
				null,
				"\t",
			)}\n`,
		).toMatchFileSnapshot("./__artifacts__/worktree.cli.json");
	}, 120_000);
});
