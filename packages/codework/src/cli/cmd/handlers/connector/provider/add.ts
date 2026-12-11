import type { CustomProviderInput, HeaderInjection } from "@codeworksh/schema/connector";
import { Effect, Option } from "effect";
import * as Runtime from "../../../../../framework/runtime.ts";
import { reportFailure } from "../../../../error.ts";
import { writeOut } from "../../../../output.ts";
import { Cmd } from "../../../cmd.ts";
import { buildModelSpec, isPlainObject, parseAdvanced } from "../custom.ts";
import { formatConnectionLine, printJson, withConnectApi } from "../shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.add.commands.provider,
	Effect.fn("CLI.connector.add.provider")(function* ({
		name,
		baseUrl,
		model,
		protocol,
		apiKey,
		slug,
		label,
		advanced,
		ownership,
		server,
		json,
	}) {
		const program = Effect.gen(function* () {
			const extra =
				Option.isSome(advanced) && advanced.value.trim().length > 0 ? yield* parseAdvanced(advanced.value) : {};
			const custom: CustomProviderInput = {
				kind: "provider",
				name,
				baseUrl,
				protocol,
				models: [buildModelSpec(model, extra)],
				...(typeof extra["icon"] === "string" && extra["icon"].trim().length > 0
					? { icon: extra["icon"].trim() }
					: {}),
				...(typeof extra["description"] === "string" && extra["description"].trim().length > 0
					? { description: extra["description"].trim() }
					: {}),
				...(Array.isArray(extra["allowedHosts"]) && extra["allowedHosts"].length > 0
					? { allowedHosts: extra["allowedHosts"] as ReadonlyArray<string> }
					: {}),
				...(isPlainObject(extra["authHeader"]) ? { authHeader: extra["authHeader"] as HeaderInjection } : {}),
			};

			return yield* withConnectApi(server, (api) =>
				Effect.gen(function* () {
					const created = yield* api.createCustom({
						custom,
						slug: Option.getOrUndefined(slug),
						label: Option.getOrUndefined(label),
						apiKey: Option.getOrUndefined(apiKey) ?? "",
						ownership: Option.getOrUndefined(ownership),
					});
					if (json) {
						yield* printJson(created);
						return;
					}
					yield* writeOut(`Connected ${formatConnectionLine(created)}\n`);
				}),
			);
		});
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
