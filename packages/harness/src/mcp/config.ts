/**
 * MCP server configuration: `mcp.json` in the user config directory and in the project's
 * `.codework/`, in the `mcpServers` shape other MCP clients use, so an existing entry can be copied
 * over.
 *
 * Each entry is whole: a `connector`, a `url` or a `command`. The two files resolve like `.env`
 * files: a project entry replaces the user entry with the same name or the same connector, and
 * nothing is ever merged from both, since a merged entry is one no file shows.
 *
 * Unlike `settings.jsonc`, a broken file or entry does not fail the read: it is reported and
 * skipped, so one bad server never keeps the others from connecting.
 */

import type { ServerConfig } from "@codeworksh/plugin/plugin/mcp";
import type { McpServer, McpSettings } from "@codeworksh/plugin/settings";
import { Effect, Predicate, Result } from "effect";
import * as Global from "../global.ts";
import { fileSystem, hostPath } from "../host.ts";
import * as Jsonc from "../util/jsonc.ts";

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const EXPOSURES: ReadonlyArray<string> = ["codemode", "deferred", "direct", "hidden"];
/** Older exposure names, read as their current one. */
const EXPOSURE_ALIASES: Readonly<Record<string, string>> = { "codemode-deferred": "codemode" };
const alias = (value: unknown) => (Predicate.isString(value) ? (EXPOSURE_ALIASES[value] ?? value) : value);
const SCOPES: ReadonlyArray<string> = ["session", "space", "app"];
/** What says where a server runs; a connector entry takes none of it, the catalog does. */
const LOCATION_KEYS: ReadonlyArray<string> = ["type", "url", "headers", "oauth", "command", "args", "env", "cwd"];

/** Names that differ only in `-` and `_` would give their tools the same names. */
export const namespace = (server: string) => `mcp__${server.replace(/-/g, "_")}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	Predicate.isObject(value) && !Array.isArray(value);
const isStringRecord = (value: unknown): value is Record<string, string> =>
	isRecord(value) && Object.values(value).every(Predicate.isString);

const LOOPBACK_HOSTS: ReadonlyArray<string> = ["localhost", "127.0.0.1", "[::1]"];

/** `https`, or `http` on a loopback host. */
export const isSecure = (url: URL) =>
	url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname));

/** A redirect URI the loopback callback can serve. */
export const isLoopbackRedirect = (value: string) => {
	if (!URL.canParse(value)) return false;
	const url = new URL(value);
	return url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname) && url.search === "" && url.hash === "";
};

const validateOAuth = (value: unknown): string | undefined => {
	if (value === undefined) return undefined;
	if (!isRecord(value)) return "oauth must be an object";
	for (const key of ["clientId", "clientSecret", "scope"])
		if (value[key] !== undefined && !Predicate.isString(value[key])) return `oauth.${key} must be a string`;
	const port = value.callbackPort;
	if (port !== undefined && !(Predicate.isNumber(port) && Number.isInteger(port) && port >= 1 && port <= 65535))
		return "oauth.callbackPort must be a port number";
	if (value.callbackUrl !== undefined) {
		if (!Predicate.isString(value.callbackUrl) || !isLoopbackRedirect(value.callbackUrl))
			return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1 or [::1] without query or fragment";
		const urlPort = new URL(value.callbackUrl).port;
		if (urlPort && port !== undefined && Number(urlPort) !== port)
			return "oauth.callbackUrl and oauth.callbackPort name different ports";
	}
	if (value.clientName !== undefined && !(Predicate.isString(value.clientName) && value.clientName.trim()))
		return "oauth.clientName must be a non-empty string";
	const metadata = value.authServerMetadataUrl;
	if (
		metadata !== undefined &&
		!(Predicate.isString(metadata) && URL.canParse(metadata) && isSecure(new URL(metadata)))
	)
		return "oauth.authServerMetadataUrl must be an https URL, or http on localhost, 127.0.0.1 or [::1]";
	return undefined;
};

/** The connector an entry names, when it is a connector entry. */
export const connectorOf = (config: ServerConfig) => ("connector" in config ? config.connector : undefined);

/** One `mcpServers` entry, checked. Returns the config, or what is wrong with it. */
export const validate = (name: string, raw: unknown): ServerConfig | string => {
	if (!SERVER_NAME.test(name)) return `invalid server name "${name}" (use letters, digits, "_" and "-")`;
	if (!isRecord(raw)) return `server "${name}" must be an object`;
	const value: Record<string, unknown> = { ...raw };
	if (raw.exposure !== undefined) value.exposure = alias(raw.exposure);
	if (isRecord(raw.toolExposure))
		value.toolExposure = Object.fromEntries(
			Object.entries(raw.toolExposure).map(([tool, one]) => [tool, alias(one)]),
		);
	const { type, exposure, enabled, timeout, toolExposure, description, scope } = value;
	const exposures = EXPOSURES.map((one) => `"${one}"`).join(", ");
	if (exposure !== undefined && !EXPOSURES.includes(exposure as string))
		return `server "${name}": exposure must be one of ${exposures}`;
	if (toolExposure !== undefined) {
		if (!isRecord(toolExposure)) return `server "${name}": toolExposure must map tool names to exposures`;
		for (const [tool, one] of Object.entries(toolExposure)) {
			if (!EXPOSURES.includes(one as string))
				return `server "${name}": toolExposure "${tool}" must be one of ${exposures}`;
		}
	}
	if (enabled !== undefined && !Predicate.isBoolean(enabled)) return `server "${name}": enabled must be a boolean`;
	if (scope !== undefined && !SCOPES.includes(scope as string))
		return `server "${name}": scope must be one of ${SCOPES.map((one) => `"${one}"`).join(", ")}`;
	if (description !== undefined && !Predicate.isString(description))
		return `server "${name}": description must be a string`;
	if (timeout !== undefined && !(Predicate.isNumber(timeout) && timeout > 0))
		return `server "${name}": timeout must be a positive number of seconds`;
	if (type === "sse") return `server "${name}": legacy SSE transport is not supported; use the streamable HTTP URL`;
	if (value.auth !== undefined)
		return `server "${name}": "auth" is not supported; name a connector instead: { "connector": "<id>" }`;
	if (value.connection !== undefined && !Predicate.isString(value.connection))
		return `server "${name}": connection must be a connection uid`;

	if (value.connector !== undefined) {
		if (!Predicate.isString(value.connector) || value.connector.trim() === "")
			return `server "${name}": connector must be a connector id, for example "app.linear"`;
		const extra = LOCATION_KEYS.filter((key) => value[key] !== undefined);
		if (extra.length > 0)
			return `server "${name}": a connector entry takes no ${extra.map((key) => `"${key}"`).join(", ")}; the catalog says where it runs`;
		return value as unknown as ServerConfig;
	}

	if (Predicate.isString(value.url) && (type === undefined || type === "http" || type === "streamable-http")) {
		if (!URL.canParse(value.url) || !/^https?:$/.test(new URL(value.url).protocol))
			return `server "${name}": url must be an http or https URL`;
		if (value.headers !== undefined && !isStringRecord(value.headers))
			return `server "${name}": headers must map names to strings`;
		const oauth = validateOAuth(value.oauth);
		if (oauth !== undefined) return `server "${name}": ${oauth}`;
		return value as unknown as ServerConfig;
	}
	if (value.oauth !== undefined) return `server "${name}": "oauth" applies only to HTTP servers`;
	if (Predicate.isString(value.command) && (type === undefined || type === "stdio")) {
		if (value.args !== undefined && !(Array.isArray(value.args) && value.args.every(Predicate.isString)))
			return `server "${name}": args must be an array of strings`;
		if (value.env !== undefined && !isStringRecord(value.env))
			return `server "${name}": env must map names to strings`;
		if (value.cwd !== undefined && !Predicate.isString(value.cwd)) return `server "${name}": cwd must be a string`;
		return value as unknown as ServerConfig;
	}
	return `server "${name}" needs "connector", "command" (stdio) or "url" (streamable HTTP)`;
};

/** The server whose name differs from `name` only in `-` and `_`, if there is one. */
export const clash = (names: Iterable<string>, name: string) => {
	for (const other of names) if (other !== name && namespace(other) === namespace(name)) return other;
	return undefined;
};

interface State {
	readonly servers: Map<string, McpServer>;
	readonly errors: string[];
}

const read = Effect.fnUntraced(function* (path: string, scope: "user" | "project", state: State) {
	const source = yield* Effect.result(fileSystem.readFileString(path));
	if (Result.isFailure(source)) {
		const reason = source.failure.reason._tag;
		if (reason !== "NotFound") state.errors.push(`${path}: cannot be read: ${reason}`);
		return;
	}
	apply(path, source.success, scope, state);
});

const apply = (path: string, source: string, scope: "user" | "project", state: State) => {
	const document = Jsonc.parse(source);
	if ("error" in document) {
		state.errors.push(`${path}: ${document.error}`);
		return;
	}
	const parsed = document.value;
	if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
		state.errors.push(`${path}: expected an object with an "mcpServers" object`);
		return;
	}
	const { servers, errors: problems } = state;
	const entries = Object.entries(parsed.mcpServers ?? {});
	// One connector, one account: two entries naming it in one file are refused, not picked between.
	const named = new Map<string, Array<string>>();
	for (const [name, value] of entries)
		if (isRecord(value) && Predicate.isString(value.connector))
			named.set(value.connector, [...(named.get(value.connector) ?? []), name]);
	const twice = new Set<string>();
	for (const [connector, names] of named)
		if (names.length > 1) {
			problems.push(`${path}: connector "${connector}" is named twice (${names.join(", ")}); both are skipped`);
			for (const name of names) twice.add(name);
		}
	for (const [name, value] of entries) {
		if (twice.has(name)) continue;
		// Plugins may run a connector on a connection; a file never names one, the account is the vault's.
		if (isRecord(value) && value.connection !== undefined) {
			problems.push(
				`${path}: server "${name}": "connection" is not read from mcp.json; the account comes from your connections`,
			);
			continue;
		}
		const config = validate(name, value);
		if (Predicate.isString(config)) {
			problems.push(`${path}: ${config}`);
			continue;
		}
		if (scope === "project") {
			// `.env`-style: the project's entry replaces the user's of the same name or connector.
			const connector = connectorOf(config);
			for (const [other, server] of servers)
				if (
					server.from === "user" &&
					(other === name || (connector !== undefined && connectorOf(server.config) === connector))
				)
					servers.delete(other);
		}
		const other = clash(servers.keys(), name);
		if (other !== undefined) {
			problems.push(`${path}: server "${name}" conflicts with "${other}"`);
			continue;
		}
		servers.set(name, { name, config, file: path, from: scope });
	}
};

/**
 * Both layers. `userDir` is where the user `settings.jsonc` is read from; `root` is the session's
 * project root, absent for a session with none.
 */
export const load = Effect.fn("Mcp.loadConfig")(function* (input: {
	readonly userDir: string;
	readonly root?: string | undefined;
}) {
	const state: State = { servers: new Map(), errors: [] };
	yield* read(hostPath.join(input.userDir, "mcp.json"), "user", state);
	if (input.root !== undefined)
		yield* read(hostPath.join(input.root, Global.appConfigDir, "mcp.json"), "project", state);
	return { servers: [...state.servers.values()], errors: state.errors } satisfies McpSettings;
});

/**
 * What is wrong with `source` as the `mcp.json` at `path`, read the way {@link load} would read it:
 * a project file over the user one in `userDir`, so a name clash with a user server is caught.
 * Problems in the user file itself are not this file's.
 */
export const check = Effect.fn("Mcp.checkConfig")(function* (input: {
	readonly path: string;
	readonly source: string;
	readonly scope: "user" | "project";
	readonly userDir: string;
}) {
	const state: State = { servers: new Map(), errors: [] };
	if (input.scope === "project") {
		yield* read(hostPath.join(input.userDir, "mcp.json"), "user", state);
		state.errors.length = 0;
	}
	apply(input.path, input.source, input.scope, state);
	return state.errors as ReadonlyArray<string>;
});
