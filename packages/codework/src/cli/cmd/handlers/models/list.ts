import { Model } from "@codeworksh/aikit";
import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { effectiveCatalog } from "./catalog.ts";

const VALID_CAPABILITIES = new Set<string>(["all", ...Object.values(Model.CapabilityEnum)]);

const matchesCapability = (model: Model.Info, capability: string): boolean =>
	capability === "all" || Model.hasCapability(model, capability as Model.Capability);

export default Runtime.handler(
	Cmd.commands.models,
	Effect.fn("CLI.models.list")(function* ({ provider, capability }) {
		const program = Effect.gen(function* () {
			const cap = Option.getOrElse(capability, () => "all");
			if (!VALID_CAPABILITIES.has(cap)) {
				return yield* new InvalidInputError({
					message: `unknown capability "${cap}" (expected: chat, decision, image, all)`,
				});
			}
			const catalog = yield* effectiveCatalog;
			if (Option.isSome(provider)) {
				const providerId = provider.value;
				if (!Object.hasOwn(catalog, providerId)) {
					return yield* new InvalidInputError({
						message: `provider "${providerId}" is not in the catalog\nhint: run \`codework models providers\``,
					});
				}
				const sorted = Object.entries(catalog[providerId] ?? {})
					.filter(([, model]) => matchesCapability(model, cap))
					.map(([modelId]) => modelId)
					.sort((a, b) => a.localeCompare(b));
				yield* writeOut(sorted.map((modelId) => `${providerId}/${modelId}\n`).join(""));
				return;
			}

			const lines: string[] = [];
			const providers = Object.keys(catalog).sort((a, b) => a.localeCompare(b));
			for (const providerId of providers) {
				const providerModels = Object.entries(catalog[providerId] ?? {})
					.filter(([, model]) => matchesCapability(model, cap))
					.map(([modelId]) => modelId)
					.sort((a, b) => a.localeCompare(b));
				for (const modelId of providerModels) {
					lines.push(`${providerId}/${modelId}\n`);
				}
			}
			yield* writeOut(lines.join(""));
		});

		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
