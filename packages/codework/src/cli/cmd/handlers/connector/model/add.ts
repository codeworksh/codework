import { Effect, Option } from "effect";
import * as Runtime from "../../../../../framework/runtime.ts";
import { reportFailure } from "../../../../error.ts";
import { writeOut } from "../../../../output.ts";
import { Cmd } from "../../../cmd.ts";
import { buildModelSpec, customProviderFromSummary, parseAdvanced } from "../custom.ts";
import { ConnectCliError, formatConnectionLine, printJson, withConnectApi } from "../shared.ts";

export default Runtime.handler(
	Cmd.commands.connector.commands.add.commands.model,
	Effect.fn("CLI.connector.add.model")(function* ({ ref, model, advanced, server, json }) {
		const program = Effect.gen(function* () {
			const extra =
				Option.isSome(advanced) && advanced.value.trim().length > 0 ? yield* parseAdvanced(advanced.value) : {};
			const nextModel = buildModelSpec(model, extra);
			if (nextModel.id.length === 0) {
				return yield* new ConnectCliError({ message: "Model id cannot be empty" });
			}

			return yield* withConnectApi(server, (api) =>
				Effect.gen(function* () {
					const existing = yield* api.get(ref);
					const currentModels = existing.spec?.capabilities.provider?.models ?? [];
					if (currentModels.some((entry) => entry.id === nextModel.id)) {
						return yield* new ConnectCliError({
							message: `Model "${nextModel.id}" is already added to ${existing.uid}`,
						});
					}
					const custom = yield* customProviderFromSummary(existing, [...currentModels, nextModel], extra);
					const updated = yield* api.updateCustom({ ref: existing.id, custom });
					if (json) {
						yield* printJson(updated);
						return;
					}
					yield* writeOut(`Added ${nextModel.name ?? nextModel.id} to ${formatConnectionLine(updated)}\n`);
				}),
			);
		});
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
