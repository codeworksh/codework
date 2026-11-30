import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { Relay } from "@codeworksh/schema/relay";
import { Clerk } from "./clerk.ts";
import * as Slug from "./slug.ts";

/** People and the workspaces they belong to. */
export class Accounts extends Context.Service<
	Accounts,
	{
		/** The person's account and workspaces, creating the account and its personal workspace on first sight. */
		readonly ensure: (authId: string, personalWorkspaceName?: string) => Effect.Effect<Relay.Me, Relay.Unavailable>;
		/** A new team workspace the person owns. */
		readonly createWorkspace: (
			authId: string,
			name: string,
		) => Effect.Effect<Relay.Workspace, Relay.BadRequest | Relay.Unavailable>;
	}
>()("relay/Accounts") {
	static readonly layer = Layer.effect(
		Accounts,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const clerk = yield* Clerk;

			const find = (authId: string) =>
				sql<{ readonly id: string; readonly email: string; readonly name: string | null }>`
					SELECT id, email, name FROM account WHERE auth_id = ${authId}
				`.pipe(Effect.map((rows) => rows[0]));

			// Concurrent first calls both reach the insert; the unique auth_id makes the loser wait for the
			// winner's commit and insert nothing, so exactly one personal workspace (`local`) is created.
			const create = Effect.fn("Accounts.create")(function* (authId: string, personalWorkspaceName?: string) {
				const profile = yield* clerk.profile(authId);
				const workspaceName = personalWorkspaceName ?? Relay.DEFAULT_PERSONAL_WORKSPACE_NAME;
				yield* sql.withTransaction(
					Effect.gen(function* () {
						const created = yield* sql<{ readonly id: string; readonly accountId: string }>`
							WITH inserted AS (
								INSERT INTO account (auth_id, email, name)
								VALUES (${authId}, ${profile.email}, ${profile.name})
								ON CONFLICT (auth_id) DO NOTHING
								RETURNING id
							)
							INSERT INTO workspace (slug, name, account_id)
							SELECT ${Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG}, ${workspaceName}, id FROM inserted
							RETURNING id, account_id
						`;
						for (const workspace of created) {
							yield* sql`
								INSERT INTO member (workspace_id, account_id, role)
								VALUES (${workspace.id}, ${workspace.accountId}, 'owner')
							`;
						}
					}),
				);
			});

			const ensure = Effect.fn("Accounts.ensure")(
				function* (authId: string, personalWorkspaceName?: string) {
					const account =
						(yield* find(authId)) ??
						(yield* create(authId, personalWorkspaceName).pipe(Effect.andThen(find(authId))));
					if (account === undefined) return yield* Effect.die(new Error(`No account for ${authId}`));
					const workspaces = yield* sql<{
						readonly id: string;
						readonly slug: string;
						readonly name: string;
						readonly role: typeof Relay.Role.Type;
					}>`
							SELECT w.id, w.slug, w.name, m.role
							FROM member m JOIN workspace w ON w.id = m.workspace_id
							WHERE m.account_id = ${account.id}
							ORDER BY (w.slug = ${Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG}) DESC, w.created_at, w.id
						`;
					return new Relay.Me({
						account: new Relay.Account(account),
						workspaces: workspaces.map((row) => new Relay.Workspace(row)),
					});
				},
				Effect.catchTag("SqlError", Effect.die),
			);

			return Accounts.of({
				ensure,
				createWorkspace: Effect.fn("Accounts.createWorkspace")(
					function* (authId, name) {
						if (name.trim().toLowerCase() === Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG) {
							return yield* new Relay.BadRequest({
								message: 'The name "local" is reserved for your personal workspace',
							});
						}
						const { account } = yield* ensure(authId);
						return yield* sql.withTransaction(
							Effect.gen(function* () {
								const [generated] = yield* sql<{ readonly id: string }>`SELECT uuidv7()::text AS id`;
								if (generated === undefined) return yield* Effect.die(new Error("No workspace id generated"));
								const slug = yield* Slug.create(generated.id);
								yield* sql`
									INSERT INTO workspace (id, slug, name, account_id)
									VALUES (${generated.id}::uuid, ${slug}, ${name}, ${account.id})
								`;
								yield* sql`
									INSERT INTO member (workspace_id, account_id, role)
									VALUES (${generated.id}::uuid, ${account.id}, 'owner')
								`;
								return new Relay.Workspace({ id: generated.id, slug, name, role: "owner" });
							}),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),
			});
		}),
	);
}
