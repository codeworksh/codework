import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { formatConnectionLine, printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.list,
	Effect.fn("CLI.connector.list")(function* ({ kind, connector, includeEnv, server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const items = yield* api.list({
					kind: Option.getOrUndefined(kind),
					connectorId: Option.getOrUndefined(connector),
					includeEnv,
				});
				if (json) {
					yield* printJson(items);
					return;
				}
				if (items.length === 0) {
					yield* writeOut("No connections configured. Run `codework connector discover` to browse connectors.\n");
					return;
				}
				for (const item of items) {
					yield* writeOut(`${formatConnectionLine(item)}\n`);
				}
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
