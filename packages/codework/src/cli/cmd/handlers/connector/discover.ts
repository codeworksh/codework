import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.discover,
	Effect.fn("CLI.connector.discover")(function* ({ query, kind, category, refresh, server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const result = yield* api.catalog({
					query: Option.getOrUndefined(query),
					kind: Option.getOrUndefined(kind),
					category: Option.getOrUndefined(category),
					refresh,
				});
				if (json) {
					yield* printJson(result);
					return;
				}
				if (result.connectors.length === 0) {
					yield* writeOut("No matching connectors found.\n");
					return;
				}
				for (const c of result.connectors) {
					const auths = [
						...(c.auth.oauth ? ["oauth"] : []),
						...(c.auth.apikey ? ["apikey"] : []),
						...(c.auth.env ? ["env"] : []),
					].join(", ");
					yield* writeOut(
						`${c.id.padEnd(20)} ${c.name.padEnd(18)} [${c.kinds.join(",")}]  (${auths})  ${c.description}\n`,
					);
				}
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
