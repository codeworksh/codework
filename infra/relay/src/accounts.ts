import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { uuidv7 } from "uuidv7";
import { Relay } from "@codeworksh/schema/relay";
import { Clerk } from "./clerk.ts";
import * as Slug from "./slug.ts";
import { retryTransient } from "./sqlite.ts";

/** People and the workspaces they belong to. */
export class Accounts extends Context.Service<
	Accounts,
	{
		/** The person's account, creating it and its personal workspace on first sight without listing workspaces. */
		readonly ensureAccount: (
			authId: string,
			personalWorkspaceName?: string,
		) => Effect.Effect<Relay.Account, Relay.Unavailable>;
		/** The person's account and workspaces, creating the account and its personal workspace on first sight. */
		readonly ensure: (authId: string, personalWorkspaceName?: string) => Effect.Effect<Relay.Me, Relay.Unavailable>;
		/** A new team workspace the person owns. */
		readonly createWorkspace: (
			authId: string,
			name: string,
		) => Effect.Effect<Relay.Workspace, Relay.BadRequest | Relay.Unavailable>;
	}
>()("@codeworksh/relay/accounts") {
	static readonly layer = Layer.effect(
		Accounts,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const clerk = yield* Clerk;

			const find = (authId: string) =>
				retryTransient(
					sql<{ readonly id: string; readonly email: string; readonly name: string | null }>`
						SELECT id, email, name FROM account WHERE auth_id = ${authId}
					`,
				).pipe(Effect.map((rows) => rows[0]));

			// Concurrent first calls both reach the insert. Write transactions run one at a time, so the later one
			// finds the auth_id taken and inserts nothing, and exactly one personal workspace (`local`) is created.
			const create = Effect.fn("Accounts.create")(function* (authId: string, personalWorkspaceName?: string) {
				const profile = yield* clerk.profile(authId);
				const workspaceName = personalWorkspaceName ?? Relay.DEFAULT_PERSONAL_WORKSPACE_NAME;
				yield* retryTransient(
					sql.withTransaction(
						Effect.gen(function* () {
							const [inserted] = yield* sql<{ readonly id: string }>`
								INSERT INTO account (id, auth_id, email, name)
								VALUES (${uuidv7()}, ${authId}, ${profile.email}, ${profile.name})
								ON CONFLICT (auth_id) DO NOTHING
								RETURNING id
							`;
							if (inserted === undefined) return;
							const workspaceId = uuidv7();
							yield* sql`
								INSERT INTO workspace (id, slug, name, account_id)
								VALUES (${workspaceId}, ${Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG}, ${workspaceName}, ${inserted.id})
							`;
							yield* sql`
								INSERT INTO member (workspace_id, account_id, role)
								VALUES (${workspaceId}, ${inserted.id}, 'owner')
							`;
						}),
					),
				);
			});

			const ensureAccount = Effect.fn("Accounts.ensureAccount")(
				function* (authId: string, personalWorkspaceName?: string) {
					const account =
						(yield* find(authId)) ??
						(yield* create(authId, personalWorkspaceName).pipe(Effect.andThen(find(authId))));
					if (account === undefined) return yield* Effect.die(new Error(`No account for ${authId}`));
					return new Relay.Account(account);
				},
				Effect.catchTag("SqlError", Effect.die),
			);

			const ensure = Effect.fn("Accounts.ensure")(
				function* (authId: string, personalWorkspaceName?: string) {
					const account = yield* ensureAccount(authId, personalWorkspaceName);
					const workspaces = yield* retryTransient(
						sql<{
							readonly id: string;
							readonly slug: string;
							readonly name: string;
							readonly role: typeof Relay.Role.Type;
						}>`
							SELECT w.id, w.slug, w.name, m.role
							FROM member m JOIN workspace w ON w.id = m.workspace_id
							WHERE m.account_id = ${account.id}
							ORDER BY (w.slug = ${Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG}) DESC, w.created_at, w.id
						`,
					);
					return new Relay.Me({
						account,
						workspaces: workspaces.map((row) => new Relay.Workspace(row)),
					});
				},
				Effect.catchTag("SqlError", Effect.die),
			);

			return Accounts.of({
				ensureAccount,
				ensure,
				createWorkspace: Effect.fn("Accounts.createWorkspace")(
					function* (authId, name) {
						if (name.trim().toLowerCase() === Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG) {
							return yield* new Relay.BadRequest({
								message: 'The name "local" is reserved for your personal workspace',
							});
						}
						const account = yield* ensureAccount(authId);
						return yield* retryTransient(
							sql.withTransaction(
								Effect.gen(function* () {
									const id = uuidv7();
									const slug = yield* Slug.create(id);
									yield* sql`
										INSERT INTO workspace (id, slug, name, account_id)
										VALUES (${id}, ${slug}, ${name}, ${account.id})
									`;
									yield* sql`
										INSERT INTO member (workspace_id, account_id, role)
										VALUES (${id}, ${account.id}, 'owner')
									`;
									return new Relay.Workspace({ id, slug, name, role: "owner" });
								}),
							),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),
			});
		}),
	);
}
