import { Context, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";
import {
	AccountId,
	CheckResult,
	EndpointId,
	EndpointsPayload,
	EndpointsResult,
	Invite,
	InviteEmail,
	InviteId,
	Machine,
	MachineId,
	MachineInfo,
	Me,
	Member,
	PairingCreated,
	PairingStatus,
	PendingInvite,
	PendingRegistration,
	RegistrationChallenge,
	Role,
	SignedRequest,
	Workspace,
	WorkspaceId,
	WorkspaceName,
} from "./records.ts";

// The relay's HTTP API (relay.codework.sh): people call it with an auth-vendor session token, machines
// with requests signed by their identity key (see ./jws.ts), and iroh-relay with its bearer token.

export class BadRequest extends Schema.TaggedError<BadRequest>()(
	"Relay.BadRequest",
	{ message: Schema.String },
	{ httpApiStatus: 400 },
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
	"Relay.Unauthorized",
	{ message: Schema.String },
	{ httpApiStatus: 401 },
) {}

/** The relay couldn't check the request just now (its auth vendor is unreachable): try again shortly. */
export class Unavailable extends Schema.TaggedError<Unavailable>()(
	"Relay.Unavailable",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

/** The machine's registration is gone: deregistered or its key was replaced. Register it again to restore it. */
export class MachineRevoked extends Schema.TaggedError<MachineRevoked>()(
	"Relay.MachineRevoked",
	{ message: Schema.String },
	{ httpApiStatus: 401 },
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
	"Relay.Forbidden",
	{ message: Schema.String },
	{ httpApiStatus: 403 },
) {}

export class NotFound extends Schema.TaggedError<NotFound>()(
	"Relay.NotFound",
	{ message: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class Conflict extends Schema.TaggedError<Conflict>()(
	"Relay.Conflict",
	{ message: Schema.String },
	{ httpApiStatus: 409 },
) {}

export class TooManyRequests extends Schema.TaggedError<TooManyRequests>()(
	"Relay.TooManyRequests",
	{ message: Schema.String },
	{ httpApiStatus: 429 },
) {}

/** A person whose session token the auth vendor verified: only the vendor's subject id. */
export class Person extends Context.Service<Person, { readonly authId: string }>()("@codeworksh/schema/relay/Person") {}

/** Verifies a person's bearer session token and provides {@link Person}. */
export class PersonAuth extends HttpApiMiddleware.Service<PersonAuth, { provides: Person; requires: never }>()(
	"relay/PersonAuth",
	{
		security: { bearer: HttpApiSecurity.bearer },
		error: [Unauthorized, Unavailable],
	},
) {}

/** Verifies the managed iroh-relay's bearer token for the admission callout. */
export class IrohAuth extends HttpApiMiddleware.Service<IrohAuth, { provides: never; requires: never }>()(
	"relay/IrohAuth",
	{
		security: { bearer: HttpApiSecurity.bearer },
		error: [Unauthorized],
	},
) {}

export class MeGroup extends HttpApiGroup.make("me")
	.add(
		HttpApiEndpoint.get("get", "/v1/me", {
			query: {
				personalWorkspaceName: Schema.optional(WorkspaceName),
			},
			success: Me,
		}),
		/** Every registered machine this account owns (personal `local` inventory). */
		HttpApiEndpoint.get("machines", "/v1/machines", {
			success: Schema.Array(Machine),
		}),
		/** Issues a short-lived, single-use challenge binding a desktop-started registration to this account. */
		HttpApiEndpoint.post("challenge", "/v1/machines/challenges", {
			success: RegistrationChallenge,
			error: [TooManyRequests],
		}),
		/** Inspects a pending registration code, returning machine identity and origin details before approval. */
		HttpApiEndpoint.post("inspect", "/v1/machines/inspect", {
			payload: Schema.Struct({ userCode: Schema.String }),
			success: PendingRegistration,
			error: [NotFound, Forbidden, TooManyRequests],
		}),
		/** Approves a registration code; requires either the desktop `challenge` or inspected `keyId`. */
		HttpApiEndpoint.post("approve", "/v1/machines/approve", {
			payload: Schema.Struct({
				userCode: Schema.String,
				/** Pinned identity key thumbprint from inspect; required when approving a terminal code. */
				keyId: Schema.optional(Schema.String),
				/** Challenge issued to this account for desktop-started registration. */
				challenge: Schema.optional(Schema.String),
			}),
			success: Schema.Struct({ machine: MachineInfo, replaces: Schema.Boolean }),
			error: [BadRequest, NotFound, Forbidden, Conflict, TooManyRequests],
		}),
		/** Removes a machine owned by this account, revoking it and deleting its workspace links. */
		HttpApiEndpoint.delete("remove", "/v1/machines/:machineId", {
			params: { machineId: MachineId },
			error: [NotFound, Forbidden],
		}),
		/** Binds a desktop device key (proving possession with `sub === caller.accountId`) and upserts vouches. */
		HttpApiEndpoint.post("endpoints", "/v1/endpoints", {
			payload: EndpointsPayload,
			success: EndpointsResult,
			error: [BadRequest, Unauthorized],
		}),
		/** Unbinds a desktop device key owned by this account (e.g. on sign-out). */
		HttpApiEndpoint.delete("unbind", "/v1/endpoints/:endpointId", {
			params: { endpointId: EndpointId },
		}),
		/** Live pending workspace invites matching this person's Clerk-verified email(s). */
		HttpApiEndpoint.get("invites", "/v1/invites", {
			success: Schema.Array(PendingInvite),
		}),
		/** Atomically accepts a pending invite matching a verified email, returning the joined workspace. */
		HttpApiEndpoint.post("accept", "/v1/invites/:inviteId/accept", {
			params: { inviteId: InviteId },
			success: Workspace,
			error: [BadRequest, Forbidden, NotFound, Conflict],
		}),
		/** Declines a pending invite matching a verified email. */
		HttpApiEndpoint.post("decline", "/v1/invites/:inviteId/decline", {
			params: { inviteId: InviteId },
			error: [Forbidden, NotFound, Conflict],
		}),
	)
	.middleware(PersonAuth) {}

/** People create workspaces, manage members/invites, and link/unlink owned machines in shared workspaces. */
export class WorkspaceGroup extends HttpApiGroup.make("workspace")
	.add(
		HttpApiEndpoint.post("create", "/v1/workspaces", {
			payload: Schema.Struct({ name: WorkspaceName }),
			success: Workspace,
			error: BadRequest,
		}),
		/** Lists the shared workspace's linked machines. Refuses personal (`local`) workspaces. */
		HttpApiEndpoint.get("machines", "/v1/workspaces/:workspaceId/machines", {
			params: { workspaceId: WorkspaceId },
			success: Schema.Array(Machine),
			error: [BadRequest, Forbidden],
		}),
		/** Links an owned machine to a shared workspace. Refuses personal (`local`) workspaces. */
		HttpApiEndpoint.post("link", "/v1/workspaces/:workspaceId/machines", {
			params: { workspaceId: WorkspaceId },
			payload: Schema.Struct({ machineId: MachineId }),
			success: Machine,
			error: [BadRequest, NotFound, Forbidden],
		}),
		/** Unlinks a machine from a shared workspace: its owner or a workspace owner/admin may. */
		HttpApiEndpoint.delete("unlink", "/v1/workspaces/:workspaceId/machines/:machineId", {
			params: { workspaceId: WorkspaceId, machineId: MachineId },
			error: [BadRequest, NotFound, Forbidden],
		}),
		/** Lists members of a shared workspace. Refuses personal (`local`) workspaces. */
		HttpApiEndpoint.get("members", "/v1/workspaces/:workspaceId/members", {
			params: { workspaceId: WorkspaceId },
			success: Schema.Array(Member),
			error: [BadRequest, Forbidden],
		}),
		/** Updates a member's role in a shared workspace. Refuses demoting the last owner. */
		HttpApiEndpoint.patch("role", "/v1/workspaces/:workspaceId/members/:accountId", {
			params: { workspaceId: WorkspaceId, accountId: AccountId },
			payload: Schema.Struct({ role: Role }),
			success: Member,
			error: [BadRequest, Forbidden, NotFound, Conflict],
		}),
		/** Removes a member or leaves the workspace (`accountId === self`), unlinking their machines here. */
		HttpApiEndpoint.delete("remove", "/v1/workspaces/:workspaceId/members/:accountId", {
			params: { workspaceId: WorkspaceId, accountId: AccountId },
			error: [BadRequest, Forbidden, NotFound, Conflict],
		}),
		/** Lists live pending invites for a shared workspace (`owner` or `admin`). */
		HttpApiEndpoint.get("invites", "/v1/workspaces/:workspaceId/invites", {
			params: { workspaceId: WorkspaceId },
			success: Schema.Array(Invite),
			error: [BadRequest, Forbidden],
		}),
		/** Creates an email invite to a shared workspace (`owner` or `admin`, defaults to `member`). */
		HttpApiEndpoint.post("invite", "/v1/workspaces/:workspaceId/invites", {
			params: { workspaceId: WorkspaceId },
			payload: Schema.Struct({ email: InviteEmail, role: Schema.optional(Role) }),
			success: Invite,
			error: [BadRequest, Forbidden, Conflict],
		}),
		/** Resends a live pending invite, extending its expiry and re-triggering email delivery. */
		HttpApiEndpoint.post("resend", "/v1/workspaces/:workspaceId/invites/:inviteId/resend", {
			params: { workspaceId: WorkspaceId, inviteId: InviteId },
			success: Invite,
			error: [BadRequest, Forbidden, NotFound, Conflict, TooManyRequests],
		}),
		/** Revokes a pending invite (`owner` or `admin`). */
		HttpApiEndpoint.delete("revoke", "/v1/workspaces/:workspaceId/invites/:inviteId", {
			params: { workspaceId: WorkspaceId, inviteId: InviteId },
			error: [BadRequest, Forbidden, NotFound],
		}),
	)
	.middleware(PersonAuth) {}

/** Machines authenticate each request with a signature from their identity key, not a session. */
export class MachineGroup extends HttpApiGroup.make("machine").add(
	HttpApiEndpoint.post("register", "/v1/machines", {
		payload: SignedRequest,
		success: PairingCreated,
		error: [Unauthorized, TooManyRequests],
	}),
	HttpApiEndpoint.post("poll", "/v1/machines/poll", {
		payload: SignedRequest,
		success: PairingStatus,
		error: [Unauthorized, NotFound],
	}),
	HttpApiEndpoint.post("heartbeat", "/v1/machines/heartbeat", {
		payload: SignedRequest,
		error: [Unauthorized, MachineRevoked],
	}),
	HttpApiEndpoint.post("revoke", "/v1/machines/revoke", {
		payload: SignedRequest,
		error: [Unauthorized, MachineRevoked],
	}),
	HttpApiEndpoint.post("check", "/v1/machines/check", {
		payload: SignedRequest,
		success: CheckResult,
		error: [Unauthorized, MachineRevoked],
	}),
) {}

/** The `iroh-relay` hosts endpoints use, in the operator's order. Public: admission is per endpoint. */
export const IrohRelays = Schema.Struct({ relays: Schema.Array(Schema.String) });
export type IrohRelays = typeof IrohRelays.Type;

/** Admission callout from managed iroh-relay (`access.http`), and the public relay list. */
export class IrohGroup extends HttpApiGroup.make("iroh")
	.add(
		HttpApiEndpoint.post("auth", "/v1/iroh/auth", {
			headers: {
				"x-iroh-endpoint-id": Schema.String,
			},
			success: Schema.Boolean,
		}),
	)
	.middleware(IrohAuth)
	// Added after the middleware, so it needs no token.
	.add(HttpApiEndpoint.get("relays", "/v1/iroh/relays", { success: IrohRelays })) {}

export class Api extends HttpApi.make("relay").add(MeGroup).add(WorkspaceGroup).add(MachineGroup).add(IrohGroup) {}

export * from "./records.ts";
export * as Relay from "./relay.ts";
