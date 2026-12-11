import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { authenticateConnection, formatConnectionLine, printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.login,
	Effect.fn("CLI.connector.login")(function* ({ ref, apiKey, device, enterprise, browser, server, json }) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const existing = yield* api.get(ref);
				const cat = yield* api.catalog({});
				const spec = cat.connectors.find((c) => c.id === existing.connectorId);
				const updated = yield* authenticateConnection(api, existing, spec, {
					apiKey: Option.getOrUndefined(apiKey),
					device,
					enterpriseUrl: Option.getOrUndefined(enterprise),
					browser,
				});
				if (json) {
					yield* printJson(updated);
					return;
				}
				yield* writeOut(`Authenticated ${formatConnectionLine(updated)}\n`);
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
