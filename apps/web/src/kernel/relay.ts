import { Relay } from "@codeworksh/schema/relay";
import { Cause, Context, Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { AsyncResult, Atom } from "effect/reactivity";

import { messageOf } from "@/lib/utils";

const configured: unknown = import.meta.env.CODEWORK_RELAY_URL;
/** The relay the app talks to; `CODEWORK_RELAY_URL` in the repo's .env.local points a dev build elsewhere. */
const relayUrl = typeof configured === "string" && configured !== "" ? configured : "https://relay.codework.sh";

// The signed-in person's session token, read fresh for each call (Clerk's tokens live a minute). The auth
// gate sets it once Clerk has loaded; until then calls go without one and the relay refuses them.
type TokenSource = (options?: { readonly skipCache?: boolean }) => Promise<string | null>;
let sessionToken: TokenSource = () => Promise.resolve(null);
/** Where the signed-in person's account is remembered on this device, so it shows while out of reach. */
let accountKey: string | undefined;
/** Display name passed on first `/v1/me` so Relay names the personal workspace after the signed-in user. */
let personalWorkspaceName: string | undefined;
export const setSession = (source: TokenSource, userId: string | null | undefined, workspaceName?: string) => {
	sessionToken = source;
	accountKey = userId == null ? undefined : `codework.account.${userId}`;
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
/** The current token, or none when Clerk can't give one (still loading, offline). */
const currentToken = (skipCache = false) =>
	Effect.tryPromise(() => sessionToken({ skipCache })).pipe(Effect.orElseSucceed(() => null));

class Client extends Context.Service<Client, HttpApiClient.ForApi<typeof Relay.Api>>()("codework/web/Relay") {
	static readonly layer = Layer.effect(
		Client,
		HttpApiClient.make(Relay.Api, {
			baseUrl: relayUrl,
			transformClient: (client) =>
				client.pipe(
					HttpClient.mapRequestEffect((request) =>
						currentToken().pipe(
							Effect.map((token) => (token === null ? request : HttpClientRequest.bearerToken(request, token))),
						),
					),
					HttpClient.transform((response, request) =>
						Effect.gen(function* () {
							const first = yield* response;
							if (first.status !== 401) return first;
							const token = yield* currentToken(true);
							return token === null
								? first
								: yield* client.execute(HttpClientRequest.bearerToken(request, token));
						}),
					),
					HttpClient.tap((response) =>
						Effect.sync(() =>
							report(response.status === 401 ? "signedOut" : response.status === 503 ? "unavailable" : "ok"),
						),
					),
					HttpClient.tapError((error) =>
						Effect.sync(() => {
							if (error.reason._tag === "TransportError") report("unreachable");
						}),
					),
				),
		}),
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
			// Without a session yet there is nothing to ask the relay with; wait for one.
			const get = Effect.gen(function* () {
				if ((yield* currentToken()) === null) return yield* pending();
				return yield* client.me.get({
					query: personalWorkspaceName === undefined ? {} : { personalWorkspaceName },
				});
			});
			return yield* get.pipe(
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

/** Approves a machine's registration code for the signed-in account. */
export const approveAtom = runtime.fn((input: { readonly userCode: string }) =>
	Effect.gen(function* () {
		const client = yield* Client;
		return yield* client.me.approve({ payload: { userCode: input.userCode } });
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
