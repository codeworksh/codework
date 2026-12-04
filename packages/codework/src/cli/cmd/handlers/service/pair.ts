import { Effect } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { reportFailure } from "../../../error.ts";
import { writeError, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

export default Runtime.handler(
	Cmd.commands.service.commands.pair,
	Effect.fn("CLI.service.pair")(function* () {
		const { code, fingerprint, endpointId, irohRelayUrl } = yield* Effect.flatMap(Client.make, (rpc) =>
			rpc["device.pair"]({}),
		).pipe(Service.connect());
		yield* writeOut(`${code}\n`);
		yield* writeError(`machine key: ${fingerprint}\n`);
		yield* writeError(`endpoint id: ${endpointId}\n`);
		if (irohRelayUrl !== null) yield* writeError(`iroh relay: ${irohRelayUrl}\n`);
		yield* writeError("note: this code gives the computer that uses it full access to this machine\n");
	}, Effect.catch(reportFailure)),
);
