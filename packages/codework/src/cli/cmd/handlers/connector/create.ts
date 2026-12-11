import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { authenticateConnection, formatConnectionLine, printJson, withConnectApi } from "./shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.create,
	Effect.fn("CLI.connector.create")(function* ({
		connector,
		name,
		label,
		auth,
		ownership,
		apiKey,
		device,
		enterprise,
		noAuth,
		browser,
		server,
		json,
	}) {
		const program = withConnectApi(server, (api) =>
			Effect.gen(function* () {
				const created = yield* api.create({
					connector,
					slug: Option.getOrUndefined(name),
					label: Option.getOrUndefined(label),
					authType: Option.getOrUndefined(auth),
					ownership: Option.getOrUndefined(ownership),
				});

				let final = created;
				if (!noAuth) {
					const cat = yield* api.catalog({});
					const spec = cat.connectors.find((c) => c.id === created.connectorId);
					final = yield* authenticateConnection(api, created, spec, {
						apiKey: Option.getOrUndefined(apiKey),
						device,
						enterpriseUrl: Option.getOrUndefined(enterprise),
						browser,
					});
				}

				if (json) {
					yield* printJson(final);
					return;
				}
				yield* writeOut(`Connected ${formatConnectionLine(final)}\n`);
			}),
		);
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
