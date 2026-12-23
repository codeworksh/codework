/* @effect-diagnostics nodeBuiltinImport:off -- E2E test manages real local git repositories on disk. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Option, Result } from "effect";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { Event, Harness, Session, ThreadStore, Worktree } from "../src/effect.ts";

const GIT_ENV = {
	GIT_AUTHOR_NAME: "CodeWork Test",
	GIT_AUTHOR_EMAIL: "test@codework.sh",
	GIT_COMMITTER_NAME: "CodeWork Test",
	GIT_COMMITTER_EMAIL: "test@codework.sh",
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
	const repo = path.join(root, "repo");
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(repo, { recursive: true });
	git(repo, ["init", "--initial-branch=main"]);
	fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n.env.local\nsecret.txt\nignored-dir/\n");
	fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "initial commit"]);
	return { root, home, repo };
};

describe("Worktree E2E (local git)", () => {
	it("covers branches, checkout, create, .worktreeinclude, setup/archive hooks, session/fork/relink, and safe removal", async () => {
		const { root, home, repo } = makeRepo("codework-wt-e2e-");

		// Prepare ignored files + .worktreeinclude + escaping symlink
		fs.writeFileSync(path.join(repo, ".env"), "PORT=3000\n");
		fs.writeFileSync(path.join(repo, ".env.local"), "SECRET=1\n");
		fs.writeFileSync(path.join(repo, "secret.txt"), "skip-me\n");
		const outsideFile = path.join(root, "outside.txt");
		fs.writeFileSync(outsideFile, "outside-secret\n");
		fs.mkdirSync(path.join(repo, "ignored-dir"), { recursive: true });
		fs.symlinkSync(outsideFile, path.join(repo, "ignored-dir", "escape.txt"));
		fs.writeFileSync(path.join(repo, ".worktreeinclude"), ".env*\nignored-dir/\n!.env.local\n");

		// Project settings attempt to override worktree.directory (must be ignored for security!)
		// while setting branchPrefix & setup/archive hooks.
		const envLog = path.join(root, "hook-env.jsonl");
		fs.mkdirSync(path.join(repo, ".codework"), { recursive: true });
		fs.writeFileSync(
			path.join(repo, ".codework", "settings.jsonc"),
			JSON.stringify({
				worktree: {
					directory: path.join(root, "evil-project-dir"),
					branchPrefix: "cw",
					setup: `printf '%s\\n' "setup:$CODEWORK_WORKTREE_NAME:$CODEWORK_WORKTREE_BRANCH:$CODEWORK_WORKTREE_BASE:$CODEWORK_WORKTREE_PATH:$CODEWORK_WORKTREE_ROOT" >> "${envLog}"`,
					archive: `printf '%s\\n' "archive:$CODEWORK_WORKTREE_NAME:$CODEWORK_WORKTREE_BRANCH:$CODEWORK_WORKTREE_PATH" >> "${envLog}"`,
				},
			}),
		);

		const summary = await Effect.runPromise(
			Effect.gen(function* () {
				// 1. Branches & Option 1 checkout
				const before = yield* Worktree.branches({ directory: repo });
				expect(before.isRepo).toBe(true);
				expect(before.current).toBe("main");
				expect(before.defaultBranch).toBe("main");

				// Reject leading-dash branch name injection
				const badBranch = yield* Worktree.checkout({ directory: repo, branch: "--orphan" }).pipe(Effect.result);
				expect(Result.isFailure(badBranch)).toBe(true);

				// Create and switch branch via Option 1
				const switched = yield* Worktree.checkout({
					directory: repo,
					branch: "feature/one",
					create: true,
					startPoint: "main",
				});
				expect(switched.branch).toBe("feature/one");
				expect(git(repo, ["branch", "--show-current"])).toBe("feature/one");

				// Switch back to main
				yield* Worktree.checkout({ directory: repo, branch: "main" });
				expect(git(repo, ["branch", "--show-current"])).toBe("main");

				// 2. Worktree.create with default <home>/worktrees root (project worktree.directory stripped!)
				const wt1 = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					name: "add-search",
					baseRef: "main",
				});
				expect(wt1.directory.startsWith(path.join(home, "worktrees"))).toBe(true);
				expect(wt1.directory.includes("evil-project-dir")).toBe(false);
				expect(wt1.branch).toBe("cw/add-search");

				// Verify .worktreeinclude copied `.env`, negated `.env.local`, skipped `secret.txt` and escaping symlink
				expect(fs.readFileSync(path.join(wt1.directory, ".env"), "utf8")).toBe("PORT=3000\n");
				expect(fs.existsSync(path.join(wt1.directory, ".env.local"))).toBe(false);
				expect(fs.existsSync(path.join(wt1.directory, "secret.txt"))).toBe(false);
				expect(fs.existsSync(path.join(wt1.directory, "ignored-dir", "escape.txt"))).toBe(false);

				// 3. Explicit branch with `/` is never double-prefixed
				const wt2 = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					branch: "feat/custom-slash",
					baseRef: "main",
				});
				expect(wt2.branch).toBe("feat/custom-slash");

				// 4. Session.create Option 2 (worktree) keeps hostDir anchored to primary checkout
				const session = yield* Session.create({
					directory: repo,
					hostDir: repo,
					worktree: { baseRef: "main", name: "session-wt" },
				});
				const sessionInfo = yield* session.info;
				expect(sessionInfo.directory).not.toBe(repo);
				expect(sessionInfo.hostDir).toBe(repo);

				// Append a committed user entry so we can test ThreadHandle.fork
				const events = yield* Event.Service;
				const threads = yield* ThreadStore.Service;
				const seq = (yield* events.latestSequence(session.id)) + 1;
				yield* events.advance(session.id, seq);
				yield* threads.append({
					id: "entry-1",
					threadId: session.main.id,
					seq,
					type: "user",
					data: JSON.stringify({ messageId: "entry-1", role: "user", time: { created: 1 } }),
					parts: [{ type: "text", data: JSON.stringify({ type: "text", text: "first turn" }) }],
				});

				// Bad entryId must fail BEFORE creating any worktree on disk
				const beforeBadFork = yield* Worktree.list({ directory: repo });
				const badFork = yield* session.main
					.fork({ entryId: "nonexistent-entry", worktree: { name: "should-not-exist", baseRef: "main" } })
					.pipe(Effect.result);
				expect(Result.isFailure(badFork)).toBe(true);
				expect((yield* Worktree.list({ directory: repo })).length).toBe(beforeBadFork.length);

				// Fork into its own worktree
				const forked = yield* session.main.fork({
					entryId: "entry-1",
					worktree: { name: "fork-wt", baseRef: "main" },
				});
				const forkedInfo = yield* forked.thread.info;
				expect(forkedInfo.placement?.directory).toBeDefined();
				expect(forkedInfo.placement?.directory).not.toBe(sessionInfo.directory);
				expect(forkedInfo.session.hostDir).toBe(repo);

				// Verify sessionCount in Worktree.list reflects both session.spaceId and forked thread placement
				const listedWithCounts = yield* Worktree.list({ directory: repo });
				expect(listedWithCounts.find((e) => e.spaceId === wt1.spaceId)?.sessionCount).toBe(0);
				expect(listedWithCounts.find((e) => e.spaceId === sessionInfo.spaceId)?.sessionCount).toBe(1);
				expect(listedWithCounts.find((e) => e.spaceId === forkedInfo.placement!.spaceId)?.sessionCount).toBe(1);

				// 5. External deletion + refresh + 1-click relink recovery with new worktree
				fs.rmSync(sessionInfo.directory, { recursive: true, force: true });
				const refreshed = yield* Worktree.refresh({ directory: repo });
				expect(refreshed.spaces.some((s) => s.location === sessionInfo.directory)).toBe(false);

				// Relink session to a fresh worktree off primary checkout (even though old worktree dir is deleted!)
				const relinked = yield* Session.relink({
					sessionId: session.id,
					worktree: { name: "recovered-wt", baseRef: "main" },
				});
				const relinkedInfo = yield* relinked.info;
				expect(relinkedInfo.directory).not.toBe(sessionInfo.directory);
				expect(fs.existsSync(relinkedInfo.directory)).toBe(true);
				expect((yield* relinked.main.history()).map((e) => e.entry.id)).toEqual(["entry-1"]);

				// 6. Safe removal guards: dirty worktree refused with forceRequired, then removed with force + deleteBranch
				fs.writeFileSync(path.join(wt1.directory, "dirty.txt"), "uncommitted\n");
				const refused = yield* Worktree.remove({ spaceId: wt1.spaceId }).pipe(Effect.result);
				expect(Result.isFailure(refused)).toBe(true);
				if (Result.isFailure(refused)) {
					expect(refused.failure._tag).toBe("Worktree.WorktreeError");
					if (refused.failure._tag === "Worktree.WorktreeError") {
						expect(refused.failure.forceRequired).toBe(true);
					}
				}
				expect(fs.existsSync(wt1.directory)).toBe(true);

				const forced = yield* Worktree.remove({
					spaceId: wt1.spaceId,
					force: true,
					deleteBranch: true,
				});
				expect(forced.removed).toBe(true);
				expect(fs.existsSync(wt1.directory)).toBe(false);
				expect(git(repo, ["branch", "--list", "cw/add-search"])).toBe("");

				// Refuses removing primary checkout
				const primarySpaceId = refreshed.spaces.find((s) => s.kind === "primary")?.id;
				expect(primarySpaceId).toBeDefined();
				const removePrimary = yield* Worktree.remove({ spaceId: primarySpaceId!, force: true }).pipe(Effect.result);
				expect(Result.isFailure(removePrimary)).toBe(true);

				// Clean up remaining worktrees
				yield* Worktree.remove({ spaceId: wt2.spaceId, force: true, deleteBranch: true });
				yield* Worktree.remove({ spaceId: forkedInfo.placement!.spaceId, force: true, deleteBranch: true });
				yield* Worktree.remove({ spaceId: relinkedInfo.spaceId, force: true, deleteBranch: true });

				const finalList = yield* Worktree.list({ directory: repo });
				return {
					initialBranch: before.current,
					switchedBranch: switched.branch,
					wt1Branch: wt1.branch,
					wt2Branch: wt2.branch,
					hostDirAnchored: sessionInfo.hostDir === repo && forkedInfo.session.hostDir === repo,
					relinkedHistoryCount: (yield* relinked.main.history()).length,
					finalWorktreeCount: finalList.length,
					finalMainOnly: finalList.length === 1 && finalList[0]!.main === true,
				};
			}).pipe(Effect.scoped, Effect.provide(Harness.layer({ home, hostCwd: repo, plugins: [] }))),
		);

		// Verify setup & archive hook logs recorded CODEWORK_WORKTREE_* env vars accurately
		const hookLines = fs.readFileSync(envLog, "utf8").trim().split("\n");
		expect(hookLines.some((l) => l.startsWith("setup:add-search:cw/add-search:main:"))).toBe(true);
		expect(hookLines.some((l) => l.startsWith("archive:add-search:cw/add-search:"))).toBe(true);

		await expect(`${JSON.stringify(summary, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/worktree.e2e.json");
	}, 60_000);

	it("fails clearly on explicit Start from Remote when origin fetch fails, while default fresh mode keeps offline fallback", async () => {
		const { root, home, repo } = makeRepo("codework-wt-broken-remote-");
		git(repo, ["remote", "add", "origin", path.join(root, "missing-origin.git")]);

		const summary = await Effect.runPromise(
			Effect.gen(function* () {
				// 1. Explicit Start from Remote must fail clearly when origin cannot be fetched (no silent local fallback).
				const explicit = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					name: "broken-remote-explicit",
					baseRef: "main",
					startFromRemote: true,
				}).pipe(Effect.result);
				expect(Result.isFailure(explicit)).toBe(true);
				if (Result.isFailure(explicit) && explicit.failure._tag === "Worktree.WorktreeError") {
					expect(explicit.failure.message).toContain("Could not fetch 'main' from origin");
				}

				// 2. Default fresh mode (without explicit startFromRemote) still falls back to local remote-tracking ref.
				const head = git(repo, ["rev-parse", "main"]);
				git(repo, ["update-ref", "refs/remotes/origin/main", head]);
				git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
				const fresh = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					name: "broken-remote-fresh",
				});
				expect(fresh.baseRef).toBe("origin/main");
				expect(fresh.branch).toBe("codework/broken-remote-fresh");

				// 3. A remote-only base ref with Start from Remote also fails clearly on fetch.
				const missing = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					name: "broken-remote-missing",
					baseRef: "remote-only",
					startFromRemote: true,
				}).pipe(Effect.result);
				expect(Result.isFailure(missing)).toBe(true);
				if (Result.isFailure(missing) && missing.failure._tag === "Worktree.WorktreeError") {
					expect(missing.failure.message).toContain("Could not fetch 'remote-only' from origin");
				}

				yield* Worktree.remove({ spaceId: fresh.spaceId, force: true, deleteBranch: true });

				return {
					explicitRejected: Result.isFailure(explicit),
					freshBase: fresh.baseRef,
					freshBranch: fresh.branch,
					missingRejected: Result.isFailure(missing),
					remainingWorktrees: (yield* Worktree.list({ directory: repo })).length,
				};
			}).pipe(Effect.scoped, Effect.provide(Harness.layer({ home, hostCwd: repo, plugins: [] }))),
		);

		await expect(`${JSON.stringify(summary, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/worktree.broken-remote.json",
		);
	}, 60_000);

	it("rolls back worktree and newly created branch when setup script fails, and respects user worktree.directory + .git/info/exclude", async () => {
		const { home, repo } = makeRepo("codework-wt-rollback-");

		// 1. Failing setup rolls back cleanly
		fs.writeFileSync(
			path.join(home, "settings.jsonc"),
			JSON.stringify({ worktree: { setup: "echo boom >&2; exit 42" } }),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const failed = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					name: "doomed",
					baseRef: "main",
				}).pipe(Effect.result);
				expect(Result.isFailure(failed)).toBe(true);
				if (Result.isFailure(failed) && failed.failure._tag === "Worktree.WorktreeError") {
					expect(failed.failure.operation).toBe("setup");
					expect(failed.failure.message).toContain("boom");
				}
				expect(git(repo, ["branch", "--list", "codework/doomed"])).toBe("");
				expect((yield* Worktree.list({ directory: repo })).length).toBe(1);
			}).pipe(Effect.scoped, Effect.provide(Harness.layer({ home, hostCwd: repo, plugins: [] }))),
		);

		// 2. User-specified worktree.directory pointed inside repo adds `.git/info/exclude` without touching `.gitignore`
		const insideRoot = path.join(repo, ".my-worktrees");
		fs.writeFileSync(
			path.join(home, "settings.jsonc"),
			JSON.stringify({ worktree: { directory: insideRoot, setup: "" } }),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const created = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					name: "inside-one",
					baseRef: "main",
				});
				expect(created.directory.startsWith(insideRoot)).toBe(true);
				const excludeContent = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
				expect(excludeContent).toContain("/.my-worktrees/");
				// Primary repo must remain clean (untracked worktrees folder is excluded)
				expect(git(repo, ["status", "--porcelain"])).toBe("");
				yield* Worktree.remove({ spaceId: created.spaceId, force: true, deleteBranch: true });
			}).pipe(Effect.scoped, Effect.provide(Harness.layer({ home, hostCwd: repo, plugins: [] }))),
		);
	}, 60_000);

	it("rejects unborn repositories and enforces attachExisting", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codework-wt-unborn-")));
		onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
		const home = path.join(root, "home");
		const repo = path.join(root, "unborn");
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(repo, { recursive: true });
		git(repo, ["init", "--initial-branch=main"]);

		await Effect.runPromise(
			Effect.gen(function* () {
				const unborn = yield* Worktree.create({ directory: repo, hostDir: repo, name: "x" }).pipe(Effect.result);
				expect(Result.isFailure(unborn)).toBe(true);
				if (Result.isFailure(unborn) && unborn.failure._tag === "Worktree.WorktreeError") {
					expect(unborn.failure.message).toContain("no commits");
				}

				// Now commit once and create a local branch to attach
				fs.writeFileSync(path.join(repo, "a.txt"), "hi\n");
				git(repo, ["add", "."]);
				git(repo, ["commit", "-m", "first"]);
				git(repo, ["branch", "existing-local"]);

				// Attaching an already checked-out branch ("main") must fail
				const alreadyOut = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					branch: "main",
					attachExisting: true,
				}).pipe(Effect.result);
				expect(Result.isFailure(alreadyOut)).toBe(true);

				// Attaching unchecked-out local branch succeeds
				const attached = yield* Worktree.create({
					directory: repo,
					hostDir: repo,
					branch: "existing-local",
					attachExisting: true,
				});
				expect(attached.branch).toBe("existing-local");
				expect(Option.isSome(Option.some(attached.spaceId))).toBe(true);
				yield* Worktree.remove({ spaceId: attached.spaceId, force: true });
			}).pipe(Effect.scoped, Effect.provide(Harness.layer({ home, hostCwd: repo, plugins: [] }))),
		);
	}, 60_000);
});
