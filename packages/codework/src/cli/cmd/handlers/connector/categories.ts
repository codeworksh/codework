import { Effect } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.categories,
	Effect.fn("CLI.connector.categories")(function* ({ server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const result = yield* api.catalog({});
				if (json) {
					yield* printJson(result.categories);
					return;
				}
				for (const cat of result.categories) {
					yield* writeOut(`${cat.id.padEnd(16)} ${cat.name}\n`);
				}
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
