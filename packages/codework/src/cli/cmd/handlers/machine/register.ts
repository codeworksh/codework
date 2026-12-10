import { Machine } from "@codeworksh/schema/machine";
import { shellQuoted } from "@codeworksh/schema/shell";
import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as MachineRelay from "../../../../machine/relay.ts";
import * as Discovery from "../../../../server/discovery.ts";
import { reportFailure } from "../../../error.ts";
import { writeError, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

export default Runtime.handler(
	Cmd.commands.machine.commands.register,
	Effect.fn("CLI.machine.register")(
		function* ({ machineId }) {
			const spec = yield* Cmd.spec;
			const paths = yield* Service.home(spec);
			const connected = yield* MachineRelay.connect({
				home: paths.home,
				machineId: Option.getOrUndefined(machineId),
				onCode: (code, { fingerprint, endpointId }) =>
					writeOut(`Approve this machine in the CodeWork app with code ${code}\n`).pipe(
						Effect.andThen(writeError(`machine key: ${fingerprint}\n`)),
						Effect.andThen(writeError(`endpoint id: ${endpointId}\n`)),
					),
			});
			yield* writeOut(`Registered machine ${connected.machineId}\n`);
			// Relay sees a machine online while its server runs; say how when it doesn't yet.
			if ((yield* Discovery.discover(paths.home)) === undefined) {
				const home = Option.match(spec.home, {
					onNone: () => "",
					onSome: (path) => ` --home ${shellQuoted(path)}`,
				});
				yield* writeOut(`It shows online once its server runs: codework service start${home}\n`);
			}
		},
		Effect.catchReason("HttpClientError", "TransportError", (reason) =>
			Effect.fail(
				new Machine.ConnectError({
					message: `Can't reach Relay servers at ${new URL(reason.request.url).origin}; check your connection, then run codework machine register again`,
				}),
			),
		),
		Effect.provide(MachineRelay.Client.layer),
		Effect.catch(reportFailure),
	),
);
