import { Effect, Option, Schema } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import * as Service from "../../../service.ts";
import { ThreadInfo } from "../../../../server/contract.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import { sessionId, threadFlag } from "../../../ids.ts";
import { Cmd } from "../../cmd.ts";

const Forked = Schema.Struct({ thread: ThreadInfo, text: Schema.optional(Schema.String) });

export default Runtime.handler(
	Cmd.commands.thread.commands.fork,
	Effect.fn("CLI.thread.fork")(function* ({
		session,
		thread,
		at,
		before,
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
			const point = Option.isSome(at)
				? Option.isNone(before)
					? { entryId: at.value }
					: undefined
				: Option.map(before, (entryId) => ({ entryId, mode: "before" as const })).pipe(Option.getOrUndefined);
			if (point === undefined) {
				return yield* new InvalidInputError({ message: "Pass exactly one of --at or --before" });
			}
			const threadId = yield* threadFlag(thread);
			const rpc = yield* Client.make;
			const forked = yield* rpc["thread.fork"]({
				sessionId: id,
				...(threadId === undefined ? {} : { threadId }),
				...point,
				...(worktreeSpec === undefined ? {} : { worktree: worktreeSpec }),
			});
			if (json) return yield* writeJson(Forked, forked);
			yield* writeOut(`${forked.thread.id}\n`);
			if (forked.text !== undefined) yield* writeOut(`\n${forked.text}\n`);
		});

		return yield* program.pipe(Service.connect(Option.getOrUndefined(server)), Effect.catch(reportFailure));
	}),
);
