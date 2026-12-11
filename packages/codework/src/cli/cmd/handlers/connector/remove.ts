import { Effect } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.remove,
	Effect.fn("CLI.connector.remove")(function* ({ ref, server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const removed = yield* api.remove(ref);
				if (json) {
					yield* printJson({ ref, removed });
					return;
				}
				yield* writeOut(removed ? `Removed ${ref}\n` : `Connection "${ref}" not found\n`);
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
