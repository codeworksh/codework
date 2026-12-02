/**
 * The soft layers over `mcp.json`: Project Settings, then This Session. One pure resolution, used by
 * the runtime to pick a turn's servers and by the host to show both layers, so the two never disagree.
 *
 * At each layer: it may switch off what the layer below has on, never switch on what the layer below
 * has off, and add or remove what no layer below names. Accounts are never in a file, so any layer may
 * pick one; a pick of the account the layer would get anyway is no pick (see {@link pickAccount}).
 */

import type { McpConnection } from "@codeworksh/plugin/connector";
import type { ConnectorServer } from "@codeworksh/plugin/plugin/mcp";
import type { McpServer } from "@codeworksh/plugin/settings";
import {
	emptyLayer,
	type McpAccount,
	type McpAddable,
	type McpConnectionState,
	type McpEdit,
	type McpLayer,
	type McpRow,
} from "@codeworksh/schema/mcp";
import { connectorOf, namespace } from "./config.ts";

export type Layer = "project" | "session";

export interface Input {
	/** The `mcp.json` servers as the files resolve them. */
	readonly servers: ReadonlyArray<McpServer>;
	readonly project: McpLayer;
	readonly session?: McpLayer | undefined;
	/** Every stored MCP connection, enabled or not. */
	readonly connections: ReadonlyArray<McpConnection>;
}

const slotOf = (server: McpServer) => connectorOf(server.config) ?? server.name;
const shortName = (connector: string) => (connector.split(".").pop() ?? connector).replace(/[^A-Za-z0-9_-]/g, "_");

const connectionsOf = (input: Input, connector: string) =>
	input.connections.filter((one) => one.connectorId === connector).toSorted((a, b) => a.createdAt - b.createdAt);

/** A turned-off connection does not exist: only enabled ones are offered. */
const accountsOf = (input: Input, connector: string): ReadonlyArray<McpAccount> =>
	connectionsOf(input, connector)
		.filter((one) => one.enabled)
		.map((one) => ({
			uid: one.uid,
			...(one.account === undefined ? {} : { account: one.account }),
			isDefault: one.isDefault,
			expired: one.status !== "active",
		}));

const defaultOf = (input: Input, connector: string) =>
	connectionsOf(input, connector).find((one) => one.isDefault)?.uid;

/** The account a layer gets when it picks none: Project Settings the Default, This Session Project Settings'. */
const inheritedAccount = (input: Input, layer: Layer, connector: string) =>
	(layer === "session" ? input.project.account[connector] : undefined) ?? defaultOf(input, connector);

export const accountAt = (input: Input, layer: Layer, connector: string) =>
	(layer === "session" ? input.session?.account[connector] : undefined) ??
	(layer === "project" ? input.project.account[connector] : undefined) ??
	inheritedAccount(input, layer, connector);

/** A layer's account choice: picking what it would get anyway clears the pick, so it keeps following. */
export const pickAccount = (
	input: Input,
	layer: Layer,
	current: McpLayer,
	connector: string,
	uid: string,
): McpLayer => {
	const { [connector]: _old, ...rest } = current.account;
	return uid === inheritedAccount(input, layer, connector)
		? { ...current, account: rest }
		: { ...current, account: { ...rest, [connector]: uid } };
};

export const stateOf = (input: Input, connector: string, uid: string | undefined): McpConnectionState => {
	const all = connectionsOf(input, connector);
	if (uid === undefined) return all.length === 0 ? "not_connected" : "no_default";
	const found = all.find((one) => one.uid === uid);
	if (found === undefined) return "not_connected";
	if (!found.enabled) return "turned_off";
	return found.status === "active" ? "connected" : "expired";
};

const titleOf = (input: Input, server: { readonly name: string; readonly connector?: string | undefined }) =>
	server.connector === undefined
		? server.name
		: (input.connections.find((one) => one.connectorId === server.connector)?.name ?? shortName(server.connector));

const detailOf = (server: McpServer) => {
	const { config } = server;
	if ("url" in config) return config.url;
	if ("command" in config) return [config.command, ...(config.args ?? [])].join(" ");
	return undefined;
};

const has = (list: ReadonlyArray<string>, value: string) => list.includes(value);

interface Base {
	readonly slot: string;
	readonly name: string;
	readonly connector?: string | undefined;
	readonly server?: McpServer;
	readonly from: McpRow["from"];
}

const row = (
	input: Input,
	layer: Layer,
	base: Base,
	fields: Pick<McpRow, "on" | "changed" | "own"> & { readonly locked?: McpRow["locked"] },
): McpRow => {
	const connection = base.connector === undefined ? undefined : accountAt(input, layer, base.connector);
	const detail = base.server === undefined ? undefined : detailOf(base.server);
	return {
		slot: base.slot,
		name: base.name,
		title: titleOf(input, base),
		from: base.from,
		...(base.connector === undefined ? {} : { connector: base.connector }),
		...(detail === undefined ? {} : { detail }),
		on: fields.on,
		...(fields.locked === undefined ? {} : { locked: fields.locked }),
		changed: fields.changed,
		own: fields.own,
		...(connection === undefined ? {} : { connection }),
		...(base.connector === undefined ? {} : { state: stateOf(input, base.connector, connection) }),
		accounts: base.connector === undefined ? [] : accountsOf(input, base.connector),
	};
};

const fileBases = (input: Input): ReadonlyArray<Base & { readonly server: McpServer }> =>
	input.servers.map((server) => ({
		slot: slotOf(server),
		name: server.name,
		connector: connectorOf(server.config),
		server,
		from: server.from === "project" ? "project" : "user",
	}));

/** Connectors a layer adds: the ones no layer below names, each once. */
const addedAt = (taken: ReadonlySet<string>, added: ReadonlyArray<string>) =>
	[...new Set(added)].filter((one) => !taken.has(one));

const byTitle = (a: McpRow, b: McpRow) => a.title.localeCompare(b.title);

/** Project Settings: the files, switched and given accounts there, then what it adds. */
export const projectRows = (input: Input): ReadonlyArray<McpRow> => {
	const files = fileBases(input);
	const taken = new Set(files.map((one) => one.slot));
	const fromFiles = files.map((base) => {
		const locked = base.server.config.enabled === false ? ("file" as const) : undefined;
		return row(input, "project", base, {
			on: locked === undefined && !has(input.project.off, base.slot),
			...(locked === undefined ? {} : { locked }),
			changed:
				has(input.project.off, base.slot) ||
				(base.connector !== undefined && input.project.account[base.connector] !== undefined),
			own: false,
		});
	});
	const added = addedAt(taken, input.project.added).map((connector) =>
		row(
			input,
			"project",
			{ slot: connector, name: shortName(connector), connector, from: "added" },
			{ on: true, changed: false, own: true },
		),
	);
	return [...fromFiles.toSorted(byTitle), ...added.toSorted(byTitle)];
};

/** This Session: everything Project Settings ends with, under the same rules, then what it adds. */
export const sessionRows = (input: Input): ReadonlyArray<McpRow> => {
	const session = input.session ?? emptyLayer;
	const files = fileBases(input);
	const fileSlots = new Set(files.map((one) => one.slot));
	const projectAdded = addedAt(fileSlots, input.project.added);
	const changed = (slot: string, connector: string | undefined) =>
		has(session.off, slot) || (connector !== undefined && session.account[connector] !== undefined);
	const fromFiles = files.map((base) => {
		const locked =
			base.server.config.enabled === false
				? ("file" as const)
				: has(input.project.off, base.slot)
					? ("project" as const)
					: undefined;
		return row(input, "session", base, {
			on: locked === undefined && !has(session.off, base.slot),
			...(locked === undefined ? {} : { locked }),
			changed: locked === undefined && changed(base.slot, base.connector),
			own: false,
		});
	});
	const fromProject = projectAdded.map((connector) =>
		row(
			input,
			"session",
			{ slot: connector, name: shortName(connector), connector, from: "added" },
			{ on: !has(session.off, connector), changed: changed(connector, connector), own: false },
		),
	);
	const taken = new Set([...fileSlots, ...projectAdded]);
	const added = addedAt(taken, session.added).map((connector) =>
		row(
			input,
			"session",
			{ slot: connector, name: shortName(connector), connector, from: "added" },
			{ on: true, changed: false, own: true },
		),
	);
	return [...[...fromFiles, ...fromProject].toSorted(byTitle), ...added.toSorted(byTitle)];
};

/** What Add Connector offers at a layer: every connector with an enabled connection. */
export const addable = (input: Input, layer: Layer): ReadonlyArray<McpAddable> => {
	const files = new Set(fileBases(input).flatMap((one) => (one.connector === undefined ? [] : [one.connector])));
	const added = new Set([...input.project.added, ...(layer === "session" ? (input.session?.added ?? []) : [])]);
	const connectors = [...new Set(input.connections.filter((one) => one.enabled).map((one) => one.connectorId))];
	return connectors
		.map((connector) => ({
			connector,
			title: titleOf(input, { name: connector, connector }),
			accounts: accountsOf(input, connector),
			...(files.has(connector)
				? { taken: "file" as const }
				: added.has(connector)
					? { taken: "added" as const }
					: {}),
		}))
		.toSorted((a, b) => a.title.localeCompare(b.title));
};

export interface Resolved {
	/** The servers a turn hands the plugins, connector entries with the connection they run on. */
	readonly servers: ReadonlyArray<McpServer>;
	/** Connector → connection each connector server runs on this turn: the run's pins, plus new ones. */
	readonly accounts: Readonly<Record<string, string>>;
}

/**
 * A turn's servers, This Session's view. `pins` are the accounts the run already uses: kept until the
 * run settles, so a Make Default or a pick lands at the next run, never inside one.
 */
export const resolve = (input: Input, pins: Readonly<Record<string, string>> = {}): Resolved => {
	// The files' order, then what the layers add: plugins see servers as the files list them.
	const bySlot = new Map(sessionRows(input).map((one) => [one.slot, one]));
	const rows = [
		...input.servers.flatMap((server) => {
			const one = bySlot.get(slotOf(server));
			return one === undefined ? [] : [one];
		}),
		...[...bySlot.values()].filter((one) => one.from === "added"),
	];
	const accounts: Record<string, string> = {};
	const names = new Set(input.servers.map((one) => one.name));
	const servers = rows.flatMap((one): ReadonlyArray<McpServer> => {
		const server = input.servers.find((candidate) => slotOf(candidate) === one.slot);
		if (one.connector === undefined) {
			if (server === undefined) return [];
			return [one.on ? server : { ...server, config: { ...server.config, enabled: false } }];
		}
		const uid = pins[one.connector] ?? one.connection;
		const state = stateOf(input, one.connector, uid);
		const runs = one.on && uid !== undefined && (state === "connected" || state === "expired");
		if (runs) accounts[one.connector] = uid;
		const found = input.connections.find((candidate) => candidate.uid === uid);
		let name = one.name;
		if (server === undefined) {
			// Added in a soft layer: named after the connector, kept apart from a file's server names.
			for (let n = 2; [...names].some((other) => other !== name && namespace(other) === namespace(name)); n++)
				name = `${one.name}-${n}`;
			names.add(name);
		}
		const base: Partial<ConnectorServer> = server !== undefined && "connector" in server.config ? server.config : {};
		return [
			{
				name,
				file: server?.file ?? "connections",
				from: server?.from ?? "project",
				config: {
					...base,
					connector: one.connector,
					...(runs ? { connection: uid } : {}),
					...(base.exposure === undefined && found !== undefined
						? { exposure: found.exposure === "deferred" ? ("deferred" as const) : ("direct" as const) }
						: {}),
					...(base.description === undefined && found !== undefined ? { description: found.name } : {}),
					...(runs ? {} : { enabled: false }),
				},
			},
		];
	});
	return { servers, accounts };
};

const lockMessage = (one: McpRow) =>
	one.locked === "file" ? `${one.title} is configured via mcp.json` : `${one.title} is off in Project Settings`;

/** A layer after one edit, or why the edit does not apply there. */
export const edit = (input: Input, layer: Layer, change: McpEdit): McpLayer | string => {
	const current = (layer === "project" ? input.project : input.session) ?? emptyLayer;
	const rows = layer === "project" ? projectRows(input) : sessionRows(input);
	const without = (list: ReadonlyArray<string>, value: string) => list.filter((one) => one !== value);
	switch (change._tag) {
		case "switch": {
			const one = rows.find((candidate) => candidate.slot === change.slot);
			if (one === undefined) return `No MCP server ${change.slot}`;
			if (one.own) return `${one.title} was added here; remove it instead`;
			if (one.locked !== undefined) return lockMessage(one);
			return change.on
				? { ...current, off: without(current.off, change.slot) }
				: { ...current, off: [...without(current.off, change.slot), change.slot] };
		}
		case "add": {
			const offer = addable(input, layer).find((candidate) => candidate.connector === change.connector);
			if (offer === undefined) return `No connection for connector ${change.connector}`;
			if (offer.taken === "file") return `${offer.title} is configured via mcp.json`;
			if (offer.taken === "added") return `${offer.title} is already added`;
			if (change.connection !== undefined && !offer.accounts.some((one) => one.uid === change.connection))
				return `No connection ${change.connection} for ${offer.title}`;
			const added = { ...current, added: [...current.added, change.connector] };
			return change.connection === undefined
				? added
				: pickAccount(input, layer, added, change.connector, change.connection);
		}
		case "remove": {
			if (!current.added.includes(change.connector))
				return `${rows.find((one) => one.connector === change.connector)?.title ?? change.connector} was not added here`;
			const { [change.connector]: _account, ...account } = current.account;
			return {
				off: without(current.off, change.connector),
				added: without(current.added, change.connector),
				account,
			};
		}
		case "account": {
			const one = rows.find((candidate) => candidate.connector === change.connector);
			if (one === undefined) return `No MCP server for connector ${change.connector}`;
			if (!one.accounts.some((candidate) => candidate.uid === change.connection))
				return `No connection ${change.connection} for ${one.title}`;
			return pickAccount(input, layer, current, change.connector, change.connection);
		}
		case "reset": {
			const { [change.slot]: _account, ...account } = current.account;
			return { ...current, off: without(current.off, change.slot), account };
		}
	}
};
