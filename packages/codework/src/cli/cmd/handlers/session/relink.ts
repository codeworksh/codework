import { Sandbox } from "@codeworksh/harness/effect";
import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import * as Service from "../../../service.ts";
import { ThreadInfo } from "../../../../server/contract.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import { sessionId, threadFlag } from "../../../ids.ts";
import { Cmd } from "../../cmd.ts";

export default Runtime.handler(
	Cmd.commands.session.commands.relink,
	Effect.fn("CLI.session.relink")(function* ({
		session,
		thread,
		directory,
		sandboxId,
		worktree,
		worktreeName,
		base,
		branch,
		startFromRemote,
		attachExisting,
		json,
		server,
	}) {
		if (
			!worktree &&
			(Option.isSome(worktreeName) ||
				Option.isSome(base) ||
				Option.isSome(branch) ||
				startFromRemote ||
				attachExisting)
		) {
			return yield* new InvalidInputError({
				message: "--worktree-name, --base, --branch, --start-from-remote, and --attach-existing require --worktree",
			});
		}
		const worktreeSpec = worktree
			? {
					...(Option.isNone(base) ? {} : { baseRef: base.value }),
					...(Option.isNone(branch) ? {} : { branch: branch.value }),
					...(Option.isNone(worktreeName) ? {} : { name: worktreeName.value }),
					...(startFromRemote ? { startFromRemote: true } : {}),
					...(attachExisting ? { attachExisting: true } : {}),
				}
			: undefined;
		const id = yield* sessionId(session);
		const program = Effect.gen(function* () {
			const threadId = yield* threadFlag(thread);
			const rpc = yield* Client.make;
			const info = yield* rpc["session.relink"]({
				sessionId: id,
				...(threadId === undefined ? {} : { threadId }),
				...(Option.isNone(sandboxId) ? {} : { sandbox: { id: Sandbox.SandboxInstance.ID.make(sandboxId.value) } }),
				...(Option.isNone(directory) ? {} : { directory: directory.value }),
				...(worktreeSpec === undefined ? {} : { worktree: worktreeSpec }),
			});
			if (json) return yield* writeJson(ThreadInfo, info);
			// Without `--thread` the session's default moved; a thread with its own placement stays put.
			yield* writeOut(
				threadId === undefined
					? `Moved ${info.session.id} to ${info.session.directory}\n`
					: `Moved thread ${info.id} of ${info.session.id} to ${info.placement?.directory ?? info.session.directory}\n`,
			);
		});

		return yield* program.pipe(Service.connect(Option.getOrUndefined(server)), Effect.catch(reportFailure));
	}),
);
