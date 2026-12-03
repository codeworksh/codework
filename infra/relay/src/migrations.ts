import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Migrations ship as code (Migrator.fromRecord), keyed "YYYYMMDD<2-digit counter>_<label>": ten digits,
// because Postgres stores the id as a 32-bit integer. Only the numeric prefix orders them, and it must be
// greater than every id already applied.
export const migrations = {
	"2026112901_init": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// One row per person, keyed by the auth vendor's subject so a vendor switch migrates users only.
		// Email and name are for display: a new subject may arrive with an email the relay has seen.
		yield* sql`
			CREATE TABLE account (
				id         uuid PRIMARY KEY DEFAULT uuidv7(),
				auth_id    text NOT NULL UNIQUE,
				email      text NOT NULL,
				name       text,
				created_at timestamptz NOT NULL DEFAULT now()
			)
		`;
		yield* sql`
			CREATE TABLE workspace (
				id         uuid PRIMARY KEY DEFAULT uuidv7(),
				slug       text NOT NULL,
				name       text NOT NULL,
				account_id uuid NOT NULL REFERENCES account(id),
				created_at timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT workspace_account_slug UNIQUE (account_id, slug)
			)
		`;
		yield* sql`
			CREATE TABLE member (
				workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
				account_id   uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				role         text NOT NULL,
				created_at   timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (workspace_id, account_id)
			)
		`;
		yield* sql`CREATE INDEX member_account ON member (account_id)`;

		// One row per registered machine, keyed by its UUID. Its identity key proves who speaks for it
		// and also serves as its Iroh endpoint id. Deregistering sets revoked_at and deletes its links,
		// while keeping the row so the machine id keeps its owner and can be reclaimed with --machine-id.
		yield* sql`
			CREATE TABLE machine (
				id              uuid PRIMARY KEY,
				source          text NOT NULL CHECK (source IN ('generated', 'flag')),
				local_host_name text NOT NULL,
				given_name      text,
				os              text NOT NULL,
				arch            text NOT NULL,
				version         text NOT NULL,
				iroh_relay_url  text,
				account_id      uuid NOT NULL REFERENCES account(id),
				key             jsonb NOT NULL,
				key_id          text NOT NULL UNIQUE,
				endpoint_id     text NOT NULL UNIQUE,
				last_seen_at    timestamptz,
				created_at      timestamptz NOT NULL DEFAULT now(),
				revoked_at      timestamptz
			)
		`;
		yield* sql`CREATE INDEX machine_account ON machine (account_id)`;

		// Shared workspace links to registered machines. Personal ('local') workspaces never hold links.
		yield* sql`
			CREATE TABLE link (
				workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
				machine_id   uuid NOT NULL REFERENCES machine(id) ON DELETE CASCADE,
				linked_by    uuid NOT NULL REFERENCES account(id),
				created_at   timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (workspace_id, machine_id)
			)
		`;
		yield* sql`CREATE INDEX link_machine ON link (machine_id)`;

		// A registration in flight, signed with the machine's identity key. Approval marks the row;
		// the machine's next signed poll activates the registration so a key nobody holds never replaces
		// a live machine. seen_at is the poll's lease.
		yield* sql`
			CREATE TABLE pairing (
				id          uuid PRIMARY KEY DEFAULT uuidv7(),
				user_code   text NOT NULL UNIQUE,
				machine     jsonb NOT NULL,
				key         jsonb NOT NULL,
				key_id      text NOT NULL,
				endpoint_id text NOT NULL,
				status      text NOT NULL CHECK (status IN ('pending', 'approved', 'active', 'superseded')),
				approved_by uuid REFERENCES account(id),
				connected   jsonb,
				seen_at     timestamptz NOT NULL DEFAULT now(),
				expires_at  timestamptz NOT NULL,
				created_at  timestamptz NOT NULL DEFAULT now()
			)
		`;
		yield* sql`CREATE INDEX pairing_key_id ON pairing (key_id)`;

		// Proven desktop device keys bound to an account via signed JWS (sub === caller.accountId).
		yield* sql`
			CREATE TABLE device_key (
				endpoint_id text PRIMARY KEY,
				account_id  uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				expires_at  timestamptz NOT NULL
			)
		`;
		yield* sql`CREATE INDEX device_key_account ON device_key (account_id)`;

		// Per-account relay allowlist for unlinked machines. Admitted to iroh-relay only; acts for nobody.
		yield* sql`
			CREATE TABLE vouch (
				account_id  uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
				endpoint_id text NOT NULL,
				expires_at  timestamptz NOT NULL,
				PRIMARY KEY (account_id, endpoint_id)
			)
		`;
		yield* sql`CREATE INDEX vouch_endpoint ON vouch (endpoint_id)`;

		// Signed requests that change state carry a jti accepted once, across every relay instance.
		yield* sql`
			CREATE TABLE assertion (
				jti        text PRIMARY KEY,
				expires_at timestamptz NOT NULL
			)
		`;
	}),
};
