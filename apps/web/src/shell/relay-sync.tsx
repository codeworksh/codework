import { useClerk } from "@clerk/electron/react";
import { Relay } from "@codeworksh/schema/relay";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo } from "react";

import {
	bindEndpointAtom,
	fetchRelayMachinesAtom,
	isSignedOut,
	meAtom,
	reachAtom,
	setSession,
	unbindEndpointAtom,
} from "../kernel/relay";
import { Server } from "../kernel/rpc";
import { serversAtom } from "../kernel/servers";

const endpointProofAtom = Server.mutation("servers.endpointProof");
const reconcileRelayAtom = Server.mutation("servers.reconcileRelay");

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
		setSession(async () => null, null);
		await clerk.signOut();
	};
}

/**
 * Keeps Relay and the local app server synchronized for the signed-in account:
 * - binds this desktop's Iroh device key + paired-machine vouches via `POST /v1/endpoints`
 * - reconciles the account's own machines into `owner` rows, and shared workspaces' linked machines into
 *   read-only `member` rows, in `app.db`
 * - clears all `owner` and `member` rows whenever signed out; {@link useSignOut} unbinds the device key first
 */
export function RelaySync({ loaded, signedIn }: { readonly loaded: boolean; readonly signedIn: boolean }) {
	const me = useAtomValue(meAtom);
	const reach = useAtomValue(reachAtom);
	const servers = useAtomValue(serversAtom);
	const getProof = useAtomSet(endpointProofAtom, { mode: "promise" });
	const bindEndpoint = useAtomSet(bindEndpointAtom, { mode: "promise" });
	const fetchMachines = useAtomSet(fetchRelayMachinesAtom, { mode: "promise" });
	const reconcile = useAtomSet(reconcileRelayAtom, { mode: "promise" });

	const accountId = signedIn && AsyncResult.isSuccess(me) ? me.value.account.id : null;
	const personalWorkspaceId =
		signedIn && AsyncResult.isSuccess(me) ? (me.value.workspaces.find(Relay.isPersonalWorkspace)?.id ?? null) : null;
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
		const bind = async () => {
			const { endpointId, jws, vouches } = await getProof({ payload: { accountId } });
			if (cancelled) return;
			rememberEndpoint(endpointId);
			return bindEndpoint({ jws, vouch: vouches });
		};
		const run = () => {
			// Sleep can age a proof past Relay's freshness window. Retry once with a new proof.
			void bind().catch((error) => {
				if (!cancelled && isSignedOut(error)) return bind().catch(() => undefined);
			});
		};
		run();
		const timer = setInterval(run, BIND_REFRESH_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [accountId, pairedEndpointsKey, reachable, getProof, bindEndpoint]);

	// Reconcile owned machines into owner rows and shared workspace machines into read-only member rows.
	useEffect(() => {
		if (accountId === null || personalWorkspaceId === null || !reachable) return;
		let cancelled = false;
		const shared = sharedKey === "" ? [] : sharedKey.split(",");
		const run = () => {
			void fetchMachines({ personalWorkspaceId, sharedWorkspaceIds: shared })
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
	}, [accountId, personalWorkspaceId, sharedKey, pairedEndpointsKey, reachable, fetchMachines, reconcile]);

	return null;
}
