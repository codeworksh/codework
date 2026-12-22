import { Sandbox, Session } from "@codeworksh/harness/effect";
import { Effect, Option, Path, Schema } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

const RemoveOutput = Schema.Struct({ removed: Schema.Boolean });

const looksLikePath = (value: string) =>
	value.startsWith("/") || value.startsWith("./") || value.startsWith("../") || value === "." || value.includes("/");

export default Runtime.handler(
	Cmd.commands.worktree.commands.remove,
	Effect.fn("CLI.worktree.remove")(function* ({ target, force, deleteBranch, sandboxId, json, server }) {
		const path = yield* Path.Path;
		const program = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const isPath = looksLikePath(target);
			const result = yield* rpc["worktree.remove"]({
				...(isPath
					? { directory: Session.AbsolutePath.make(path.resolve(process.cwd(), target)) }
					: { spaceId: target }),
				...(force ? { force: true } : {}),
				...(deleteBranch ? { deleteBranch: true } : {}),
				...(Option.isNone(sandboxId) ? {} : { sandbox: { id: Sandbox.SandboxInstance.ID.make(sandboxId.value) } }),
			});
			if (json) return yield* writeJson(RemoveOutput, result);
			yield* writeOut(result.removed ? `Removed worktree ${target}\n` : `Worktree ${target} was not removed\n`);
		});
		return yield* program.pipe(Service.connect(Option.getOrUndefined(server)), Effect.catch(reportFailure));
	}),
);
