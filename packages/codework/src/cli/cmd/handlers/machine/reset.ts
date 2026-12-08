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
	Effect.fn("CLI.machine.reset")(function* ({ force }) {
		const spec = yield* Cmd.spec;
		const paths = yield* Service.home(spec);
		const home = Option.match(spec.home, {
			onNone: () => "",
			onSome: (path) => ` --home ${shellQuoted(path)}`,
		});
		if ((yield* Discovery.discover(paths.home)) !== undefined) {
			return yield* new InvalidInputError({
				message: `Stop this home's server before resetting its identity: codework service stop${home}`,
			});
		}
		const existing = yield* File.read(paths.home);
		if (Option.isSome(existing) && !force) {
			return yield* new InvalidInputError({
				message: `This home already has machine identity ${existing.value.id}. Resetting replaces its id and identity key, clears any local Relay registration, and unpairs all devices. Re-run with --force: codework machine reset --force${home}`,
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
