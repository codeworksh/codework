import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { nowDefault } from "./sqlite.ts";

// Migrations ship as code (Migrator.fromRecord), keyed "YYYYMMDD<2-digit counter>_<label>". Only the
// numeric prefix orders them, and it must be greater than every id already applied.
//
// SQLite types, as db.ts describes: ids are UUID text the relay generates (uuidv7), JSON is text checked
// with json_valid, and times are ISO-8601 UTC text. STRICT makes a value of the wrong type an error.
export const migrations = {
	"2026120401_init": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// One row per person, keyed by the auth vendor's subject so a vendor switch migrates users only.
		// Email and name are for display: a new subject may arrive with an email the relay has seen.
		yield* sql`
			CREATE TABLE account (
				id         TEXT NOT NULL PRIMARY KEY,
				auth_id    TEXT NOT NULL UNIQUE,
				email      TEXT NOT NULL,
				name       TEXT,
				created_at TEXT NOT NULL ${sql.literal(nowDefault)}
			) STRICT
		`;
		yield* sql`
			CREATE TABLE workspace (
				id         TEXT NOT NULL PRIMARY KEY,
				slug       TEXT NOT NULL,
				name       TEXT NOT NULL,
				account_id TEXT NOT NULL REFERENCES account(id),
				created_at TEXT NOT NULL ${sql.literal(nowDefault)},
				CONSTRAINT workspace_account_slug UNIQUE (account_id, slug)
			) STRICT
		`;
		yield* sql`
			CREATE TABLE member (
				workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
				account_id   TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				role         TEXT NOT NULL,
				created_at   TEXT NOT NULL ${sql.literal(nowDefault)},
				PRIMARY KEY (workspace_id, account_id)
			) STRICT
		`;
		yield* sql`CREATE INDEX member_account ON member (account_id)`;

		// One row per registered machine, keyed by its UUID. Its identity key proves who speaks for it
		// and also serves as its Iroh endpoint id. Deregistering sets revoked_at and deletes its links,
		// while keeping the row so the machine id keeps its owner and can be reclaimed with --machine-id.
		yield* sql`
			CREATE TABLE machine (
				id              TEXT NOT NULL PRIMARY KEY,
				source          TEXT NOT NULL CHECK (source IN ('generated', 'flag')),
				local_host_name TEXT NOT NULL,
				given_name      TEXT,
				os              TEXT NOT NULL,
				arch            TEXT NOT NULL,
				version         TEXT NOT NULL,
				iroh_relay_url  TEXT,
				account_id      TEXT NOT NULL REFERENCES account(id),
				key             TEXT NOT NULL CHECK (json_valid(key)),
				key_id          TEXT NOT NULL UNIQUE,
				endpoint_id     TEXT NOT NULL UNIQUE,
				last_seen_at    TEXT,
				created_at      TEXT NOT NULL ${sql.literal(nowDefault)},
				revoked_at      TEXT
			) STRICT
		`;
		yield* sql`CREATE INDEX machine_account ON machine (account_id)`;

		// Shared workspace links to registered machines. Personal ('local') workspaces never hold links.
		yield* sql`
			CREATE TABLE link (
				workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
				machine_id   TEXT NOT NULL REFERENCES machine(id) ON DELETE CASCADE,
				linked_by    TEXT NOT NULL REFERENCES account(id),
				created_at   TEXT NOT NULL ${sql.literal(nowDefault)},
				PRIMARY KEY (workspace_id, machine_id)
			) STRICT
		`;
		yield* sql`CREATE INDEX link_machine ON link (machine_id)`;

		// A registration in flight, signed with the machine's identity key. Approval marks the row;
		// the machine's next signed poll activates the registration so a key nobody holds never replaces
		// a live machine. seen_at is the poll's lease.
		yield* sql`
			CREATE TABLE pairing (
				id          TEXT NOT NULL PRIMARY KEY,
				user_code   TEXT NOT NULL UNIQUE,
				machine     TEXT NOT NULL CHECK (json_valid(machine)),
				key         TEXT NOT NULL CHECK (json_valid(key)),
				key_id      TEXT NOT NULL,
				endpoint_id TEXT NOT NULL,
				status      TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'active', 'superseded')),
				approved_by TEXT REFERENCES account(id),
				connected   TEXT CHECK (json_valid(connected)),
				seen_at     TEXT NOT NULL ${sql.literal(nowDefault)},
				expires_at  TEXT NOT NULL,
				created_at  TEXT NOT NULL ${sql.literal(nowDefault)}
			) STRICT
		`;
		yield* sql`CREATE INDEX pairing_key_id ON pairing (key_id)`;

		// Proven desktop device keys bound to an account via signed JWS (sub === caller.accountId).
		yield* sql`
			CREATE TABLE devkey (
				endpoint_id TEXT NOT NULL PRIMARY KEY,
				account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				expires_at  TEXT NOT NULL
			) STRICT
		`;
		yield* sql`CREATE INDEX devkey_account ON devkey (account_id)`;

		// Per-account relay allowlist for unlinked machines. Admitted to iroh-relay only; acts for nobody.
		yield* sql`
			CREATE TABLE vouch (
				account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				endpoint_id TEXT NOT NULL,
				expires_at  TEXT NOT NULL,
				PRIMARY KEY (account_id, endpoint_id)
			) STRICT
		`;
		yield* sql`CREATE INDEX vouch_endpoint ON vouch (endpoint_id)`;

		// Signed requests that change state carry a jti accepted once, across every relay instance.
		yield* sql`
			CREATE TABLE assertion (
				jti        TEXT NOT NULL PRIMARY KEY,
				expires_at TEXT NOT NULL
			) STRICT
		`;
	}),
	"2026120701_invites": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// Email-only workspace invitations. Role and status are validated in application code rather than DB CHECKs.
		yield* sql`
			CREATE TABLE invite (
				id           TEXT NOT NULL PRIMARY KEY,
				workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
				email        TEXT NOT NULL,
				role         TEXT NOT NULL,
				invited_by   TEXT NOT NULL REFERENCES account(id),
				status       TEXT NOT NULL,
				expires_at   TEXT NOT NULL,
				created_at   TEXT NOT NULL ${sql.literal(nowDefault)},
				resolved_at  TEXT,
				resolved_by  TEXT REFERENCES account(id)
			) STRICT
		`;
		yield* sql`
			CREATE UNIQUE INDEX invite_workspace_email_pending
			ON invite (workspace_id, email)
			WHERE status = 'pending'
		`;
		yield* sql`
			CREATE INDEX invite_email_pending
			ON invite (email)
			WHERE status = 'pending'
		`;
	}),
	"2026120801_invite_resend_cooldown": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		yield* sql`ALTER TABLE invite ADD COLUMN last_sent_at TEXT`;
		yield* sql`UPDATE invite SET last_sent_at = created_at WHERE last_sent_at IS NULL`;
	}),
	"2026120802_device_code_binding": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		yield* sql`ALTER TABLE pairing ADD COLUMN requested_by TEXT REFERENCES account(id)`;
		yield* sql`ALTER TABLE pairing ADD COLUMN challenge TEXT`;
		yield* sql`ALTER TABLE pairing ADD COLUMN request_ip TEXT`;

		yield* sql`
			CREATE TABLE registration_challenge (
				challenge  TEXT NOT NULL PRIMARY KEY,
				account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				expires_at TEXT NOT NULL,
				used_at    TEXT,
				created_at TEXT NOT NULL ${sql.literal(nowDefault)}
			) STRICT
		`;
		yield* sql`CREATE INDEX registration_challenge_expires ON registration_challenge (expires_at)`;

		yield* sql`
			CREATE TABLE rate_limit (
				bucket   TEXT NOT NULL PRIMARY KEY,
				count    INTEGER NOT NULL,
				reset_at TEXT NOT NULL
			) STRICT
		`;
		yield* sql`CREATE INDEX rate_limit_reset ON rate_limit (reset_at)`;
	}),
	"2026120901_indexes_and_pairing_machine_id": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// Promote machine_id to a normalized indexed column so registration and activation never scan JSON.
		yield* sql`ALTER TABLE pairing ADD COLUMN machine_id TEXT`;
		yield* sql`UPDATE pairing SET machine_id = lower(machine->>'id') WHERE machine_id IS NULL`;
		yield* sql`CREATE INDEX pairing_machine_status ON pairing (machine_id, status)`;
		yield* sql`CREATE INDEX pairing_expires ON pairing (expires_at)`;
		yield* sql`CREATE INDEX assertion_expires ON assertion (expires_at)`;
		yield* sql`CREATE INDEX devkey_expires ON devkey (expires_at)`;
		// Covering index for /v1/iroh/auth so expired vouches are filtered without table lookups.
		yield* sql`DROP INDEX IF EXISTS vouch_endpoint`;
		yield* sql`CREATE INDEX vouch_endpoint_expires ON vouch (endpoint_id, expires_at)`;
	}),
};
