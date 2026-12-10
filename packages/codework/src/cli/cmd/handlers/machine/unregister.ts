import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as File from "../../../../machine/file.ts";
import * as Relay from "../../../../machine/relay.ts";
import * as Client from "../../../../server/client.ts";
import * as Discovery from "../../../../server/discovery.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

export default Runtime.handler(
	Cmd.commands.machine.commands.unregister,
	Effect.fn("CLI.machine.unregister")(function* () {
		const paths = yield* Service.home(yield* Cmd.spec);
		const registered = Option.match(yield* File.read(paths.home), {
			onNone: () => false,
			onSome: (machine) => machine.relay !== undefined,
		});
		if (!registered) {
			return yield* new InvalidInputError({ message: "This machine is not registered with Relay" });
		}
		// When the home's server is running, unregister through it so open actor connections close immediately.
		const live = yield* Discovery.discover(paths.home);
		const result =
			live === undefined
				? yield* Relay.disconnect(paths.home)
				: yield* Effect.scoped(
						Effect.flatMap(Client.make, (rpc) => rpc["machine.disconnect"]({})).pipe(
							Effect.provide(Client.layer({ url: live.url, token: live.token })),
						),
					).pipe(Effect.catch(() => Relay.disconnect(paths.home)));
		yield* writeOut(
			result.revoked
				? "Unregistered from Relay\n"
				: "Leaving Relay: Relay didn’t confirm, so this machine will retry while its server runs.\n",
		);
	}, Effect.catch(reportFailure)),
);
