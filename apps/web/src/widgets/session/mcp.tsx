import type { McpEdit, McpView } from "@codeworksh/contract";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactNode, useContext, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { StatusDot } from "@/settings/controls";
import { ArrowCounterClockwiseIcon, CheckIcon, DotsThreeIcon, PlusIcon } from "@phosphor-icons/react";
import { Server } from "../../kernel/rpc";
import { codeworkKey } from "../../kernel/servers";
import { failed } from "../threads/common";
import { Section, SettingsMachine } from "./config";

type Layer = "project" | "session";
type LayerView = McpView["project"];
type McpRow = LayerView["rows"][number];
type Account = McpRow["accounts"][number];
type Addable = LayerView["addable"][number];

/** Views refresh after an edit, and after a save in the mcp.json editor below them. */
const keys = ["mcp", "settings", ...codeworkKey];

const on = (machineId: string | undefined) => (machineId === undefined ? {} : { machineId });

/** Project Settings by project, or This Session by session, on the machine they are on. */
const viewAtom = Atom.family((key: string) => {
	const [machineId, projectId, sessionId] = JSON.parse(key) as [string | null, string | null, string | null];
	return Server.query(
		"mcp.view",
		{
			...on(machineId ?? undefined),
			...(projectId === null ? {} : { projectId }),
			...(sessionId === null ? {} : { sessionId }),
		},
		{ reactivityKeys: keys },
	);
});
const editAtom = Server.mutation("mcp.edit");

interface Target {
	readonly projectId?: string;
	readonly sessionId?: string;
}

const useView = (target: Target) => {
	const machineId = useContext(SettingsMachine);
	const key = JSON.stringify([machineId ?? null, target.projectId ?? null, target.sessionId ?? null]);
	const result = useAtomValue(viewAtom(key));
	return AsyncResult.isSuccess(result) ? result.value : undefined;
};

/** One edit; a refusal says why in a toast, and the page keeps showing the layer as it was. */
const useEdit = (target: Target) => {
	const edit = useAtomSet(editAtom, { mode: "promise" });
	const machineId = useContext(SettingsMachine);
	return (change: McpEdit) => {
		void edit({ payload: { ...on(machineId), ...target, edit: change }, reactivityKeys: keys }).catch(failed);
	};
};

const nameOf = (account: Account) => account.account ?? account.uid;

/** Project Settings: the mcp.json servers as this project's sessions start from them, for you only. */
export function ProjectMcp({ projectId }: { readonly projectId: string }) {
	const view = useView({ projectId });
	const edit = useEdit({ projectId });
	if (view === undefined) return null;
	const rows = view.project.rows;
	const user = rows.filter((row) => row.from === "user");
	const project = rows.filter((row) => row.from === "project");
	const added = rows.filter((row) => row.own);
	return (
		<Section title="MCP Connectors" count={rows.length}>
			{/* Only that it is broken: the Advanced section below shows what is wrong. */}
			{view.errors.length > 0 && <Empty tone="error">mcp.json has errors</Empty>}
			{user.length > 0 && (
				<Group label="User">
					{user.map((row) => (
						<ServerRow key={row.slot} row={row} layer="project" edit={edit} />
					))}
				</Group>
			)}
			{project.length > 0 && (
				<Group label="Project">
					{project.map((row) => (
						<ServerRow key={row.slot} row={row} layer="project" edit={edit} />
					))}
				</Group>
			)}
			{user.length + project.length === 0 && <Empty>No servers in mcp.json</Empty>}
			<Added label="Added to This Project" rows={added} layer="project" view={view.project} edit={edit} />
		</Section>
	);
}

/** This Session: what Project Settings ends with, switched for this session only. */
export function SessionMcp({ sessionId }: { readonly sessionId: string }) {
	const view = useView({ sessionId });
	const edit = useEdit({ sessionId });
	const session = view?.session;
	if (session === undefined) return null;
	const inherited = session.rows.filter((row) => !row.own);
	const added = session.rows.filter((row) => row.own);
	return (
		<Section
			title="This Session"
			count={session.rows.filter((row) => row.on).length}
			description="Configured for this session."
		>
			{inherited.length > 0 && (
				<Group label="From Project">
					{inherited.map((row) => (
						<ServerRow key={row.slot} row={row} layer="session" edit={edit} />
					))}
				</Group>
			)}
			<Added label="Added to This Session" rows={added} layer="session" view={session} edit={edit} />
		</Section>
	);
}

/** What a layer adds, then the row to add more; without any, the add row stands alone. */
function Added(props: {
	readonly label: string;
	readonly rows: ReadonlyArray<McpRow>;
	readonly layer: Layer;
	readonly view: LayerView;
	readonly edit: (change: McpEdit) => void;
}) {
	const add = <AddConnector layer={props.layer} offers={props.view.addable} edit={props.edit} />;
	if (props.rows.length === 0) return add;
	return (
		<Group label={props.label}>
			{props.rows.map((row) => (
				<ServerRow key={row.slot} row={row} layer={props.layer} edit={props.edit} />
			))}
			{add}
		</Group>
	);
}

function Group(props: { readonly label: string; readonly children: ReactNode }) {
	const id = useId();
	return (
		<div role="group" aria-labelledby={id} className="flex flex-col divide-y divide-edge/60">
			<div id={id} className="flex h-7 items-center bg-ink/2 px-4 text-xs text-ink-muted">
				{props.label}
			</div>
			{props.children}
		</div>
	);
}

function Empty({ children, tone }: { readonly children: ReactNode; readonly tone?: "error" }) {
	return (
		<div className={cn("flex min-h-11 items-center px-4", tone === "error" ? "text-destructive" : "text-ink-muted")}>
			{children}
		</div>
	);
}

/** Fixed slots keep every switch in one column, whatever else a row has. */
function Slot({ children }: { readonly children?: ReactNode }) {
	return <span className="grid size-7 shrink-0 place-items-center">{children}</span>;
}

/** A row's second line: why it is locked, where it runs, or the account it uses. */
function describe(row: McpRow): ReactNode {
	if (row.locked === "file") return <StatusDot tone="muted">Configured via mcp.json</StatusDot>;
	if (row.locked === "project") return <StatusDot tone="muted">Off in Project Settings</StatusDot>;
	if (row.connector === undefined) return <span className="truncate font-mono text-[11px]">{row.detail}</span>;
	const account = row.accounts.find((one) => one.uid === row.connection);
	switch (row.state) {
		case "not_connected":
			return <StatusDot tone="warning">Not Connected</StatusDot>;
		case "no_default":
			return <StatusDot tone="warning">No Default</StatusDot>;
		case "turned_off":
			return <StatusDot tone="muted">Turned Off</StatusDot>;
		case "expired":
			return (
				<span className="inline-flex min-w-0 items-center gap-1.5">
					<StatusDot tone="warning">Expired</StatusDot>
					{account !== undefined && <span className="truncate">· {nameOf(account)}</span>}
				</span>
			);
		default:
			return (
				<span className="truncate">
					{account === undefined ? row.connection : nameOf(account)}
					{account?.isDefault === true && <span className="text-ink-muted/70"> · Default</span>}
				</span>
			);
	}
}

function ServerRow(props: { readonly row: McpRow; readonly layer: Layer; readonly edit: (change: McpEdit) => void }) {
	const { row, layer, edit } = props;
	const picker = row.locked === undefined && row.connector !== undefined && row.accounts.length > 1;
	const where = layer === "project" ? "Project" : "Session";
	return (
		<div className="flex min-h-12 items-center gap-3 px-4 py-2">
			<div className="flex min-w-0 flex-1 flex-col">
				{/* A server that is off reads quieter, so the list shows at a glance what runs. */}
				<span
					className={cn("min-w-0 truncate transition-colors duration-150 ease-out", !row.on && "text-ink-muted")}
				>
					{row.title}
				</span>
				<span className="flex min-w-0 truncate text-xs text-ink-muted">{describe(row)}</span>
			</div>
			<div className="flex shrink-0 items-center gap-1.5">
				<Slot>
					{row.changed && (
						<button
							type="button"
							aria-label={`Reset ${row.title} to ${layer === "project" ? "mcp.json and your Default account" : "Project Settings"}`}
							title={layer === "project" ? "Reset" : "Reset to Project"}
							onClick={() => edit({ _tag: "reset", slot: row.slot })}
							className="relative grid size-7 shrink-0 place-items-center rounded-md text-ink-muted outline-none transition-[background-color,color,scale] duration-150 ease-out before:absolute before:-inset-1 hover:bg-ink/6 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]"
						>
							<ArrowCounterClockwiseIcon className="size-3.5" aria-hidden />
						</button>
					)}
				</Slot>
				<Slot>
					{(picker || row.own) && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									aria-label={`Actions for ${row.title}`}
									className="relative text-ink-muted before:absolute before:-inset-1 before:content-['']"
								>
									<DotsThreeIcon weight="bold" aria-hidden />
								</Button>
							</DropdownMenuTrigger>
							{/* Opens to the left, away from the switch; accounts sit inline, since a submenu would open toward it. */}
							<DropdownMenuContent side="left" align="start" sideOffset={6} className="w-56">
								{picker && (
									<>
										<DropdownMenuLabel>Use Account</DropdownMenuLabel>
										{row.accounts.map((account) => {
											const picked = account.uid === row.connection;
											return (
												<DropdownMenuItem
													key={account.uid}
													role="menuitemradio"
													aria-checked={picked}
													className="gap-2"
													onSelect={() =>
														edit({
															_tag: "account",
															connector: row.connector ?? "",
															connection: account.uid,
														})
													}
												>
													<span className="min-w-0 flex-1 truncate" title={nameOf(account)}>
														{nameOf(account)}
													</span>
													<AccountMeta account={account} />
													<CheckIcon
														className={cn("size-3.5 shrink-0 text-ink", !picked && "invisible")}
														aria-hidden
													/>
												</DropdownMenuItem>
											);
										})}
									</>
								)}
								{picker && row.own && <DropdownMenuSeparator />}
								{row.own && (
									<DropdownMenuItem onSelect={() => edit({ _tag: "remove", connector: row.connector ?? "" })}>
										Remove from {where}
									</DropdownMenuItem>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</Slot>
				{row.own ? (
					// Keeps the menu in the same column as the switched rows' menus.
					<span className="ml-3 w-8 shrink-0" aria-hidden />
				) : (
					// A clear gap from the ⋯ button, so a near-miss on the menu never flips the switch.
					<Switch
						className="ml-3"
						aria-label={`Use ${row.title} in this ${layer}`}
						checked={row.on}
						disabled={row.locked !== undefined}
						onCheckedChange={(checked) => edit({ _tag: "switch", slot: row.slot, on: checked })}
					/>
				)}
			</div>
		</div>
	);
}

/** An account's muted trailing text in menus: Default, or Expired. */
function AccountMeta({ account }: { readonly account: Account }) {
	if (account.expired) return <span className="shrink-0 text-2xs text-warning">Expired</span>;
	if (account.isDefault) return <span className="shrink-0 text-2xs text-ink-muted">Default</span>;
	return null;
}

const secondary = "min-w-0 shrink truncate text-ink-muted";

/** Connectors with a connection, searchable; one with several accounts opens them in a submenu. */
function AddConnector(props: {
	readonly layer: Layer;
	readonly offers: ReadonlyArray<Addable>;
	readonly edit: (change: McpEdit) => void;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const search = useRef<HTMLInputElement>(null);
	const needle = query.trim().toLowerCase();
	const listed = props.offers.filter(
		(offer) =>
			needle === "" ||
			offer.title.toLowerCase().includes(needle) ||
			offer.accounts.some((account) => nameOf(account).toLowerCase().includes(needle)),
	);
	const add = (connector: string, connection: string) => props.edit({ _tag: "add", connector, connection });
	return (
		<div className="flex min-h-11 items-center justify-between gap-4 py-1.5 pr-2 pl-4">
			<span className="min-w-0 truncate text-ink-muted">
				{props.layer === "project" ? "Add a Connector to This Project" : "Add a Connector to This Session"}
			</span>
			<DropdownMenu
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (next) requestAnimationFrame(() => search.current?.focus());
					else setQuery("");
				}}
			>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] outline-none transition-[background-color,scale] duration-150 ease-out hover:bg-ink/6 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] data-[state=open]:bg-ink/6"
					>
						<PlusIcon className="size-3.5" aria-hidden />
						Add Connector
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-80 p-0">
					{props.offers.length === 0 ? (
						<p className="px-3 py-2 text-[13px] text-ink-muted">No Connections</p>
					) : (
						<>
							<input
								ref={search}
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								// Letters belong to the search, not the menu's typeahead; arrows still move into the list.
								onKeyDown={(event) => {
									if (!["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(event.key)) event.stopPropagation();
								}}
								placeholder="Search connectors"
								aria-label="Search connectors"
								className="h-9 w-full border-b border-edge/60 bg-transparent px-3 text-[13px] outline-none placeholder:text-ink-muted"
							/>
							<div className="max-h-80 overflow-y-auto p-1">
								{listed.length === 0 && (
									<p className="px-2.5 py-1.5 text-[13px] text-ink-muted">No Connectors Found</p>
								)}
								{listed.map((offer) => {
									const [only] = offer.accounts;
									if (offer.taken !== undefined)
										return (
											<DropdownMenuItem key={offer.connector} disabled className="gap-2">
												<span className="min-w-0 truncate">{offer.title}</span>
												<span className="shrink-0 text-ink-muted">
													{offer.taken === "file" ? "Configured via mcp.json" : "Added"}
												</span>
											</DropdownMenuItem>
										);
									if (offer.accounts.length === 1 && only !== undefined)
										return (
											<DropdownMenuItem
												key={offer.connector}
												className="gap-2"
												onSelect={() => add(offer.connector, only.uid)}
											>
												<span className="min-w-0 truncate">{offer.title}</span>
												<span className={cn(secondary, only.expired && "text-warning")}>
													{only.expired ? `Expired · ${nameOf(only)}` : nameOf(only)}
												</span>
											</DropdownMenuItem>
										);
									return (
										<DropdownMenuSub key={offer.connector}>
											<DropdownMenuSubTrigger className="gap-2">
												<span className="min-w-0 truncate">{offer.title}</span>
												<span className={cn(secondary, "mr-auto")}>
													{offer.accounts.length} connections
												</span>
											</DropdownMenuSubTrigger>
											<DropdownMenuSubContent className="max-w-80 min-w-48">
												<DropdownMenuLabel>{offer.title}</DropdownMenuLabel>
												<DropdownMenuSeparator />
												{offer.accounts.map((account) => (
													<DropdownMenuItem
														key={account.uid}
														className="gap-2"
														onSelect={() => add(offer.connector, account.uid)}
													>
														<span className="min-w-0 flex-1 truncate" title={nameOf(account)}>
															{nameOf(account)}
														</span>
														<AccountMeta account={account} />
													</DropdownMenuItem>
												))}
											</DropdownMenuSubContent>
										</DropdownMenuSub>
									);
								})}
							</div>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
