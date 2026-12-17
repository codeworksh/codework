import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Prefs as PrefsSchema } from "@codeworksh/contract";

const PrefsText = Schema.fromJsonString(PrefsSchema);
const decodePrefs = Schema.decodeUnknownEffect(PrefsText);
const encodePrefs = Schema.encodeEffect(PrefsText);

/** Singleton shell preferences handlers. */
export const handlers = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;

	return {
		"prefs.get": () =>
			sql<{ readonly value: string }>`SELECT value FROM prefs WHERE id = 1`.pipe(
				Effect.flatMap((rows) =>
					rows.length === 0
						? Effect.succeed(null)
						: decodePrefs(rows[0]!.value).pipe(Effect.orElseSucceed(() => null)),
				),
				Effect.orDie,
			),

		"prefs.put": Effect.fn("prefs.put")(function* (value: PrefsSchema) {
			const updated = yield* Clock.currentTimeMillis;
			const text = yield* encodePrefs(value).pipe(Effect.orDie);
			yield* sql`
				INSERT INTO prefs (id, value, updated)
				VALUES (1, ${text}, ${updated})
				ON CONFLICT (id) DO UPDATE SET
					value = excluded.value,
					updated = excluded.updated
			`.pipe(Effect.orDie);
		}),
	};
});

export * as Prefs from "./prefs.ts";
