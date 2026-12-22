import { Relay } from "@codeworksh/schema/relay";
import { Cause, Context, Duration, Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { AsyncResult, Atom } from "effect/reactivity";

import { messageOf } from "@/lib/utils";

const configured: unknown = import.meta.env.CODEWORK_RELAY_URL;
/** The relay the app talks to; `CODEWORK_RELAY_URL` in the repo's .env.local points a dev build elsewhere. */
const relayUrl = typeof configured === "string" && configured !== "" ? configured : "https://relay.codework.sh";

// The signed-in person's session token, read fresh for each call (Clerk's tokens live a minute). The auth
// gate sets it before rendering the shell.
type TokenSource = (options?: { readonly skipCache?: boolean }) => Promise<string | null>;
let sessionToken: TokenSource = () => Promise.resolve(null);
/** Where the signed-in person's account is remembered on this device, so it shows while out of reach. */
let accountKey: string | undefined;
/** Display name passed on first `/v1/me` so Relay names the personal workspace after the signed-in user. */
let personalWorkspaceName: string | undefined;
export const setSession = (source: TokenSource, userId: string | null | undefined, workspaceName?: string) => {
	sessionToken = source;
	const next = userId == null ? undefined : `codework.account.${userId}`;
	if (accountKey !== next) {
		accountKey = next;
		report("ok");
	}
	personalWorkspaceName = workspaceName;
};

const remembered = (): Relay.Me | undefined => {
	try {
		const saved = accountKey === undefined ? null : localStorage.getItem(accountKey);
		return saved === null ? undefined : Schema.decodeUnknownSync(Relay.Me)(JSON.parse(saved));
	} catch {
		// Unreadable or from an older shape: nothing remembered.
		return undefined;
	}
};
const remember = (me: Relay.Me) => {
	try {
		if (accountKey !== undefined) localStorage.setItem(accountKey, JSON.stringify(Schema.encodeSync(Relay.Me)(me)));
	} catch {
		// Unsaved, the account still shows until the app quits.
	}
};

/**
 * Whether the relay answers, as the latest call to it found: `unreachable` (no answer at all) or
 * `unavailable` (it answered that its sign-in vendor is out of reach).
 */
export type Reach = "ok" | "unreachable" | "unavailable" | "signedOut";
let reach: Reach = "ok";
const reachListeners = new Set<(next: Reach) => void>();
const report = (next: Reach) => {
	if (next === reach) return;
	reach = next;
	for (const listener of reachListeners) listener(next);
};
export const reachAtom = Atom.make((get) => {
	const listener = (next: Reach) => get.setSelf(next);
	reachListeners.add(listener);
	get.addFinalizer(() => reachListeners.delete(listener));
	return reach;
}).pipe(Atom.keepAlive);

/** No session token yet: Clerk is still loading or unreachable. Worth asking again. */
class SessionPending extends Schema.TaggedError<SessionPending>()("Relay.SessionPending", {
	message: Schema.String,
}) {}
const pending = () => new SessionPending({ message: "Waiting for your sign-in to load" });
const currentToken = (skipCache = false) =>
	Effect.tryPromise({ try: () => sessionToken({ skipCache }), catch: pending }).pipe(
		Effect.flatMap((token) => (token ? Effect.succeed(token) : Effect.fail(pending()))),
	);

const RETRY_UNAUTHORIZED_DELAY = Duration.millis(750);

const authenticated = (client: HttpClient.HttpClient) =>
	HttpClient.makeWith(
		(input: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
			Effect.gen(function* () {
				const request = yield* input;
				const key = accountKey;
				if (!key) return yield* pending();
				const tokenForSession = (skipCache: boolean) =>
					Effect.gen(function* () {
						if (key !== accountKey) return yield* pending();
						return yield* currentToken(skipCache).pipe(
							Effect.tapError(() =>
								Effect.sync(() => {
									if (key === accountKey) report(navigator.onLine === false ? "unreachable" : "unavailable");
								}),
							),
						);
					});
				const send = (token: string) =>
					Effect.gen(function* () {
						if (key !== accountKey) return yield* pending();
						const response = yield* client.execute(HttpClientRequest.bearerToken(request, token)).pipe(
							Effect.tapError((error) =>
								Effect.sync(() => {
									if (key === accountKey && error.reason._tag === "TransportError") report("unreachable");
								}),
							),
						);
						if (key !== accountKey) return yield* pending();
						return response;
					});
				const token = yield* tokenForSession(false);
				let response = yield* send(token);
				if (response.status === 401) {
					// Bind also rejects expired proofs. Replay only if the bearer changed.
					const bind = request.method === "POST" && request.url.endsWith("/v1/endpoints");
					const fresh = yield* tokenForSession(true);
					if (bind && fresh === token) return response;
					response = yield* send(fresh);
					if (bind && response.status === 401) return response;
					if (response.status === 401) {
						yield* Effect.sleep(RETRY_UNAUTHORIZED_DELAY);
						response = yield* send(yield* tokenForSession(true));
					}
				}
				report(response.status === 401 ? "signedOut" : response.status === 503 ? "unavailable" : "ok");
				return response;
			}),
		(request) => Effect.succeed(request),
	);

class Client extends Context.Service<Client, HttpApiClient.ForApi<typeof Relay.Api, SessionPending>>()(
	"codework/web/Relay",
) {
	static readonly layer = Layer.effect(
		Client,
		Effect.flatMap(HttpClient.HttpClient, (client) =>
			HttpApiClient.makeWith(Relay.Api, {
				baseUrl: relayUrl,
				httpClient: authenticated(client),
			}),
		),
	).pipe(Layer.provide(FetchHttpClient.layer));
}

const runtime = Atom.runtime(Client.layer);

const isUnauthorized = Schema.is(Relay.Unauthorized);

const unreachable = /transport error|fetch failed|econnrefused|enotfound|etimedout|network/i;

/** A relay failure in people's words: a network failure reads as one; the relay's own message otherwise. */
export const relayFailure = (cause: unknown) => {
	if (isUnauthorized(Cause.isCause(cause) ? Cause.squash(cause) : cause))
		return "Your sign-in expired. Sign in again.";
	const message = messageOf(cause);
	return unreachable.test(message) ? "Can’t reach Relay servers. Check your connection, then try again." : message;
};

/** A failure that passes on its own: the relay or its sign-in vendor out of reach, or no session yet. */
export const isTransient = (cause: unknown) => {
	const error = Cause.isCause(cause) ? Cause.squash(cause) : cause;
	return (
		Schema.is(Relay.Unavailable)(error) ||
		Schema.is(SessionPending)(error) ||
		(HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError")
	);
};

/** The relay refused the session even with a fresh token: the person has to sign in again. */
export const isSignedOut = (cause: unknown) => isUnauthorized(Cause.isCause(cause) ? Cause.squash(cause) : cause);

/**
 * The signed-in account and the workspaces it belongs to. A refused session gets one more try with a
 * fresh token (it may only be stale after sleep). Out of reach, it is what the relay last said on this
 * device, and the status slot says so; it fails only when nothing was remembered yet.
 */
export const meAtom = runtime
	.atom(
		Effect.gen(function* () {
			const client = yield* Client;
			return yield* client.me
				.get({
					query: personalWorkspaceName === undefined ? {} : { personalWorkspaceName },
				})
				.pipe(
					Effect.tap((me) => Effect.sync(() => remember(me))),
					Effect.catchIf(isTransient, (error) => {
						const known = remembered();
						return known === undefined ? Effect.fail(error) : Effect.succeed(known);
					}),
				);
		}),
	)
	.pipe(Atom.keepAlive);

const workspaceKey = "codework.workspace";

const savedWorkspace = () => {
	try {
		return localStorage.getItem(workspaceKey) ?? undefined;
	} catch {
		// Storage can be unavailable; the first workspace is used.
		return undefined;
	}
};

/** The workspace picked in this app, remembered across launches. */
const chosenAtom = Atom.writable(
	() => savedWorkspace(),
	(ctx, id: string) => {
		try {
			localStorage.setItem(workspaceKey, id);
		} catch {
			// Unsaved, the choice still holds until the app quits.
		}
		ctx.setSelf(id);
	},
);

/** Picks the workspace the app works in. */
export const chooseWorkspaceAtom = Atom.writable(
	() => undefined,
	(ctx, id: string) => ctx.set(chosenAtom, id),
);

/** The workspace the app works in: the one picked, while the account still belongs to it, else the personal one. */
export const workspaceAtom = Atom.make((get) => {
	const chosen = get(chosenAtom);
	return AsyncResult.map(
		get(meAtom),
		(me) =>
			me.workspaces.find((workspace) => workspace.id === chosen) ??
			me.workspaces.find(Relay.isPersonalWorkspace) ??
			me.workspaces[0],
	);
});

/** Creates a workspace the account owns and switches the app to it. */
export const createWorkspaceAtom = runtime.fn((name: string, get) =>
	Effect.gen(function* () {
		const client = yield* Client;
		const workspace = yield* client.workspace.create({ payload: { name } });
		get.set(chosenAtom, workspace.id);
		get.refresh(meAtom);
		return workspace;
	}),
);

/** The cache key for `machinesAtom`: `"local"` for the personal workspace, else the shared workspace id. */
export const machinesKey = (workspace: Relay.Workspace) =>
	Relay.isPersonalWorkspace(workspace) ? Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG : workspace.id;

/** Issues a short-lived, single-use challenge bound to the signed-in account for desktop-started connects. */
export const requestChallenge = Effect.gen(function* () {
	const client = yield* Client;
	return yield* client.me.challenge();
}).pipe(Effect.provide(Client.layer));

/** Inspects a pending machine registration code, returning identity and origin details before approval. */
export const inspectAtom = runtime.fn((input: { readonly userCode: string }) =>
	Effect.gen(function* () {
		const client = yield* Client;
		return yield* client.me.inspect({ payload: { userCode: input.userCode } });
	}),
);

/** Approves a machine's registration code for the signed-in account, pinned by keyId or challenge. */
export const approveAtom = runtime.fn(
	(input: {
		readonly userCode: string;
		readonly keyId?: string | undefined;
		readonly challenge?: string | undefined;
	}) =>
		Effect.gen(function* () {
			const client = yield* Client;
			return yield* client.me.approve({
				payload: {
					userCode: input.userCode,
					...(input.keyId === undefined ? {} : { keyId: input.keyId }),
					...(input.challenge === undefined ? {} : { challenge: input.challenge }),
				},
			});
		}),
);

/**
 * The machines for a workspace key: `"local"` reads the account's owned machines from `GET /v1/machines`;
 * a shared workspace id reads its linked machines from `GET /v1/workspaces/:wid/machines`.
 */
export const machinesAtom = Atom.family((key: string) =>
	runtime.atom(
		Effect.gen(function* () {
			const client = yield* Client;
			return key === Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG
				? yield* client.me.machines()
				: yield* client.workspace.machines({ params: { workspaceId: key } });
		}),
	),
);

/** Links an owned machine to a shared workspace. */
export const linkMachineAtom = runtime.fn((input: { readonly workspaceId: string; readonly machineId: string }) =>
	Effect.gen(function* () {
		const client = yield* Client;
		return yield* client.workspace.link({
			params: { workspaceId: input.workspaceId },
			payload: { machineId: input.machineId },
		});
	}),
);

/** Unlinks a machine from a shared workspace, as its owner or a workspace owner or admin. */
export const unlinkMachineAtom = runtime.fn((input: { readonly workspaceId: string; readonly machineId: string }) =>
	Effect.gen(function* () {
		const client = yield* Client;
		return yield* client.workspace.unlink({
			params: { workspaceId: input.workspaceId, machineId: input.machineId },
		});
	}),
);

/** Deregisters a machine owned by this account on Relay, removing its links across all workspaces. */
export const removeMachineAtom = runtime.fn(
	(input: { readonly machineId: string; readonly afterDisconnect: boolean }) =>
		Effect.gen(function* () {
			const client = yield* Client;
			const remove = client.me.remove({ params: { machineId: input.machineId } });
			// The machine may already have revoked itself before its acknowledgement was lost.
			return yield* input.afterDisconnect
				? remove.pipe(Effect.catchTag("Relay.NotFound", () => Effect.void))
				: remove;
		}),
);

/** Binds this desktop's Iroh device key to the signed-in account and upserts vouched endpoints. */
export const bindEndpointAtom = runtime.fn((input: { readonly jws: string; readonly vouch: ReadonlyArray<string> }) =>
	Effect.gen(function* () {
		const client = yield* Client;
		return yield* client.me.endpoints({ payload: { jws: input.jws, vouch: [...input.vouch] } });
	}),
);

/** Unbinds this desktop's Iroh device key from the signed-in account (e.g. on sign-out). */
export const unbindEndpointAtom = runtime.fn((endpointId: string) =>
	Effect.gen(function* () {
		const client = yield* Client;
		return yield* client.me.unbind({ params: { endpointId } }).pipe(Effect.ignore);
	}),
);

/**
 * Fetches the account's own machines and every shared workspace's linked machines in parallel, for the
 * app server's owner and member rows. An owned machine names the personal workspace as its scope.
 */
export const fetchRelayMachinesAtom = runtime.fn(
	(input: { readonly personalWorkspaceId: string; readonly sharedWorkspaceIds: ReadonlyArray<string> }) =>
		Effect.gen(function* () {
			const client = yield* Client;
			const owned = client.me.machines().pipe(
				Effect.map((machines) =>
					machines.map((machine) => ({
						access: "owner" as const,
						workspaceId: input.personalWorkspaceId,
						machineId: machine.id,
						name: machine.givenName ?? machine.localHostName ?? "",
						endpointId: machine.endpointId,
						irohRelayUrl: machine.irohRelayUrl,
					})),
				),
			);
			const shared = Effect.forEach(
				input.sharedWorkspaceIds,
				(workspaceId) =>
					client.workspace.machines({ params: { workspaceId } }).pipe(
						Effect.map((machines) =>
							machines.map((machine) => ({
								access: "member" as const,
								workspaceId,
								machineId: machine.id,
								name: machine.givenName ?? machine.localHostName ?? "",
								endpointId: machine.endpointId,
								irohRelayUrl: machine.irohRelayUrl,
							})),
						),
						// Only Relay's own refusal means no machines; out of reach, the fetch fails and the
						// rows already here stay.
						Effect.catchTags({
							"Relay.Forbidden": () => Effect.succeed([]),
							"Relay.BadRequest": () => Effect.succeed([]),
						}),
					),
				{ concurrency: 4 },
			);
			const [mine, lists] = yield* Effect.all([owned, shared], { concurrency: 2 });
			return [...mine, ...lists.flat()];
		}),
);

/** Live pending workspace invites matching the signed-in person's Clerk-verified email(s). */
export const myInvitesAtom = runtime
	.atom(
		Effect.gen(function* () {
			const client = yield* Client;
			if (!accountKey) return [] as ReadonlyArray<Relay.PendingInvite>;
			return yield* client.me.invites().pipe(Effect.catchIf(isTransient, () => Effect.succeed([])));
		}),
	)
	.pipe(Atom.keepAlive);

/** Accepts a pending invite, switches into the joined workspace, and refreshes account/invite state. */
export const acceptInviteAtom = runtime.fn((inviteId: string, get) =>
	Effect.gen(function* () {
		const client = yield* Client;
		const workspace = yield* client.me.accept({ params: { inviteId } });
		get.set(chosenAtom, workspace.id);
		get.refresh(meAtom);
		get.refresh(myInvitesAtom);
		return workspace;
	}),
);

/** Declines a pending invite and refreshes pending invites. */
export const declineInviteAtom = runtime.fn((inviteId: string, get) =>
	Effect.gen(function* () {
		const client = yield* Client;
		yield* client.me.decline({ params: { inviteId } });
		get.refresh(myInvitesAtom);
	}),
);

/** Members of a shared workspace. */
export const workspaceMembersAtom = Atom.family((workspaceId: string) =>
	runtime.atom(
		Effect.gen(function* () {
			const client = yield* Client;
			return yield* client.workspace.members({ params: { workspaceId } });
		}),
	),
);

/** Pending invites of a shared workspace (for owners and admins). */
export const workspaceInvitesAtom = Atom.family((workspaceId: string) =>
	runtime.atom(
		Effect.gen(function* () {
			const client = yield* Client;
			return yield* client.workspace.invites({ params: { workspaceId } });
		}),
	),
);

/** Sends an email invite to a shared workspace (defaults to `member`). */
export const createInviteAtom = runtime.fn(
	(input: { readonly workspaceId: string; readonly email: string; readonly role?: typeof Relay.Role.Type }, get) =>
		Effect.gen(function* () {
			const client = yield* Client;
			const invite = yield* client.workspace.invite({
				params: { workspaceId: input.workspaceId },
				payload: input.role === undefined ? { email: input.email } : { email: input.email, role: input.role },
			});
			get.refresh(workspaceInvitesAtom(input.workspaceId));
			return invite;
		}),
);

/** Resends a pending workspace invite, extending its expiry and re-triggering email delivery. */
export const resendInviteAtom = runtime.fn((input: { readonly workspaceId: string; readonly inviteId: string }, get) =>
	Effect.gen(function* () {
		const client = yield* Client;
		const invite = yield* client.workspace.resend({
			params: { workspaceId: input.workspaceId, inviteId: input.inviteId },
		});
		get.refresh(workspaceInvitesAtom(input.workspaceId));
		return invite;
	}),
);

/** Revokes a pending workspace invite. */
export const revokeInviteAtom = runtime.fn((input: { readonly workspaceId: string; readonly inviteId: string }, get) =>
	Effect.gen(function* () {
		const client = yield* Client;
		yield* client.workspace.revoke({
			params: { workspaceId: input.workspaceId, inviteId: input.inviteId },
		});
		get.refresh(workspaceInvitesAtom(input.workspaceId));
	}),
);

/** Updates a member's role in a shared workspace. */
export const updateMemberRoleAtom = runtime.fn(
	(input: { readonly workspaceId: string; readonly accountId: string; readonly role: typeof Relay.Role.Type }, get) =>
		Effect.gen(function* () {
			const client = yield* Client;
			const updated = yield* client.workspace.role({
				params: { workspaceId: input.workspaceId, accountId: input.accountId },
				payload: { role: input.role },
			});
			get.refresh(workspaceMembersAtom(input.workspaceId));
			get.refresh(meAtom);
			return updated;
		}),
);

/** Removes a member or leaves a shared workspace (`accountId === self`). */
export const removeMemberAtom = runtime.fn((input: { readonly workspaceId: string; readonly accountId: string }, get) =>
	Effect.gen(function* () {
		const client = yield* Client;
		yield* client.workspace.remove({
			params: { workspaceId: input.workspaceId, accountId: input.accountId },
		});
		get.refresh(workspaceMembersAtom(input.workspaceId));
		get.refresh(meAtom);
	}),
);
