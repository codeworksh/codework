import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { type DockDefault, PaneDock } from "@codeworksh/contract";

const DockText = Schema.fromJsonString(PaneDock);

const Rows = Schema.Array(
	Schema.Struct({
		context: Schema.String,
		rp: DockText,
		bp: DockText,
	}),
);
const decodeRows = Schema.decodeUnknownEffect(Rows);
const encodeDock = Schema.encodeEffect(DockText);

/** Per-context RP/BP dock default handlers. */
export const handlers = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;

	return {
		"dock.list": () =>
			sql`SELECT context, rp, bp FROM dock ORDER BY context`.pipe(
				Effect.flatMap(decodeRows),
				Effect.map((rows): ReadonlyArray<DockDefault> => rows),
				Effect.orDie,
			),

		"dock.put": Effect.fn("dock.put")(function* (input: DockDefault) {
			const updated = yield* Clock.currentTimeMillis;
			const rp = yield* encodeDock(input.rp).pipe(Effect.orDie);
			const bp = yield* encodeDock(input.bp).pipe(Effect.orDie);
			yield* sql`
				INSERT INTO dock (context, rp, bp, updated)
				VALUES (${input.context}, ${rp}, ${bp}, ${updated})
				ON CONFLICT (context) DO UPDATE SET
					rp = excluded.rp,
					bp = excluded.bp,
					updated = excluded.updated
			`.pipe(Effect.orDie);
		}),
	};
});

export * as Dock from "./dock.ts";
