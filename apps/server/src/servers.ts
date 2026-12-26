import {
	Clock,
	Config,
	Context,
	Crypto,
	Effect,
	Equal,
	FileSystem,
	Layer,
	Option,
	Schema,
	Stream,
	SubscriptionRef,
} from "effect";
import { SqlClient } from "effect/sql";
/* @effect-diagnostics nodeBuiltinImport:off -- paths typed in Settings expand against the OS home directory. */
import os from "node:os";
import path from "node:path";
import {
	AccessMode,
	type CliEnvVar,
	type EndpointProof,
	LOCAL_SERVER,
	type Mismatch,
	PairingRefused,
	type RelayMachineEntry,
	RemoteServerStatus,
	type ServerAdd,
	ServersError,
	type ServerUpdate,
} from "@codeworksh/contract";
import { Jws } from "@codeworksh/schema/jws";
import type { Machine } from "@codeworksh/schema/machine";
import { Relay } from "@codeworksh/schema/relay";
import * as Iroh from "./iroh.ts";
import * as Kv from "./kv.ts";
import * as Pairing from "./pairing.ts";

/** The same home the CLI resolves: CODEWORK_HOME_DIR, else ~/.codework. Only the built-in server falls back to it. */
export const cliHome = Config.String("CODEWORK_HOME_DIR").pipe(
	Config.withDefault(path.join(os.homedir(), ".codework")),
);

// Stored with every value; only the app server reads the sensitive ones.
const StoredEnv = Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }));
export type StoredEnv = typeof StoredEnv.Type;

/** Splits typed arguments as a shell would for plain words and quotes: `--name "a b"` is two. */
export const splitArgs = (input: string) =>
	[...input.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? "");

/**
 * What a machine is called: the user's override of a local one, else the label stored on a remote one,
 * else the name its server reports, else where it is. The one rule every machine name shown goes through.
 */
export const nameOf = (machine: {
	readonly kind: string;
	readonly override: string | null;
	readonly label: string | null;
	readonly host: string | null;
	readonly url: string | null;
	readonly irohEndpointId?: string | null;
}) =>
	machine.override ??
	machine.label ??
	machine.host ??
	(machine.kind === "remote" && machine.url !== null && URL.canParse(machine.url)
		? new URL(machine.url).host
		: machine.kind === "remote" && machine.irohEndpointId != null && machine.irohEndpointId !== ""
			? machine.irohEndpointId.slice(0, 8)
			: "This Machine");

/** A local server as stored. A `null` executable or home is the one found. An executable is a path, or a
 * command whose first word is one (`node --conditions=development …/index.ts`, running from source). */
export interface LocalRow {
	readonly id: string;
	/** As shown: {@link nameOf}. */
	readonly name: string;
	/** As its server last reported it. */
	readonly host: string | null;
	/** As the user named it in Settings. */
	readonly override: string | null;
	readonly kind: "local";
	readonly executable: string | null;
	readonly home: string | null;
	readonly machineId: string | null;
	readonly args: string;
	readonly env: StoredEnv;
	readonly isDefault: boolean;
}

/**
 * A remote server as stored: paired (direct URL and/or Iroh), owned by the signed-in account (Iroh-only),
 * or workspace member (Iroh-only, read-only).
 */
export interface RemoteRow {
	readonly id: string;
	readonly kind: "remote";
	/** As shown: {@link nameOf}. */
	readonly name: string;
	readonly host: string | null;
	/** The label stored on the machine (or listed by Relay for owner and member rows). */
	readonly label: string | null;
	readonly version: string | null;
	readonly seenAt: number | null;
	/** Whether its sync connection is up now. */
	readonly online: boolean;
	/** The machine's own id, as it last reported it (or as listed by Relay). */
	readonly machineId: string | null;
	/** The Relay registration it last reported, or null when unregistered. */
	readonly relay: RemoteServerStatus["relay"];
	/** Direct WebSocket URL; null for Iroh-only paired, owner and member rows. */
	readonly url: string | null;
	/** The machine's Iroh endpoint id (64-char lowercase hex); derived from `machineKey` if paired over WS. */
	readonly irohEndpointId: string | null;
	/** The machine's home iroh-relay URL, when known. */
	readonly irohRelayUrl: string | null;
	/** `paired` or `owner` for full access, `member` for read-only workspace access over Iroh. */
	readonly accessMode: AccessMode;
	/** The workspace id an `owner` or `member` row connects as; null for `paired` rows. */
	readonly scope: string | null;
	/** The id the machine gave this app's key; none once the machine refused it, or for owner and member rows. */
	readonly device: string | null;
	/** The machine's identity key, as it paired: every ticket it grants is signed with it. */
	readonly machineKey: Jws.PublicKey | null;
	/** What last kept it from connecting while paired, until it connects. */
	readonly mismatch: Mismatch | null;
	/** Whether this machine was paired or upgraded over an encrypted transport (Iroh or `wss://`) and must never downgrade to plain `ws://`. */
	readonly secureTransport: boolean;
	readonly isDefault: boolean;
}

export type Row = LocalRow | RemoteRow;

/** What a server reports about itself; an absent one is left as stored. */
export interface Facts {
	readonly host?: string | null;
	readonly label?: string | null;
	readonly version?: string;
	readonly machineId?: string | null;
	readonly relay?: RemoteServerStatus["relay"];
	readonly ptySupported?: number | null;
}

/** What a remote machine's own record says about it: its label, its id and its Relay registration. */
export const factsOf = (status: Machine.Status): Facts => ({
	label: status.givenName,
	machineId: status.id,
	relay: status.relay,
});

const RelayState = Schema.fromJsonString(RemoteServerStatus.fields.relay);
const decodeRelay = Schema.decodeUnknownOption(RelayState);
const encodeRelay = Schema.encodeSync(RelayState);

const StoredEnvJson = Schema.fromJsonString(StoredEnv);
const decodeEnv = Schema.decodeUnknownEffect(StoredEnvJson);
const encodeEnv = Schema.encodeEffect(StoredEnvJson);

const MachineKey = Schema.fromJsonString(Jws.PublicKey);
const decodeMachineKey = Schema.decodeUnknownOption(MachineKey);
const encodeMachineKey = Schema.encodeSync(MachineKey);
const DeviceKey = Schema.fromJsonString(Jws.PrivateKey);
const LocalMachineFile = Schema.fromJsonString(
	Schema.Struct({
		id: Schema.String,
		identity: Schema.optional(Schema.Struct({ key: Jws.PublicKey })),
	}),
);
const decodeLocalMachineFile = Schema.decodeUnknownOption(LocalMachineFile);

const isEndpointId = Schema.is(Relay.EndpointId);
const isAccessMode = Schema.is(AccessMode);

const fail = (message: string) => new ServersError({ message });

const managedByRelay = (mode: Exclude<AccessMode, "paired">) =>
	mode === "owner"
		? "A machine your account owns is managed by Relay."
		: "A workspace member machine is managed by Relay.";

/** A path typed in Settings: `~` is the user's home; blank means none; anything else must be absolute. */
const chosenPath = (input: string | null) =>
	Effect.gen(function* () {
		const trimmed = input?.trim() ?? "";
		if (trimmed === "") return null;
		const expanded =
			trimmed === "~" || trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
		if (!path.isAbsolute(expanded))
			return yield* fail("Use a full path, such as ~/.codework or /usr/local/bin/codework.");
		return path.normalize(expanded);
	});

const isEncryptedUrl = (url: string | null) => url === null || URL.parse(url)?.protocol === "wss:";
const isPlainUrl = (url: string | null) => url !== null && URL.parse(url)?.protocol !== "wss:";
const DOWNGRADE_REFUSED =
	"This machine is paired over an encrypted transport (Iroh or wss://) and cannot be downgraded to plain ws://. Use wss:// or clear the address to connect over Iroh.";

/** A remote server's URL typed in Settings: CodeWork answers over a WebSocket. */
const chosenUrl = (input: string) => {
	const parsed = URL.parse(input.trim());
	return parsed !== null && (parsed.protocol === "ws:" || parsed.protocol === "wss:")
		? Effect.succeed(parsed.href)
		: Effect.fail(fail("Use a WebSocket URL, such as wss://codework.example.com/rpc."));
};

const chosenEndpointId = (input: string | null | undefined) => {
	if (input == null || input.trim() === "") return Effect.succeed<string | null>(null);
	const normalized = input.trim().toLowerCase();
	return isEndpointId(normalized)
		? Effect.succeed<string | null>(normalized)
		: Effect.fail(fail("Endpoint ID must be 64 lowercase hexadecimal characters."));
};

const chosenRelayUrl = (input: string | null | undefined) => {
	if (input == null || input.trim() === "") return Effect.succeed<string | null>(null);
	const trimmed = input.trim();
	return URL.canParse(trimmed) && ["http:", "https:"].includes(new URL(trimmed).protocol)
		? Effect.succeed<string | null>(trimmed)
		: Effect.fail(fail("Relay URL must be an http:// or https:// URL."));
};

const quoted = (word: string) => (/\s/.test(word) ? `"${word}"` : word);

/**
 * An executable typed in Settings: a path as {@link chosenPath}, optionally followed by arguments.
 * A typed path naming a file is that file even with spaces in it, as an install folder may have.
 */
const chosenCommand = (fs: FileSystem.FileSystem, input: string | null) =>
	Effect.gen(function* () {
		const whole = yield* chosenPath(input).pipe(Effect.orElseSucceed(() => null));
		if (whole !== null && (yield* fs.exists(whole).pipe(Effect.orElseSucceed(() => false)))) return quoted(whole);
		const [program, ...rest] = splitArgs(input ?? "");
		const file = yield* chosenPath(program ?? null);
		if (file === null) return null;
		// `~/…` arguments expand too, so a source entry can be typed as it reads in a terminal.
		const args = rest.map((word) => (word.startsWith("~/") ? path.join(os.homedir(), word.slice(1)) : word));
		return [file, ...args].map(quoted).join(" ");
	});

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** How long a workspace scope a machine refused is left alone before a member row tries it again. */
const SCOPE_RETRY_MS = 30_000;

/**
 * The variables as chosen: names must be shell names, once each, and leave the home to its own
 * setting; a sensitive one sent without a value keeps the saved value.
 */
const nextEnv = (chosen: ReadonlyArray<CliEnvVar>, saved: StoredEnv) =>
	Effect.gen(function* () {
		const names = new Set<string>();
		const next: Array<StoredEnv[number]> = [];
		for (const { name: raw, sensitive, value } of chosen) {
			const name = raw.trim();
			if (!VARIABLE_NAME.test(name))
				return yield* fail(`${name || "A blank name"} is not a variable name: use letters, digits and _.`);
			if (name === "CODEWORK_HOME_DIR") return yield* fail("Set CODEWORK_HOME_DIR with the home path above.");
			if (names.has(name)) return yield* fail(`${name} is set twice.`);
			names.add(name);
			// Only a variable that stays sensitive keeps its saved value, so none is ever revealed by unmarking it.
			const kept = sensitive
				? saved.find((variable) => variable.name === name && variable.sensitive)?.value
				: undefined;
			next.push({ name, sensitive, value: value ?? kept ?? "" });
		}
		return next;
	});

/** Mirror rows removed when an owner or member machine disappears from Relay's lists. */
export interface Removed {
	readonly id: string;
	readonly projects: ReadonlyArray<string>;
	readonly spaces: ReadonlyArray<string>;
	readonly sessions: ReadonlyArray<string>;
	readonly threads: ReadonlyArray<string>;
}

/**
 * The servers the app knows, and the one it connects to: the default, whose home's `service.json`
 * names the server. The built-in local server is always there. The default is always a local one:
 * the connection finds its server through a home.
 */
export class Service extends Context.Service<
	Service,
	{
		readonly list: Effect.Effect<ReadonlyArray<Row>>;
		readonly get: (id: string) => Effect.Effect<Row, ServersError>;
		/** The local server `id`; a remote one is refused. */
		readonly getLocal: (id: string) => Effect.Effect<LocalRow, ServersError>;
		/** The home a local server uses; `fallback` is the built-in server's when none is chosen. */
		readonly homeOf: (row: LocalRow) => {
			readonly path: string;
			readonly custom: boolean;
			readonly fallback: string | null;
		};
		/** The default server's home. */
		readonly defaultHome: Effect.Effect<string>;
		/** The default server's home each time it changes, without the current one. */
		readonly homeChanges: Stream.Stream<string>;
		/** Every server now, then again after each change to any of them. */
		readonly watch: Stream.Stream<ReadonlyArray<Row>>;
		/** Stores what a server answered and when, and counts it online until {@link lost}. */
		readonly reached: (id: string, facts: Facts) => Effect.Effect<void>;
		/** Counts a server offline once its connection is gone; it was answering until then. */
		readonly lost: (id: string) => Effect.Effect<void>;
		/** Records what kept a remote server from connecting while paired, or none once it connects. */
		readonly answered: (id: string, mismatch: Mismatch | null) => Effect.Effect<void>;
		readonly add: (input: ServerAdd) => Effect.Effect<string, ServersError | PairingRefused>;
		readonly update: (input: ServerUpdate) => Effect.Effect<void, ServersError | PairingRefused>;
		/** Drops a remote server's pairing once the server refused it, unless the row paired again since. */
		readonly unpair: (id: string, device: string) => Effect.Effect<void>;
		/** This app's own key, the one every remote server pairs and that backs its Iroh endpoint. */
		readonly deviceKey: Jws.PrivateKey;
		/** This app's shared Iroh client endpoint bound to {@link deviceKey}. */
		readonly iroh: typeof Iroh.Service.Service;
		/** The currently signed-in Relay account id, used as actor id for `owner` and `member` rows. */
		readonly accountId: Effect.Effect<string | null>;
		/** Signs an `endpoint.bind` proof for `accountId` and collects paired endpoints to vouch for. */
		readonly endpointProof: (accountId: string, extraVouch?: ReadonlyArray<string>) => Effect.Effect<EndpointProof>;
		/**
		 * Reconciles `owner` and `member` rows against the machines Relay lists for the account. Returns
		 * mirror metadata of removed rows so callers can emit mirror-cascade notices.
		 */
		readonly reconcileRelay: (
			accountId: string | null,
			entries: ReadonlyArray<RelayMachineEntry>,
		) => Effect.Effect<ReadonlyArray<Removed>>;
		/**
		 * If a `member` row's current `scope` stops working, rotates it to another shared workspace that
		 * lists the same machine and announces the route change. Returns true when rotated.
		 */
		readonly rotateScope: (id: string, failedScope: string) => Effect.Effect<boolean>;
		readonly remove: (id: string) => Effect.Effect<void, ServersError>;
	}
>()("@codeworksh/server/servers/Service") {}

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const fs = yield* FileSystem.FileSystem;
		const crypto = yield* Crypto.Crypto;
		const fallback = yield* cliHome.pipe(Effect.orDie);

		// Reads only the public identity fields from `<home>/machine.json` so local deduplication works even
		// before `codework serve` connects (or while it is stopped).
		const readLocalIdentity = (
			homePath: string,
			includeEndpoint = false,
		): Effect.Effect<{ readonly machineId: string | null; readonly endpointId: string | null }> =>
			Effect.gen(function* () {
				const text = yield* fs.readFileString(path.join(homePath, "machine.json")).pipe(Effect.option);
				if (Option.isNone(text)) return { machineId: null, endpointId: null };
				const file = Option.getOrUndefined(decodeLocalMachineFile(text.value));
				if (file === undefined) return { machineId: null, endpointId: null };
				const machineId = file.id.toLowerCase();
				if (!includeEndpoint || file.identity === undefined) return { machineId, endpointId: null };
				const endpointId = yield* Jws.irohEndpointId(file.identity.key).pipe(Effect.orElseSucceed(() => null));
				return { machineId, endpointId };
			});

		// Ids whose sync connection is up, what kept the others from connecting, and the signed-in account +
		// per-member-row backup workspace scopes: known only while this process runs.
		const online = new Set<string>();
		const mismatches = new Map<string, Mismatch>();
		let activeAccountId: string | null = null;
		const memberScopes = new Map<string, ReadonlyArray<string>>();
		// When a machine last refused each scope of a member row, on the monotonic clock.
		const scopeRefusals = new Map<string, Map<string, number>>();

		// Made on the first start; one per install.
		const [storedKey] = yield* sql<{ key: string }>`SELECT key FROM device`.pipe(Effect.orDie);
		const deviceKey =
			storedKey === undefined
				? yield* Effect.gen(function* () {
						const key = yield* Jws.generate();
						yield* sql`INSERT INTO device ${sql.insert({ key: yield* Schema.encodeEffect(DeviceKey)(key) })}`;
						return key;
					}).pipe(Effect.orDie)
				: yield* Schema.decodeEffect(DeviceKey)(storedKey.key).pipe(Effect.orDie);

		const irohContext = yield* Layer.build(Iroh.layer(deviceKey, Iroh.irohRelays).pipe(Layer.provide(Kv.layer)));
		const iroh = Context.get(irohContext, Iroh.Service);

		const list = sql<
			Omit<LocalRow, "kind" | "env" | "isDefault" | "name"> & {
				kind: string;
				env: string;
				url: string | null;
				irohEndpointId: string | null;
				irohRelayUrl: string | null;
				accessMode: string | null;
				scope: string | null;
				device: string | null;
				machineKey: string | null;
				label: string | null;
				version: string | null;
				seenAt: number | null;
				identity: string | null;
				workspaces: string | null;
				secureTransport: number;
				isDefault: number;
			}
		>`
			SELECT id, kind, name AS override, host, label, version, seen_at, identity, workspaces, executable, home, args,
				env, url, iroh_endpoint_id, iroh_relay_url, access_mode, scope, device, machine_key, secure_transport, is_default
			FROM machine ORDER BY pos
		`.pipe(
			Effect.flatMap((rows) =>
				Effect.forEach(
					rows,
					({
						kind,
						url,
						irohEndpointId,
						irohRelayUrl,
						accessMode,
						scope,
						device,
						machineKey,
						env,
						secureTransport,
						isDefault,
						label,
						version,
						seenAt,
						identity,
						workspaces,
						...row
					}) =>
						Effect.gen(function* () {
							const decodedKey = Option.getOrNull(decodeMachineKey(machineKey));
							const endpointId =
								irohEndpointId ??
								(decodedKey === null
									? null
									: yield* Jws.irohEndpointId(decodedKey).pipe(Effect.orElseSucceed(() => null)));
							const name = nameOf({ kind, url, label, irohEndpointId: endpointId, ...row });
							if (kind === "remote" && (url !== null || endpointId !== null)) {
								const mode: AccessMode = isAccessMode(accessMode) ? accessMode : "paired";
								return {
									id: row.id,
									kind,
									name,
									host: row.host,
									label,
									version,
									seenAt,
									online: online.has(row.id),
									machineId: identity,
									relay: Option.getOrElse(decodeRelay(workspaces), () => null),
									url,
									irohEndpointId: endpointId,
									irohRelayUrl,
									accessMode: mode,
									scope: mode === "paired" ? null : scope,
									device: mode === "paired" ? device : null,
									machineKey: mode === "paired" ? decodedKey : null,
									mismatch: mode === "paired" ? (mismatches.get(row.id) ?? null) : null,
									secureTransport: secureTransport === 1 || isEncryptedUrl(url),
									isDefault: isDefault === 1,
								} satisfies Row;
							}
							const decodedEnv = yield* decodeEnv(env);
							const local = yield* readLocalIdentity(row.home ?? fallback);
							return {
								...row,
								name,
								kind: "local",
								machineId: local.machineId ?? identity?.toLowerCase() ?? null,
								env: decodedEnv,
								isDefault: isDefault === 1,
							} satisfies Row;
						}),
				),
			),
			Effect.orDie,
		);
		const locals = list.pipe(Effect.map((rows) => rows.filter((row): row is LocalRow => row.kind === "local")));

		const get = (id: string) =>
			list.pipe(
				Effect.map((rows) => rows.find((row) => row.id === id)),
				Effect.flatMap((row) => (row === undefined ? Effect.fail(fail(`No server ${id}`)) : Effect.succeed(row))),
			);

		const getLocal = (id: string) =>
			get(id).pipe(
				Effect.flatMap((row) =>
					row.kind === "local" ? Effect.succeed(row) : Effect.fail(fail(`${row.name} is a remote server.`)),
				),
			);

		const homeOf = (row: LocalRow) => ({
			path: row.home ?? fallback,
			custom: row.home !== null,
			fallback: row.id === LOCAL_SERVER ? fallback : null,
		});

		const defaultHome = locals.pipe(Effect.map((rows) => homeOf(rows.find((row) => row.isDefault) ?? rows[0]!).path));
		const current = yield* SubscriptionRef.make(yield* defaultHome);
		const machines = yield* SubscriptionRef.make(yield* list);
		// Told after every write, so a new default or a new home for it reaches the connection, and
		// every change of a server reaches the sync.
		const announce = defaultHome.pipe(
			Effect.flatMap((home) =>
				SubscriptionRef.get(current).pipe(
					Effect.flatMap((was) => (was === home ? Effect.void : SubscriptionRef.set(current, home))),
				),
			),
			Effect.andThen(list),
			Effect.flatMap((rows) => SubscriptionRef.set(machines, rows)),
		);

		// A home names one server, so no two servers share one.
		const ensureOwnHome = (id: string | null, home: string) =>
			locals.pipe(
				Effect.flatMap((rows) => {
					const taken = rows.find((row) => row.id !== id && homeOf(row).path === home);
					return taken === undefined
						? Effect.void
						: Effect.fail(fail(`${taken.name} already uses ${home}; each server needs its own home.`));
				}),
			);

		/** A name typed in Settings; blank is no override. */
		const override = (input: string | undefined) => {
			const trimmed = input?.trim() ?? "";
			return trimmed === "" ? null : trimmed;
		};

		const hostLabel = Effect.gen(function* () {
			return ((yield* list).find((row) => row.id === LOCAL_SERVER)?.host ?? os.hostname()).slice(0, 100);
		});

		/** Pairs over HTTP WebSocket origin when `url` is given, or over Iroh when `irohEndpointId` is given. */
		const pair = (target: {
			readonly url: string | null;
			readonly irohEndpointId: string | null;
			readonly irohRelayUrl: string | null;
			readonly code: string;
		}) =>
			Effect.gen(function* () {
				const label = yield* hostLabel;
				if (target.url !== null) {
					const device = yield* Pairing.exchange(target.url, target.code.trim(), label, deviceKey).pipe(
						Effect.timeout("10 seconds"),
						Effect.catchTag("Pairing.TooManyAttempts", () =>
							Effect.fail(
								new PairingRefused({
									message: "Too many pairing attempts. Wait a few minutes, then try again with a new code.",
								}),
							),
						),
						Effect.catchTag("Pairing.InsecureTransport", (error) =>
							Effect.fail(
								fail(
									error.reason === "public_peer"
										? "This machine refused an unencrypted connection from a public IP address. Pair using its Endpoint ID (Iroh), connect over wss:// through a trusted TLS proxy, or start the server with --allow-insecure-http."
										: "This machine refused an unencrypted connection. Pair using its Endpoint ID (Iroh), connect over wss:// through a TLS proxy (such as tailscale serve, Caddy, or NGINX), or start the server with --allow-insecure-http.",
								),
							),
						),
						Effect.mapError((error) =>
							Schema.is(PairingRefused)(error) || Schema.is(ServersError)(error)
								? error
								: fail("No Machine answered at that address. Check it, then try again."),
						),
					);
					if (device === undefined)
						return yield* new PairingRefused({
							message:
								"That pairing code was not accepted. Run codework machine pair on the machine for a new one.",
						});
					const derivedEndpointId = yield* Jws.irohEndpointId(device.machine).pipe(Effect.orDie);
					if (target.irohEndpointId !== null && derivedEndpointId !== target.irohEndpointId) {
						return yield* fail(
							"The address answered with a different machine key than the given Endpoint ID. Check the address and try again.",
						);
					}
					return {
						device: device.id,
						machineKey: encodeMachineKey(device.machine),
						irohEndpointId: derivedEndpointId,
						irohRelayUrl: target.irohRelayUrl,
					};
				}
				if (target.irohEndpointId !== null) {
					if (!iroh.available) {
						return yield* fail(
							"Iroh transport is not available on this platform. Enter a direct address instead.",
						);
					}
					const device = yield* iroh
						.pair({
							target: { endpointId: target.irohEndpointId, relayUrl: target.irohRelayUrl },
							code: target.code.trim(),
							label,
						})
						.pipe(
							Effect.mapError((error): PairingRefused | ServersError =>
								error.reason === "invalid_code"
									? new PairingRefused({
											message:
												"That pairing code was not accepted. Run codework machine pair on the machine for a new one.",
										})
									: error.reason === "rate_limited"
										? new PairingRefused({
												message:
													"Too many pairing attempts. Wait a few minutes, then try again with a new code.",
											})
										: fail("No Machine answered at that endpoint ID. Check it, then try again."),
							),
						);
					return {
						device: device.id,
						machineKey: encodeMachineKey(device.machine),
						irohEndpointId: target.irohEndpointId,
						irohRelayUrl: target.irohRelayUrl,
					};
				}
				return yield* fail("Enter a machine address or endpoint ID.");
			});

		const transaction = <A, E>(effect: Effect.Effect<A, E>) =>
			sql.withTransaction(effect).pipe(Effect.catchTag("SqlError", Effect.die));

		return Service.of({
			list,
			get,
			getLocal,
			homeOf,
			defaultHome,
			homeChanges: SubscriptionRef.changes(current).pipe(Stream.drop(1)),
			watch: SubscriptionRef.changes(machines),
			reached: Effect.fn("Servers.reached")(function* (id, { machineId, relay, ...facts }) {
				const seenAt = yield* Clock.currentTimeMillis;
				const fields = {
					...facts,
					...(machineId === undefined ? {} : { identity: machineId }),
					...(relay === undefined ? {} : { workspaces: encodeRelay(relay) }),
					seenAt,
				};
				yield* sql`UPDATE machine SET ${sql.update(fields)} WHERE id = ${id}`.pipe(Effect.orDie);
				// If a local or paired row just learned its machine identity, drop any Relay row for the same machine.
				if (machineId !== undefined && machineId !== null) {
					const [self] = yield* sql<{ kind: string; accessMode: string }>`
						SELECT kind, access_mode FROM machine WHERE id = ${id}
					`.pipe(Effect.orDie);
					if (self !== undefined && (self.kind === "local" || self.accessMode === "paired")) {
						const dropped = yield* sql<{ id: string }>`
							DELETE FROM machine
							WHERE access_mode IN ('owner', 'member') AND lower(identity) = ${machineId.toLowerCase()} AND id <> ${id}
							RETURNING id
						`.pipe(Effect.orDie);
						for (const row of dropped) {
							memberScopes.delete(row.id);
							scopeRefusals.delete(row.id);
							online.delete(row.id);
							mismatches.delete(row.id);
						}
					}
				}
				online.add(id);
				yield* announce;
			}),

			lost: Effect.fn("Servers.lost")(function* (id) {
				if (!online.delete(id)) return;
				const seenAt = yield* Clock.currentTimeMillis;
				yield* sql`UPDATE machine SET seen_at = ${seenAt} WHERE id = ${id}`.pipe(Effect.orDie);
				yield* announce;
			}),

			add: Effect.fn("Servers.add")(function* (input) {
				const url =
					input.url === undefined || input.url === null || input.url.trim() === ""
						? null
						: yield* chosenUrl(input.url);
				const irohEndpointId = yield* chosenEndpointId(input.irohEndpointId);
				const irohRelayUrl = yield* chosenRelayUrl(input.irohRelayUrl);
				if (url === null && irohEndpointId === null) {
					return yield* fail("Enter a machine address or endpoint ID.");
				}
				if (isPlainUrl(url) && irohEndpointId !== null) {
					const [existingEncrypted] = yield* sql<{ id: string }>`
						SELECT id FROM machine
						WHERE kind = 'remote' AND iroh_endpoint_id = ${irohEndpointId} AND secure_transport = 1
						LIMIT 1
					`.pipe(Effect.orDie);
					if (existingEncrypted !== undefined) return yield* fail(DOWNGRADE_REFUSED);
				}
				const paired = yield* pair({ url, irohEndpointId, irohRelayUrl, code: input.code });
				const assignedId = yield* transaction(
					Effect.gen(function* () {
						if (isPlainUrl(url)) {
							const [existingEncrypted] = yield* sql<{ id: string }>`
								SELECT id FROM machine
								WHERE kind = 'remote' AND iroh_endpoint_id = ${paired.irohEndpointId} AND secure_transport = 1
								LIMIT 1
							`;
							if (existingEncrypted !== undefined) return yield* fail(DOWNGRADE_REFUSED);
						}
						// Pairing with a machine that already exists as an `owner` or `member` row upgrades that row
						// in place so it preserves its mirror and never collides on `store_id`.
						const [existingMember] = yield* sql<{
							id: string;
							irohRelayUrl: string | null;
							secureTransport: number;
						}>`
							SELECT id, iroh_relay_url, secure_transport FROM machine
							WHERE access_mode IN ('owner', 'member') AND iroh_endpoint_id = ${paired.irohEndpointId}
							LIMIT 1
						`;
						if (existingMember !== undefined) {
							yield* sql`
								UPDATE machine SET ${sql.update({
									url,
									device: paired.device,
									machineKey: paired.machineKey,
									irohEndpointId: paired.irohEndpointId,
									irohRelayUrl: paired.irohRelayUrl ?? existingMember.irohRelayUrl,
									accessMode: "paired",
									scope: null,
									secureTransport: existingMember.secureTransport === 1 || isEncryptedUrl(url) ? 1 : 0,
								})}
								WHERE id = ${existingMember.id}
							`;
							memberScopes.delete(existingMember.id);
							scopeRefusals.delete(existingMember.id);
							return existingMember.id;
						}
						const id = (yield* crypto.randomUUIDv4().pipe(Effect.orDie)).slice(0, 8);
						const [last] = yield* sql<{ pos: number }>`SELECT COALESCE(MAX(pos), 0) AS pos FROM machine`;
						yield* sql`INSERT INTO machine ${sql.insert({
							id,
							kind: input.kind,
							name: null,
							url,
							device: paired.device,
							machineKey: paired.machineKey,
							irohEndpointId: paired.irohEndpointId,
							irohRelayUrl: paired.irohRelayUrl,
							accessMode: "paired",
							scope: null,
							secureTransport: isEncryptedUrl(url) ? 1 : 0,
							namespace: "codework",
							pos: (last?.pos ?? 0) + 1,
							createdAt: yield* Clock.currentTimeMillis,
						})}`;
						return id;
					}),
				);
				yield* announce;
				return assignedId;
			}),

			update: Effect.fn("Servers.update")(function* ({ id, ...patch }) {
				// Paired before the transaction, which would otherwise hold the database through a network call.
				const { code } = patch;
				const pairing =
					code === undefined
						? undefined
						: yield* get(id).pipe(
								Effect.flatMap((row) =>
									Effect.gen(function* () {
										if (row.kind !== "remote") return yield* fail("Only a remote server has a pairing code.");
										if (row.accessMode !== "paired") return yield* fail(managedByRelay(row.accessMode));
										const nextUrl =
											patch.url === undefined
												? row.url
												: patch.url === null || patch.url.trim() === ""
													? null
													: yield* chosenUrl(patch.url);
										if (row.secureTransport && isPlainUrl(nextUrl)) return yield* fail(DOWNGRADE_REFUSED);
										const nextEndpoint =
											patch.irohEndpointId === undefined
												? nextUrl === null
													? row.irohEndpointId
													: null
												: yield* chosenEndpointId(patch.irohEndpointId);
										const nextRelay =
											patch.irohRelayUrl === undefined
												? row.irohRelayUrl
												: yield* chosenRelayUrl(patch.irohRelayUrl);
										return yield* pair({
											url: nextUrl,
											irohEndpointId: nextEndpoint,
											irohRelayUrl: nextRelay,
											code,
										});
									}),
								),
							);
				yield* transaction(
					Effect.gen(function* () {
						const row = yield* get(id);
						const fields: Record<string, string | number | null> = {};
						if (row.kind === "remote") {
							if (row.accessMode !== "paired") return yield* fail(managedByRelay(row.accessMode));
							if (patch.name !== undefined) return yield* fail("A paired Machine is renamed with its Label.");
							if ([patch.executable, patch.home, patch.args, patch.env].some((value) => value !== undefined))
								return yield* fail("A remote server has no executable, home, arguments or variables.");
							if (patch.url !== undefined) {
								const nextUrl =
									patch.url === null || patch.url.trim() === "" ? null : yield* chosenUrl(patch.url);
								if (row.secureTransport && isPlainUrl(nextUrl)) return yield* fail(DOWNGRADE_REFUSED);
								const effectiveEndpoint =
									patch.irohEndpointId !== undefined
										? yield* chosenEndpointId(patch.irohEndpointId)
										: (pairing?.irohEndpointId ?? row.irohEndpointId);
								if (nextUrl === null && effectiveEndpoint === null)
									return yield* fail("A remote machine needs an address or endpoint ID.");
								fields.url = nextUrl;
								if (isEncryptedUrl(nextUrl)) fields.secureTransport = 1;
							}
							if (patch.irohEndpointId !== undefined)
								fields.irohEndpointId = yield* chosenEndpointId(patch.irohEndpointId);
							if (patch.irohRelayUrl !== undefined)
								fields.irohRelayUrl = yield* chosenRelayUrl(patch.irohRelayUrl);
							if (pairing !== undefined) Object.assign(fields, pairing);
						} else {
							if (patch.name !== undefined) fields.name = override(patch.name);
							if (patch.url !== undefined) return yield* fail("Only a remote server has a URL.");
							if (patch.executable !== undefined) fields.executable = yield* chosenCommand(fs, patch.executable);
							if (patch.args !== undefined) fields.args = patch.args.trim();
							if (patch.env !== undefined)
								fields.env = yield* encodeEnv(yield* nextEnv(patch.env, row.env)).pipe(Effect.orDie);
							if (patch.home !== undefined) {
								const home = yield* chosenPath(patch.home);
								if (home === null && row.id !== LOCAL_SERVER)
									return yield* fail("An added server keeps a home of its own.");
								yield* ensureOwnHome(id, home ?? fallback);
								fields.home = home;
								if (home !== row.home) fields.identity = null;
							}
						}
						if (Object.keys(fields).length > 0)
							yield* sql`UPDATE machine SET ${sql.update(fields)} WHERE id = ${id}`;
					}),
				);
				if (pairing !== undefined) mismatches.delete(id);
				yield* announce;
			}),

			answered: Effect.fn("Servers.answered")(function* (id, mismatch) {
				if (Equal.equals(mismatches.get(id) ?? null, mismatch)) return;
				if (mismatch === null) mismatches.delete(id);
				else mismatches.set(id, mismatch);
				yield* announce;
			}),

			unpair: Effect.fn("Servers.unpair")(function* (id, device) {
				const changed = yield* sql`
					UPDATE machine SET device = NULL WHERE id = ${id} AND device = ${device} RETURNING id
				`.pipe(Effect.orDie);
				if (changed.length > 0) yield* announce;
			}),

			deviceKey,
			iroh,
			accountId: Effect.sync(() => activeAccountId),

			endpointProof: Effect.fn("Servers.endpointProof")(function* (accountId, extraVouch = []) {
				const claims: Relay.EndpointBindClaims = {
					op: "endpoint.bind",
					sub: accountId,
					iat: yield* Clock.currentTimeMillis,
				};
				const jws = yield* Jws.sign(claims, deviceKey, { embed: true }).pipe(Effect.orDie);
				const rows = yield* list;
				const vouches = new Set<string>();
				for (const row of rows) {
					if (row.kind === "remote" && row.accessMode === "paired" && row.irohEndpointId !== null) {
						vouches.add(row.irohEndpointId);
					}
				}
				for (const extra of extraVouch) {
					const normalized = extra.trim().toLowerCase();
					if (isEndpointId(normalized)) vouches.add(normalized);
				}
				return {
					endpointId: iroh.endpointId,
					jws,
					vouches: [...vouches],
				} satisfies EndpointProof;
			}),

			reconcileRelay: Effect.fn("Servers.reconcileRelay")(function* (accountId, entries) {
				const accountChanged = activeAccountId !== accountId;
				activeAccountId = accountId;

				const snapshotRemoved = (id: string) =>
					Effect.gen(function* () {
						const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);
						const sessions = yield* sql<{ id: string }>`SELECT id FROM session WHERE machine_id = ${id}`;
						const threads = yield* sql<{ id: string }>`
							SELECT thread.id FROM thread JOIN session ON session.id = thread.session_id
							WHERE session.machine_id = ${id}
						`;
						const spaces = yield* sql<{ id: string }>`SELECT id FROM space WHERE machine_id = ${id}`;
						const projects = yield* sql<{ id: string }>`SELECT id FROM project WHERE machine_id = ${id}`;
						return {
							id,
							projects: ids(projects),
							spaces: ids(spaces),
							sessions: ids(sessions),
							threads: ids(threads),
						} satisfies Removed;
					});

				// Read local `<home>/machine.json` files before opening the SQLite write transaction.
				const localHomes = yield* sql<{ id: string; home: string | null }>`
					SELECT id, home FROM machine WHERE kind = 'local'
				`.pipe(Effect.orDie);
				const localIdentities = new Map(
					yield* Effect.forEach(localHomes, (row) =>
						readLocalIdentity(row.home ?? fallback, true).pipe(Effect.map((id) => [row.id, id] as const)),
					),
				);

				const deleted = yield* transaction(
					Effect.gen(function* () {
						if (accountId === null) {
							const relayed = yield* sql<{ id: string }>`
								SELECT id FROM machine WHERE access_mode IN ('owner', 'member')
							`;
							const removed: Array<Removed> = [];
							for (const { id } of relayed) {
								removed.push(yield* snapshotRemoved(id));
								yield* sql`DELETE FROM machine WHERE id = ${id}`;
								online.delete(id);
								mismatches.delete(id);
							}
							memberScopes.clear();
							scopeRefusals.clear();
							return removed;
						}

						const existingRows = yield* sql<{
							id: string;
							kind: string;
							home: string | null;
							identity: string | null;
							irohEndpointId: string | null;
							irohRelayUrl: string | null;
							accessMode: string;
							scope: string | null;
							label: string | null;
							machineKey: string | null;
						}>`
							SELECT id, kind, home, identity, iroh_endpoint_id, iroh_relay_url, access_mode, scope, label, machine_key
							FROM machine
						`;

						// Skip machines already local or paired directly on this desktop: the local/paired row wins.
						const ownedIdentities = new Set<string>();
						const ownedEndpoints = new Set<string>();
						const existingRelayed: Array<{
							readonly id: string;
							readonly identity: string | null;
							readonly irohEndpointId: string | null;
							readonly irohRelayUrl: string | null;
							readonly accessMode: string;
							readonly scope: string | null;
							readonly label: string | null;
						}> = [];

						for (const row of existingRows) {
							if (row.accessMode === "member" || row.accessMode === "owner") {
								existingRelayed.push(row);
								continue;
							}
							if (row.kind === "local") {
								const local = localIdentities.get(row.id);
								const effectiveId = local?.machineId ?? row.identity?.toLowerCase() ?? null;
								if (effectiveId !== null) ownedIdentities.add(effectiveId);
								if (local?.endpointId != null) ownedEndpoints.add(local.endpointId);
								continue;
							}
							if (row.identity !== null) ownedIdentities.add(row.identity.toLowerCase());
							if (row.irohEndpointId !== null) ownedEndpoints.add(row.irohEndpointId);
							const key = Option.getOrNull(decodeMachineKey(row.machineKey));
							if (key !== null) {
								const derived = yield* Jws.irohEndpointId(key).pipe(Effect.orElseSucceed(() => null));
								if (derived !== null) ownedEndpoints.add(derived);
							}
						}

						// One entry per machine. Owning it outranks viewing it through a shared workspace, and a
						// machine listed in several shared workspaces keeps every one as a scope to fall back on.
						const grouped = new Map<
							string,
							{
								access: RelayMachineEntry["access"];
								readonly machineId: string;
								name: string;
								endpointId: string;
								irohRelayUrl: string | null;
								scopes: Array<string>;
							}
						>();
						for (const entry of entries) {
							if (entry.workspaceId === "local") continue;
							const endpointId = entry.endpointId.toLowerCase();
							if (!isEndpointId(endpointId)) continue;
							if (ownedIdentities.has(entry.machineId.toLowerCase()) || ownedEndpoints.has(endpointId)) continue;
							const current = grouped.get(entry.machineId);
							if (current === undefined || (entry.access === "owner" && current.access === "member")) {
								grouped.set(entry.machineId, {
									access: entry.access,
									machineId: entry.machineId,
									name: entry.name,
									endpointId,
									irohRelayUrl: entry.irohRelayUrl,
									scopes: [entry.workspaceId],
								});
							} else if (
								entry.access === "member" &&
								current.access === "member" &&
								!current.scopes.includes(entry.workspaceId)
							) {
								current.scopes.push(entry.workspaceId);
							}
						}

						const keptIds = new Set<string>();
						let [last] = yield* sql<{ pos: number }>`SELECT COALESCE(MAX(pos), 0) AS pos FROM machine`;
						let nextPos = (last?.pos ?? 0) + 1;
						const now = yield* Clock.currentTimeMillis;

						for (const target of grouped.values()) {
							const match = existingRelayed.find(
								(m) =>
									!keptIds.has(m.id) &&
									(m.identity === target.machineId || m.irohEndpointId === target.endpointId),
							);
							// Only a member row falls back to another workspace; an owner's answer ignores its scope.
							const keepScopes = (id: string) => {
								if (target.access === "member") memberScopes.set(id, target.scopes);
								else memberScopes.delete(id);
								scopeRefusals.delete(id);
							};
							if (match !== undefined) {
								keptIds.add(match.id);
								const nextScope =
									match.scope !== null && target.scopes.includes(match.scope)
										? match.scope
										: target.scopes[0]!;
								keepScopes(match.id);
								const nextLabel = target.name.trim() === "" ? match.label : target.name;
								if (
									match.identity !== target.machineId ||
									match.irohEndpointId !== target.endpointId ||
									match.irohRelayUrl !== target.irohRelayUrl ||
									match.accessMode !== target.access ||
									match.scope !== nextScope ||
									match.label !== nextLabel
								) {
									yield* sql`
										UPDATE machine SET ${sql.update({
											identity: target.machineId,
											irohEndpointId: target.endpointId,
											irohRelayUrl: target.irohRelayUrl,
											accessMode: target.access,
											scope: nextScope,
											label: nextLabel,
										})}
										WHERE id = ${match.id}
									`;
								}
							} else {
								const id = (yield* crypto.randomUUIDv4().pipe(Effect.orDie)).slice(0, 8);
								keptIds.add(id);
								keepScopes(id);
								yield* sql`INSERT INTO machine ${sql.insert({
									id,
									kind: "remote",
									name: null,
									label: target.name.trim() === "" ? null : target.name,
									identity: target.machineId,
									url: null,
									irohEndpointId: target.endpointId,
									irohRelayUrl: target.irohRelayUrl,
									accessMode: target.access,
									scope: target.scopes[0]!,
									device: null,
									machineKey: null,
									secureTransport: 1,
									namespace: "codework",
									pos: nextPos++,
									createdAt: now,
								})}`;
							}
						}

						const removed: Array<Removed> = [];
						for (const row of existingRelayed) {
							if (keptIds.has(row.id)) continue;
							removed.push(yield* snapshotRemoved(row.id));
							yield* sql`DELETE FROM machine WHERE id = ${row.id}`;
							memberScopes.delete(row.id);
							scopeRefusals.delete(row.id);
							online.delete(row.id);
							mismatches.delete(row.id);
						}
						return removed;
					}),
				);

				if (accountChanged || deleted.length > 0 || entries.length > 0) {
					yield* announce;
				}
				return deleted;
			}),

			rotateScope: Effect.fn("Servers.rotateScope")(function* (id, failedScope) {
				const scopes = memberScopes.get(id);
				if (scopes === undefined || scopes.length <= 1) return false;
				// A scope refused moments ago isn't tried again yet. When every scope is refused (a lapsed
				// device key, the machine out of Relay's reach) the row keeps its scope, so the connection
				// retries at its own pace instead of rotating as fast as the machine can refuse.
				const now = Number((yield* Clock.currentTimeNanos) / 1_000_000n);
				const refused = scopeRefusals.get(id) ?? new Map<string, number>();
				scopeRefusals.set(id, refused);
				refused.set(failedScope, now);
				const idx = scopes.indexOf(failedScope);
				const next = scopes
					.map((_, offset) => scopes[(idx + 1 + offset) % scopes.length])
					.find((scope) => {
						const at = scope === undefined ? undefined : refused.get(scope);
						return scope !== undefined && (at === undefined || now - at >= SCOPE_RETRY_MS);
					});
				if (next === undefined || next === failedScope) return false;
				const updated = yield* sql`
					UPDATE machine SET scope = ${next}
					WHERE id = ${id} AND access_mode = 'member' AND scope = ${failedScope}
					RETURNING id
				`.pipe(Effect.orDie);
				if (updated.length === 0) return false;
				yield* announce;
				return true;
			}),

			// What was synced from the server goes with it, its rows cascading, except its usage: history.
			remove: Effect.fn("Servers.remove")(function* (id) {
				const row = yield* get(id);
				if (row.id === LOCAL_SERVER) return yield* fail("The built-in local server cannot be removed.");
				if (row.isDefault) return yield* fail("Make another server the default before removing this one.");
				yield* sql`DELETE FROM machine WHERE id = ${id}`.pipe(Effect.orDie);
				mismatches.delete(id);
				memberScopes.delete(id);
				scopeRefusals.delete(id);
				yield* announce;
			}),
		});
	}),
);
