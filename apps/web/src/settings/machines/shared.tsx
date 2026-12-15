import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { RemoteServerStatus, ServerStatus } from "@codeworksh/contract";
import type { Machine } from "@codeworksh/schema/machine";
import { Relay } from "@codeworksh/schema/relay";
import { CaretLeftIcon, CaretRightIcon, PlusIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactNode, useContext, useEffect, useRef } from "react";

import { CopyButton } from "@/components/copyable";
import { Button } from "@codeworksh/ui";
import { machinesAtom, machinesKey, meAtom, reachAtom, relayFailure, workspaceAtom } from "../../kernel/relay";
import { serversAtom } from "../../kernel/servers";
import { CollapsiblePanel } from "../connectors/inline";
import { BACK_CLASS, Group, Page } from "../blocks";
import { SeenStatus, StatusDot } from "../controls";
import { useSettingsNavigate } from "../layout";

const isPaired = (server: ServerStatus): server is RemoteServerStatus =>
	server.kind === "remote" && server.accessMode === "paired";

/** This computer's paired machines, kept current. */
export function usePaired() {
	return AsyncResult.map(useAtomValue(serversAtom), (servers) => servers.filter(isPaired));
}

/** The row the app server keeps for a machine you reach with full access: paired, or registered to you. */
export function useOwnRow(machineId: string | null) {
	const servers = useAtomValue(serversAtom);
	if (machineId === null || !AsyncResult.isSuccess(servers)) return undefined;
	return servers.value.find(
		(server): server is RemoteServerStatus =>
			server.kind === "remote" && server.accessMode !== "member" && server.machineId === machineId,
	);
}

/** The workspace the app works in, and whether that is known yet: it waits for the account. */
export function useWorkspace(): { readonly ready: boolean; readonly workspace: Relay.Workspace | undefined } {
	const current = useAtomValue(workspaceAtom);
	return {
		ready: !AsyncResult.isInitial(current),
		workspace: AsyncResult.isSuccess(current) ? current.value : undefined,
	};
}

/** The address of this machine’s page, where a paired machine’s id would be. */
export const THIS_MACHINE = "localhost";

/** A machine id kept short: they share their leading timestamp, so the end is kept too, where they differ. */
const shortId = (id: string) => (id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/** Whether a paired or owned machine answers as itself, so what it says about its links holds. */
export const isReachable = (server: RemoteServerStatus) =>
	(server.paired || server.accessMode === "owner") && server.mismatch === null && server.online;

type Machines = Atom.Type<ReturnType<typeof machinesAtom>>;

const noMachines = Atom.make<Machines>(AsyncResult.initial());

/** How often a page showing links asks the relay again, so a change made elsewhere shows. */
const RELAY_REFRESH_MS = 15_000;

/**
 * Whether a machine is listed for the workspace (owned in personal `local`, or linked in a shared workspace).
 * Relay alone decides; while it can't be reached, its last answer stands, marked stale.
 */
export type Membership =
	| { readonly state: "loading" }
	| { readonly state: "unknown"; readonly reason: string }
	| { readonly state: "unlinked"; readonly stale: boolean }
	| {
			readonly state: "linked";
			readonly keyId: string;
			readonly held: boolean;
			readonly leaving: boolean;
			readonly stale: boolean;
	  };

function membershipOf(machines: Machines, machineId: string | null, relay: Machine.RelayStatus | null): Membership {
	if (AsyncResult.isInitial(machines)) return { state: "loading" };
	const last = AsyncResult.isFailure(machines) ? Option.getOrUndefined(machines.previousSuccess) : undefined;
	if (AsyncResult.isFailure(machines) && last === undefined)
		return { state: "unknown", reason: relayFailure(machines.cause) };
	const list = AsyncResult.isSuccess(machines) ? machines.value : (last?.value ?? []);
	const stale = !AsyncResult.isSuccess(machines);
	const listed = list.find((machine) => machine.id === machineId);
	if (listed === undefined) return { state: "unlinked", stale };
	const held = relay !== null;
	return { state: "linked", keyId: listed.keyId, held, leaving: relay?.leaving === true, stale };
}

/** A machine's membership in the workspace the app works in; none without a workspace. */
export function useMembership(
	machineId: string | null,
	relay: Machine.RelayStatus | null,
	workspace: Relay.Workspace | undefined,
): Membership | undefined {
	const machines = useAtomValue(workspace === undefined ? noMachines : machinesAtom(machinesKey(workspace)));
	return workspace === undefined ? undefined : membershipOf(machines, machineId, relay);
}

/** A list Relay gave, and whether it is the last one it gave before it went out of reach. */
export interface Listed {
	readonly machines: ReadonlyArray<Relay.Machine>;
	readonly stale: boolean;
}

/** A Relay list as the page shows it: loading, out of reach with nothing to show, or the list. */
export const listedOf = (machines: Machines): Listed | "loading" | "unavailable" => {
	if (AsyncResult.isInitial(machines)) return "loading";
	if (AsyncResult.isSuccess(machines)) return { machines: machines.value, stale: false };
	const last = Option.getOrUndefined(machines.previousSuccess);
	return last === undefined ? "unavailable" : { machines: last.value, stale: true };
};

/** The machines registered to your account; none until signed in. */
export function useAccountMachines(workspace: Relay.Workspace | undefined) {
	return useAtomValue(workspace === undefined ? noMachines : machinesAtom(Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG));
}

/** The machines linked to the workspace the app works in; none in a personal workspace. */
export function useWorkspaceMachines(workspace: Relay.Workspace | undefined) {
	return useAtomValue(
		workspace === undefined || Relay.isPersonalWorkspace(workspace) ? noMachines : machinesAtom(workspace.id),
	);
}

/** The signed-in account's id; none until Relay answers. */
export function useAccountId() {
	const me = useAtomValue(meAtom);
	return AsyncResult.isSuccess(me) ? me.value.account.id : null;
}

/** The personal workspace, for registering a machine without linking it anywhere. */
export function usePersonalWorkspace() {
	const me = useAtomValue(meAtom);
	return AsyncResult.isSuccess(me) ? me.value.workspaces.find(Relay.isPersonalWorkspace) : undefined;
}

/**
 * Asks Relay for your machines and the workspace's again every so often, so a change made elsewhere
 * shows, and at once when it comes back in reach.
 */
export function useFreshMachines(workspace: Relay.Workspace | undefined) {
	const registry = useContext(RegistryContext);
	const reach = useAtomValue(reachAtom);
	const last = useRef(reach);
	useEffect(() => {
		if (workspace === undefined) return;
		const refresh = () => {
			registry.refresh(machinesAtom(Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG));
			if (!Relay.isPersonalWorkspace(workspace)) registry.refresh(machinesAtom(workspace.id));
		};
		if (reach === "ok" && last.current !== "ok") refresh();
		last.current = reach;
		const timer = setInterval(refresh, RELAY_REFRESH_MS);
		return () => clearInterval(timer);
	}, [registry, workspace, reach]);
}

export const osName = (os: string) =>
	os === "darwin" ? "macOS" : os === "win32" ? "Windows" : os === "linux" ? "Linux" : os;

/** Parses an ISO timestamp into epoch milliseconds, returning null on absent or malformed values. */
export const parseSeenAt = (value: string | null | undefined): number | null => {
	if (value === null || value === undefined) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
};

/** What Relay says of a machine; while it can't be reached, only that it can't say. */
export function RelayStatus({ machine, stale }: { readonly machine: Relay.Machine; readonly stale: boolean }) {
	if (stale) return <StatusDot tone="muted">Unavailable</StatusDot>;
	return <SeenStatus online={machine.online} seenAt={parseSeenAt(machine.lastSeenAt)} />;
}

/** Whether it is paired, then what keeps it from connecting, then whether it answers. */
export function Status({ server }: { readonly server: RemoteServerStatus }) {
	if (server.accessMode === "paired" && !server.paired) return <StatusDot tone="warning">Not Paired</StatusDot>;
	if (server.mismatch?.kind === "machine") return <StatusDot tone="warning">Different Machine</StatusDot>;
	if (server.mismatch?.kind === "clock") return <StatusDot tone="warning">Clock Is Off</StatusDot>;
	if (server.mismatch?.kind === "insecure") return <StatusDot tone="warning">TLS Required</StatusDot>;
	return <SeenStatus online={server.online} seenAt={server.seenAt} />;
}

/**
 * One machine in a list. A paired one opens its page from anywhere on the row; any other has only its
 * menu. Status and the chevron or menu sit in fixed columns, so the lists line up.
 */
export function MachineRow({
	name,
	marks,
	description,
	id,
	status,
	open,
	menu,
	className = "",
}: {
	readonly name: string;
	readonly marks?: ReactNode;
	readonly description: string;
	/** The machine's id, kept short at the end of the description, with a copy button. */
	readonly id?: string | undefined;
	readonly status: ReactNode;
	/** The paired machine whose page the row opens. */
	readonly open?: string | undefined;
	readonly menu?: ReactNode;
	readonly className?: string;
}) {
	const settingsNavigate = useSettingsNavigate();
	return (
		<div
			className={`relative flex min-h-15 items-center gap-4 px-4 py-3 ring-ring ring-inset first:rounded-t-[10px] last:rounded-b-[10px] has-[button:focus-visible]:ring-2 ${open === undefined ? "" : "hover:bg-ink/3"} ${className}`}
		>
			<span className="flex min-w-0 flex-1 flex-col gap-1">
				<span className="flex min-w-0 items-center gap-2">
					{open === undefined ? (
						<span className="truncate font-medium" title={name}>
							{name}
						</span>
					) : (
						<button
							type="button"
							onClick={() => settingsNavigate(`codework://settings/machines/${encodeURIComponent(open)}`)}
							title={name}
							className="min-w-0 truncate text-left font-medium outline-none after:absolute after:inset-0"
						>
							{name}
						</button>
					)}
					{marks}
				</span>
				<span className="truncate text-xs font-book text-ink-muted" title={description}>
					{description}
				</span>
			</span>
			{/* A column of its own, centred in the row like the status, so the ids line up down the list. */}
			{id !== undefined && (
				<span className="flex w-36 shrink-0 items-center gap-1 text-xs font-book text-ink-muted">
					<span className="truncate tabular-nums" title={id}>
						{shortId(id)}
					</span>
					<CopyButton value={id} label={`Copy ID of ${name}`} className="size-5 shrink-0 before:-inset-2.5" />
				</span>
			)}
			<span className="w-32 shrink-0">{status}</span>
			{open === undefined ? (
				<span className="relative flex w-7 shrink-0 justify-end">{menu}</span>
			) : (
				<span className="flex w-7 shrink-0 justify-end">
					<CaretRightIcon size={12} className="text-ink-muted" aria-hidden />
				</span>
			)}
		</div>
	);
}

/** A titled card inside a section: one part of a larger topic, with its own control on the right. */
export function Subsection({
	title,
	count,
	action,
	children,
}: {
	readonly title: string;
	readonly count?: number | undefined;
	readonly action?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<div className="mt-2 flex flex-col gap-2.5">
			<div className="flex min-h-7 items-center justify-between gap-3">
				<h3 className="flex min-w-0 items-center font-medium">
					<span className="truncate" title={title}>
						{title}
					</span>
					{count !== undefined && count > 0 && (
						<span className="shrink-0 whitespace-pre text-ink-muted tabular-nums"> · {count}</span>
					)}
				</h3>
				{action}
			</div>
			{children}
		</div>
	);
}

/** The header button that opens a section's inline form, and closes it again. */
export function FormToggle({
	open,
	idle,
	onClick,
}: {
	readonly open: boolean;
	readonly idle: string;
	readonly onClick: () => void;
}) {
	return (
		<Button
			type="button"
			size="sm"
			variant="outline"
			aria-expanded={open}
			className="w-24 shrink-0 justify-center"
			onClick={onClick}
		>
			{open ? <XIcon size={13} aria-hidden /> : <PlusIcon size={13} aria-hidden />}
			{open ? "Close" : idle}
		</Button>
	);
}

/** A card of rows with an inline form that opens above the first one. */
export function FormList({
	open,
	form,
	children,
}: {
	readonly open: boolean;
	readonly form: ReactNode;
	readonly children?: ReactNode;
}) {
	return (
		<Group>
			<CollapsiblePanel open={open}>
				<div className="border-b border-edge/60 bg-selection-subtle px-4 py-4 first:rounded-t-[10px] only:rounded-[10px] only:border-b-0">
					{form}
				</div>
			</CollapsiblePanel>
			{children}
		</Group>
	);
}

/** Content that replaces a placeholder fades in where it stood, instead of cutting over. */
export function Loaded({ children }: { readonly children: ReactNode }) {
	return (
		<div className="flex animate-in flex-col duration-200 ease-out fade-in-0 motion-reduce:animate-none">
			{children}
		</div>
	);
}

/** A failure, in a field's or a dialog's own words, under what failed. */
export function Failure({ id, children }: { readonly id?: string; readonly children: ReactNode }) {
	return (
		<p id={id} role="alert" className="flex items-start gap-1.5 text-left text-xs text-destructive">
			<WarningCircleIcon size={14} weight="fill" className="mt-px shrink-0" aria-hidden />
			<span>{children}</span>
		</p>
	);
}

/** The way back to the list, in the panel's top-left corner, outside the content column. */
export function Back({ focus = false }: { readonly focus?: boolean }) {
	const settingsNavigate = useSettingsNavigate();
	const back = useRef<HTMLButtonElement>(null);
	// The link that led here is gone with the list; focus lands on the way back instead of the page.
	useEffect(() => {
		if (focus) back.current?.focus({ preventScroll: true });
	}, [focus]);
	return (
		<button
			ref={back}
			type="button"
			onClick={() => settingsNavigate("codework://settings/machines")}
			className={BACK_CLASS}
		>
			<CaretLeftIcon size={14} className="shrink-0" aria-hidden />
			Machines
		</button>
	);
}

/**
 * A page under the list. The way back sits in the panel's top-left corner, outside the column, so the
 * title stays where the list's title is.
 */
export function Sub({
	title,
	description,
	children,
}: {
	readonly title: string;
	readonly description?: ReactNode;
	readonly children?: ReactNode;
}) {
	return (
		<div className="relative">
			<Back focus />
			<Page title={title} description={description}>
				{children}
			</Page>
		</div>
	);
}
