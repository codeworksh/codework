import { Sandbox, Session } from "@codeworksh/harness/effect";
import { Effect, Option, Path, Schema } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { SpaceInfo } from "../../../../server/contract.ts";
import { reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

const RefreshOutput = Schema.Struct({ spaces: Schema.Array(SpaceInfo) });

export default Runtime.handler(
	Cmd.commands.worktree.commands.refresh,
	Effect.fn("CLI.worktree.refresh")(function* ({ project, cwd, sandboxId, json, server }) {
		const path = yield* Path.Path;
		const program = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const directory = Option.isSome(cwd)
				? Session.AbsolutePath.make(path.resolve(process.cwd(), cwd.value))
				: Option.isNone(project)
					? Session.AbsolutePath.make(process.cwd())
					: undefined;
			const result = yield* rpc["worktree.refresh"]({
				...(Option.isNone(project) ? {} : { projectId: project.value }),
				...(directory === undefined ? {} : { directory }),
				...(Option.isNone(sandboxId) ? {} : { sandbox: { id: Sandbox.SandboxInstance.ID.make(sandboxId.value) } }),
			});
			if (json) return yield* writeJson(RefreshOutput, result);
			for (const space of result.spaces) {
				yield* writeOut(`${space.location}  [${space.kind}]  (${space.id})\n`);
			}
		});
		return yield* program.pipe(Service.connect(Option.getOrUndefined(server)), Effect.catch(reportFailure));
	}),
);
