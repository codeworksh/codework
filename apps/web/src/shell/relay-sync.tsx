import { Relay } from "@codeworksh/schema/relay";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useRef } from "react";

import { bindEndpointAtom, fetchSharedMachinesAtom, meAtom, reachAtom, unbindEndpointAtom } from "../kernel/relay";
import { Server } from "../kernel/rpc";
import { serversAtom } from "../kernel/servers";

const endpointProofAtom = Server.mutation("servers.endpointProof");
const reconcileMembersAtom = Server.mutation("servers.reconcileMembers");

const BIND_REFRESH_MS = 5 * 60_000;
const DIRECTORY_REFRESH_MS = 30_000;

/**
 * Keeps Relay and the local app server synchronized for the signed-in account:
 * - binds this desktop's Iroh device key + paired-machine vouches via `POST /v1/endpoints`
 * - reconciles shared workspaces' linked machines into read-only `member` rows in `app.db`
 * - unbinds the device key and clears all `member` rows on sign-out
 */
export function RelaySync({ signedIn }: { readonly signedIn: boolean }) {
	const me = useAtomValue(meAtom);
	const reach = useAtomValue(reachAtom);
	const servers = useAtomValue(serversAtom);
	const getProof = useAtomSet(endpointProofAtom, { mode: "promise" });
	const bindEndpoint = useAtomSet(bindEndpointAtom, { mode: "promise" });
	const unbindEndpoint = useAtomSet(unbindEndpointAtom, { mode: "promise" });
	const fetchShared = useAtomSet(fetchSharedMachinesAtom, { mode: "promise" });
	const reconcile = useAtomSet(reconcileMembersAtom, { mode: "promise" });

	const boundEndpointRef = useRef<string | null>(null);
	const wasSignedInRef = useRef(false);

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

	// Handle sign-out: clear all member rows + best-effort unbind the device key.
	useEffect(() => {
		if (signedIn) {
			wasSignedInRef.current = true;
			return;
		}
		if (!wasSignedInRef.current) return;
		wasSignedInRef.current = false;
		const endpointId = boundEndpointRef.current;
		boundEndpointRef.current = null;
		if (endpointId !== null) void unbindEndpoint(endpointId).catch(() => undefined);
		void reconcile({ payload: { accountId: null, entries: [] } }).catch(() => undefined);
	}, [signedIn, unbindEndpoint, reconcile]);

	// Bind device key & paired vouches while signed in.
	useEffect(() => {
		if (accountId === null) return;
		let cancelled = false;
		const run = () => {
			void getProof({ payload: { accountId } })
				.then(({ endpointId, jws, vouches }) => {
					if (cancelled) return;
					boundEndpointRef.current = endpointId;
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
	}, [accountId, pairedEndpointsKey, reach, getProof, bindEndpoint]);

	// Reconcile shared workspace machines into read-only member rows.
	useEffect(() => {
		if (accountId === null) return;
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
	}, [accountId, sharedKey, reach, fetchShared, reconcile]);

	return null;
}
