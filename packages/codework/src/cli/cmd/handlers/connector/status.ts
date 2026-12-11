import { Effect } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { formatConnectionLine, printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.status,
	Effect.fn("CLI.connector.status")(function* ({ ref, server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const item = yield* api.get(ref);
				if (json) {
					yield* printJson(item);
					return;
				}
				yield* writeOut(`${formatConnectionLine(item)}\n`);
				yield* writeOut(`  id: ${item.id}\n`);
				yield* writeOut(`  connector: ${item.connectorId}\n`);
				yield* writeOut(`  kinds: ${item.kinds.join(", ")}\n`);
				if (item.lastError) yield* writeOut(`  error: ${item.lastError}\n`);
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
