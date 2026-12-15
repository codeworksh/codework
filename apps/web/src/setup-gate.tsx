import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { type Membership, useMembership } from "./kernel/membership";
import { workspaceAtom } from "./kernel/relay";
import { defaultServerAtom } from "./kernel/servers";
import { useMachineAtom } from "./shell/connect";

/** Set Up Later or Skip, per workspace: the app stops opening this page for it. */
const laterKey = (workspaceId: string) => `codework.setup.later.${workspaceId}`;

export const setUpLater = (workspaceId: string) => {
	try {
		localStorage.setItem(laterKey(workspaceId), "1");
	} catch {
		// Unsaved, the page opens again on the next launch.
	}
};

const putOff = (workspaceId: string) => {
	try {
		return localStorage.getItem(laterKey(workspaceId)) !== null;
	} catch {
		return false;
	}
};

/** Set up for the workspace: the relay lists this machine under a key it holds, and it isn't leaving. */
const isLinked = (membership: Membership) => membership.state === "linked" && membership.held && !membership.leaving;

const checkedAtom = Atom.make(false).pipe(Atom.keepAlive);

/** Whether the first page is the one to show: the check ran, and setup, if needed, is open. */
export const settledAtom = Atom.make(false).pipe(Atom.keepAlive);

/**
 * Lightweight startup gate kept out of `setup.tsx` so the full 700-line onboarding wizard and
 * machine service modules stay code-split off the cold-boot bundle.
 */
export function SetupGate() {
	const navigate = useNavigate();
	const [checked, setChecked] = useAtom(checkedAtom);
	const settle = useAtomSet(settledAtom);
	const current = useAtomValue(workspaceAtom);
	const status = useAtomValue(defaultServerAtom);
	const machineAtom = useMachineAtom();
	const machine = useAtomValue(machineAtom);
	const workspace = AsyncResult.isSuccess(current) ? current.value : undefined;
	const membership = useMembership(
		AsyncResult.isSuccess(machine) ? machine.value.id : null,
		AsyncResult.isSuccess(machine) ? machine.value.relay : null,
		workspace,
	);
	const running = status?.server._tag === "Running";
	const needs =
		workspace === undefined || status === undefined
			? undefined
			: status.cli === null || !("version" in status.cli) || !running
				? true
				: !AsyncResult.isSuccess(machine) || membership === undefined || membership.state === "loading"
					? undefined
					: membership.state === "unknown" || membership.stale
						? false
						: !isLinked(membership);
	useEffect(() => {
		if (checked || workspace === undefined || needs === undefined) return;
		setChecked(true);
		if (needs && !putOff(workspace.id)) {
			void navigate({ to: "/settings/machines/setup", replace: true }).finally(() => settle(true));
		} else settle(true);
	}, [checked, setChecked, settle, needs, workspace, navigate]);
	return null;
}
