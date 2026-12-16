import { LOCAL_SERVER, type UiMcpBridgeState, type UiMcpMachineStatus } from "@codeworksh/contract";
import { Button, Switch, toast } from "@codeworksh/ui";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { ArrowsClockwiseIcon, CopyIcon } from "@phosphor-icons/react";
import { Effect, Schedule, Stream } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";

import { Server } from "../kernel/rpc";
import { Group, Page, Placeholder, Row, Section } from "./blocks";
import { StatusDot } from "./controls";
import { useSettingsNavigate } from "./nav";

const desktopConnectAtom = Server.runtime
	.atom(
		Stream.unwrap(Server.use((client) => Effect.succeed(client("uiMcp.watch", undefined)))).pipe(
			Stream.retry(Schedule.spaced("1 second")),
		),
	)
	.pipe(Atom.keepAlive);

const setEnabledAtom = Server.mutation("uiMcp.setEnabled");
const setHttpEnabledAtom = Server.mutation("uiMcp.setHttpEnabled");
const setMachineEnabledAtom = Server.mutation("uiMcp.setMachineEnabled");
const rotateTokenAtom = Server.mutation("uiMcp.rotateToken");

function bridgeStatusView(state: UiMcpBridgeState): {
	readonly tone: "success" | "warning" | "muted" | "danger";
	readonly label: string;
} {
	switch (state) {
		case "connected":
			return { tone: "success", label: "Connected" };
		case "connecting":
			return { tone: "warning", label: "Connecting" };
		case "not_allowed":
			return { tone: "danger", label: "Not allowed" };
		case "offline":
			return { tone: "muted", label: "Offline" };
		case "off":
			return { tone: "muted", label: "Off" };
	}
}

function machineDescription(machine: UiMcpMachineStatus, masterEnabled: boolean): string {
	if (machine.kind === "remote" && machine.accessMode === "member") {
		return "Workspace member machines are read-only and cannot control this desktop.";
	}
	if (!machine.eligible) {
		return "Pair this machine before enabling Desktop Connect.";
	}
	if (machine.error !== undefined) {
		return machine.error;
	}
	if (!masterEnabled) {
		return machine.id === LOCAL_SERVER ? "Enabled by default once Desktop Connect is on." : "Off by default.";
	}
	if (machine.id === LOCAL_SERVER) {
		return "Local CodeWork server on this computer. Direct UI tools over Host RPC.";
	}
	return machine.accessMode === "owner"
		? "Owned remote machine over Relay. Mutations are pinned to this machine."
		: "Paired remote machine. Mutations are pinned to this machine.";
}

export function DesktopConnectSettings() {
	const result = useAtomValue(desktopConnectAtom);
	const setEnabled = useAtomSet(setEnabledAtom, { mode: "promise" });
	const setHttpEnabled = useAtomSet(setHttpEnabledAtom, { mode: "promise" });
	const setMachineEnabled = useAtomSet(setMachineEnabledAtom, { mode: "promise" });
	const rotateToken = useAtomSet(rotateTokenAtom, { mode: "promise" });
	const [busy, setBusy] = useState(false);

	const status = AsyncResult.isSuccess(result) ? result.value : null;

	const run = (work: () => Promise<unknown>, successMessage?: string) => {
		setBusy(true);
		void work()
			.then(() => {
				if (successMessage !== undefined) toast.success(successMessage);
			})
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : "Failed to update Desktop Connect.");
			})
			.finally(() => setBusy(false));
	};

	const copyText = (label: string, value: string | null) => {
		if (value === null) return;
		void navigator.clipboard
			.writeText(value)
			.then(() => toast.success(`Copied ${label}`))
			.catch(() => toast.error(`Could not copy ${label}`));
	};

	return (
		<Page
			title="Desktop Connect"
			description="Let agents running on your local or remote CodeWork machines interact with this desktop UI over a reverse MCP bridge."
		>
			{status === null ? (
				<Section title="Desktop Connect">
					<Placeholder rows={3} />
				</Section>
			) : (
				<>
					<Section title="Desktop Connect">
						<Group>
							<Row
								title="Enable Desktop Connect"
								description={
									status.enabled
										? status.clientConnected
											? "Desktop UI bridge is active for enabled machines."
											: "Enabled · waiting for desktop window."
										: "Off by default. Exposes desktop UI tools and resources (ui://*) directly to enabled machines."
								}
							>
								<Switch
									aria-label="Enable Desktop Connect"
									checked={status.enabled}
									disabled={busy}
									onCheckedChange={(checked) =>
										run(
											() => setEnabled({ payload: { enabled: checked } }),
											checked ? "Desktop Connect enabled" : "Desktop Connect disabled",
										)
									}
								/>
							</Row>
						</Group>
					</Section>

					<Section
						title="Machines (Host RPC Bridge)"
						description="This Machine is on by default when Desktop Connect is enabled. Remote paired and owned machines are off by default and strictly pinned to their own sessions."
					>
						<Group>
							{status.machines.map((machine) => {
								const badge = bridgeStatusView(machine.state);
								const disabled = busy || !status.enabled || !machine.eligible;
								return (
									<Row
										key={machine.id}
										title={
											<span className="flex items-center gap-2">
												<span>{machine.id === LOCAL_SERVER ? "This Machine" : machine.name}</span>
												<StatusDot tone={badge.tone}>{badge.label}</StatusDot>
											</span>
										}
										description={machineDescription(machine, status.enabled)}
									>
										<Switch
											aria-label={`Desktop Connect for ${machine.id === LOCAL_SERVER ? "This Machine" : machine.name}`}
											checked={machine.eligible && machine.enabled}
											disabled={disabled}
											onCheckedChange={(checked) =>
												run(() =>
													setMachineEnabled({ payload: { machineId: machine.id, enabled: checked } }),
												)
											}
										/>
									</Row>
								);
							})}
						</Group>
					</Section>

					<Section
						title="External Local Clients (Loopback HTTP)"
						description="Optional 127.0.0.1 MCP endpoint for external local tools outside CodeWork. Off by default."
					>
						<Group>
							<Row
								title="Enable Loopback HTTP Endpoint"
								description={
									status.running && status.url !== null
										? `Listening on ${status.url}`
										: status.enabled
											? "Off by default. Enable only when external local MCP clients need direct HTTP access."
											: "Turn on Desktop Connect above before enabling the loopback HTTP endpoint."
								}
							>
								<Switch
									aria-label="Enable Loopback HTTP Endpoint"
									checked={status.httpEnabled}
									disabled={busy || !status.enabled}
									onCheckedChange={(checked) =>
										run(
											() => setHttpEnabled({ payload: { enabled: checked } }),
											checked ? "Loopback HTTP endpoint enabled" : "Loopback HTTP endpoint disabled",
										)
									}
								/>
							</Row>
							{status.running && status.url !== null && (
								<Row title="Loopback Endpoint" description={status.url}>
									<Button size="sm" variant="secondary" onClick={() => copyText("endpoint URL", status.url)}>
										<CopyIcon size={13} aria-hidden />
										<span>Copy URL</span>
									</Button>
								</Row>
							)}
							{status.running && status.token !== null && (
								<Row
									title="Bearer Token"
									description="Dedicated token for external loopback MCP clients (separate from the app server RPC credential)."
								>
									<div className="flex items-center gap-2" data-agent-secret="true">
										<Button
											size="sm"
											variant="secondary"
											onClick={() => copyText("bearer token", status.token)}
										>
											<CopyIcon size={13} aria-hidden />
											<span>Copy Token</span>
										</Button>
										<Button
											size="sm"
											variant="ghost"
											disabled={busy}
											onClick={() => run(() => rotateToken({ payload: undefined }), "Rotated bearer token")}
										>
											<ArrowsClockwiseIcon size={13} aria-hidden />
											<span>Rotate</span>
										</Button>
									</div>
								</Row>
							)}
						</Group>
					</Section>
				</>
			)}
		</Page>
	);
}

/**
 * Read-only Desktop Connect status row embedded on `Machines > <Machine>` pages, linking back to
 * `Settings > Application > Desktop Connect` as the single source of truth.
 */
export function MachineDesktopConnectRow({ machineId }: { readonly machineId: string | undefined }) {
	const result = useAtomValue(desktopConnectAtom);
	const settingsNavigate = useSettingsNavigate();
	const status = AsyncResult.isSuccess(result) ? result.value : null;
	const machine = machineId === undefined ? undefined : status?.machines.find((entry) => entry.id === machineId);
	const badge = bridgeStatusView(machine?.state ?? "off");

	return (
		<Row title="Desktop Connect" description="Managed in Settings → Desktop Connect">
			<div className="flex items-center gap-2">
				<StatusDot tone={badge.tone}>{badge.label}</StatusDot>
				<Button size="sm" variant="ghost" onClick={() => settingsNavigate("codework://settings/connect")}>
					Configure
				</Button>
			</div>
		</Row>
	);
}
