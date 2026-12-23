/* @effect-diagnostics nodeBuiltinImport:off -- the suite drives a real CodeWork server on an OrbStack Linux machine. */
import { AbsolutePath } from "@codeworksh/schema/common";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import "../../../packages/harness/test/utils/env.ts";
import { available, ensure, machine } from "./machines/orb.ts";

/*
 * Real remote-machine worktree test: runs `codework serve` on OrbStack Linux machine `cw-a`,
 * clones `codeworksh/69th` there, and drives `git.branches`, `git.checkout`, `worktree.create`,
 * `session.create` (Option 2), `session.relink` (with `--worktree`), `worktree.refresh`, and
 * `worktree.remove` remotely from the Mac over RPC.
 */

const REPO = "https://github.com/codeworksh/69th";
const cw = machine("cw-a");

describe.skipIf(!available)("Worktree E2E on OrbStack machine (cw-a with codeworksh/69th)", () => {
	const repoDir = AbsolutePath.make(`/tmp/cw-wt-69th-${Date.now()}`);

	beforeAll(async () => {
		await ensure("cw-a");
		await cw.setup();
		await cw.stop("KILL").catch(() => {});
		await cw.wipe();
		await cw.sh(
			`mkdir -p ${cw.cwHome} && printf '{"server":{"allowInsecureHttp":true}}\n' > ${cw.cwHome}/settings.jsonc`,
		);
		await cw.sh(`rm -rf ${repoDir} && git clone --depth 5 ${REPO} ${repoDir}`);
		await cw.start();
	}, 1_800_000);

	afterAll(async () => {
		await cw.sh(`rm -rf ${repoDir}`).catch(() => {});
		await cw.stop("TERM").catch(() => {});
	}, 120_000);

	it("manages git branches and worktrees over RPC on the remote OrbStack Linux host", async () => {
		const result = await cw.run((rpc) =>
			Effect.gen(function* () {
				const branches = yield* rpc["git.branches"]({ directory: repoDir });
				expect(branches.isRepo).toBe(true);
				expect(branches.current).toBe("main");

				// Option 1: switch branch on remote machine
				const switched = yield* rpc["git.checkout"]({
					directory: repoDir,
					branch: "orb-opt1",
					create: true,
					startPoint: "main",
				});
				expect(switched.branch).toBe("orb-opt1");
				yield* rpc["git.checkout"]({ directory: repoDir, branch: "main" });

				// Option 2: create session inside a new worktree on remote Linux host
				const thread = yield* rpc["session.create"]({
					directory: repoDir,
					hostDir: repoDir,
					worktree: { baseRef: "main", name: "orb-wt-1" },
				});
				expect(thread.session.directory).toContain("orb-wt-1");
				expect(thread.session.hostDir).toBe(repoDir);

				// Relink to a second worktree on the remote machine
				const relinked = yield* rpc["session.relink"]({
					sessionId: thread.session.id,
					worktree: { baseRef: "main", name: "orb-wt-2" },
				});
				expect(relinked.session.directory).toContain("orb-wt-2");
				expect(relinked.session.directory).not.toBe(thread.session.directory);

				// List & refresh
				const listed = yield* rpc["worktree.list"]({ directory: repoDir });
				expect(listed.length).toBe(3); // primary + orb-wt-1 + orb-wt-2

				const refreshed = yield* rpc["worktree.refresh"]({ directory: repoDir });
				expect(refreshed.spaces.length).toBe(3);

				// Clean remove both worktrees
				const rm1 = yield* rpc["worktree.remove"]({ spaceId: thread.session.spaceId, deleteBranch: true });
				expect(rm1.removed).toBe(true);
				const rm2 = yield* rpc["worktree.remove"]({ spaceId: relinked.session.spaceId, deleteBranch: true });
				expect(rm2.removed).toBe(true);

				const finalList = yield* rpc["worktree.list"]({ directory: repoDir });
				expect(finalList.length).toBe(1);
				return {
					initialBranch: branches.current,
					switchedBranch: switched.branch,
					wt1Dir: thread.session.directory,
					wt2Dir: relinked.session.directory,
					finalCount: finalList.length,
				};
			}),
		);

		expect(result.finalCount).toBe(1);
	}, 180_000);
});
