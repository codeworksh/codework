import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { RemoteServerStatus, ServerStatus } from "@codeworksh/contract";
import { MonitorSmartphone, UsersRound } from "lucide-react";
import { Relay } from "@codeworksh/schema/relay";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";

import { machinesAtom } from "../../kernel/relay";
import { defaultServerAtom, serversAtom } from "../../kernel/servers";
import { useMachineAtom } from "../../shell/connect";
import { Group, Page, Placeholder, Section } from "../blocks";
import { Done, EmptyState, SeenStatus, StatusDot } from "../controls";
import { useSettingsNavigate } from "../nav";
import { CheckAgain, HealthInterval } from "./health";
import { isPlain, PairForm } from "./pair";
import { RegisterForm } from "./register";
import { stateOf, versionOf } from "./service";
import {
	FormList,
	FormToggle,
	type Listed,
	listedOf,
	Loaded,
	MachineRow,
	osName,
	parseSeenAt,
	RelayStatus,
	Status,
	Subsection,
	THIS_MACHINE,
	useAccountId,
	useAccountMachines,
	useFreshMachines,
	usePaired,
	useWorkspace,
	useWorkspaceMachines,
} from "./shared";

const THIS_TITLE = "This Machine";
const THIS_DESCRIPTION = "The computer running CodeWork";

/** This machine and the ones paired to it, then the machines on your account, then those shared with you. */
export function MachinesSettings({ register = false }: { readonly register?: boolean }) {
	const { ready, workspace } = useWorkspace();
	useFreshMachines(workspace);
	const account = useAccountMachines(workspace);
	const machines = listedOf(account);
	return (
		<Page
			title="Machines"
			actions={<CheckAgain />}
			description="Manage where your sessions run and how this desktop connects"
		>
			<ThisMachine workspace={workspace}>
				<Paired listed={machines === "loading" || machines === "unavailable" ? undefined : machines} />
			</ThisMachine>
			<Section title="Status Checks">
				<Group>
					<HealthInterval />
				</Group>
			</Section>
			<Registered
				// Without an account there is no list to wait for.
				machines={!ready ? "loading" : workspace === undefined ? "unavailable" : machines}
				workspace={workspace}
				register={register}
			/>
			<SharedWithYou ready={ready} workspace={workspace} />
		</Page>
	);
}

/** This machine as one row, opening its own page, with the machines paired to it under it. */
function ThisMachine({
	workspace,
	children,
}: {
	readonly workspace: Relay.Workspace | undefined;
	readonly children: ReactNode;
}) {
	const status = useAtomValue(defaultServerAtom);
	const machine = useAtomValue(useMachineAtom());
	const identity = AsyncResult.isSuccess(machine) ? machine.value : undefined;
	const localMachineId = identity?.id ?? status?.machineId ?? null;
	const linked = listedOf(useWorkspaceMachines(workspace));
	const shared =
		localMachineId !== null &&
		typeof linked === "object" &&
		linked.machines.some((item) => item.id.toLowerCase() === localMachineId.toLowerCase());
	if (status === undefined || AsyncResult.isInitial(machine)) {
		return (
			<Section title={THIS_TITLE} description={THIS_DESCRIPTION}>
				<Placeholder rows={1} />
				{children}
			</Section>
		);
	}
	const version = versionOf(status).shown;
	const { tone, text } = stateOf(status);
	return (
		<Section title={THIS_TITLE} description={THIS_DESCRIPTION}>
			<Loaded>
				<Group>
					<MachineRow
						name={identity === undefined ? status.name : (identity.givenName ?? identity.localHostName)}
						description={describe(shared && "Shared", version !== undefined && `v${version}`)}
						id={localMachineId ?? undefined}
						status={<StatusDot tone={tone}>{text}</StatusDot>}
						open={THIS_MACHINE}
					/>
				</Group>
			</Loaded>
			{children}
		</Section>
	);
}

/** A row's description: what is known of the machine, in order, without the parts that aren't. */
const describe = (...parts: ReadonlyArray<string | false | null | undefined>) =>
	parts.filter((part): part is string => typeof part === "string" && part !== "").join(" · ");

/** A list that marks the row just added for a moment, where it landed. */
function useFresh() {
	const [fresh, setFresh] = useState<string | null>(null);
	useEffect(() => {
		if (fresh === null) return;
		const timer = setTimeout(() => setFresh(null), 2400);
		return () => clearTimeout(timer);
	}, [fresh]);
	return [fresh, setFresh] as const;
}

const freshClass = (fresh: boolean) =>
	`transition-colors duration-300 ease-(--ease-out) hover:duration-150 motion-reduce:transition-none ${fresh ? "bg-selection-subtle" : ""}`;

/** The machines this computer reaches directly, each opening its own page; pairing opens inline. */
function Paired({ listed }: { readonly listed: Listed | undefined }) {
	const paired = usePaired();
	const [pairing, setPairing] = useState(false);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const [fresh, setFresh] = useFresh();
	const list = AsyncResult.isSuccess(paired) ? paired.value : undefined;
	const registered = new Map(listed?.machines.map((machine) => [machine.id, machine]));
	const closePairing = () => {
		setPairing(false);
		requestAnimationFrame(() => toggleRef.current?.focus({ preventScroll: true }));
	};
	return (
		<Subsection
			title="Paired to This Machine"
			count={list?.length}
			action={
				<FormToggle buttonRef={toggleRef} open={pairing} idle="Pair" onClick={() => setPairing((now) => !now)} />
			}
		>
			{list === undefined ? (
				AsyncResult.isFailure(paired) ? (
					<p role="alert" className="text-xs font-book text-destructive">
						The app server did not answer
					</p>
				) : (
					<Placeholder rows={1} />
				)
			) : list.length === 0 && !pairing ? (
				<EmptyState
					icon={<MonitorSmartphone size={22} aria-hidden />}
					title="No Paired Machines"
					description="Use Pair to connect another machine to this desktop"
				/>
			) : (
				<FormList
					open={pairing}
					onClose={closePairing}
					form={
						<PairForm
							onPaired={(id) => {
								setPairing(false);
								setFresh(id);
							}}
						/>
					}
				>
					{list.map((server) => {
						const relay = server.machineId === null ? undefined : registered.get(server.machineId);
						return (
							<MachineRow
								key={server.id}
								name={server.name}
								// Its page shows the address; the row keeps only whether the route is plain.
								description={describe(
									isPlain(server.url) && "Insecure",
									relay !== undefined && osName(relay.os),
									server.version !== null && `v${server.version}`,
								)}
								status={server.id === fresh ? <Done>Paired</Done> : <Status server={server} />}
								open={server.id}
								className={freshClass(server.id === fresh)}
							/>
						);
					})}
				</FormList>
			)}
		</Subsection>
	);
}

const isOwnRow = (server: ServerStatus): server is RemoteServerStatus =>
	server.kind === "remote" && server.accessMode !== "member";

/** The machines registered to your account, this one left out: it has its own section. */
function Registered({
	machines,
	workspace,
	register,
}: {
	readonly machines: Listed | "loading" | "unavailable";
	readonly workspace: Relay.Workspace | undefined;
	/** Opens the form on arrival, as the composer's Add Machine asks. */
	readonly register: boolean;
}) {
	const settingsNavigate = useSettingsNavigate();
	const registry = useContext(RegistryContext);
	const servers = useAtomValue(serversAtom);
	const localServer = useAtomValue(defaultServerAtom);
	const local = useAtomValue(useMachineAtom());
	const linked = listedOf(useWorkspaceMachines(workspace));
	const [adding, setAdding] = useState(register);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const [added, setAdded] = useState<string | null>(null);
	useEffect(() => {
		if (!register) return;
		setAdding(true);
		settingsNavigate("codework://settings/machines");
	}, [register, settingsNavigate]);
	const localId =
		((AsyncResult.isSuccess(local) ? local.value.id : null) ?? localServer?.machineId ?? null)?.toLowerCase() ?? null;
	const rows = new Map(
		(AsyncResult.isSuccess(servers) ? servers.value : [])
			.filter(isOwnRow)
			.flatMap((server) => (server.machineId === null ? [] : [[server.machineId, server] as const])),
	);
	const shared = new Set(typeof linked === "object" ? linked.machines.map((machine) => machine.id) : []);
	const title = "Registered Machines";
	const description = "Machines registered to your account";
	const action = (
		<FormToggle buttonRef={toggleRef} open={adding} idle="Register" onClick={() => setAdding((now) => !now)} />
	);
	const form = (
		<RegisterForm
			onRegistered={(name) => {
				setAdding(false);
				setAdded(name);
				registry.refresh(machinesAtom(Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG));
			}}
		/>
	);
	if (machines === "loading")
		return (
			<Section title={title} description={description} action={action}>
				<Placeholder rows={2} />
			</Section>
		);
	const list =
		machines === "unavailable" ? [] : machines.machines.filter((machine) => machine.id.toLowerCase() !== localId);
	return (
		<Section title={title} count={list.length} description={description} action={action}>
			{added !== null && !adding && <Done key={added}>Registered {added}</Done>}
			{list.length === 0 && !adding ? (
				<EmptyState
					icon={<MonitorSmartphone size={22} aria-hidden />}
					title={machines === "unavailable" ? "Unavailable" : "No Registered Machines"}
				/>
			) : (
				<FormList
					open={adding}
					onClose={() => {
						setAdding(false);
						requestAnimationFrame(() => toggleRef.current?.focus({ preventScroll: true }));
					}}
					form={form}
				>
					{machines !== "unavailable" &&
						list.map((machine) => {
							const row = rows.get(machine.id);
							return (
								<MachineRow
									key={machine.keyId}
									name={machine.givenName ?? machine.localHostName}
									description={describe(
										shared.has(machine.id) && "Shared",
										osName(machine.os),
										`v${machine.version}`,
									)}
									status={
										// A row the app server reaches says how it answers; any other, what Relay last said.
										row === undefined ? (
											<RelayStatus machine={machine} stale={machines.stale} />
										) : row.accessMode === "paired" ? (
											<Status server={row} />
										) : machines.stale && !row.online ? (
											<StatusDot tone="muted">Unavailable</StatusDot>
										) : (
											<SeenStatus
												online={row.online}
												seenAt={row.seenAt ?? parseSeenAt(machine.lastSeenAt)}
											/>
										)
									}
									// A paired machine has one page, wherever its row is.
									open={row?.accessMode === "paired" ? row.id : machine.id}
								/>
							);
						})}
				</FormList>
			)}
		</Section>
	);
}

/** Other people's machines linked to this workspace; held in place, muted, in a personal one. */
function SharedWithYou({
	ready,
	workspace,
}: {
	readonly ready: boolean;
	readonly workspace: Relay.Workspace | undefined;
}) {
	const accountId = useAccountId();
	const linked = listedOf(useWorkspaceMachines(workspace));
	const title = "Shared with You";
	const description = "Machines shared with you in this workspace";
	const icon = <UsersRound size={22} aria-hidden />;
	if (!ready || (workspace !== undefined && !Relay.isPersonalWorkspace(workspace) && linked === "loading"))
		return (
			<Section title={title} description={description}>
				<Placeholder rows={1} />
			</Section>
		);
	if (workspace === undefined || Relay.isPersonalWorkspace(workspace))
		return (
			<div className="text-ink-muted">
				<Section title={title} description={description}>
					<EmptyState
						icon={icon}
						title="No Shared Machines"
						description="Machines shared by workspace members will appear here"
						muted
					/>
				</Section>
			</div>
		);
	if (linked === "loading" || linked === "unavailable")
		return (
			<Section title={title} description={description}>
				<EmptyState icon={icon} title="Unavailable" />
			</Section>
		);
	const list = linked.machines.filter((machine) => machine.accountId !== accountId);
	return (
		<Section title={title} count={list.length} description={description}>
			{list.length === 0 ? (
				<EmptyState icon={icon} title="No Shared Machines" />
			) : (
				<Loaded>
					<Group>
						{list.map((machine) => (
							<MachineRow
								key={machine.keyId}
								name={machine.givenName ?? machine.localHostName}
								description={describe(osName(machine.os), `v${machine.version}`)}
								status={<RelayStatus machine={machine} stale={linked.stale} />}
								open={machine.id}
							/>
						))}
					</Group>
				</Loaded>
			)}
		</Section>
	);
}
