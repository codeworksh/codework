/* @effect-diagnostics nodeBuiltinImport:off -- live Daytona E2E test provisions a real cloud sandbox and clones 69th. */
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
import * as DaytonaDriver from "../src/sandboxes/daytona/index.ts";
import { remoteSuite } from "./fixtures/live.ts";
import "./utils/env.ts";

const daytonaKey = process.env.DAYTONA_API_KEY;
const suite = remoteSuite("DAYTONA_API_KEY", Boolean(daytonaKey?.trim()));

const REPO = "https://github.com/codeworksh/69th";
const TIMEOUT = 300_000;

suite("Worktree E2E (Daytona sandbox with codeworksh/69th)", () => {
	it(
		"creates sandbox-local worktrees, starts & relinks sessions, skips waking stopped sandbox on refresh, and removes worktrees",
		async () => {
			const home = await fs.mkdtemp(path.join(os.tmpdir(), "codework-wt-daytona-"));
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const sandboxes = yield* SandboxController.Controller;

						const daytona = yield* Sandbox.create({
							driver: "daytona",
							config: { language: "typescript" },
						});
						const teardown = (id: Sandbox.SandboxInstance.ID) =>
							Sandbox.stop(id).pipe(Effect.andThen(Sandbox.destroy(id)), Effect.ignore);
						yield* Effect.addFinalizer(() => teardown(daytona.id));

						// Clone codeworksh/69th inside the Daytona sandbox
						const repoDir = yield* sandboxes.withMount(
							daytona.id,
							Effect.gen(function* () {
								const { cwd } = yield* SandboxIO.Current;
								const target = path.posix.join(cwd, "69th");
								yield* Git.Service.use((git) =>
									git.clone({ remote: REPO, target, branch: "main", depth: 5 }),
								).pipe(Effect.provide(Git.layer), Effect.orDie);
								return target;
							}),
						);

						// 1. Inspect branches inside Daytona
						const info = yield* Worktree.branches({ directory: repoDir, sandbox: daytona });
						expect(info.isRepo).toBe(true);
						expect(info.current).toBe("main");

						// 2. Option 2: Session.create with worktree inside Daytona
						// Verify worktree root is sandbox-local (.codework-worktrees), NEVER host home!
						const session = yield* Session.create({
							sandbox: daytona,
							directory: repoDir,
							worktree: { baseRef: "main", name: "daytona-wt" },
						});
						const sesInfo = yield* session.info;
						expect(sesInfo.directory).toContain(".codework-worktrees");
						expect(sesInfo.directory.startsWith(home)).toBe(false);
						expect(sesInfo.sandbox?.id).toBe(daytona.id);

						// 3. List worktrees inside Daytona and verify sessionCount
						const listed = yield* Worktree.list({ directory: repoDir, sandbox: daytona });
						expect(listed.length).toBe(2);
						const wtEntry = listed.find(
							(e) => e.location === sesInfo.directory && e.branch === "codework/daytona-wt",
						);
						expect(wtEntry).toBeDefined();
						expect(wtEntry?.sessionCount).toBe(1);

						// 4. Relink session to a second fresh worktree (exercises env-scoped Project.primaryCheckout)
						const relinked = yield* Session.relink({
							sessionId: session.id,
							sandbox: daytona,
							worktree: { baseRef: "main", name: "daytona-wt-2" },
						});
						const relinkedInfo = yield* relinked.info;
						expect(relinkedInfo.directory).not.toBe(sesInfo.directory);
						expect(relinkedInfo.directory).toContain(".codework-worktrees");

						// 5. Remove the first worktree safely with deleteBranch
						const removed = yield* Worktree.remove({
							spaceId: sesInfo.spaceId,
							force: true,
							deleteBranch: true,
							sandbox: daytona,
						});
						expect(removed.removed).toBe(true);

						const afterRemove = yield* Worktree.list({ directory: repoDir, sandbox: daytona });
						expect(afterRemove.length).toBe(2); // main + daytona-wt-2

						// 6. Stop the sandbox and verify Worktree.refresh does NOT wake it
						yield* Sandbox.stop(daytona.id);
						const refreshedStopped = yield* Worktree.refresh({
							projectId: sesInfo.project!.id,
							sandbox: daytona,
						});
						expect(refreshedStopped.spaces.length).toBeGreaterThanOrEqual(1);
						const statusAfter = yield* sandboxes.get(daytona.id);
						expect(statusAfter._tag === "Some" && statusAfter.value.status).not.toBe("online");
					}).pipe(
						Effect.scoped,
						Effect.provide(
							Harness.layer({
								home,
								hostCwd: home,
								plugins: [],
								sandboxes: [DaytonaDriver.make()],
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
