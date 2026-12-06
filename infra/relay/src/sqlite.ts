import { Effect, Schedule } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

// SQLite has no timestamp type. Times are UTC ISO-8601 text with milliseconds, the format of
// Date#toISOString, so comparing the text compares the times and a row's value is already the wire value.
const iso = "'%Y-%m-%dT%H:%M:%fZ'";

/** The column default for a creation time. */
export const nowDefault = `DEFAULT (strftime(${iso}, 'now'))`;

/** The database's current time, in the stored format. */
export const now = (sql: SqlClient.SqlClient) => sql.literal(`strftime(${iso}, 'now')`);

/** The database's current time moved by `seconds`, which may be negative. */
export const fromNow = (sql: SqlClient.SqlClient, seconds: number) =>
	sql`strftime(${sql.literal(iso)}, 'now', ${`${seconds} seconds`})`;

/**
 * Ids are UUID text, and text compares exactly, so ids from requests are lowercased before they reach
 * a query.
 */
export const uuid = (id: string) => id.toLowerCase();

/** SQLite returns booleans as 0 and 1. */
export const bool = (value: unknown) => value === 1 || value === true;

const isTransientSqlError = (error: unknown): boolean => {
	if (typeof error !== "object" || error === null || !("_tag" in error) || error._tag !== "SqlError") return false;
	const reason = (error as SqlError.SqlError).reason;
	return (
		reason._tag === "LockTimeoutError" || reason._tag === "ConnectionError" || reason._tag === "StatementTimeoutError"
	);
};

/** Retries transient SQLite write-lock contention (`SQLITE_BUSY`) and HTTP transport blips. */
export const retryTransient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.retry({
			times: 3,
			schedule: Schedule.exponential("25 millis").pipe(Schedule.jittered),
			while: isTransientSqlError,
		}),
	);
