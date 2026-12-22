import { Sandbox, Session } from "@codeworksh/harness/effect";
import { Effect, Option, Path, Schema } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { WorktreeEntry } from "../../../../server/contract.ts";
import { reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

const WorktreeList = Schema.Array(WorktreeEntry);

export default Runtime.handler(
	Cmd.commands.worktree.commands.list,
	Effect.fn("CLI.worktree.list")(function* ({ project, cwd, sandboxId, json, server }) {
		const path = yield* Path.Path;
		const program = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const directory = Option.isSome(cwd)
				? Session.AbsolutePath.make(path.resolve(process.cwd(), cwd.value))
				: Option.isNone(project)
					? Session.AbsolutePath.make(process.cwd())
					: undefined;
			const entries = yield* rpc["worktree.list"]({
				...(Option.isNone(project) ? {} : { projectId: project.value }),
				...(directory === undefined ? {} : { directory }),
				...(Option.isNone(sandboxId) ? {} : { sandbox: { id: Sandbox.SandboxInstance.ID.make(sandboxId.value) } }),
			});
			if (json) return yield* writeJson(WorktreeList, entries);
			if (entries.length === 0) {
				yield* writeOut("No git worktrees found.\n");
				return;
			}
			for (const entry of entries) {
				const kind = entry.main ? "main" : "linked";
				const branch = entry.branch ?? (entry.head ? entry.head.slice(0, 7) : "(detached)");
				const flags = [...(entry.locked ? ["locked"] : []), ...(entry.prunable ? ["prunable"] : [])];
				const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
				const space = entry.spaceId === undefined ? "" : ` (${entry.spaceId})`;
				yield* writeOut(`${entry.location}  ${branch}  [${kind}]${suffix}${space}\n`);
			}
		});
		return yield* program.pipe(Service.connect(Option.getOrUndefined(server)), Effect.catch(reportFailure));
	}),
);
