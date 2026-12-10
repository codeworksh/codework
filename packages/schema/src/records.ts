import { Schema } from "effect";
import { ActorRef } from "./actor.ts";
import { EndpointId } from "./jws.ts";

// Relay's records and signed request claims, apart from its HTTP API in ./relay.ts, which re-exports them:
// a module that needs only a record does not load the API.

export const Role = Schema.Literals(["owner", "admin", "member"]);

/** An account's id, which the relay assigns; anything else is refused at the wire. */
export const AccountId = Schema.String.check(Schema.isUUID());

/** A workspace's id, which the relay assigns; anything else is refused at the wire. */
export const WorkspaceId = Schema.String.check(Schema.isUUID());

/** An invite's id, which the relay assigns; anything else is refused at the wire. */
export const InviteId = Schema.String.check(Schema.isUUID());

/** A normalized invite email address. */
export const InviteEmail = Schema.Trim.check(
	Schema.isNonEmpty(),
	Schema.isMaxLength(254),
	Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
);

/** Application-level invite lifecycle status. */
export const InviteStatus = Schema.Literals(["pending", "accepted", "declined", "revoked"]);
export type InviteStatus = typeof InviteStatus.Type;

/** A workspace's slug, unique per account: `"local"` is the personal workspace. */
export const WorkspaceSlug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));

export const DEFAULT_PERSONAL_WORKSPACE_SLUG = "local";
export const DEFAULT_PERSONAL_WORKSPACE_NAME = "Personal Workspace";

export const isPersonalWorkspace = (workspace: { readonly slug: string }): boolean =>
	workspace.slug === DEFAULT_PERSONAL_WORKSPACE_SLUG;

/** A machine's id: a UUID, generated on first run or passed via `--machine-id` when rebuilding. */
export const MachineId = Schema.String.check(Schema.isUUID());

export { EndpointId };

export class Account extends Schema.Class<Account>("Relay.Account")({
	id: Schema.String,
	email: Schema.String,
	name: Schema.NullOr(Schema.String),
}) {}

export class Workspace extends Schema.Class<Workspace>("Relay.Workspace")({
	id: WorkspaceId,
	slug: WorkspaceSlug,
	name: Schema.String,
	role: Role,
}) {}

export class Me extends Schema.Class<Me>("Relay.Me")({
	account: Account,
	workspaces: Schema.Array(Workspace),
}) {}

export const Inviter = Schema.Struct({
	id: AccountId,
	email: Schema.String,
	name: Schema.NullOr(Schema.String),
});
export type Inviter = typeof Inviter.Type;

export class Member extends Schema.Class<Member>("Relay.Member")({
	accountId: AccountId,
	email: Schema.String,
	name: Schema.NullOr(Schema.String),
	role: Role,
	createdAt: Schema.String,
}) {}

export class Invite extends Schema.Class<Invite>("Relay.Invite")({
	id: InviteId,
	workspaceId: WorkspaceId,
	email: Schema.String,
	role: Role,
	invitedBy: Inviter,
	createdAt: Schema.String,
	expiresAt: Schema.String,
}) {}

export class PendingInvite extends Schema.Class<PendingInvite>("Relay.PendingInvite")({
	id: InviteId,
	workspaceId: WorkspaceId,
	workspaceName: Schema.String,
	memberCount: Schema.Int,
	role: Role,
	invitedBy: Inviter,
	createdAt: Schema.String,
	expiresAt: Schema.String,
}) {}

/** How a machine got its id: generated on first run, or set with `--machine-id`. */
export const IdSource = Schema.Literals(["generated", "flag"]);

/** What a machine says about itself when it registers and on every heartbeat. */
export const MachineInfo = Schema.Struct({
	id: MachineId,
	source: IdSource,
	localHostName: Schema.String,
	givenName: Schema.NullOr(Schema.String),
	os: Schema.String,
	arch: Schema.String,
	version: Schema.String,
	irohRelayUrl: Schema.NullOr(Schema.String),
});
export type MachineInfo = typeof MachineInfo.Type;

export class Machine extends Schema.Class<Machine>("Relay.Machine")({
	...MachineInfo.fields,
	/** The thumbprint of the machine's identity key. */
	keyId: Schema.String,
	/** The machine's Iroh endpoint id (lowercase hex of its Ed25519 identity key). */
	endpointId: EndpointId,
	/** The account that owns this machine. */
	accountId: Schema.String,
	online: Schema.Boolean,
	lastSeenAt: Schema.NullOr(Schema.String),
}) {}

// Signed machine requests: the body carries one compact JWS whose claims name the operation, so a
// signature made for one endpoint is refused by every other.

export const SignedRequest = Schema.Struct({ jws: Schema.String });

export const RegisterClaims = Schema.Struct({
	op: Schema.Literal("machine.register"),
	iat: Schema.Number,
	machine: MachineInfo,
	/** Short-lived, single-use challenge issued by Relay to bind desktop-started connects to the initiating account. */
	challenge: Schema.optional(Schema.String),
});
export type RegisterClaims = typeof RegisterClaims.Type;

/** A registration's poll, signed with the identity key it registered: only that process learns the outcome. */
export const PollClaims = Schema.Struct({
	op: Schema.Literal("machine.poll"),
	iat: Schema.Number,
	userCode: Schema.String,
});
export type PollClaims = typeof PollClaims.Type;

export const HeartbeatClaims = Schema.Struct({
	op: Schema.Literal("machine.heartbeat"),
	iat: Schema.Number,
	machine: MachineInfo,
});
export type HeartbeatClaims = typeof HeartbeatClaims.Type;

export const RevokeClaims = Schema.Struct({
	op: Schema.Literal("machine.revoke"),
	iat: Schema.Number,
	/** Used once: a replayed revoke is refused. */
	jti: Schema.String,
	machineId: MachineId,
});
export type RevokeClaims = typeof RevokeClaims.Type;

/** What Relay grants on a machine: `owner` for the account that registered it, `view` for a member of a workspace it is linked to. */
export const Access = Schema.Literals(["owner", "view"]);
export type Access = typeof Access.Type;

export const CheckClaims = Schema.Struct({
	op: Schema.Literal("machine.check"),
	iat: Schema.Number,
	endpoint: EndpointId,
	actor: ActorRef,
});
export type CheckClaims = typeof CheckClaims.Type;

export const CheckResult = Schema.Union([
	Schema.Struct({ allowed: Schema.Literal(true), access: Access, name: Schema.NullOr(Schema.String) }),
	Schema.Struct({ allowed: Schema.Literal(false) }),
]);
export type CheckResult = typeof CheckResult.Type;

/** Proof that a signed-in person holds a desktop device key, preventing cross-account replay via `sub`. */
export const EndpointBindClaims = Schema.Struct({
	op: Schema.Literal("endpoint.bind"),
	sub: Schema.String,
	iat: Schema.Number,
});
export type EndpointBindClaims = typeof EndpointBindClaims.Type;

export const EndpointsPayload = Schema.Struct({
	jws: Schema.optional(Schema.String),
	vouch: Schema.optional(Schema.Array(EndpointId)),
});
export type EndpointsPayload = typeof EndpointsPayload.Type;

export const EndpointsResult = Schema.Struct({
	endpointId: Schema.NullOr(EndpointId),
	expiresAt: Schema.String,
});
export type EndpointsResult = typeof EndpointsResult.Type;

export const PairingCreated = Schema.Struct({
	userCode: Schema.String,
	expiresIn: Schema.Int,
	interval: Schema.Int,
});

/** A short-lived, single-use challenge binding a desktop-started machine registration to the caller's account. */
export const RegistrationChallenge = Schema.Struct({
	challenge: Schema.String,
	expiresIn: Schema.Int,
});
export type RegistrationChallenge = typeof RegistrationChallenge.Type;

/** Identity and origin details of a pending machine registration, shown before final approval. */
export const PendingRegistration = Schema.Struct({
	machine: MachineInfo,
	/** The thumbprint of the machine's Ed25519 identity key (echoed into approve to pin it). */
	keyId: Schema.String,
	/** The machine's key fingerprint as people compare it, `SHA256:<thumbprint>`. */
	fingerprint: Schema.String,
	/** The machine's Iroh endpoint id (64-char lowercase hex of its Ed25519 identity key). */
	endpointId: EndpointId,
	/** The client IP address that submitted `POST /v1/machines`, or null when unavailable. */
	requestIp: Schema.NullOr(Schema.String),
	/** Whether approving this registration replaces a currently registered machine with the same id. */
	replaces: Schema.Boolean,
	/** ISO-8601 UTC timestamp when this pending registration expires. */
	expiresAt: Schema.String,
});
export type PendingRegistration = typeof PendingRegistration.Type;

export const Connected = Schema.Struct({
	machineId: MachineId,
	account: Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) }),
});
export type Connected = typeof Connected.Type;

export const PairingStatus = Schema.Union([
	/** `superseded`: another connect for this machine was activated first. */
	Schema.Struct({ status: Schema.Literals(["pending", "expired", "superseded"]) }),
	Schema.Struct({ status: Schema.Literal("approved"), connected: Connected }),
]);
export type PairingStatus = typeof PairingStatus.Type;

export const WorkspaceName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(64));
