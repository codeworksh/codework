import { Effect } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { formatConnectionLine, printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.disconnect,
	Effect.fn("CLI.connector.disconnect")(function* ({ ref, server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const item = yield* api.disconnect(ref);
				if (json) {
					yield* printJson(item);
					return;
				}
				yield* writeOut(`Disconnected ${formatConnectionLine(item)}\n`);
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
