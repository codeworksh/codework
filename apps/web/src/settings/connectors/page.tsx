import { SearchField } from "@/components/search";
import type { ConnectionSummary, ConnectorKind, ConnectorSpec } from "@codeworksh/contract";
import { isPersonalWorkspace } from "@codeworksh/schema/records";
import { useAtom, useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Ellipsis, Pencil, Plug, PlugZap, Plus, RefreshCw, RotateCw, Star, Trash2 } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { toast } from "sonner";

import { MachinePicker, useSelectedMachine } from "@/components/machine";
import { MENU_ROW } from "@/components/menu";
import { Monogram } from "@/components/monogram";
import { ProviderIcon } from "@/components/provider";
import { codeworkKey } from "@/kernel/servers";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Button,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	Switch,
} from "@codeworksh/ui";
import { Group, Page, Placeholder, Section } from "../blocks";
import { EmptyState, StatusDot, type StatusTone } from "../controls";
import { Failure, useWorkspace } from "../machines/shared";
import {
	catalogAtom,
	connectionsAtom,
	connectorsMachineAtom,
	disconnectConnectionAtom,
	errorMessage,
	removeConnectionAtom,
	slugOf,
	updateConnectionAtom,
} from "./atoms";
import {
	AddCustomModelPanel,
	CustomAddToggle,
	customModelsSummary,
	CustomProviderPanel,
	monogramLabel,
} from "./custom";
import { ConnectorsDirectory, type DirectoryDrill, noMatchTitle } from "./directory";
import { authSummary, CollapsiblePanel, ConnectToggle, InlineConnectPanel } from "./inline";

const MENU_DENSE = `${MENU_ROW} min-h-7 py-0.5`;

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

const authLabel = (conn: ConnectionSummary, isPersonal: boolean): string => {
	if (conn.authType === "env") return conn.sourceLabel;
	if (conn.authType === "apikey") return conn.sourceLabel === "No API Key" ? "No API Key" : "API Key";
	if (isPersonal) return "OAuth";
	return conn.ownership === "shared" ? "OAuth · Shared" : "OAuth · Personal";
};

const statusLabel = (conn: ConnectionSummary, isPersonal: boolean): string => {
	switch (conn.status) {
		case "active":
			return conn.authType === "env"
				? `Host Env · ${authLabel(conn, isPersonal)}`
				: `Connected · ${authLabel(conn, isPersonal)}`;
		case "not_connected":
			return conn.authType === "apikey" ? "Needs API Key" : "Needs Sign-In";
		case "expired":
			return conn.cliLogin ? "Expired · Sign in with codework auth" : "Expired · Reconnect";
		case "revoked":
			return "Revoked · Reconnect";
		case "error":
			return conn.lastError ?? "Error";
	}
};

const emptyConnectedTitle = (kind: ConnectorKind) => {
	switch (kind) {
		case "provider":
			return "No Providers Connected";
		case "mcp":
			return "No MCP Connectors Connected";
		case "integration":
			return "No Integrations Connected";
	}
};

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

const oneOf = (kind: ConnectorKind) => {
	switch (kind) {
		case "provider":
			return "provider";
		case "mcp":
			return "MCP connector";
		case "integration":
			return "integration";
	}
};

/** Provider logo for model providers, or a quiet monogram tile for MCP / integration connectors. */
function ConnectorMark({
	spec,
	fallbackId,
	fallbackName,
}: {
	readonly spec: ConnectorSpec | undefined;
	readonly fallbackId: string;
	readonly fallbackName: string;
}) {
	const providerId = spec?.capabilities.provider?.providerId;
	const label = spec?.name ?? fallbackName;
	return (
		<div
			aria-hidden
			className="pointer-events-none flex size-8 shrink-0 items-center justify-center rounded-lg bg-selection-subtle text-ink select-none"
		>
			{providerId !== undefined ? (
				<ProviderIcon id={providerId} name={monogramLabel(label)} icon={spec?.icon} className="size-4.5" large />
			) : (
				<Monogram id={spec?.id ?? fallbackId} name={monogramLabel(label)} large />
			)}
		</div>
	);
}

/** Matches `Row`'s rhythm while keeping an optional leading mark optically centered with both text lines. */
function ConnectorRow({
	inset,
	mark,
	title,
	description,
	children,
}: {
	readonly inset?: boolean;
	readonly mark?: ReactNode;
	readonly title: ReactNode;
	readonly description?: ReactNode;
	readonly children?: ReactNode;
}) {
	return (
		<div
			className={
				inset
					? "flex min-h-15 items-center gap-3 py-2.5 pr-4 pl-13"
					: "flex min-h-16 flex-col items-start gap-3 px-4 py-3 @min-[560px]:flex-row @min-[560px]:items-center @min-[560px]:gap-4"
			}
		>
			<div className="flex w-full min-w-0 flex-1 items-center gap-3 @min-[560px]:w-auto">
				{mark}
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="font-medium">{title}</span>
					{description !== undefined && (
						<span className="text-xs leading-relaxed text-ink-muted">{description}</span>
					)}
				</div>
			</div>
			{children}
		</div>
	);
}

type ExpandedTarget =
	| { readonly kind: "catalog"; readonly connectorId: string }
	| {
			readonly kind: "connection";
			readonly connectionId: string;
			readonly mode?: "edit" | "add-model";
			readonly seed?: { readonly model: string; readonly advanced: string };
	  }
	| { readonly kind: "custom-add" }
	| null;

export function ConnectorsPage({
	kind,
	title,
	description,
	emptyTitle,
	emptyDescription,
	advanced,
}: {
	readonly kind: ConnectorKind;
	readonly title: string;
	readonly description: string;
	readonly emptyTitle: string;
	readonly emptyDescription: string;
	/** The last section, for the selected machine: files edited as text. */
	readonly advanced?: (machineId: string | undefined) => ReactNode;
}) {
	const { workspace } = useWorkspace();
	const isPersonal = workspace === undefined || isPersonalWorkspace(workspace);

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
	const [expanded, setExpanded] = useState<ExpandedTarget>(null);
	const [drill, setDrill] = useState<DirectoryDrill | null>(null);
	const [removing, setRemoving] = useState<ConnectionSummary | null>(null);
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState<string | null>(null);
	// Kept while the dialog closes, so its text doesn't blank out mid-exit.
	const [removeShown, setRemoveShown] = useState(removing);
	if (removing !== null && removing !== removeShown) {
		setRemoveShown(removing);
		setRemoveError(null);
	}

	const catalog = AsyncResult.isSuccess(catalogResult) ? catalogResult.value : undefined;
	const listed = AsyncResult.isSuccess(connectionsResult) ? connectionsResult.value : undefined;
	const groups = useMemo(() => {
		if (kind !== "provider" || !listed) return undefined;
		const grouped = new Map<string, ConnectionSummary[]>();
		for (const conn of listed) {
			const rows = grouped.get(conn.connectorId);
			if (rows) rows.push(conn);
			else grouped.set(conn.connectorId, [conn]);
		}
		// The host lists defaults first. Don't move accounts around when the selection changes.
		for (const rows of grouped.values())
			rows.sort((a, b) => Number(a.readOnly) - Number(b.readOnly) || a.createdAt - b.createdAt);
		return grouped;
	}, [kind, listed]);
	const connections = useMemo(() => (groups ? Array.from(groups.values()).flat() : listed), [groups, listed]);
	const catalogById = useMemo(() => new Map((catalog?.connectors ?? []).map((spec) => [spec.id, spec])), [catalog]);

	const slugsByConnector = useMemo(() => {
		const map = new Map<string, Set<string>>();
		for (const conn of connections ?? []) {
			let set = map.get(conn.connectorId);
			if (set === undefined) {
				set = new Set();
				map.set(conn.connectorId, set);
			}
			set.add(slugOf(conn.uid));
		}
		return map;
	}, [connections]);

	const customByConnectorId = useMemo(
		() =>
			new Map(
				(connections ?? [])
					.filter((conn) => conn.source === "custom")
					.map((conn) => [conn.connectorId, conn] as const),
			),
		[connections],
	);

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
			await updateConnection({ payload: { ...machineField, ref: conn.id, enabled }, reactivityKeys: codeworkKey });
			refreshConnections();
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const handleMakeDefault = async (conn: ConnectionSummary) => {
		try {
			await updateConnection({
				payload: { ...machineField, ref: conn.id, isDefault: true },
				reactivityKeys: codeworkKey,
			});
			refreshConnections();
			toast.success(`${conn.accountLabel ?? conn.uid} set as default`);
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const handleDisconnect = async (conn: ConnectionSummary) => {
		try {
			await disconnectConnection({ payload: { ...machineField, ref: conn.id }, reactivityKeys: codeworkKey });
			refreshConnections();
			toast.success(`Disconnected ${conn.uid}`);
		} catch (cause) {
			toast.error(errorMessage(cause));
		}
	};

	const handleRemove = async (conn: ConnectionSummary) => {
		setRemoveBusy(true);
		setRemoveError(null);
		try {
			await removeConnection({ payload: { ...machineField, ref: conn.id }, reactivityKeys: codeworkKey });
			if (expanded?.kind === "connection" && expanded.connectionId === conn.id) {
				setExpanded(null);
			}
			setRemoving(null);
			refreshConnections();
			toast.success(`Removed ${conn.uid}`);
		} catch (cause) {
			setRemoveError(errorMessage(cause));
		} finally {
			setRemoveBusy(false);
		}
	};

	const loadError = AsyncResult.isFailure(connectionsResult)
		? errorMessage(connectionsResult.cause)
		: AsyncResult.isFailure(catalogResult)
			? errorMessage(catalogResult.cause)
			: null;

	const refreshing = catalogResult.waiting || connectionsResult.waiting;
	const removeName =
		removeShown === null
			? ""
			: (removeShown.accountLabel ??
				removeShown.label ??
				catalogById.get(removeShown.connectorId)?.name ??
				removeShown.connectorId);
	const useDirectory = kind !== "provider";
	const emptyDirectory = useDirectory && catalog?.connectors.length === 0 && connections?.length === 0;

	if (useDirectory && drill !== null && catalog !== undefined) {
		return (
			<ConnectorsDirectory
				kind={kind}
				pageTitle={title}
				noun={nounFor(kind)}
				connectors={catalog.connectors}
				categories={catalog.categories}
				slugsByConnector={slugsByConnector}
				machineId={machineId}
				machineName={machine?.name}
				isPersonal={isPersonal}
				drill={drill}
				onDrillChange={setDrill}
				onConnected={(spec) => {
					refreshConnections();
					toast.success(`Connected ${spec.name}`);
				}}
			/>
		);
	}

	return (
		<Page
			title={title}
			description={description}
			actions={
				<div className="flex max-w-full items-center gap-2 [--machine-ready:var(--cw-success)] [&>button:first-child]:shrink">
					{machine !== undefined && (
						<MachinePicker
							machines={machines}
							value={machine}
							onChange={(next) => {
								setExpanded(null);
								setDrill(null);
								setSelectedMachine(next.isDefault ? undefined : next.id);
							}}
						/>
					)}
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="pr-2.5 pl-2 text-ink-muted hover:bg-selection hover:text-ink"
						disabled={refreshing}
						onClick={refreshAll}
					>
						<RotateCw
							size={14}
							className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined}
							aria-hidden
						/>
						<span>Refresh</span>
					</Button>
				</div>
			}
		>
			{loadError && <Failure>{loadError}</Failure>}

			<Section
				title={emptyDirectory ? "Catalog" : "Connected"}
				count={groups?.size ?? connections?.length}
				description={
					emptyDirectory
						? undefined
						: machine !== undefined
							? `Stored on ${machine.name}. Secrets never leave that machine`
							: "Stored on this machine. Secrets never leave your machine"
				}
			>
				{connections === undefined ? (
					<Placeholder rows={2} />
				) : (
					<div className="flex flex-col gap-3">
						{connections.length === 0 ? (
							<EmptyState
								icon={<PlugZap size={20} className="pointer-events-none" aria-hidden />}
								title={emptyDirectory ? emptyTitle : emptyConnectedTitle(kind)}
								description={
									emptyDirectory
										? emptyDescription
										: `Choose a ${oneOf(kind)} below to connect it to this machine`
								}
							/>
						) : (
							<Group>
								{(() => {
									const renderConnection = (
										conn: ConnectionSummary,
										inset: boolean,
										isLast: boolean,
										tree?: { readonly first: boolean; readonly last: boolean },
									) => {
										const isCustom = conn.source === "custom";
										const spec = isCustom ? conn.spec : catalogById.get(conn.connectorId);
										const isOpen = expanded?.kind === "connection" && expanded.connectionId === conn.id;
										const isAddModel = isOpen && expanded.mode === "add-model";
										const providerName = spec?.name ?? conn.connectorId;
										const displayName = (inset ? conn.accountLabel : undefined) ?? conn.label ?? providerName;
										const canChoose =
											!conn.isDefault &&
											(kind !== "provider" ||
												(inset &&
													conn.enabled &&
													conn.status === "active" &&
													(!conn.readOnly || conn.cliLogin)));
										const mark = (
											<ConnectorMark spec={spec} fallbackId={conn.connectorId} fallbackName={providerName} />
										);
										const siblings = slugsByConnector.get(conn.connectorId)?.size ?? 0;
										const modelSummary = isCustom ? customModelsSummary(conn) : undefined;
										const status = [
											statusLabel(conn, isPersonal),
											conn.plan,
											inset ? undefined : conn.accountLabel,
										]
											.filter((part) => part !== undefined && part.length > 0)
											.join(" · ");
										return (
											<div
												key={conn.id}
												data-connector
												className={
													[
														tree ? "relative" : undefined,
														kind === "provider"
															? "dark:[--cw-ink-muted:color-mix(in_oklch,var(--ui-muted-foreground)_80%,var(--cw-ink))]"
															: undefined,
													]
														.filter(Boolean)
														.join(" ") || undefined
												}
											>
												{tree && !tree.last && (
													<span
														aria-hidden
														className={`pointer-events-none absolute ${tree.first ? "-top-1.5" : "top-0"} bottom-0 left-8 w-px bg-edge`}
													/>
												)}
												{tree && !tree.first && (
													<span
														aria-hidden
														className="pointer-events-none absolute top-0 right-4 left-13 h-px bg-edge/70"
													/>
												)}
												<div className={tree ? "relative" : undefined}>
													{tree && (
														<span
															aria-hidden
															className="pointer-events-none absolute top-0 left-8 h-5 w-3 rounded-bl-md border-b border-l border-edge"
														/>
													)}
													<ConnectorRow
														inset={inset}
														mark={inset ? undefined : mark}
														title={
															<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
																<span className="truncate" title={displayName}>
																	{displayName}
																</span>
																{!conn.cliLogin && (
																	<code
																		className="max-w-full truncate bg-transparent p-0 font-mono text-2xs font-normal text-ink-muted"
																		title={conn.uid}
																	>
																		{conn.uid}
																	</code>
																)}
															</span>
														}
														description={
															<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
																<StatusDot tone={statusTone(conn.status)}>{status}</StatusDot>
																{modelSummary !== undefined && (
																	<code
																		className="max-w-full truncate rounded-sm bg-selection px-1.5 py-0.5 font-mono text-2xs text-ink-muted tabular-nums"
																		title={modelSummary.title}
																	>
																		{modelSummary.label}
																	</code>
																)}
																{conn.isDefault && siblings > 1 && (
																	<span className="shrink-0 rounded-full bg-selection-current px-1.5 py-px text-2xs text-ink-secondary">
																		Default
																	</span>
																)}
															</span>
														}
													>
														<div className="flex shrink-0 items-center gap-2">
															{(inset || conn.cliLogin) && (
																<span className="rounded-sm bg-ink/10 px-1.5 py-0.5 text-2xs font-medium leading-4 tracking-wide text-ink">
																	{conn.cliLogin ? "CLI" : conn.authType === "env" ? "Env" : "Desktop"}
																</span>
															)}
															{!conn.readOnly && kind === "mcp" && (
																<Switch
																	checked={conn.enabled}
																	aria-label={`Enable ${conn.uid}`}
																	onCheckedChange={(checked) =>
																		void handleToggleEnabled(conn, checked)
																	}
																/>
															)}
															{!conn.readOnly && isCustom && (conn.status !== "active" || isOpen) && (
																<CustomAddToggle
																	open={isOpen}
																	label="Edit"
																	name={displayName}
																	onClick={() =>
																		setExpanded(
																			isOpen
																				? null
																				: {
																						kind: "connection",
																						connectionId: conn.id,
																						mode: "edit",
																					},
																		)
																	}
																/>
															)}
															{!conn.readOnly &&
																!isCustom &&
																(conn.status !== "active" || isOpen) &&
																spec !== undefined && (
																	<ConnectToggle
																		open={isOpen}
																		name={displayName}
																		action="sign-in"
																		onClick={() =>
																			setExpanded(
																				isOpen
																					? null
																					: { kind: "connection", connectionId: conn.id },
																			)
																		}
																	/>
																)}
															{!conn.readOnly || (conn.cliLogin && canChoose) ? (
																<Menu>
																	<MenuTrigger asChild>
																		<Button
																			type="button"
																			variant="ghost"
																			size="icon-sm"
																			aria-label={`Actions for ${conn.uid}`}
																			className="relative text-ink-muted after:absolute after:-inset-1.5 hover:text-ink sm:after:-inset-2"
																		>
																			<Ellipsis strokeWidth={2.25} aria-hidden />
																		</Button>
																	</MenuTrigger>
																	<MenuContent align="end">
																		{isCustom ? (
																			<>
																				<MenuItem
																					className={MENU_DENSE}
																					onSelect={() =>
																						setExpanded({
																							kind: "connection",
																							connectionId: conn.id,
																							mode: "add-model",
																						})
																					}
																				>
																					<Plus aria-hidden />
																					<span>Add Model</span>
																				</MenuItem>
																				<MenuItem
																					className={MENU_DENSE}
																					onSelect={() =>
																						setExpanded({
																							kind: "connection",
																							connectionId: conn.id,
																							mode: "edit",
																						})
																					}
																				>
																					<Pencil aria-hidden />
																					<span>Edit</span>
																				</MenuItem>
																			</>
																		) : (
																			!conn.readOnly &&
																			spec !== undefined && (
																				<MenuItem
																					className={MENU_DENSE}
																					onSelect={() =>
																						setExpanded({
																							kind: "connection",
																							connectionId: conn.id,
																						})
																					}
																				>
																					<RefreshCw aria-hidden />
																					<span>Reconnect</span>
																				</MenuItem>
																			)
																		)}
																		{canChoose && (
																			<MenuItem
																				className={MENU_DENSE}
																				onSelect={() => void handleMakeDefault(conn)}
																			>
																				<Star aria-hidden />
																				<span>
																					{kind === "provider" ? "Make Default" : "Set as Default"}
																				</span>
																			</MenuItem>
																		)}
																		{!conn.readOnly && (
																			<>
																				{conn.status === "active" && (
																					<MenuItem
																						className={MENU_DENSE}
																						onSelect={() => void handleDisconnect(conn)}
																					>
																						<Plug aria-hidden />
																						<span>Disconnect</span>
																					</MenuItem>
																				)}
																				<MenuItem
																					className={MENU_DENSE}
																					variant="destructive"
																					onSelect={() => setRemoving(conn)}
																				>
																					<Trash2 aria-hidden />
																					<span>Remove</span>
																				</MenuItem>
																			</>
																		)}
																	</MenuContent>
																</Menu>
															) : (
																inset && <span className="w-8 sm:w-7" aria-hidden />
															)}
														</div>
													</ConnectorRow>
												</div>

												{isCustom ? (
													<CollapsiblePanel open={isOpen}>
														{isAddModel ? (
															<AddCustomModelPanel
																key={`${machineId ?? "default"}-${conn.id}-add-${conn.updatedAt}`}
																existing={conn}
																initialModel={expanded.seed?.model}
																initialAdvanced={expanded.seed?.advanced}
																machineId={machineId}
																roundedBottom={isLast}
																onSaved={(providerName, modelName) => {
																	refreshConnections();
																	toast.success(`Added ${modelName} to ${providerName}`);
																}}
																onClose={() => setExpanded(null)}
															/>
														) : (
															<CustomProviderPanel
																key={`${machineId ?? "default"}-${conn.id}-${conn.updatedAt}`}
																existing={conn}
																machineId={machineId}
																machineName={machine?.name}
																roundedBottom={isLast}
																onSaved={(name) => {
																	refreshConnections();
																	toast.success(`Updated ${name}`);
																}}
																onClose={() => setExpanded(null)}
															/>
														)}
													</CollapsiblePanel>
												) : (
													spec !== undefined && (
														<CollapsiblePanel open={isOpen}>
															<InlineConnectPanel
																key={`${machineId ?? "default"}-${conn.id}`}
																open={isOpen}
																connector={spec}
																existing={conn}
																machineId={machineId}
																machineName={machine?.name}
																isPersonal={isPersonal}
																onConnected={() => {
																	refreshConnections();
																	toast.success(`Updated ${spec.name}`);
																}}
																onClose={() => setExpanded(null)}
															/>
														</CollapsiblePanel>
													)
												)}
											</div>
										);
									};

									if (groups) {
										const entries = Array.from(groups.entries());
										return entries.map(([connectorId, rows], groupIndex) => {
											const isLastGroup = groupIndex === entries.length - 1;
											if (rows.length <= 1) {
												return renderConnection(rows[0]!, false, isLastGroup);
											}
											const first = rows[0]!;
											const spec = first.source === "custom" ? first.spec : catalogById.get(connectorId);
											const providerName = spec?.name ?? connectorId;
											return (
												<div key={connectorId} className="pb-1.5">
													<h3 className="flex items-center gap-3 px-4 pt-3 pb-1.5 font-medium">
														<ConnectorMark
															spec={spec}
															fallbackId={connectorId}
															fallbackName={providerName}
														/>
														{providerName}
													</h3>
													{rows.map((conn, rowIndex) =>
														renderConnection(conn, true, isLastGroup && rowIndex === rows.length - 1, {
															first: rowIndex === 0,
															last: rowIndex === rows.length - 1,
														}),
													)}
												</div>
											);
										});
									}

									return connections.map((conn, index) =>
										renderConnection(conn, false, index === connections.length - 1),
									);
								})()}
							</Group>
						)}
						{connections.some((conn) => conn.cliLogin) && (
							<p className="text-xs leading-relaxed text-pretty text-ink-secondary">
								Manage CLI accounts in your terminal with{" "}
								<code className="whitespace-nowrap font-mono text-ink">codework auth</code>.
							</p>
						)}

						{kind === "provider" && (
							<Group>
								<div data-connector>
									<ConnectorRow
										mark={
											<div
												aria-hidden
												className="pointer-events-none flex size-8 shrink-0 items-center justify-center rounded-lg bg-selection-subtle text-ink-muted"
											>
												<Plus size={15} aria-hidden />
											</div>
										}
										title="Add Custom Provider"
										description="Enter the endpoint URL, protocol, and model name"
									>
										<CustomAddToggle
											open={expanded?.kind === "custom-add"}
											onClick={() =>
												setExpanded(expanded?.kind === "custom-add" ? null : { kind: "custom-add" })
											}
										/>
									</ConnectorRow>

									<CollapsiblePanel open={expanded?.kind === "custom-add"}>
										<CustomProviderPanel
											key={`${machineId ?? "default"}-custom-new`}
											existingCustomByConnectorId={customByConnectorId}
											machineId={machineId}
											machineName={machine?.name}
											roundedBottom
											onAddModelToExisting={(target, seed) =>
												setExpanded({
													kind: "connection",
													connectionId: target.id,
													mode: "add-model",
													seed,
												})
											}
											onSaved={(name) => {
												refreshConnections();
												toast.success(`Connected ${name}`);
											}}
											onClose={() => setExpanded(null)}
										/>
									</CollapsiblePanel>
								</div>
							</Group>
						)}
					</div>
				)}
			</Section>

			{emptyDirectory ? null : useDirectory ? (
				catalog === undefined ? (
					<Placeholder rows={3} />
				) : catalog.connectors.length === 0 ? (
					<EmptyState
						icon={<PlugZap size={20} className="pointer-events-none" aria-hidden />}
						title={emptyTitle}
						description={emptyDescription}
					/>
				) : (
					<ConnectorsDirectory
						kind={kind}
						pageTitle={title}
						noun={nounFor(kind)}
						connectors={catalog.connectors}
						categories={catalog.categories}
						slugsByConnector={slugsByConnector}
						machineId={machineId}
						machineName={machine?.name}
						isPersonal={isPersonal}
						drill={drill}
						onDrillChange={setDrill}
						onConnected={(spec) => {
							refreshConnections();
							toast.success(`Connected ${spec.name}`);
						}}
					/>
				)
			) : (
				<Section title="Catalog" count={filteredConnectors.length}>
					{catalog === undefined ? (
						<Placeholder rows={3} />
					) : catalog.connectors.length === 0 ? (
						<EmptyState
							icon={<PlugZap size={20} className="pointer-events-none" aria-hidden />}
							title={emptyTitle}
							description={emptyDescription}
						/>
					) : (
						<div className="flex flex-col gap-3">
							<div className="flex flex-wrap items-center gap-2">
								<div className="min-w-[200px] flex-1">
									<SearchField
										value={query}
										onChange={setQuery}
										label={`Search ${nounFor(kind)}`}
										placeholder={`Search ${nounFor(kind)}…`}
									/>
								</div>
								{visibleCategories.length > 1 && (
									<div className="flex flex-wrap items-center gap-1">
										<Button
											type="button"
											size="sm"
											variant={selectedCategory === null ? "secondary" : "ghost"}
											aria-pressed={selectedCategory === null}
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
												aria-pressed={selectedCategory === cat.id}
												onClick={() => setSelectedCategory(cat.id)}
											>
												{cat.name}
											</Button>
										))}
									</div>
								)}
							</div>

							{filteredConnectors.length === 0 ? (
								<EmptyState
									title={noMatchTitle(nounFor(kind))}
									description={`No ${nounFor(kind)} match “${query}”`}
								/>
							) : (
								<Group>
									{filteredConnectors.map((spec) => {
										const isOpen = expanded?.kind === "catalog" && expanded.connectorId === spec.id;
										return (
											<div key={spec.id} data-connector>
												<ConnectorRow
													mark={
														<ConnectorMark spec={spec} fallbackId={spec.id} fallbackName={spec.name} />
													}
													title={
														<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
															<span className="truncate">{spec.name}</span>
															<code className="max-w-full truncate bg-transparent p-0 font-mono text-2xs font-normal text-ink-muted">
																{spec.id}
															</code>
														</span>
													}
													description={
														<span className="flex min-w-0 flex-col gap-1">
															<span className="text-pretty wrap-anywhere">{spec.description}</span>
															<span className="text-2xs text-ink-muted tabular-nums">
																{authSummary(spec, slugsByConnector.get(spec.id)?.size)}
															</span>
														</span>
													}
												>
													<ConnectToggle
														open={isOpen}
														name={spec.name}
														onClick={() =>
															setExpanded(isOpen ? null : { kind: "catalog", connectorId: spec.id })
														}
													/>
												</ConnectorRow>

												<CollapsiblePanel open={isOpen}>
													<InlineConnectPanel
														key={`${machineId ?? "default"}-${spec.id}-new`}
														open={isOpen}
														connector={spec}
														existingSlugs={slugsByConnector.get(spec.id)}
														machineId={machineId}
														machineName={machine?.name}
														isPersonal={isPersonal}
														onConnected={() => {
															refreshConnections();
															toast.success(`Connected ${spec.name}`);
														}}
														onClose={() => setExpanded(null)}
													/>
												</CollapsiblePanel>
											</div>
										);
									})}
								</Group>
							)}
						</div>
					)}
				</Section>
			)}
			{advanced?.(machineId)}

			<AlertDialog open={removing !== null} onOpenChange={(next) => !next && !removeBusy && setRemoving(null)}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle className="wrap-break-word">Remove {removeName}?</AlertDialogTitle>
						<AlertDialogDescription>
							<code className="font-mono text-xs break-all">{removeShown?.uid}</code> and its stored credentials
							are deleted from {machine?.name ?? "this machine"}.
							{removeShown?.isDefault &&
								groups?.get(removeShown.connectorId)?.some((row) => row.cliLogin) &&
								" The CLI login will remain available."}
						</AlertDialogDescription>
						{removeError !== null && <Failure>{removeError}</Failure>}
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={removeBusy}>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={removeBusy}
							onClick={(event) => {
								// Held open until the call returns, so a failure shows here.
								event.preventDefault();
								if (removing !== null) void handleRemove(removing);
							}}
						>
							{removeBusy ? "Removing…" : "Remove"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Page>
	);
}
