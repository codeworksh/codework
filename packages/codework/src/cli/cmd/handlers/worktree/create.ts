import { Sandbox, Session } from "@codeworksh/harness/effect";
import { Effect, Option, Path } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { WorktreeCreated } from "../../../../server/contract.ts";
import { reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

export default Runtime.handler(
	Cmd.commands.worktree.commands.create,
	Effect.fn("CLI.worktree.create")(function* ({
		name,
		base,
		branch,
		cwd,
		startFromRemote,
		attachExisting,
		sandboxId,
		json,
		server,
	}) {
		const path = yield* Path.Path;
		const program = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const directory = Session.AbsolutePath.make(
				Option.isSome(cwd) ? path.resolve(process.cwd(), cwd.value) : process.cwd(),
			);
			const hostDir = Option.isNone(sandboxId) ? directory : Session.AbsolutePath.make(process.cwd());
			const created = yield* rpc["worktree.create"]({
				directory,
				hostDir,
				...(Option.isNone(name) ? {} : { name: name.value }),
				...(Option.isNone(base) ? {} : { baseRef: base.value }),
				...(Option.isNone(branch) ? {} : { branch: branch.value }),
				...(startFromRemote ? { startFromRemote: true } : {}),
				...(attachExisting ? { attachExisting: true } : {}),
				...(Option.isNone(sandboxId) ? {} : { sandbox: { id: Sandbox.SandboxInstance.ID.make(sandboxId.value) } }),
			});
			if (json) return yield* writeJson(WorktreeCreated, created);
			const branchInfo = created.branch === undefined ? "" : ` (${created.branch})`;
			yield* writeOut(`Created worktree ${created.directory}${branchInfo} [${created.spaceId}]\n`);
		});
		return yield* program.pipe(Service.connect(Option.getOrUndefined(server)), Effect.catch(reportFailure));
	}),
);
