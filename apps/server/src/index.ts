import { NodeRuntime } from "@effect/platform-node";
import { Effect, Layer, Schema } from "effect";
import * as Db from "./db.ts";
import * as Server from "./server.ts";

// A shutdown that hangs would leave this process running with nobody left to stop it, so once asked to
// stop it ends within this long whatever is still winding down.
const SHUTDOWN_GRACE_MS = 5000;
for (const signal of ["SIGTERM", "SIGINT"] as const)
	// @effect-diagnostics-next-line globalTimers:off -- raw Node signal handler outside the Effect runtime.
	process.once(signal, () => setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref());

const encodeBootError = Schema.encodeEffect(
	Schema.fromJsonString(
		Schema.Struct({
			type: Schema.Literal("boot-error"),
			code: Db.BootError.fields.code,
			message: Schema.String,
			dbPath: Schema.String,
			backupPath: Schema.optional(Schema.String),
		}),
	),
);

NodeRuntime.runMain(
	Layer.launch(Server.layer).pipe(
		Effect.catchTag("Db.BootError", (error) =>
			encodeBootError({
				type: "boot-error",
				code: error.code,
				message: error.message,
				dbPath: error.dbPath,
				...(error.backupPath === undefined ? {} : { backupPath: error.backupPath }),
			}).pipe(
				Effect.orDie,
				Effect.flatMap((line) =>
					Effect.sync(() => {
						process.stdout.write(`${line}\n`);
						process.exitCode = 1;
					}),
				),
			),
		),
	),
);
