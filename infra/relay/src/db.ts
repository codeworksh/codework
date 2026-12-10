import { LibsqlClient } from "@effect/sql-libsql";
import { Config, String as Str } from "effect";
import { Migrator } from "effect/sql";
import { migrations } from "./migrations.ts";

/**
 * The relay's libSQL database: a `file:` path locally, or a Turso URL (`libsql://` or `https://`, both over
 * HTTP so the same client runs on Workers) with `DATABASE_AUTH_TOKEN`. camelCase fields map to snake_case.
 */
export const layer = LibsqlClient.layerConfig({
	url: Config.String("DATABASE_URL"),
	authToken: Config.Redacted("DATABASE_AUTH_TOKEN").pipe(Config.withDefault(undefined)),
	transformQueryNames: Config.succeed(Str.camelToSnake),
	transformResultNames: Config.succeed(Str.snakeToCamel),
});

/** Applies pending migrations. */
export const migrate = Migrator.make({})({ loader: Migrator.fromRecord(migrations) });
