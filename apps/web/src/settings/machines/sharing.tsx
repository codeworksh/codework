import { RegistryContext, useAtomSet } from "@effect/atom-react";
import { Relay } from "@codeworksh/schema/relay";
import { useContext, useEffect, useState } from "react";

import { BusyLabel } from "@/components/busy";
import { Button } from "@codeworksh/ui";
import { Switch } from "@codeworksh/ui";
import { linkMachineAtom, machinesAtom, relayFailure, unlinkMachineAtom } from "../../kernel/relay";
import { useConnect } from "../../shell/connect";
import { Group, Row, Section } from "../blocks";
import { listedOf, usePersonalWorkspace, useWorkspaceMachines } from "./shared";

/** How a machine registers from its page: by itself, this one or a paired one, and why it can't now. */
export interface Registration {
	/** The paired machine's row; none for this machine. */
	readonly serverId?: string | undefined;
	/** Why it can't register now, in a few words; none when it can. */
	readonly blocked: string | null;
}

/**
 * Who has the machine: you, then the one way to change it. Registering comes first; once registered, a
 * shared workspace offers the switch that shares it there.
 */
export function Sharing({
	workspace,
	machineId,
	registered,
	registration,
}: {
	readonly workspace: Relay.Workspace | undefined;
	readonly machineId: string | null;
	/** Whether Relay lists it on your account; none while that isn't known. */
	readonly registered: boolean | undefined;
	/** Whether it can register from here: a paired machine or this one. */
	readonly registration?: Registration | undefined;
}) {
	return (
		<Section title="Sharing">
			<Group>
				<Row title="You" />
				{registered === false && registration !== undefined && <Register registration={registration} />}
				{registered === true &&
					machineId !== null &&
					workspace !== undefined &&
					!Relay.isPersonalWorkspace(workspace) && <Share workspace={workspace} machineId={machineId} />}
			</Group>
		</Section>
	);
}

function Register({ registration }: { readonly registration: Registration }) {
	const personal = usePersonalWorkspace();
	const [running, setRunning] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<Row
			title="Register to Your Account"
			description={
				error !== null ? (
					<span role="alert" className="text-destructive">
						{error}
					</span>
				) : (
					(registration.blocked ?? undefined)
				)
			}
		>
			<Button
				size="sm"
				variant="outline"
				className="min-w-24"
				disabled={running || registration.blocked !== null || personal === undefined}
				onClick={() => {
					setError(null);
					setRunning(true);
				}}
			>
				<BusyLabel busy={running} idle="Register" working="Registering…" />
			</Button>
			{running && personal !== undefined && (
				<Registering
					workspace={personal}
					serverId={registration.serverId}
					onEnd={(failure) => {
						setRunning(false);
						setError(failure);
					}}
				/>
			)}
		</Row>
	);
}

/**
 * Registers a machine while mounted: starts its connect, approves the code as the signed-in person, and
 * ends once registered, or with the failure. In the personal workspace, so it links nowhere.
 */
function Registering({
	workspace,
	serverId,
	onEnd,
}: {
	readonly workspace: Relay.Workspace;
	readonly serverId: string | undefined;
	readonly onEnd: (failure: string | null) => void;
}) {
	const { phase, error, act } = useConnect(workspace, serverId);
	const ended = error !== null ? error : phase === "connected" ? null : undefined;
	useEffect(() => {
		if (ended !== undefined) onEnd(ended);
		else if (phase === "code") act();
	}, [ended, phase, act, onEnd]);
	return null;
}

/** Shares a machine you own with the workspace, or stops sharing it, at once. */
function Share({ workspace, machineId }: { readonly workspace: Relay.Workspace; readonly machineId: string }) {
	const registry = useContext(RegistryContext);
	const link = useAtomSet(linkMachineAtom, { mode: "promise" });
	const unlink = useAtomSet(unlinkMachineAtom, { mode: "promise" });
	const listed = listedOf(useWorkspaceMachines(workspace));
	const [pending, setPending] = useState<boolean | null>(null);
	const [error, setError] = useState<string | null>(null);
	const known = typeof listed === "object" && !listed.stale;
	const shared = typeof listed === "object" && listed.machines.some((machine) => machine.id === machineId);
	const label = `Share with ${workspace.name}`;
	// The switch holds its new place until Relay's list agrees, so it doesn't flick back on the way.
	useEffect(() => {
		if (pending !== null && shared === pending) setPending(null);
	}, [pending, shared]);
	const change = (next: boolean) => {
		setPending(next);
		setError(null);
		(next ? link({ workspaceId: workspace.id, machineId }) : unlink({ workspaceId: workspace.id, machineId }))
			.then(() => registry.refresh(machinesAtom(workspace.id)))
			.catch((cause: unknown) => {
				setError(relayFailure(cause));
				setPending(null);
			});
	};
	return (
		<Row
			title={label}
			description={
				error === null ? undefined : (
					<span role="alert" className="text-destructive">
						{error}
					</span>
				)
			}
		>
			<Switch
				checked={pending ?? shared}
				disabled={!known || pending !== null}
				aria-label={label}
				onCheckedChange={change}
			/>
		</Row>
	);
}
