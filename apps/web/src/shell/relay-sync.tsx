import { useClerk } from "@clerk/electron/react";
import { Relay } from "@codeworksh/schema/relay";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo } from "react";

import { bindEndpointAtom, fetchSharedMachinesAtom, meAtom, reachAtom, unbindEndpointAtom } from "../kernel/relay";
import { Server } from "../kernel/rpc";
import { serversAtom } from "../kernel/servers";

const endpointProofAtom = Server.mutation("servers.endpointProof");
const reconcileMembersAtom = Server.mutation("servers.reconcileMembers");

const BIND_REFRESH_MS = 5 * 60_000;
const DIRECTORY_REFRESH_MS = 30_000;

// The bound endpoint is read and reset only through these two functions: written inline in a hook, the
// compiler moved the reset ahead of the read, and sign-out never sent the unbind.
let boundEndpointId: string | null = null;

const rememberEndpoint = (endpointId: string) => {
	boundEndpointId = endpointId;
};

const takeEndpoint = () => {
	const endpointId = boundEndpointId;
	boundEndpointId = null;
	return endpointId;
};

/** Unbinds this desktop's endpoint while the Clerk session token is still valid, then signs out. */
export function useSignOut() {
	const clerk = useClerk();
	const unbindEndpoint = useAtomSet(unbindEndpointAtom, { mode: "promise" });
	return async () => {
		const endpointId = takeEndpoint();
		if (endpointId !== null) await unbindEndpoint(endpointId).catch(() => undefined);
		await clerk.signOut();
	};
}

/**
 * Keeps Relay and the local app server synchronized for the signed-in account:
 * - binds this desktop's Iroh device key + paired-machine vouches via `POST /v1/endpoints`
 * - reconciles shared workspaces' linked machines into read-only `member` rows in `app.db`
 * - clears all `member` rows whenever signed out; {@link useSignOut} unbinds the device key first
 */
export function RelaySync({ loaded, signedIn }: { readonly loaded: boolean; readonly signedIn: boolean }) {
	const me = useAtomValue(meAtom);
	const reach = useAtomValue(reachAtom);
	const servers = useAtomValue(serversAtom);
	const getProof = useAtomSet(endpointProofAtom, { mode: "promise" });
	const bindEndpoint = useAtomSet(bindEndpointAtom, { mode: "promise" });
	const fetchShared = useAtomSet(fetchSharedMachinesAtom, { mode: "promise" });
	const reconcile = useAtomSet(reconcileMembersAtom, { mode: "promise" });

	const accountId = signedIn && AsyncResult.isSuccess(me) ? me.value.account.id : null;
	const sharedWorkspaceIds = useMemo(() => {
		if (!signedIn || !AsyncResult.isSuccess(me)) return [];
		return me.value.workspaces.filter((ws) => !Relay.isPersonalWorkspace(ws)).map((ws) => ws.id);
	}, [signedIn, me]);
	const sharedKey = sharedWorkspaceIds.join(",");

	// Re-bind whenever the set of paired machines' endpoint IDs changes so newly paired unlinked machines are vouched.
	const pairedEndpointsKey = useMemo(() => {
		if (!AsyncResult.isSuccess(servers)) return "";
		return servers.value
			.flatMap((s) =>
				s.kind === "remote" && s.accessMode === "paired" && s.irohEndpointId !== null ? [s.irohEndpointId] : [],
			)
			.sort()
			.join(",");
	}, [servers]);

	// Signed out, the session token is gone and Relay would refuse an unbind: the key is forgotten here
	// and lapses on Relay with its own expiry.
	useEffect(() => {
		if (!loaded || signedIn) return;
		takeEndpoint();
		void reconcile({ payload: { accountId: null, entries: [] } }).catch(() => undefined);
	}, [loaded, signedIn, reconcile]);

	const reachable = reach === "ok";

	// Bind device key & paired vouches while signed in.
	useEffect(() => {
		if (accountId === null || !reachable) return;
		let cancelled = false;
		const run = () => {
			void getProof({ payload: { accountId } })
				.then(({ endpointId, jws, vouches }) => {
					if (cancelled) return;
					rememberEndpoint(endpointId);
					return bindEndpoint({ jws, vouch: vouches });
				})
				.catch(() => undefined);
		};
		run();
		const timer = setInterval(run, BIND_REFRESH_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [accountId, pairedEndpointsKey, reachable, getProof, bindEndpoint]);

	// Reconcile shared workspace machines into read-only member rows.
	useEffect(() => {
		if (accountId === null || !reachable) return;
		let cancelled = false;
		const workspaceIds = sharedKey === "" ? [] : sharedKey.split(",");
		const run = () => {
			if (workspaceIds.length === 0) {
				void reconcile({ payload: { accountId, entries: [] } }).catch(() => undefined);
				return;
			}
			void fetchShared(workspaceIds)
				.then((entries) => {
					if (cancelled) return;
					return reconcile({ payload: { accountId, entries } });
				})
				.catch(() => undefined);
		};
		run();
		const timer = setInterval(run, DIRECTORY_REFRESH_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [accountId, sharedKey, pairedEndpointsKey, reachable, fetchShared, reconcile]);

	return null;
}
