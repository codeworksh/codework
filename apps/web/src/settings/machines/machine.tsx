import { useAtomSet } from "@effect/atom-react";
import type { RemoteServerStatus } from "@codeworksh/contract";
import { Relay } from "@codeworksh/schema/relay";
import { Unlink } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { CopyCommand } from "@/components/copyable";
import { Button } from "@codeworksh/ui";
import { messageOf } from "@/lib/utils";
import { unlinkMachineAtom } from "../../kernel/relay";
import { Server } from "../../kernel/rpc";
import { removeAtom, updateAtom } from "../../kernel/servers";
import { Group, Placeholder, Row, SavingInput, Section } from "../blocks";
import { MachineDesktopConnectRow } from "../connect";
import { EmptyState, SeenStatus, StatusDot } from "../controls";
import { useSettingsNavigate } from "../nav";
import { Notice } from "./notice";
import { addressOf, isPlain, NOT_ENCRYPTED, urlOf } from "./pair";
import { ConfirmRemove, type Deregister, RemoveButton, useDeregister } from "./remove";
import { Badge } from "./service";
import {
	Back,
	isReachable,
	type Listed,
	listedOf,
	osName,
	parseSeenAt,
	RelayStatus,
	Status,
	Sub,
	useAccountId,
	useAccountMachines,
	useFreshMachines,
	useOwnRow,
	usePaired,
	useWorkspace,
	useWorkspaceMachines,
} from "./shared";
import { type Registration, Sharing } from "./sharing";

const labelAtom = Server.mutation("servers.label");

const FIELD = "w-full @min-[560px]:w-64";

/**
 * One machine's page, by the id in the address: a paired machine's row id, else the Relay id of a
 * machine registered to you or shared with you.
 */
export function MachinePage({ id }: { readonly id: string }) {
	const paired = usePaired();
	const { ready, workspace } = useWorkspace();
	useFreshMachines(workspace);
	const account = listedOf(useAccountMachines(workspace));
	const linked = listedOf(useWorkspaceMachines(workspace));
	const accountId = useAccountId();
	const server = AsyncResult.isSuccess(paired) ? paired.value.find((each) => each.id === id) : undefined;
	const mine = typeof account === "object" ? account.machines.find((machine) => machine.id === id) : undefined;
	const theirs =
		typeof linked === "object"
			? linked.machines.find((machine) => machine.id === id && machine.accountId !== accountId)
			: undefined;
	const waiting =
		!AsyncResult.isSuccess(paired) ||
		!ready ||
		(workspace !== undefined &&
			(account === "loading" || (!Relay.isPersonalWorkspace(workspace) && linked === "loading")));
	if (server === undefined && mine === undefined && theirs === undefined) {
		if (!waiting) return <Missing />;
		return (
			// A no-break space holds the title and status lines, so nothing moves when the machine arrives;
			// plain whitespace collapses.
			<Sub title={" "} description={" "}>
				{AsyncResult.isFailure(paired) ? (
					<p role="alert" className="text-xs font-book text-ink-muted">
						The app server did not answer.
					</p>
				) : (
					<Placeholder rows={4} />
				)}
			</Sub>
		);
	}
	// Keyed, so a failure or a half-done action on one machine never shows on the next one opened.
	if (theirs !== undefined && server === undefined && mine === undefined)
		return (
			<SharedDetail
				key={id}
				machine={theirs}
				workspace={workspace}
				stale={linked !== "loading" && linked !== "unavailable" && linked.stale}
			/>
		);
	return <OwnDetail key={id} pairedRow={server} relay={mine} account={account} workspace={workspace} />;
}

/**
 * Nothing has the id in the address: it was removed, or the link is old. It says so and offers the
 * list, in the card the list itself uses when it is empty.
 */
function Missing() {
	const settingsNavigate = useSettingsNavigate();
	return (
		<div className="relative">
			<Back />
			<div className="mx-auto flex w-full max-w-3xl flex-col px-5 pt-12 pb-16 text-ui sm:px-8">
				<h1 className="sr-only">Machine Not Found</h1>
				<EmptyState
					icon={<Unlink size={22} aria-hidden />}
					title="Machine Not Found"
					description="It is no longer paired, registered or shared with you"
					action={
						<Button
							size="sm"
							variant="secondary"
							onClick={() => settingsNavigate("codework://settings/machines")}
						>
							View Machines
						</Button>
					}
				/>
			</div>
		</div>
	);
}

/** `<OS> <arch> · v<version>`, as far as it is known. */
const aboutOf = (relay: Relay.Machine | undefined, version: string | null | undefined) =>
	[relay === undefined ? undefined : `${osName(relay.os)} ${relay.arch}`, version ? `v${version}` : undefined]
		.filter(Boolean)
		.join(" · ") || " ";

function Copy({ value, label }: { readonly value: string | null | undefined; readonly label: string }) {
	return value ? (
		<div className="w-full min-w-0 shrink-0 @min-[560px]:w-64">
			<CopyCommand command={value} label={label} />
		</div>
	) : (
		<Badge tone="muted">Unknown</Badge>
	);
}

/** Why a paired machine can't register now, in a few words; none when it can. */
const blockedOf = (server: RemoteServerStatus) =>
	!server.paired || server.mismatch?.kind === "machine"
		? "Pair it again first"
		: server.mismatch?.kind === "clock"
			? "Its clock differs from this computer’s"
			: server.mismatch?.kind === "insecure"
				? "Needs an encrypted connection"
				: server.online
					? null
					: "It is offline";

/** A machine you have: paired to this computer, registered to your account, or both. */
function OwnDetail({
	pairedRow,
	relay,
	account,
	workspace,
}: {
	readonly pairedRow: RemoteServerStatus | undefined;
	/** Its listing on your account; none when it isn't registered, or Relay hasn't said. */
	readonly relay: Relay.Machine | undefined;
	readonly account: Listed | "loading" | "unavailable";
	readonly workspace: Relay.Workspace | undefined;
}) {
	const machineId = pairedRow?.machineId ?? relay?.id ?? null;
	const ownRow = useOwnRow(machineId);
	// The row the app server reaches it by: the pairing, else its owner row through Relay.
	const server = pairedRow ?? ownRow;
	const label = useAtomSet(labelAtom, { mode: "promise" });
	const update = useAtomSet(updateAtom, { mode: "promise" });
	const remove = useAtomSet(removeAtom, { mode: "promise" });
	const deregister = useDeregister();
	const settingsNavigate = useSettingsNavigate();
	const [labelError, setLabelError] = useState<string | null>(null);
	const [addressError, setAddressError] = useState<string | null>(null);
	const [removing, setRemoving] = useState<"computer" | "account" | null>(null);
	const stale = typeof account === "object" && account.stale;
	// Relay decides the registration; while it can't be asked, there is nothing to offer on it.
	const registered = typeof account === "object" ? relay !== undefined : undefined;
	const name = server?.name ?? relay?.givenName ?? relay?.localHostName ?? "";
	const readdress = (row: RemoteServerStatus, typed: string) => {
		setAddressError(null);
		if (typed.trim() === "" && row.irohEndpointId !== null) {
			if (row.url === null) return;
			update({ payload: { id: row.id, url: null } }).catch((cause: unknown) => setAddressError(messageOf(cause)));
			return;
		}
		const url = urlOf(typed);
		if (url === "") return setAddressError("Enter the machine’s address.");
		if (url === row.url) return;
		update({ payload: { id: row.id, url } }).catch((cause: unknown) => setAddressError(messageOf(cause)));
	};
	const via: Deregister =
		server !== undefined && isReachable(server) && server.relay !== null
			? { kind: "paired", serverId: server.id }
			: { kind: "relay", serverId: server?.id };
	const registration: Registration | undefined =
		pairedRow === undefined ? undefined : { serverId: pairedRow.id, blocked: blockedOf(pairedRow) };
	return (
		<Sub title={name} description={aboutOf(relay, server?.version ?? relay?.version)}>
			{pairedRow !== undefined && <Notice server={pairedRow} />}
			<Section title="Machine">
				<Group>
					<Row
						title="Name"
						description={
							labelError !== null ? (
								<span role="alert" className="text-destructive">
									{labelError}
								</span>
							) : (
								"Stored on the machine and shown wherever it appears"
							)
						}
					>
						{server === undefined ? (
							<span className="max-w-full min-w-0 truncate text-ink-muted @min-[560px]:max-w-64" title={name}>
								{name}
							</span>
						) : (
							<SavingInput
								label="Name"
								value={server.label ?? ""}
								placeholder={server.host ?? undefined}
								className={FIELD}
								onCommit={(next) => {
									setLabelError(null);
									label({ payload: { id: server.id, label: next } }).catch((cause: unknown) =>
										setLabelError(messageOf(cause)),
									);
								}}
							/>
						)}
					</Row>
					<Row title="Hostname" description="Used when the name is empty">
						<Copy value={server?.host ?? relay?.localHostName} label="Copy Hostname" />
					</Row>
					<Row title="Machine ID" description="Use it to tell machines apart">
						<Copy value={machineId} label="Copy Machine ID" />
					</Row>
					{pairedRow !== undefined && (
						<>
							<Row
								title="Address"
								description={
									addressError !== null ? (
										<span role="alert" className="text-destructive">
											{addressError}
										</span>
									) : isPlain(pairedRow.url) ? (
										<span className="text-warning">{NOT_ENCRYPTED}</span>
									) : (
										"Where this computer reaches it"
									)
								}
							>
								<SavingInput
									label="Address"
									value={addressOf(pairedRow.url)}
									placeholder={pairedRow.irohEndpointId !== null ? "Optional host:port" : "host or host:port"}
									className={`${FIELD} font-mono text-xs text-ellipsis md:text-xs`}
									onCommit={(typed) => readdress(pairedRow, typed)}
								/>
							</Row>
							{pairedRow.paired && pairedRow.fingerprint !== null && (
								<Row title="Machine Key" description="Printed by codework machine pair">
									<Copy value={pairedRow.fingerprint} label="Copy Machine Key" />
								</Row>
							)}
						</>
					)}
					<Row title="Endpoint ID" description="Used for direct and relayed connections">
						<Copy value={server?.irohEndpointId ?? relay?.endpointId} label="Copy Endpoint ID" />
					</Row>
					<Row title="Status">
						{pairedRow !== undefined ? (
							<Status server={pairedRow} />
						) : server !== undefined && !(stale && !server.online) ? (
							<SeenStatus online={server.online} seenAt={server.seenAt ?? parseSeenAt(relay?.lastSeenAt)} />
						) : relay !== undefined ? (
							<RelayStatus machine={relay} stale={stale} />
						) : (
							<StatusDot tone="muted">Unavailable</StatusDot>
						)}
					</Row>
					{server !== undefined && <MachineDesktopConnectRow machineId={server.id} />}
				</Group>
			</Section>
			<Sharing workspace={workspace} machineId={machineId} registered={registered} registration={registration} />
			{(pairedRow !== undefined || registered === true) && (
				<Section title="Remove">
					<Group>
						{pairedRow !== undefined && (
							<Row title="Remove from This Computer" description="This computer loses access">
								<RemoveButton onClick={() => setRemoving("computer")} />
							</Row>
						)}
						{registered === true && machineId !== null && (
							<Row title="Remove from Your Account" description="Your other computers lose access">
								<RemoveButton onClick={() => setRemoving("account")} />
							</Row>
						)}
					</Group>
				</Section>
			)}
			<ConfirmRemove
				open={removing !== null}
				title={removing === "account" ? `Remove ${name} from Your Account?` : `Remove ${name} from This Computer?`}
				description={
					removing === "account"
						? "Your other computers lose access. You can add it again anytime."
						: "This computer loses access. You can add it again anytime."
				}
				run={() =>
					removing === "account" && machineId !== null
						? deregister(machineId, via)
						: pairedRow !== undefined
							? remove({ payload: { id: pairedRow.id } })
							: Promise.resolve()
				}
				onClose={() => setRemoving(null)}
				onDone={() => settingsNavigate("codework://settings/machines")}
			/>
		</Sub>
	);
}

/** Someone else's machine, shared with you in this workspace: view only, removable by its managers. */
function SharedDetail({
	machine,
	workspace,
	stale,
}: {
	readonly machine: Relay.Machine;
	readonly workspace: Relay.Workspace | undefined;
	readonly stale: boolean;
}) {
	const unlink = useAtomSet(unlinkMachineAtom, { mode: "promise" });
	const settingsNavigate = useSettingsNavigate();
	const [removing, setRemoving] = useState(false);
	const name = machine.givenName ?? machine.localHostName;
	// Relay lets a workspace's owners and admins unlink any machine shared there.
	const manager = workspace !== undefined && (workspace.role === "owner" || workspace.role === "admin");
	return (
		<Sub title={name} description={aboutOf(machine, machine.version)}>
			<Section title="Machine">
				<Group>
					<Row title="Name" description="Set by its owner">
						<span className="max-w-full min-w-0 truncate text-ink-muted @min-[560px]:max-w-64" title={name}>
							{name}
						</span>
					</Row>
					<Row title="Machine ID" description="Use it to tell machines apart">
						<Copy value={machine.id} label="Copy Machine ID" />
					</Row>
					<Row title="Status">
						<RelayStatus machine={machine} stale={stale} />
					</Row>
				</Group>
			</Section>
			{workspace !== undefined && (
				<Section title="Sharing">
					<Group>
						<Row title={`Shared with You in ${workspace.name}`} />
					</Group>
				</Section>
			)}
			{manager && (
				<Section title="Remove">
					<Group>
						<Row title={`Remove From ${workspace.name}`}>
							<RemoveButton onClick={() => setRemoving(true)} />
						</Row>
					</Group>
				</Section>
			)}
			{workspace !== undefined && (
				<ConfirmRemove
					open={removing}
					title={`Remove ${name} from ${workspace.name}?`}
					run={() => unlink({ workspaceId: workspace.id, machineId: machine.id })}
					onClose={() => setRemoving(false)}
					onDone={() => settingsNavigate("codework://settings/machines")}
				/>
			)}
		</Sub>
	);
}
