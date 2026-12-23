/* @effect-diagnostics nodeBuiltinImport:off -- live Vercel Sandbox E2E test provisions a real cloud sandbox and clones 69th. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Sandbox from "../src/effect/sandbox.ts";
import * as Session from "../src/effect/session.ts";
import * as Worktree from "../src/effect/worktree.ts";
import * as Git from "../src/git/git.ts";
import * as SandboxController from "../src/sandbox/control.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import * as VercelDriver from "../src/sandboxes/vercel/index.ts";
import { remoteSuite } from "./fixtures/live.ts";
import { hasLiveOidc } from "./fixtures/vercel.ts";
import "./utils/env.ts";

const token = process.env.VERCEL_OIDC_TOKEN;
const suite = remoteSuite("VERCEL_OIDC_TOKEN", hasLiveOidc(token));

const REPO = "https://github.com/codeworksh/69th";
const TIMEOUT = 300_000;

suite("Worktree E2E (Vercel sandbox with codeworksh/69th)", () => {
	it(
		"creates sandbox-local worktrees, starts & relinks sessions, tracks sessionCount, skips waking stopped sandbox, and removes worktrees",
		async () => {
			const home = await fs.mkdtemp(path.join(os.tmpdir(), "codework-wt-vercel-"));
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const sandboxes = yield* SandboxController.Controller;

						const vercel = yield* Sandbox.create({
							driver: "vercel",
							config: { runtime: "node24" },
						});
						const teardown = (id: Sandbox.SandboxInstance.ID) =>
							Sandbox.stop(id).pipe(Effect.andThen(Sandbox.destroy(id)), Effect.ignore);
						yield* Effect.addFinalizer(() => teardown(vercel.id));

						// Clone codeworksh/69th inside the Vercel sandbox
						const repoDir = yield* sandboxes.withMount(
							vercel.id,
							Effect.gen(function* () {
								const { cwd } = yield* SandboxIO.Current;
								const target = path.posix.join(cwd, "69th");
								yield* Git.Service.use((git) =>
									git.clone({ remote: REPO, target, branch: "main", depth: 5 }),
								).pipe(Effect.provide(Git.layer), Effect.orDie);
								return target;
							}),
						);

						// 1. Inspect branches inside Vercel Sandbox
						const info = yield* Worktree.branches({ directory: repoDir, sandbox: vercel });
						expect(info.isRepo).toBe(true);
						expect(info.current).toBe("main");

						// 2. Option 2: Session.create with worktree inside Vercel Sandbox
						// Verify worktree root is sandbox-local (.codework-worktrees), NEVER host home!
						const session = yield* Session.create({
							sandbox: vercel,
							directory: repoDir,
							worktree: { baseRef: "main", name: "vercel-wt" },
						});
						const sesInfo = yield* session.info;
						expect(sesInfo.directory).toContain(".codework-worktrees");
						expect(sesInfo.directory.startsWith(home)).toBe(false);
						expect(sesInfo.sandbox?.id).toBe(vercel.id);

						// 3. List worktrees inside Vercel Sandbox and verify sessionCount
						const listed = yield* Worktree.list({ directory: repoDir, sandbox: vercel });
						expect(listed.length).toBe(2);
						const wtEntry = listed.find(
							(e) => e.location === sesInfo.directory && e.branch === "codework/vercel-wt",
						);
						expect(wtEntry).toBeDefined();
						expect(wtEntry?.sessionCount).toBe(1);

						// 4. Relink session to a second fresh worktree (exercises env-scoped Project.primaryCheckout)
						const relinked = yield* Session.relink({
							sessionId: session.id,
							sandbox: vercel,
							worktree: { baseRef: "main", name: "vercel-wt-2" },
						});
						const relinkedInfo = yield* relinked.info;
						expect(relinkedInfo.directory).not.toBe(sesInfo.directory);
						expect(relinkedInfo.directory).toContain(".codework-worktrees");

						// 5. Remove the first worktree safely with deleteBranch
						const removed = yield* Worktree.remove({
							spaceId: sesInfo.spaceId,
							force: true,
							deleteBranch: true,
							sandbox: vercel,
						});
						expect(removed.removed).toBe(true);

						const afterRemove = yield* Worktree.list({ directory: repoDir, sandbox: vercel });
						expect(afterRemove.length).toBe(2); // main + vercel-wt-2
						expect(afterRemove.find((e) => e.location === relinkedInfo.directory)?.sessionCount).toBe(1);

						// 6. Stop the sandbox and verify Worktree.refresh does NOT wake it
						yield* Sandbox.stop(vercel.id);
						const refreshedStopped = yield* Worktree.refresh({
							projectId: sesInfo.project!.id,
							sandbox: vercel,
						});
						expect(refreshedStopped.spaces.length).toBeGreaterThanOrEqual(1);
						const statusAfter = yield* sandboxes.get(vercel.id);
						expect(statusAfter._tag === "Some" && statusAfter.value.status).not.toBe("online");
					}).pipe(
						Effect.scoped,
						Effect.provide(
							Harness.layer({
								home,
								hostCwd: home,
								plugins: [],
								sandboxes: [VercelDriver.make()],
							}),
						),
					),
				);
			} finally {
				await fs.rm(home, { recursive: true, force: true });
			}
		},
		TIMEOUT,
	);
});
