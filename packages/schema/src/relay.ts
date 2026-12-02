import { Context, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";
import {
	Machine,
	MachineId,
	MachineInfo,
	Me,
	PairingCreated,
	PairingStatus,
	PendingPairing,
	SignedRequest,
	Workspace,
	WorkspaceId,
	WorkspaceName,
} from "./records.ts";

// The relay's HTTP API (relay.codework.sh): people call it with an auth-vendor session token, machines
// with requests signed by their own key (see ./jws.ts). The relay implements it; codework is a client.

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

/** The machine's link to the workspace is gone: revoked, replaced, or its owner left. Reconnect to restore it. */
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

/** A person whose session token the auth vendor verified: only the vendor's subject id. */
export class Person extends Context.Service<Person, { readonly authId: string }>()("relay/Person") {}

/** Verifies a person's bearer session token and provides {@link Person}. */
export class PersonAuth extends HttpApiMiddleware.Service<PersonAuth, { provides: Person; requires: never }>()(
	"relay/PersonAuth",
	{
		security: { bearer: HttpApiSecurity.bearer },
		error: [Unauthorized, Unavailable],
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
	)
	.middleware(PersonAuth) {}

/** People create workspaces, and manage pairings and machines in a workspace they belong to. */
export class WorkspaceGroup extends HttpApiGroup.make("workspace")
	.add(
		HttpApiEndpoint.post("create", "/v1/workspaces", {
			payload: Schema.Struct({ name: WorkspaceName }),
			success: Workspace,
			error: BadRequest,
		}),
		/** Approves a code; the machine's next poll links it, so it answers with what the machine said. */
		HttpApiEndpoint.post("approve", "/v1/workspaces/:workspaceId/pairings/approve", {
			params: { workspaceId: WorkspaceId },
			payload: Schema.Struct({ userCode: Schema.String }),
			success: Schema.Struct({ machine: MachineInfo }),
			error: [NotFound, Forbidden],
		}),
		HttpApiEndpoint.get("machines", "/v1/workspaces/:workspaceId/machines", {
			params: { workspaceId: WorkspaceId },
			success: Schema.Array(Machine),
			error: Forbidden,
		}),
		/** The workspace's pending connects, each with the code its machine shows. */
		HttpApiEndpoint.get("pairings", "/v1/workspaces/:workspaceId/pairings", {
			params: { workspaceId: WorkspaceId },
			success: Schema.Array(PendingPairing),
			error: Forbidden,
		}),
		/** Turns a pending connect away; the waiting machine hears it was declined. */
		HttpApiEndpoint.post("decline", "/v1/workspaces/:workspaceId/pairings/decline", {
			params: { workspaceId: WorkspaceId },
			payload: Schema.Struct({ userCode: Schema.String }),
			error: [NotFound, Forbidden],
		}),
		/** Disconnects a machine from the workspace: its owner, or a workspace owner or admin, may. */
		HttpApiEndpoint.post("remove", "/v1/workspaces/:workspaceId/machines/:machineId/remove", {
			params: { workspaceId: WorkspaceId, machineId: MachineId },
			payload: Schema.Struct({ keyId: Schema.String }),
			error: [NotFound, Forbidden],
		}),
	)
	.middleware(PersonAuth) {}

/** Machines authenticate each request with a signature, not a session. */
export class MachineGroup extends HttpApiGroup.make("machine").add(
	HttpApiEndpoint.post("pair", "/v1/pairings", {
		payload: SignedRequest,
		success: PairingCreated,
		error: [Unauthorized, NotFound],
	}),
	HttpApiEndpoint.post("poll", "/v1/pairings/poll", {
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
) {}

export class Api extends HttpApi.make("relay").add(MeGroup).add(WorkspaceGroup).add(MachineGroup) {}

export * from "./records.ts";
export * as Relay from "./relay.ts";
