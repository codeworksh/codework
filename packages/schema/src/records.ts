import { Schema } from "effect";

// Relay's records and signed request claims, apart from its HTTP API in ./relay.ts, which re-exports them:
// a module that needs only a record does not load the API.

export const Role = Schema.Literals(["owner", "admin", "member"]);

/** A workspace's id, which the relay assigns; anything else is refused at the wire. */
export const WorkspaceId = Schema.String.check(Schema.isUUID());

/** A workspace's slug, unique per account: `"local"` is the personal workspace. */
export const WorkspaceSlug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));

export const DEFAULT_PERSONAL_WORKSPACE_SLUG = "local";
export const DEFAULT_PERSONAL_WORKSPACE_NAME = "Personal Workspace";

export const isPersonalWorkspace = (workspace: { readonly slug: string }): boolean =>
	workspace.slug === DEFAULT_PERSONAL_WORKSPACE_SLUG;

/** A machine's id: generated (a UUID) or set with `--machine-id`, lowercase letters, digits and dashes. */
export const MachineId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));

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

/** How a machine got its id: generated on first run, or set with `--machine-id`. */
export const IdSource = Schema.Literals(["generated", "flag"]);

/** What a machine says about itself when it pairs and on every heartbeat. */
export const MachineInfo = Schema.Struct({
	id: MachineId,
	source: IdSource,
	localHostName: Schema.String,
	givenName: Schema.NullOr(Schema.String),
	os: Schema.String,
	arch: Schema.String,
	version: Schema.String,
});
export type MachineInfo = typeof MachineInfo.Type;

export class Machine extends Schema.Class<Machine>("Relay.Machine")({
	...MachineInfo.fields,
	workspaceId: WorkspaceId,
	/** The thumbprint of the key the link is live under; a home holds that key for this workspace. */
	keyId: Schema.String,
	/** The thumbprint of the home's identity key: links with the same one, in any workspace, are one machine. */
	identityKeyId: Schema.String,
	accountId: Schema.String,
	online: Schema.Boolean,
	lastSeenAt: Schema.NullOr(Schema.String),
}) {}

// Signed machine requests: the body carries one compact JWS whose claims name the operation, so a
// signature made for one endpoint is refused by every other.

export const SignedRequest = Schema.Struct({ jws: Schema.String });

export const PairingClaims = Schema.Struct({
	op: Schema.Literal("pairing.create"),
	iat: Schema.Number,
	machine: MachineInfo,
	/** The workspace the connect started from; the approver may pick another when it is null. */
	workspaceId: Schema.NullOr(WorkspaceId),
	/** An {@link IdentityClaims} JWS by the home's identity key, naming this request's key. */
	identity: Schema.String,
});
export type PairingClaims = typeof PairingClaims.Type;

/**
 * A home's identity key vouching for one of its link keys. It embeds the identity key and names the link
 * key's thumbprint, so the binding can't be replayed for another link.
 */
export const IdentityClaims = Schema.Struct({
	op: Schema.Literal("identity.bind"),
	iat: Schema.Number,
	keyId: Schema.String,
});
export type IdentityClaims = typeof IdentityClaims.Type;

/** A pairing's poll, signed with the key it registered: only that process learns the outcome. */
export const PollClaims = Schema.Struct({
	op: Schema.Literal("pairing.poll"),
	iat: Schema.Number,
});
export type PollClaims = typeof PollClaims.Type;

export const HeartbeatClaims = Schema.Struct({
	op: Schema.Literal("machine.heartbeat"),
	iat: Schema.Number,
	workspaceId: WorkspaceId,
	machine: MachineInfo,
});
export type HeartbeatClaims = typeof HeartbeatClaims.Type;

export const RevokeClaims = Schema.Struct({
	op: Schema.Literal("machine.revoke"),
	iat: Schema.Number,
	/** Used once: a replayed revoke is refused. */
	jti: Schema.String,
	workspaceId: WorkspaceId,
	machineId: MachineId,
});
export type RevokeClaims = typeof RevokeClaims.Type;

export const PairingCreated = Schema.Struct({
	userCode: Schema.String,
	expiresIn: Schema.Int,
	interval: Schema.Int,
});

export const Connected = Schema.Struct({
	machineId: MachineId,
	workspace: Schema.Struct({ id: WorkspaceId, name: Schema.String }),
	account: Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) }),
});
export type Connected = typeof Connected.Type;

export const PairingStatus = Schema.Union([
	/** `superseded`: another connect for this machine and workspace was activated first. */
	Schema.Struct({ status: Schema.Literals(["pending", "expired", "declined", "superseded"]) }),
	Schema.Struct({ status: Schema.Literal("approved"), connected: Connected }),
]);
export type PairingStatus = typeof PairingStatus.Type;

/** A machine that ran `codework connect` for a workspace and waits for a member to approve its code. */
export class PendingPairing extends Schema.Class<PendingPairing>("Relay.PendingPairing")({
	userCode: Schema.String,
	machine: MachineInfo,
	/** `approved`: a member approved it and the machine's next poll links it. */
	status: Schema.Literals(["pending", "approved"]),
	/** A machine with this id is already in the workspace; approving replaces its link. */
	replaces: Schema.Boolean,
	createdAt: Schema.String,
	expiresAt: Schema.String,
}) {}

export const WorkspaceName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(64));
