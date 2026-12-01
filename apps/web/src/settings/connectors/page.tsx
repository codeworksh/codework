import { useAtom, useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { ConnectionSummary, ConnectorKind, ConnectorSpec } from "@codeworksh/contract";
import {
	ArrowClockwiseIcon,
	DotsThreeIcon,
	MagnifyingGlassIcon,
	PlugsConnectedIcon,
	PlusIcon,
	StarIcon,
} from "@phosphor-icons/react";
import { AsyncResult } from "effect/reactivity";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { MachinePicker, useSelectedMachine } from "@/components/machine";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Group, Page, Placeholder, Row, Section } from "../blocks";
import { EmptyState, StatusDot, type StatusTone } from "../controls";
import {
	catalogAtom,
	connectionsAtom,
	connectorsMachineAtom,
	disconnectConnectionAtom,
	errorMessage,
	removeConnectionAtom,
	updateConnectionAtom,
} from "./atoms";
import { ConnectDialog } from "./dialog";

const statusTone = (status: ConnectionSummary["status"]): StatusTone => {
	switch (status) {
		case "active":
			return "success";
		case "not_connected":
			return "warning";
		case "expired":
		case "revoked":
		case "error":
			return "danger";
	}
};

const statusLabel = (conn: ConnectionSummary): string => {
	switch (conn.status) {
		case "active":
			return conn.readOnly ? `Host env · ${conn.sourceLabel}` : `Connected · ${conn.sourceLabel}`;
		case "not_connected":
			return "Needs sign-in";
		case "expired":
			return "Expired · reconnect";
		case "revoked":
			return "Revoked · reconnect";
		case "error":
			return conn.lastError ?? "Error";
	}
};

const authPills = (spec: ConnectorSpec): ReadonlyArray<string> => [
	...(spec.auth.oauth !== undefined ? ["OAuth"] : []),
	...(spec.auth.apikey !== undefined ? ["API Key"] : []),
	...(spec.auth.env !== undefined ? ["Env"] : []),
];

const nounFor = (kind: ConnectorKind) => {
	switch (kind) {
		case "provider":
			return "providers";
		case "mcp":
			return "MCP connectors";
		case "integration":
			return "integrations";
	}
};

export function ConnectorsPage({
	kind,
	title,
	description,
	emptyTitle,
	emptyDescription,
}: {
	readonly kind: ConnectorKind;
	readonly title: string;
	readonly description: string;
	readonly emptyTitle: string;
	readonly emptyDescription: string;
}) {
	const [selectedMachine, setSelectedMachine] = useAtom(connectorsMachineAtom);
	const { machines, machine, machineId } = useSelectedMachine(selectedMachine);
	const machineField = machineId === undefined ? {} : { machineId };

	const catQuery = useMemo(() => catalogAtom(kind, machineId), [kind, machineId]);
	const listQuery = useMemo(() => connectionsAtom(kind, machineId), [kind, machineId]);
	const catalogResult = useAtomValue(catQuery);
	const connectionsResult = useAtomValue(listQuery);
	const refreshCatalog = useAtomRefresh(catQuery);
	const refreshConnections = useAtomRefresh(listQuery);

	const updateConnection = useAtomSet(updateConnectionAtom, { mode: "promise" });
	const disconnectConnection = useAtomSet(disconnectConnectionAtom, { mode: "promise" });
	const removeConnection = useAtomSet(removeConnectionAtom, { mode: "promise" });

	const [query, setQuery] = useState("");
	const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
	const [dialogTarget, setDialogTarget] = useState<{
		readonly connector: ConnectorSpec;
		readonly existing?: ConnectionSummary | undefined;
	} | null>(null);

	const catalog = AsyncResult.isSuccess(catalogResult) ? catalogResult.value : undefined;
	const connections = AsyncResult.isSuccess(connectionsResult) ? connectionsResult.value : undefined;
	const catalogById = useMemo(() => new Map((catalog?.connectors ?? []).map((spec) => [spec.id, spec])), [catalog]);

	const visibleCategories = useMemo(() => {
		if (!catalog) return [];
		const used = new Set(catalog.connectors.flatMap((c) => c.categories));
		return catalog.categories.filter((cat) => used.has(cat.id));
	}, [catalog]);

	const filteredConnectors = useMemo(() => {
		if (!catalog) return [];
		const needle = query.trim().toLowerCase();
		return catalog.connectors.filter((spec) => {
			if (selectedCategory !== null && !spec.categories.includes(selectedCategory)) return false;
			if (needle.length === 0) return true;
			const hay = [spec.id, spec.alias ?? "", spec.name, spec.description, ...spec.categories]
				.join(" ")
				.toLowerCase();
			return hay.includes(needle);
		});
	}, [catalog, query, selectedCategory]);

	const refreshAll = () => {
		refreshCatalog();
		refreshConnections();
	};

	const handleToggleEnabled = async (conn: ConnectionSummary, enabled: boolean) => {
		try {
			await updateConnection({ payload: { ...machineField, ref: conn.id, enabled } });
			refreshConnections();
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const handleMakeDefault = async (conn: ConnectionSummary) => {
		try {
			await updateConnection({ payload: { ...machineField, ref: conn.id, isDefault: true } });
			refreshConnections();
			toast.success(`${conn.uid} set as default`);
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const handleDisconnect = async (conn: ConnectionSummary) => {
		try {
			await disconnectConnection({ payload: { ...machineField, ref: conn.id } });
			refreshConnections();
			toast.success(`Disconnected ${conn.uid}`);
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const handleRemove = async (conn: ConnectionSummary) => {
		try {
			await removeConnection({ payload: { ...machineField, ref: conn.id } });
			refreshConnections();
			toast.success(`Removed ${conn.uid}`);
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const loadError = AsyncResult.isFailure(connectionsResult)
		? errorMessage(connectionsResult.cause)
		: AsyncResult.isFailure(catalogResult)
			? errorMessage(catalogResult.cause)
			: null;

	return (
		<Page
			title={title}
			description={description}
			actions={
				<div className="flex items-center gap-2">
					{machine !== undefined && (
						<MachinePicker
							machines={machines}
							value={machine}
							onChange={(next) => {
								setDialogTarget(null);
								setSelectedMachine(next.isDefault ? undefined : next.id);
							}}
						/>
					)}
					<Button type="button" variant="outline" size="sm" onClick={refreshAll}>
						<ArrowClockwiseIcon size={14} aria-hidden />
						<span>Refresh</span>
					</Button>
				</div>
			}
		>
			{loadError && (
				<div className="rounded-[10px] border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive">
					{loadError}
				</div>
			)}

			<Section
				title="Connected"
				count={connections?.length}
				description={
					machine !== undefined
						? `Active connections on ${machine.name}. Secrets never leave that machine.`
						: "Active connections on this machine. Secrets never leave your machine."
				}
			>
				{connections === undefined ? (
					<Placeholder rows={2} />
				) : connections.length === 0 ? (
					<EmptyState
						icon={<PlugsConnectedIcon size={20} />}
						title={`No ${nounFor(kind)} connected yet`}
						description="Choose a connector below to connect via OAuth or API key, or export its host environment variable."
					/>
				) : (
					<Group>
						{connections.map((conn) => {
							const spec = catalogById.get(conn.connectorId);
							return (
								<Row
									key={conn.id}
									title={
										<span className="inline-flex flex-wrap items-center gap-2">
											<span>{conn.label ?? spec?.name ?? conn.connectorId}</span>
											<code className="rounded bg-selection-subtle px-1.5 py-0.5 text-[11px] font-normal text-ink-muted">
												{conn.uid}
											</code>
											{conn.isDefault && kind === "provider" && (
												<span className="rounded-full bg-selection-current px-2 py-0.5 text-[11px] font-medium text-ink">
													Default
												</span>
											)}
										</span>
									}
									description={
										<span className="inline-flex flex-wrap items-center gap-2">
											<StatusDot tone={statusTone(conn.status)}>{statusLabel(conn)}</StatusDot>
											{conn.accountLabel && <span>· {conn.accountLabel}</span>}
										</span>
									}
								>
									<div className="flex items-center gap-2">
										{!conn.readOnly && kind === "mcp" && (
											<Switch
												checked={conn.enabled}
												aria-label={`Enable ${conn.uid}`}
												onCheckedChange={(checked) => void handleToggleEnabled(conn, checked)}
											/>
										)}
										{!conn.readOnly && conn.status !== "active" && spec !== undefined && (
											<Button
												type="button"
												size="sm"
												onClick={() => setDialogTarget({ connector: spec, existing: conn })}
											>
												Sign in
											</Button>
										)}
										{!conn.readOnly && (
											<DropdownMenu>
												<DropdownMenuTrigger asChild>
													<Button
														type="button"
														variant="ghost"
														size="icon-sm"
														aria-label={`Actions for ${conn.uid}`}
													>
														<DotsThreeIcon size={16} />
													</Button>
												</DropdownMenuTrigger>
												<DropdownMenuContent align="end">
													{spec !== undefined && (
														<DropdownMenuItem
															onSelect={() => setDialogTarget({ connector: spec, existing: conn })}
														>
															Reconnect
														</DropdownMenuItem>
													)}
													{kind === "provider" && !conn.isDefault && (
														<DropdownMenuItem onSelect={() => void handleMakeDefault(conn)}>
															<StarIcon size={14} className="mr-1.5" />
															Set as default
														</DropdownMenuItem>
													)}
													{conn.status === "active" && (
														<DropdownMenuItem onSelect={() => void handleDisconnect(conn)}>
															Disconnect
														</DropdownMenuItem>
													)}
													<DropdownMenuItem
														className="text-destructive focus:text-destructive"
														onSelect={() => void handleRemove(conn)}
													>
														Remove
													</DropdownMenuItem>
												</DropdownMenuContent>
											</DropdownMenu>
										)}
									</div>
								</Row>
							);
						})}
					</Group>
				)}
			</Section>

			<Section
				title="Catalog"
				count={filteredConnectors.length}
				description="Static connector definitions from catalog.codework.sh."
			>
				{catalog === undefined ? (
					<Placeholder rows={3} />
				) : catalog.connectors.length === 0 ? (
					<EmptyState icon={<PlugsConnectedIcon size={20} />} title={emptyTitle} description={emptyDescription} />
				) : (
					<div className="flex flex-col gap-3">
						<div className="flex flex-wrap items-center gap-2">
							<div className="relative min-w-[200px] flex-1">
								<MagnifyingGlassIcon
									size={14}
									className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
									aria-hidden
								/>
								<Input
									type="search"
									value={query}
									onChange={(e) => setQuery(e.target.value)}
									placeholder={`Search ${nounFor(kind)}…`}
									className="h-8 pl-8"
								/>
							</div>
							{visibleCategories.length > 1 && (
								<div className="flex flex-wrap items-center gap-1">
									<Button
										type="button"
										size="sm"
										variant={selectedCategory === null ? "secondary" : "ghost"}
										onClick={() => setSelectedCategory(null)}
									>
										All
									</Button>
									{visibleCategories.map((cat) => (
										<Button
											key={cat.id}
											type="button"
											size="sm"
											variant={selectedCategory === cat.id ? "secondary" : "ghost"}
											onClick={() => setSelectedCategory(cat.id)}
										>
											{cat.name}
										</Button>
									))}
								</div>
							)}
						</div>

						{filteredConnectors.length === 0 ? (
							<EmptyState title="No matching connectors" description={`No ${nounFor(kind)} match "${query}".`} />
						) : (
							<Group>
								{filteredConnectors.map((spec) => (
									<Row
										key={spec.id}
										title={
											<span className="inline-flex flex-wrap items-center gap-2">
												<span>{spec.name}</span>
												<code className="text-[11px] font-normal text-ink-muted">{spec.id}</code>
											</span>
										}
										description={
											<span className="flex flex-col gap-1.5">
												<span>{spec.description}</span>
												<span className="inline-flex flex-wrap items-center gap-1">
													{authPills(spec).map((pill) => (
														<span
															key={pill}
															className="rounded-md border border-edge/80 px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
														>
															{pill}
														</span>
													))}
												</span>
											</span>
										}
									>
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => setDialogTarget({ connector: spec })}
										>
											<PlusIcon size={14} aria-hidden />
											<span>Connect</span>
										</Button>
									</Row>
								))}
							</Group>
						)}
					</div>
				)}
			</Section>

			{dialogTarget !== null && (
				<ConnectDialog
					key={`${machineId ?? "default"}-${dialogTarget.connector.id}-${dialogTarget.existing?.id ?? "new"}`}
					open
					onOpenChange={(next) => {
						if (!next) setDialogTarget(null);
					}}
					connector={dialogTarget.connector}
					existing={dialogTarget.existing}
					machineId={machineId}
					machineName={machine?.name}
					onConnected={() => {
						refreshConnections();
						toast.success(`Connected ${dialogTarget.connector.name}`);
					}}
				/>
			)}
		</Page>
	);
}
