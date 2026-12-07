import { shellQuoted } from "@codeworksh/schema/shell";
import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as File from "../../../../machine/file.ts";
import * as Discovery from "../../../../server/discovery.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

export default Runtime.handler(
	Cmd.commands.machine.commands.reset,
	Effect.fn("CLI.machine.reset")(function* () {
		const spec = yield* Cmd.spec;
		const paths = yield* Service.home(spec);
		if ((yield* Discovery.discover(paths.home)) !== undefined) {
			const home = Option.match(spec.home, {
				onNone: () => "",
				onSome: (path) => ` --home ${shellQuoted(path)}`,
			});
			return yield* new InvalidInputError({
				message: `Stop this home's server before resetting its identity: codework service stop${home}`,
			});
		}
		const { previous, machine } = yield* File.reset(paths.home);
		yield* writeOut(
			Option.match(previous, {
				onNone: () => `Reset machine identity to ${machine.id}\n`,
				onSome: (old) => `Reset machine identity from ${old.id} to ${machine.id}\n`,
			}),
		);
	}, Effect.catch(reportFailure)),
);
