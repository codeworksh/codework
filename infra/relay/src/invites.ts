import { Relay } from "@codeworksh/schema/relay";
import { Config, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { uuidv7 } from "uuidv7";
import { Accounts } from "./accounts.ts";
import { Clerk } from "./clerk.ts";
import { Mailer } from "./mailer.ts";
import { bool, fromNow, now, uuid } from "./sqlite.ts";

const INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;
const INVITE_HOURLY_WINDOW_SECONDS = 60 * 60;

const inviteLimitsConfig = Config.all({
	maxPending: Config.Int("INVITE_MAX_PENDING").pipe(Config.withDefault(50)),
	resendCooldownSeconds: Config.Int("INVITE_RESEND_COOLDOWN_SECONDS").pipe(Config.withDefault(60)),
	hourlyWorkspaceLimit: Config.Int("INVITE_HOURLY_WORKSPACE_LIMIT").pipe(Config.withDefault(50)),
	hourlyAccountLimit: Config.Int("INVITE_HOURLY_ACCOUNT_LIMIT").pipe(Config.withDefault(50)),
});

type Role = typeof Relay.Role.Type;

const isManager = (role: Role) => role === "owner" || role === "admin";

/** Workspace membership management and email-only invitations. */
export class Invites extends Context.Service<
	Invites,
	{
		readonly listMembers: (
			authId: string,
			workspaceId: string,
		) => Effect.Effect<ReadonlyArray<Relay.Member>, Relay.BadRequest | Relay.Forbidden | Relay.Unavailable>;
		readonly updateRole: (
			authId: string,
			workspaceId: string,
			accountId: string,
			role: Role,
		) => Effect.Effect<
			Relay.Member,
			Relay.BadRequest | Relay.Forbidden | Relay.NotFound | Relay.Conflict | Relay.Unavailable
		>;
		readonly removeMember: (
			authId: string,
			workspaceId: string,
			accountId: string,
		) => Effect.Effect<
			void,
			Relay.BadRequest | Relay.Forbidden | Relay.NotFound | Relay.Conflict | Relay.Unavailable
		>;
		readonly listWorkspaceInvites: (
			authId: string,
			workspaceId: string,
		) => Effect.Effect<ReadonlyArray<Relay.Invite>, Relay.BadRequest | Relay.Forbidden | Relay.Unavailable>;
		readonly createInvite: (
			authId: string,
			workspaceId: string,
			email: string,
			role?: Role,
		) => Effect.Effect<
			Relay.Invite,
			Relay.BadRequest | Relay.Forbidden | Relay.Conflict | Relay.TooManyRequests | Relay.Unavailable
		>;
		readonly resendInvite: (
			authId: string,
			workspaceId: string,
			inviteId: string,
		) => Effect.Effect<
			Relay.Invite,
			| Relay.BadRequest
			| Relay.Forbidden
			| Relay.NotFound
			| Relay.Conflict
			| Relay.TooManyRequests
			| Relay.Unavailable
		>;
		readonly revokeInvite: (
			authId: string,
			workspaceId: string,
			inviteId: string,
		) => Effect.Effect<void, Relay.BadRequest | Relay.Forbidden | Relay.NotFound | Relay.Unavailable>;
		readonly listMyInvites: (authId: string) => Effect.Effect<ReadonlyArray<Relay.PendingInvite>, Relay.Unavailable>;
		readonly acceptInvite: (
			authId: string,
			inviteId: string,
		) => Effect.Effect<
			Relay.Workspace,
			Relay.BadRequest | Relay.Forbidden | Relay.NotFound | Relay.Conflict | Relay.Unavailable
		>;
		readonly declineInvite: (
			authId: string,
			inviteId: string,
		) => Effect.Effect<void, Relay.Forbidden | Relay.NotFound | Relay.Conflict | Relay.Unavailable>;
	}
>()("relay/Invites") {
	static readonly layer = Layer.effect(
		Invites,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const accounts = yield* Accounts;
			const clerk = yield* Clerk;
			const mailer = yield* Mailer;
			const limits = yield* inviteLimitsConfig;

			const checkHourlyBudget = (workspaceId: string, accountId: string) =>
				Effect.gen(function* () {
					const [wsRow] = yield* sql<{ readonly total: number }>`
						SELECT COUNT(*) AS total FROM invite_send
						WHERE workspace_id = ${workspaceId} AND sent_at > ${fromNow(sql, -INVITE_HOURLY_WINDOW_SECONDS)}
					`;
					if (Number(wsRow?.total ?? 0) >= limits.hourlyWorkspaceLimit) {
						return yield* new Relay.TooManyRequests({
							message: "Too many invites sent for this workspace; try again later",
						});
					}
					const [acctRow] = yield* sql<{ readonly total: number }>`
						SELECT COUNT(*) AS total FROM invite_send
						WHERE account_id = ${accountId} AND sent_at > ${fromNow(sql, -INVITE_HOURLY_WINDOW_SECONDS)}
					`;
					if (Number(acctRow?.total ?? 0) >= limits.hourlyAccountLimit) {
						return yield* new Relay.TooManyRequests({
							message: "You have sent too many invites; try again later",
						});
					}
				});

			const recordSend = (workspaceId: string, accountId: string) =>
				Effect.gen(function* () {
					yield* sql`DELETE FROM invite_send WHERE sent_at <= ${fromNow(sql, -INVITE_HOURLY_WINDOW_SECONDS)}`;
					yield* sql`
						INSERT INTO invite_send (id, workspace_id, account_id)
						VALUES (${uuidv7()}, ${workspaceId}, ${accountId})
					`;
				});

			const sharedAccess = Effect.fn("Invites.sharedAccess")(function* (authId: string, workspaceId: string) {
				const { account } = yield* accounts.ensure(authId);
				const wid = uuid(workspaceId);
				const [row] = yield* sql<{
					readonly id: string;
					readonly slug: string;
					readonly name: string;
					readonly role: Role;
				}>`
					SELECT w.id, w.slug, w.name, m.role
					FROM workspace w
					JOIN member m ON m.workspace_id = w.id AND m.account_id = ${account.id}
					WHERE w.id = ${wid}
				`;
				if (row === undefined) {
					return yield* new Relay.Forbidden({ message: "You don't have access to this workspace" });
				}
				if (Relay.isPersonalWorkspace(row)) {
					return yield* new Relay.BadRequest({ message: "Personal workspaces cannot be shared" });
				}
				return { account, workspace: row };
			});

			const ownerCount = (wid: string) =>
				sql<{ readonly total: number }>`
					SELECT COUNT(*) AS total FROM member WHERE workspace_id = ${wid} AND role = 'owner'
				`.pipe(Effect.map((rows) => Number(rows[0]?.total ?? 0)));

			const toInvite = (row: {
				readonly id: string;
				readonly workspaceId: string;
				readonly email: string;
				readonly role: Role;
				readonly invitedById: string;
				readonly invitedByEmail: string;
				readonly invitedByName: string | null;
				readonly createdAt: string;
				readonly expiresAt: string;
			}) =>
				new Relay.Invite({
					id: row.id,
					workspaceId: row.workspaceId,
					email: row.email,
					role: row.role,
					invitedBy: { id: row.invitedById, email: row.invitedByEmail, name: row.invitedByName },
					createdAt: row.createdAt,
					expiresAt: row.expiresAt,
				});

			return Invites.of({
				listMembers: Effect.fn("Invites.listMembers")(
					function* (authId, workspaceId) {
						const { workspace } = yield* sharedAccess(authId, workspaceId);
						const rows = yield* sql<{
							readonly accountId: string;
							readonly email: string;
							readonly name: string | null;
							readonly role: Role;
							readonly createdAt: string;
						}>`
							SELECT m.account_id, a.email, a.name, m.role, m.created_at
							FROM member m
							JOIN account a ON a.id = m.account_id
							WHERE m.workspace_id = ${workspace.id}
							ORDER BY
								CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
								m.created_at,
								m.account_id
						`;
						return rows.map((row) => new Relay.Member(row));
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				updateRole: Effect.fn("Invites.updateRole")(
					function* (authId, workspaceId, accountId, nextRole) {
						const { workspace } = yield* sharedAccess(authId, workspaceId);
						if (!isManager(workspace.role)) {
							return yield* new Relay.Forbidden({ message: "Only owners and admins can change member roles" });
						}
						const targetId = uuid(accountId);
						return yield* sql.withTransaction(
							Effect.gen(function* () {
								const [target] = yield* sql<{
									readonly accountId: string;
									readonly email: string;
									readonly name: string | null;
									readonly role: Role;
									readonly createdAt: string;
								}>`
									SELECT m.account_id, a.email, a.name, m.role, m.created_at
									FROM member m
									JOIN account a ON a.id = m.account_id
									WHERE m.workspace_id = ${workspace.id} AND m.account_id = ${targetId}
								`;
								if (target === undefined) {
									return yield* new Relay.NotFound({ message: "Member not found" });
								}
								if (workspace.role === "admin" && (target.role === "owner" || nextRole === "owner")) {
									return yield* new Relay.Forbidden({ message: "Only a workspace owner can manage owners" });
								}
								if (target.role === "owner" && nextRole !== "owner") {
									if ((yield* ownerCount(workspace.id)) <= 1) {
										return yield* new Relay.Conflict({
											message: "Cannot demote the last owner of the workspace",
										});
									}
								}
								if (target.role !== nextRole) {
									yield* sql`
										UPDATE member SET role = ${nextRole}
										WHERE workspace_id = ${workspace.id} AND account_id = ${targetId}
									`;
								}
								return new Relay.Member({ ...target, role: nextRole });
							}),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				removeMember: Effect.fn("Invites.removeMember")(
					function* (authId, workspaceId, accountId) {
						const { account, workspace } = yield* sharedAccess(authId, workspaceId);
						const targetId = uuid(accountId);
						const isSelf = targetId === account.id;
						yield* sql.withTransaction(
							Effect.gen(function* () {
								const [target] = yield* sql<{ readonly role: Role }>`
									SELECT role FROM member
									WHERE workspace_id = ${workspace.id} AND account_id = ${targetId}
								`;
								if (target === undefined) {
									return yield* new Relay.NotFound({ message: "Member not found" });
								}
								if (!isSelf) {
									if (workspace.role === "member") {
										return yield* new Relay.Forbidden({
											message: "Only owners and admins can remove members",
										});
									}
									if (workspace.role === "admin" && target.role !== "member") {
										return yield* new Relay.Forbidden({
											message: "Only a workspace owner can remove admins or owners",
										});
									}
								}
								if (target.role === "owner" && (yield* ownerCount(workspace.id)) <= 1) {
									return yield* new Relay.Conflict({
										message: isSelf
											? "Cannot leave as the last owner of the workspace"
											: "Cannot remove the last owner of the workspace",
									});
								}
								yield* sql`
									DELETE FROM member
									WHERE workspace_id = ${workspace.id} AND account_id = ${targetId}
								`;
								// Automatically unlink any machines owned by the departed member so they never stay shared.
								yield* sql`
									DELETE FROM link
									WHERE workspace_id = ${workspace.id}
										AND machine_id IN (SELECT id FROM machine WHERE account_id = ${targetId})
								`;
							}),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				listWorkspaceInvites: Effect.fn("Invites.listWorkspaceInvites")(
					function* (authId, workspaceId) {
						const { workspace } = yield* sharedAccess(authId, workspaceId);
						if (!isManager(workspace.role)) {
							return yield* new Relay.Forbidden({ message: "Only owners and admins can view invites" });
						}
						const rows = yield* sql<{
							readonly id: string;
							readonly workspaceId: string;
							readonly email: string;
							readonly role: Role;
							readonly invitedById: string;
							readonly invitedByEmail: string;
							readonly invitedByName: string | null;
							readonly createdAt: string;
							readonly expiresAt: string;
						}>`
							SELECT
								i.id,
								i.workspace_id,
								i.email,
								i.role,
								a.id AS invited_by_id,
								a.email AS invited_by_email,
								a.name AS invited_by_name,
								i.created_at,
								i.expires_at
							FROM invite i
							JOIN account a ON a.id = i.invited_by
							WHERE i.workspace_id = ${workspace.id}
								AND i.status = 'pending'
								AND i.expires_at > ${now(sql)}
							ORDER BY i.created_at DESC, i.id DESC
						`;
						return rows.map(toInvite);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				createInvite: Effect.fn("Invites.createInvite")(
					function* (authId, workspaceId, rawEmail, role = "member") {
						const { account, workspace } = yield* sharedAccess(authId, workspaceId);
						if (!isManager(workspace.role)) {
							return yield* new Relay.Forbidden({ message: "Only owners and admins can invite members" });
						}
						if (workspace.role === "admin" && role === "owner") {
							return yield* new Relay.Forbidden({ message: "Only a workspace owner can invite an owner" });
						}
						const email = rawEmail.trim().toLowerCase();
						const created = yield* sql.withTransaction(
							Effect.gen(function* () {
								const [existingMember] = yield* sql<{ readonly accountId: string }>`
									SELECT m.account_id
									FROM member m
									JOIN account a ON a.id = m.account_id
									WHERE m.workspace_id = ${workspace.id} AND LOWER(a.email) = ${email}
									LIMIT 1
								`;
								if (existingMember !== undefined) {
									return yield* new Relay.Conflict({
										message: "This person is already a member of the workspace",
									});
								}
								// Mark any expired pending invite as expired so the partial unique index allows re-inviting.
								yield* sql`
									UPDATE invite
									SET status = 'expired', resolved_at = ${now(sql)}
									WHERE workspace_id = ${workspace.id}
										AND email = ${email}
										AND status = 'pending'
										AND expires_at <= ${now(sql)}
								`;
								const [existingInvite] = yield* sql<{ readonly id: string }>`
									SELECT id FROM invite
									WHERE workspace_id = ${workspace.id}
										AND email = ${email}
										AND status = 'pending'
										AND expires_at > ${now(sql)}
									LIMIT 1
								`;
								if (existingInvite !== undefined) {
									return yield* new Relay.Conflict({ message: "Already invited" });
								}
								const [pendingRow] = yield* sql<{ readonly total: number }>`
									SELECT COUNT(*) AS total FROM invite
									WHERE workspace_id = ${workspace.id} AND status = 'pending' AND expires_at > ${now(sql)}
								`;
								if (Number(pendingRow?.total ?? 0) >= limits.maxPending) {
									return yield* new Relay.TooManyRequests({
										message: "Too many pending invites for this workspace; revoke unused invites first",
									});
								}
								yield* checkHourlyBudget(workspace.id, account.id);
								const id = uuidv7();
								const [inserted] = yield* sql<{ readonly createdAt: string; readonly expiresAt: string }>`
									INSERT INTO invite (id, workspace_id, email, role, invited_by, status, expires_at, last_sent_at)
									VALUES (${id}, ${workspace.id}, ${email}, ${role}, ${account.id}, 'pending', ${fromNow(sql, INVITE_TTL_SECONDS)}, ${now(sql)})
									RETURNING created_at, expires_at
								`;
								if (inserted === undefined)
									return yield* Effect.die(new Error("Invite insert returned no row"));
								yield* recordSend(workspace.id, account.id);
								return new Relay.Invite({
									id,
									workspaceId: workspace.id,
									email,
									role,
									invitedBy: { id: account.id, email: account.email, name: account.name },
									createdAt: inserted.createdAt,
									expiresAt: inserted.expiresAt,
								});
							}),
						);
						yield* mailer.sendInvite({
							to: created.email,
							workspaceName: workspace.name,
							inviterName: account.name,
							inviterEmail: account.email,
							role: created.role,
							expiresAt: created.expiresAt,
						});
						return created;
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				resendInvite: Effect.fn("Invites.resendInvite")(
					function* (authId, workspaceId, inviteId) {
						const { account, workspace } = yield* sharedAccess(authId, workspaceId);
						if (!isManager(workspace.role)) {
							return yield* new Relay.Forbidden({ message: "Only owners and admins can resend invites" });
						}
						const iid = uuid(inviteId);
						const updated = yield* sql.withTransaction(
							Effect.gen(function* () {
								const [existing] = yield* sql<{
									readonly id: string;
									readonly email: string;
									readonly role: Role;
									readonly status: string;
									readonly createdAt: string;
									readonly coolingDown: number;
								}>`
									SELECT
										id,
										email,
										role,
										status,
										created_at,
										(COALESCE(last_sent_at, created_at) > ${fromNow(sql, -limits.resendCooldownSeconds)}) AS cooling_down
									FROM invite
									WHERE id = ${iid} AND workspace_id = ${workspace.id}
								`;
								if (existing === undefined) {
									return yield* new Relay.NotFound({ message: "Invite not found" });
								}
								if (existing.status !== "pending") {
									return yield* new Relay.Conflict({ message: "Invite is no longer pending" });
								}
								const [existingMember] = yield* sql<{ readonly accountId: string }>`
									SELECT m.account_id
									FROM member m
									JOIN account a ON a.id = m.account_id
									WHERE m.workspace_id = ${workspace.id} AND LOWER(a.email) = ${existing.email}
									LIMIT 1
								`;
								if (existingMember !== undefined) {
									return yield* new Relay.Conflict({
										message: "This person is already a member of the workspace",
									});
								}
								if (limits.resendCooldownSeconds > 0 && bool(existing.coolingDown)) {
									return yield* new Relay.TooManyRequests({
										message: "Please wait before resending this invite",
									});
								}
								yield* checkHourlyBudget(workspace.id, account.id);
								const [row] = yield* sql<{
									readonly id: string;
									readonly workspaceId: string;
									readonly email: string;
									readonly role: Role;
									readonly invitedById: string;
									readonly invitedByEmail: string;
									readonly invitedByName: string | null;
									readonly createdAt: string;
									readonly expiresAt: string;
								}>`
									UPDATE invite
									SET expires_at = ${fromNow(sql, INVITE_TTL_SECONDS)}, invited_by = ${account.id}, last_sent_at = ${now(sql)}
									WHERE id = ${iid} AND workspace_id = ${workspace.id} AND status = 'pending'
									RETURNING
										id,
										workspace_id,
										email,
										role,
										${account.id} AS invited_by_id,
										${account.email} AS invited_by_email,
										${account.name} AS invited_by_name,
										created_at,
										expires_at
								`;
								if (row === undefined) {
									return yield* new Relay.Conflict({ message: "Invite is no longer pending" });
								}
								yield* recordSend(workspace.id, account.id);
								return toInvite(row);
							}),
						);
						yield* mailer.sendInvite({
							to: updated.email,
							workspaceName: workspace.name,
							inviterName: account.name,
							inviterEmail: account.email,
							role: updated.role,
							expiresAt: updated.expiresAt,
						});
						return updated;
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				revokeInvite: Effect.fn("Invites.revokeInvite")(
					function* (authId, workspaceId, inviteId) {
						const { account, workspace } = yield* sharedAccess(authId, workspaceId);
						if (!isManager(workspace.role)) {
							return yield* new Relay.Forbidden({ message: "Only owners and admins can revoke invites" });
						}
						const iid = uuid(inviteId);
						const [revoked] = yield* sql<{ readonly id: string }>`
							UPDATE invite
							SET status = 'revoked', resolved_at = ${now(sql)}, resolved_by = ${account.id}
							WHERE id = ${iid} AND workspace_id = ${workspace.id} AND status = 'pending'
							RETURNING id
						`;
						if (revoked === undefined) {
							return yield* new Relay.NotFound({ message: "Pending invite not found" });
						}
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				listMyInvites: Effect.fn("Invites.listMyInvites")(
					function* (authId) {
						const { account } = yield* accounts.ensure(authId);
						const verified = yield* clerk.verifiedEmails(authId);
						if (verified.length === 0) return [];
						const rows = yield* sql<{
							readonly id: string;
							readonly workspaceId: string;
							readonly workspaceName: string;
							readonly memberCount: number;
							readonly role: Role;
							readonly invitedById: string;
							readonly invitedByEmail: string;
							readonly invitedByName: string | null;
							readonly createdAt: string;
							readonly expiresAt: string;
						}>`
							SELECT
								i.id,
								i.workspace_id,
								w.name AS workspace_name,
								(SELECT COUNT(*) FROM member m WHERE m.workspace_id = w.id) AS member_count,
								i.role,
								a.id AS invited_by_id,
								a.email AS invited_by_email,
								a.name AS invited_by_name,
								i.created_at,
								i.expires_at
							FROM invite i
							JOIN workspace w ON w.id = i.workspace_id
							JOIN account a ON a.id = i.invited_by
							WHERE ${sql.in("i.email", verified)}
								AND i.status = 'pending'
								AND i.expires_at > ${now(sql)}
								AND NOT EXISTS (
									SELECT 1 FROM member m
									WHERE m.workspace_id = i.workspace_id AND m.account_id = ${account.id}
								)
							ORDER BY i.created_at DESC, i.id DESC
						`;
						return rows.map(
							(row) =>
								new Relay.PendingInvite({
									id: row.id,
									workspaceId: row.workspaceId,
									workspaceName: row.workspaceName,
									memberCount: Number(row.memberCount),
									role: row.role,
									invitedBy: { id: row.invitedById, email: row.invitedByEmail, name: row.invitedByName },
									createdAt: row.createdAt,
									expiresAt: row.expiresAt,
								}),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				acceptInvite: Effect.fn("Invites.acceptInvite")(
					function* (authId, inviteId) {
						const { account } = yield* accounts.ensure(authId);
						const verified = yield* clerk.verifiedEmails(authId);
						const iid = uuid(inviteId);
						return yield* sql.withTransaction(
							Effect.gen(function* () {
								const [row] = yield* sql<{
									readonly id: string;
									readonly workspaceId: string;
									readonly slug: string;
									readonly workspaceName: string;
									readonly email: string;
									readonly role: Role;
								}>`
									SELECT i.id, i.workspace_id, w.slug, w.name AS workspace_name, i.email, i.role
									FROM invite i
									JOIN workspace w ON w.id = i.workspace_id
									WHERE i.id = ${iid}
								`;
								if (row === undefined) {
									return yield* new Relay.NotFound({ message: "Invite not found" });
								}
								if (!verified.includes(row.email.trim().toLowerCase())) {
									return yield* new Relay.Forbidden({
										message: "This invite was sent to a different email address",
									});
								}
								if (Relay.isPersonalWorkspace({ slug: row.slug })) {
									return yield* new Relay.BadRequest({ message: "Personal workspaces cannot be shared" });
								}
								const [accepted] = yield* sql<{ readonly id: string }>`
									UPDATE invite
									SET status = 'accepted', resolved_at = ${now(sql)}, resolved_by = ${account.id}
									WHERE id = ${iid} AND status = 'pending' AND expires_at > ${now(sql)}
									RETURNING id
								`;
								if (accepted === undefined) {
									return yield* new Relay.Conflict({ message: "Invite has expired or is no longer pending" });
								}
								yield* sql`
									INSERT INTO member (workspace_id, account_id, role)
									VALUES (${row.workspaceId}, ${account.id}, ${row.role})
									ON CONFLICT (workspace_id, account_id) DO NOTHING
								`;
								return new Relay.Workspace({
									id: row.workspaceId,
									slug: row.slug,
									name: row.workspaceName,
									role: row.role,
								});
							}),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				declineInvite: Effect.fn("Invites.declineInvite")(
					function* (authId, inviteId) {
						const { account } = yield* accounts.ensure(authId);
						const verified = yield* clerk.verifiedEmails(authId);
						const iid = uuid(inviteId);
						yield* sql.withTransaction(
							Effect.gen(function* () {
								const [row] = yield* sql<{ readonly id: string; readonly email: string }>`
									SELECT id, email FROM invite WHERE id = ${iid}
								`;
								if (row === undefined) {
									return yield* new Relay.NotFound({ message: "Invite not found" });
								}
								if (!verified.includes(row.email.trim().toLowerCase())) {
									return yield* new Relay.Forbidden({
										message: "This invite was sent to a different email address",
									});
								}
								const [declined] = yield* sql<{ readonly id: string }>`
									UPDATE invite
									SET status = 'declined', resolved_at = ${now(sql)}, resolved_by = ${account.id}
									WHERE id = ${iid} AND status = 'pending' AND expires_at > ${now(sql)}
									RETURNING id
								`;
								if (declined === undefined) {
									return yield* new Relay.Conflict({ message: "Invite has expired or is no longer pending" });
								}
							}),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),
			});
		}),
	);
}
