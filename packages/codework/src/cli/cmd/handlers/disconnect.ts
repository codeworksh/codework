import { Effect, Option } from "effect";
import * as Runtime from "../../../framework/runtime.ts";
import * as File from "../../../machine/file.ts";
import * as Relay from "../../../machine/relay.ts";
import { InvalidInputError, reportFailure } from "../../error.ts";
import { writeOut } from "../../output.ts";
import * as Service from "../../service.ts";
import { Cmd } from "../cmd.ts";

export default Runtime.handler(
	Cmd.commands.disconnect,
	Effect.fn("CLI.disconnect")(function* () {
		const paths = yield* Service.home(yield* Cmd.spec);
		const registered = Option.match(yield* File.read(paths.home), {
			onNone: () => false,
			onSome: (machine) => machine.relay !== undefined,
		});
		if (!registered) {
			return yield* new InvalidInputError({ message: "This machine is not connected to Relay" });
		}
		const result = yield* Relay.disconnect(paths.home);
		yield* writeOut(
			result.revoked
				? "Disconnected from Relay\n"
				: "Leaving Relay: Relay didn’t confirm, so this machine will retry while its server runs.\n",
		);
	}, Effect.catch(reportFailure)),
);
