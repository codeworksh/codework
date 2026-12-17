import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { LocalServerStatus } from "@codeworksh/contract";
import type { Machine } from "@codeworksh/schema/machine";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { BusyLabel } from "@/components/busy";
import { CopyCommand } from "@/components/copyable";
import { Button } from "@codeworksh/ui";
import { Input } from "@codeworksh/ui";
import { messageOf } from "@/lib/utils";
import { Server } from "../../kernel/rpc";
import { defaultServerAtom, installCommand } from "../../kernel/servers";
import { useMachineAtom } from "../../shell/connect";
import { Group, Placeholder, Row, SavingInput, Section } from "../blocks";
import { MachineDesktopConnectRow } from "../connect";
import { StatusDot } from "../controls";
import { ConfirmRemove, RemoveButton, useDeregister } from "./remove";
import {
	Badge,
	CliChannelSelector,
	Install,
	isChannelMismatch,
	isDatabaseNewerError,
	LaunchCommand,
	SettingInput,
	stateOf,
	StoreRecoveryActions,
	tilde,
	useConfigure,
	useServerAction,
	versionOf,
} from "./service";
import { Sharing } from "./sharing";
import { listedOf, Sub, useAccountMachines, useFreshMachines, useWorkspace } from "./shared";
import { Variables } from "./variables";

const renameAtom = Server.mutation("machine.rename");

type Identity = Machine.Status;

/**
 * This machine's page, as a paired machine has one: who it is, its workspace, and the CodeWork server the
 * app runs here. Its identity comes from that server, so with the server stopped the page still opens on
 * what the app knows, and the way to start it.
 */
export function ThisMachine() {
	const status = useAtomValue(defaultServerAtom);
	const machineAtom = useMachineAtom();
	const machine = useAtomValue(machineAtom);
	const refresh = useAtomRefresh(machineAtom);
	const { workspace } = useWorkspace();
	useFreshMachines(workspace);
	const account = listedOf(useAccountMachines(workspace));
	const deregister = useDeregister();
	const [removing, setRemoving] = useState(false);
	const identity = AsyncResult.isSuccess(machine) ? machine.value : undefined;
	if (status === undefined || AsyncResult.isInitial(machine))
		return (
			// The sections the page brings, each the size of its rows, so nothing moves when it lands. A
			// no-break space holds the title and status lines, which plain whitespace collapses.
			<Sub title={"\u00a0"} description={"\u00a0"}>
				<Section title="Machine">
					<Placeholder rows={5} />
				</Section>
				<Section title="Sharing">
					<Placeholder rows={1} />
				</Section>
				<Section title="Server" description="Changes apply the next time it starts">
					<Placeholder rows={5} />
				</Section>
				<Section title="Environment" description="API keys, base URLs, and other per-service CLI settings">
					<Placeholder rows={1} />
				</Section>
			</Sub>
		);
	const name = identity === undefined ? status.name : (identity.givenName ?? identity.localHostName);
	const machineId = identity?.id ?? null;
	const listing =
		typeof account === "object" && machineId !== null
			? account.machines.find((each) => each.id === machineId)
			: undefined;
	// Relay decides the registration; while it can't be asked, there is nothing to offer on it.
	const registered = typeof account === "object" && machineId !== null ? listing !== undefined : undefined;
	const { tone, text } = stateOf(status);
	return (
		<Sub
			title={name}
			description={
				<span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
					<StatusDot tone={tone}>{text}</StatusDot>
					<span aria-hidden>·</span>
					<span>This Machine</span>
				</span>
			}
		>
			<Section title="Machine">
				<Group>
					<Identity status={status} identity={identity} endpointId={listing?.endpointId} onRenamed={refresh} />
					<MachineDesktopConnectRow machineId={status.id} />
				</Group>
			</Section>
			<Sharing
				workspace={workspace}
				machineId={machineId}
				registered={registered}
				registration={{ blocked: status.server._tag === "Running" ? null : "Start the server first" }}
			/>
			{registered === true && machineId !== null && (
				<Section title="Remove">
					<Group>
						<Row title="Remove from Your Account" description="Your other computers lose access">
							<RemoveButton onClick={() => setRemoving(true)} />
						</Row>
					</Group>
				</Section>
			)}
			<Service status={status} />
			<Section title="Environment" description="API keys, base URLs, and other per-service CLI settings">
				<Group>
					<div className="px-4 py-3">
						<Environment status={status} />
					</div>
				</Group>
			</Section>
			<ConfirmRemove
				open={removing}
				title={`Remove ${name} from Your Account?`}
				description="Your other computers lose access. You can add it again anytime."
				run={() => (machineId === null ? Promise.resolve() : deregister(machineId, { kind: "local" }))}
				onClose={() => setRemoving(false)}
				onDone={() => setRemoving(false)}
			/>
		</Sub>
	);
}

/** The name, hostname, ids and version; without the server, what the app itself knows. */
function Identity({
	status,
	identity,
	endpointId,
	onRenamed,
}: {
	readonly status: LocalServerStatus;
	readonly identity: Identity | undefined;
	/** From its listing on your account; Relay is the one that knows it. */
	readonly endpointId: string | undefined;
	readonly onRenamed: () => void;
}) {
	const rename = useAtomSet(renameAtom, { mode: "promise" });
	const [error, setError] = useState<string | null>(null);
	const hostname = identity?.localHostName ?? status.host;
	const { cli, cliChannel } = status;
	const { running, installed, shown, update } = versionOf(status);
	const channelMismatch = !cli?.custom && isChannelMismatch(installed, cliChannel);
	// The last identity stays on show once the server stops, but only a running one can take a new label.
	const editable = identity !== undefined && status.server._tag === "Running";
	return (
		<>
			<Row
				title="Name"
				description={
					error !== null ? (
						<span role="alert" className="text-destructive">
							{error}
						</span>
					) : editable ? (
						"Stored on the machine and shown wherever it appears"
					) : (
						"Start the server to change it"
					)
				}
			>
				{!editable ? (
					<Input
						aria-label="Name"
						disabled
						readOnly
						value={identity?.givenName ?? ""}
						placeholder={hostname ?? undefined}
						className="w-full @min-[560px]:w-64"
					/>
				) : (
					<SavingInput
						label="Name"
						value={identity.givenName ?? ""}
						placeholder={identity.localHostName}
						className="w-full @min-[560px]:w-64"
						onCommit={(givenName) => {
							setError(null);
							rename({ payload: { givenName } })
								.then(onRenamed)
								.catch((cause: unknown) => setError(messageOf(cause)));
						}}
					/>
				)}
			</Row>
			<Row title="Hostname" description="Used when the name is empty">
				{hostname ? (
					<div className="w-full min-w-0 shrink-0 @min-[560px]:w-auto @min-[560px]:max-w-64">
						<CopyCommand command={hostname} label="Copy Hostname" />
					</div>
				) : (
					<Badge tone="muted">Unknown</Badge>
				)}
			</Row>
			<Row title="Machine ID" description="Use it to tell machines apart">
				{identity?.id ? (
					<div className="w-full min-w-0 shrink-0 @min-[560px]:w-64">
						<CopyCommand command={identity.id} label="Copy Machine ID" />
					</div>
				) : (
					<Badge tone="muted">{identity === undefined ? "Unknown" : "Not Assigned"}</Badge>
				)}
			</Row>
			<Row title="Endpoint ID" description="Used for direct and relayed connections">
				{endpointId ? (
					<div className="w-full min-w-0 shrink-0 @min-[560px]:w-64">
						<CopyCommand command={endpointId} label="Copy Endpoint ID" />
					</div>
				) : (
					<Badge tone="muted">Unknown</Badge>
				)}
			</Row>
			<Row
				title="Version"
				description={
					[
						running !== undefined && installed !== undefined && running !== installed
							? `CLI v${installed} installed · restarting launches v${installed}`
							: undefined,
						update !== undefined
							? `v${update} available`
							: channelMismatch
								? `${cliChannel === "dev" ? "Dev" : "Latest"} channel selected`
								: undefined,
					]
						.filter(Boolean)
						.join(" · ") || undefined
				}
			>
				{shown !== undefined ? (
					<span className="flex items-center gap-2">
						<span className="font-mono text-xs text-ink-muted tabular-nums">v{shown}</span>
						{update !== undefined ? (
							<Install
								id={status.id}
								cliChannel={cliChannel}
								idle="Update Now"
								working="Updating…"
								variant="secondary"
							/>
						) : (
							channelMismatch && (
								<Install
									id={status.id}
									cliChannel={cliChannel}
									idle={`Install ${cliChannel === "dev" ? "Dev" : "Latest"}`}
									working="Installing…"
									variant="secondary"
								/>
							)
						)}
					</span>
				) : (
					<Badge tone="muted">{cli === null ? "Not Installed" : "Unknown"}</Badge>
				)}
			</Row>
		</>
	);
}

/** Where the server is, or why it isn't there, in a line. */
function whereOf({ cli, server }: LocalServerStatus) {
	const host = server._tag === "Stopped" ? "" : new URL(server.url).host;
	if (server._tag === "Running") return `${host} · pid ${server.pid}`;
	if (server._tag === "Incompatible")
		return `Another build answers at ${host}. Update the CLI, or run a server built with this app`;
	if (cli === null) return "No codework found on your login shell’s PATH. Install it, or enter its path below";
	if ("failure" in cli) return cli.failure;
	switch (server._tag) {
		case "Unreachable":
			return `Registered at ${host} (pid ${server.pid}) but not answering`;
		case "Stopped":
			return "Once started, it keeps running after the app quits";
	}
}

/** The server's state and controls, then how it starts. */
function Service({ status }: { readonly status: LocalServerStatus }) {
	const { running, error, act } = useServerAction();
	const configure = useConfigure(status.id);
	const { cli, home, server } = status;
	const usable = cli !== null && "version" in cli;
	const { tone, text } = stateOf(status);
	const field = "w-full min-w-0 @min-[560px]:w-64";
	return (
		<Section title="Server" description="Changes apply the next time it starts">
			<Group>
				<Row
					title={
						<span className="flex items-center gap-2">
							<StatusDot tone={tone}>
								<span className="text-ui font-medium text-ink">{text}</span>
							</StatusDot>
						</span>
					}
					description={
						error === null ? (
							// The port and pid change with each start; fixed-width digits keep the line still.
							<span className="tabular-nums">{whereOf(status)}</span>
						) : (
							<span className="flex flex-col gap-1.5">
								<span role="alert" className="text-destructive">
									{error}
								</span>
								{isDatabaseNewerError(error) && (
									<StoreRecoveryActions serverId={status.id} cliChannel={status.cliChannel} />
								)}
							</span>
						)
					}
				>
					{cli === null && <Install id={status.id} cliChannel={status.cliChannel} />}
					{usable && server._tag === "Stopped" && (
						<Button
							size="sm"
							className="min-w-20"
							disabled={running !== null}
							onClick={() => act(status.id, "start")}
						>
							<BusyLabel busy={running === "start"} idle="Start" working="Starting…" />
						</Button>
					)}
					{usable && server._tag !== "Stopped" && (
						<span className="flex shrink-0 gap-1">
							<Button
								size="sm"
								variant="secondary"
								disabled={running !== null}
								onClick={() => act(status.id, "restart")}
							>
								<BusyLabel busy={running === "restart"} idle="Restart" working="Restarting…" />
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={running !== null}
								onClick={() => act(status.id, "stop")}
							>
								<BusyLabel busy={running === "stop"} idle="Stop" working="Stopping…" />
							</Button>
						</span>
					)}
				</Row>
				{cli === null && (
					<Row title="Install in a Terminal">
						<div className={field}>
							<CopyCommand command={installCommand(status.cliChannel)} />
						</div>
					</Row>
				)}
				<Row
					title="CLI Channel"
					description={
						cli?.custom
							? "Applies when Executable uses the managed CLI"
							: "Dev installs prereleases; Latest installs stable releases"
					}
				>
					<CliChannelSelector channel={status.cliChannel} hasInstalledCli={usable && !cli?.custom} />
				</Row>
				<Row
					title="Executable"
					description={cli !== null && !cli.custom ? `Found at ${tilde(cli.path)}` : "Path to the codework binary"}
				>
					<div className={field}>
						<SettingInput
							label="Executable"
							value={cli?.custom ? cli.path : ""}
							placeholder={cli !== null && !cli.custom ? cli.path : "codework"}
							onSave={(next) => configure({ executable: next || null })}
						/>
					</div>
				</Row>
				<Row title="Home Directory" description="Where codework keeps its configuration">
					<div className={field}>
						<SettingInput
							label="Home Directory"
							// An added server always has its own home, so only the built-in one shows a default to reset to.
							value={home.fallback === null || home.custom ? home.path : ""}
							placeholder={home.fallback ?? "~/.codework"}
							resettable={home.fallback !== null}
							onSave={(next) => configure({ home: next || null })}
						/>
					</div>
				</Row>
				<Row title="Launch Arguments" description="Passed to codework on service start">
					<div className={field}>
						<SettingInput
							label="Launch Arguments"
							value={status.args}
							placeholder="--port 7433"
							// Its placeholder is an example, not a default.
							hover={status.args}
							onSave={(next) => configure({ args: next })}
						/>
					</div>
				</Row>
				<div className="flex flex-col gap-2 px-4 py-3">
					<span className="text-xs font-book text-ink-muted">Starts with</span>
					<LaunchCommand status={status} />
				</div>
			</Group>
		</Section>
	);
}

function Environment({ status }: { readonly status: LocalServerStatus }) {
	const configure = useConfigure(status.id);
	return <Variables key={JSON.stringify(status.env)} saved={status.env} onSave={(env) => configure({ env })} />;
}
