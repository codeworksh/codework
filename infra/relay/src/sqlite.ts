import type { SqlClient } from "effect/sql";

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
 * Ids are UUID text. Postgres's uuid type folded case on the way in; text compares exactly, so ids from
 * requests are lowercased before they reach a query.
 */
export const uuid = (id: string) => id.toLowerCase();

/** SQLite returns booleans as 0 and 1. */
export const bool = (value: unknown) => value === 1 || value === true;
