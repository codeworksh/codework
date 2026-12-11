import { Effect } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { effectiveCatalog } from "./catalog.ts";

export default Runtime.handler(
	Cmd.commands.models.commands.providers,
	Effect.fn("CLI.models.providers")(function* () {
		const program = Effect.gen(function* () {
			const catalog = yield* effectiveCatalog;
			const sorted = Object.keys(catalog).sort((a, b) => a.localeCompare(b));
			yield* writeOut(sorted.map((providerId) => `${providerId}\n`).join(""));
		});

		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
