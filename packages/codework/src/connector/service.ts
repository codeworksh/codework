/* @effect-diagnostics processEnv:off -- machine-global env connector projection reads host process.env. */
import { Actor } from "@codeworksh/schema/actor";
import {
	AuthRequiredError,
	CONNECTION_SLUG_PATTERN,
	CONNECTION_UID_PATTERN,
	ConnectionConflictError,
	type ConnectionConfig,
	ConnectionID,
	ConnectionNotFoundError,
	type ConnectionSummary,
	type ConnectorCatalog,
	type ConnectorError,
	type ConnectorKind,
	ConnectorNotFoundError,
	type ConnectorSpec,
	ConnectorValidationError,
	type DevicePollResult,
	type DeviceStartResult,
	HostNotAllowedError,
	type OAuthStartResult,
	type Ownership,
	type StoredAuthType,
	formatUid,
	hostMatches,
} from "@codeworksh/schema/connector";
import { Connector, Global } from "@codeworksh/harness/effect";
import { Clock, Context, Effect, Layer, Redacted, Semaphore } from "effect";
import {
	type CatalogFilter,
	fetchCatalog,
	filterConnectors,
	findConnector,
	findConnectorByProviderId,
	loadLocalCatalog,
} from "./catalog.ts";
import {
	type ConnectionRow,
	ConnectionsDb,
	type CredentialRow,
	type StoredOAuthSecret,
	type SubjectType,
	connectionsDbPath,
} from "./db.ts";
import {
	PendingOAuthStore,
	applyHeaderInjection,
	deriveOAuthRequestAuth,
	finishAuthCodeFlow,
	pollDeviceCodeStep,
	refreshOAuthSecret,
	startAuthCodeFlow,
	startDeviceCodeFlow,
} from "./oauth.ts";

const DEFAULT_OAUTH_MIN_VALIDITY_MS = 5 * 60 * 1000;

export interface CreateConnectionInput {
	readonly connector: string;
	readonly slug?: string | undefined;
	readonly label?: string | undefined;
	readonly authType?: StoredAuthType | undefined;
	readonly ownership?: Ownership | undefined;
	readonly enabled?: boolean | undefined;
	readonly isDefault?: boolean | undefined;
	readonly config?: ConnectionConfig | undefined;
}

export interface UpdateConnectionPatch {
	readonly ref: string;
	readonly uid?: string | undefined;
	readonly label?: string | null | undefined;
	readonly ownership?: Ownership | undefined;
	readonly enabled?: boolean | undefined;
	readonly isDefault?: boolean | undefined;
	readonly config?: ConnectionConfig | undefined;
}

export interface ServiceInterface extends Connector.BrokerInterface {
	readonly catalog: (options?: {
		readonly kind?: ConnectorKind | undefined;
		readonly category?: string | undefined;
		readonly query?: string | undefined;
		readonly refresh?: boolean | undefined;
	}) => Effect.Effect<{
		readonly schemaVersion: 1;
		readonly generatedAt: string;
		readonly categories: ConnectorCatalog["categories"];
		readonly connectors: ReadonlyArray<ConnectorSpec>;
	}>;
	readonly list: (filter?: {
		readonly kind?: ConnectorKind | undefined;
		readonly connectorId?: string | undefined;
		readonly enabled?: boolean | undefined;
		readonly includeEnv?: boolean | undefined;
	}) => Effect.Effect<ReadonlyArray<ConnectionSummary>, ConnectorError>;
	readonly get: (ref: string) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly create: (input: CreateConnectionInput) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly update: (input: UpdateConnectionPatch) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly remove: (ref: string) => Effect.Effect<boolean, ConnectorError>;
	readonly setApiKey: (ref: string, apiKey: string) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly disconnect: (ref: string) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly oauthStart: (input: {
		readonly ref: string;
		readonly redirectUrl: string;
		readonly scopes?: ReadonlyArray<string> | undefined;
	}) => Effect.Effect<OAuthStartResult, ConnectorError>;
	readonly oauthFinish: (input: {
		readonly state: string;
		readonly code: string;
	}) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly deviceStart: (input: {
		readonly ref: string;
		readonly enterpriseUrl?: string | undefined;
	}) => Effect.Effect<DeviceStartResult, ConnectorError>;
	readonly devicePoll: (state: string) => Effect.Effect<DevicePollResult, ConnectorError>;
}

export class Service extends Context.Service<Service, ServiceInterface>()("@codeworksh/cli/connector/service") {}

export interface LayerOptions {
	readonly home?: string | undefined;
	readonly dbPath?: string | undefined;
	readonly catalogUrl?: string | undefined;
	readonly fetch?: typeof globalThis.fetch | undefined;
	readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const subjectFor = (row: ConnectionRow, actor: Actor.ActorRef): { readonly type: SubjectType; readonly id: string } =>
	row.ownership === "personal" ? { type: "user", id: actor.id } : { type: "app", id: actor.scope };

const readEnvVar = (
	env: Readonly<Record<string, string | undefined>>,
	vars: ReadonlyArray<string>,
): { readonly name: string; readonly value: string } | undefined => {
	for (const name of vars) {
		const raw = env[name]?.trim();
		if (raw !== undefined && raw.length > 0) return { name, value: raw };
	}
	return undefined;
};

const summarizeStored = (row: ConnectionRow, cred: CredentialRow | undefined, now: number): ConnectionSummary => {
	let status = cred?.status ?? "not_connected";
	if (
		status === "active" &&
		row.authType === "oauth" &&
		cred?.expiresAt !== undefined &&
		cred.expiresAt <= now &&
		cred.secret.type === "oauth" &&
		!cred.secret.refreshToken
	) {
		status = "expired";
	}
	const sourceLabel = row.authType === "oauth" ? `OAuth (${row.ownership})` : `API key (${row.ownership})`;
	const accountLabel = cred?.secret.type === "oauth" ? cred.secret.accountLabel : undefined;

	return {
		id: row.id,
		uid: row.uid,
		connectorId: row.connectorId,
		workspaceId: row.workspaceId,
		...(row.label !== undefined ? { label: row.label } : {}),
		source: row.source,
		kinds: row.kinds,
		authType: row.authType,
		ownership: row.ownership,
		enabled: row.enabled,
		isDefault: row.isDefault,
		status,
		sourceLabel,
		...(accountLabel !== undefined ? { accountLabel } : {}),
		...(cred?.lastError !== undefined ? { lastError: cred.lastError } : {}),
		...(cred?.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
		allowedHosts: row.allowedHosts,
		config: row.config,
		readOnly: false,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
};

const summarizeEnv = (spec: ConnectorSpec, workspaceId: string, envVar: string): ConnectionSummary => ({
	id: `env:${spec.id}`,
	uid: formatUid(spec.id, "env"),
	connectorId: spec.id,
	workspaceId,
	label: `${spec.name} (host env)`,
	source: "catalog",
	kinds: spec.kinds,
	authType: "env",
	ownership: "shared",
	enabled: true,
	isDefault: false,
	status: "active",
	sourceLabel: `$${envVar}`,
	envVar,
	allowedHosts: spec.allowedHosts,
	config: {},
	readOnly: true,
	createdAt: 0,
	updatedAt: 0,
});

const resolveFields = (
	spec: ConnectorSpec,
	row: ConnectionRow,
	env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> | undefined => {
	const fieldSpecs = row.authType === "oauth" ? spec.auth.oauth?.fields : spec.auth.apikey?.fields;
	const merged: Record<string, string> = { ...row.config.fields };
	if (fieldSpecs) {
		for (const field of fieldSpecs) {
			if (merged[field.key] === undefined && field.envFallback) {
				const val = env[field.envFallback]?.trim();
				if (val) merged[field.key] = val;
			}
		}
	}
	return Object.keys(merged).length > 0 ? merged : undefined;
};

const validateHost = (
	connectionId: string,
	uid: string,
	allowedHosts: ReadonlyArray<string>,
	targetHost: string | undefined,
): Effect.Effect<void, HostNotAllowedError> => {
	if (targetHost === undefined || allowedHosts.length === 0) return Effect.void;
	if (hostMatches(targetHost, allowedHosts)) return Effect.void;
	return Effect.fail(
		new HostNotAllowedError({
			connectionId,
			uid,
			host: targetHost,
			allowedHosts: [...allowedHosts],
			message: `Host "${targetHost}" is not allowed for connection "${uid}"`,
		}),
	);
};

const make = (options: LayerOptions = {}) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const paths = yield* Global.resolve(options.home === undefined ? {} : { home: options.home });
			const home = paths.home;
			const dbFile = options.dbPath ?? connectionsDbPath(home);
			const db = new ConnectionsDb(dbFile);
			const legacyAuthFile = Global.authFile(options.home === undefined ? undefined : home) ?? Global.authFile(home);
			db.importLegacyAikitAuth(legacyAuthFile, yield* Clock.currentTimeMillis);

			let cachedCatalog = loadLocalCatalog(home);
			const pendingOAuth = new PendingOAuthStore();
			const refreshLocks = new Map<string, Semaphore.Semaphore>();
			const getEnv = () => options.env ?? process.env;

			const semaphoreFor = (key: string): Semaphore.Semaphore => {
				let lock = refreshLocks.get(key);
				if (lock === undefined) {
					lock = Semaphore.makeUnsafe(1);
					refreshLocks.set(key, lock);
				}
				return lock;
			};

			const specForRow = (row: ConnectionRow): ConnectorSpec | undefined =>
				row.source === "custom" ? row.spec : cachedCatalog.connectors[row.connectorId];

			const currentCatalog = (refresh?: boolean) =>
				Effect.gen(function* () {
					if (refresh) {
						cachedCatalog = yield* fetchCatalog({
							home,
							url: options.catalogUrl,
							fetch: options.fetch,
						});
					}
					return cachedCatalog;
				});

			const resolveRowSecret = Effect.fn("Connector.resolveRowSecret")(function* (
				row: ConnectionRow,
				actor: Actor.ActorRef,
				input: { readonly targetHost?: string | undefined; readonly minValidityMs?: number | undefined },
			): Effect.fn.Return<Connector.ResolvedCredential, ConnectorError> {
				const spec = specForRow(row);
				if (spec === undefined) {
					return yield* new ConnectorNotFoundError({
						connectorId: row.connectorId,
						message: `Connector "${row.connectorId}" is not in the catalog`,
					});
				}
				yield* validateHost(row.id, row.uid, row.allowedHosts, input.targetHost);
				if (!row.enabled) {
					return yield* new AuthRequiredError({
						connectionId: row.id,
						uid: row.uid,
						connectorId: row.connectorId,
						reason: "not_connected",
						message: `Connection "${row.uid}" is disabled`,
					});
				}

				const subject = subjectFor(row, actor);
				const cred = db.getCredential(row.id, subject.type, subject.id);
				if (cred === undefined) {
					return yield* new AuthRequiredError({
						connectionId: row.id,
						uid: row.uid,
						connectorId: row.connectorId,
						reason: "not_connected",
						message: `Connection "${row.uid}" has not been authenticated yet`,
					});
				}

				const fields = resolveFields(spec, row, getEnv());

				if (row.authType === "apikey") {
					if (cred.secret.type !== "apikey" || cred.secret.apiKey.length === 0) {
						return yield* new AuthRequiredError({
							connectionId: row.id,
							uid: row.uid,
							connectorId: row.connectorId,
							reason: "not_connected",
							message: `Connection "${row.uid}" has no API key stored`,
						});
					}
					const headers = applyHeaderInjection(spec.auth.apikey?.inject, cred.secret.apiKey);
					return {
						connectionId: row.id,
						uid: row.uid,
						token: Redacted.make(cred.secret.apiKey),
						...(headers !== undefined ? { headers } : {}),
						...(spec.capabilities.provider?.baseUrl !== undefined
							? { baseUrl: spec.capabilities.provider.baseUrl }
							: {}),
						...(fields !== undefined ? { fields } : {}),
						sourceLabel: `API key (${row.ownership})`,
					};
				}

				// OAuth resolution with double-checked locking & uncancellable refresh write.
				if (cred.secret.type !== "oauth") {
					return yield* new AuthRequiredError({
						connectionId: row.id,
						uid: row.uid,
						connectorId: row.connectorId,
						reason: "not_connected",
						message: `Connection "${row.uid}" is missing OAuth credentials`,
					});
				}

				const minValidity = Math.max(DEFAULT_OAUTH_MIN_VALIDITY_MS, input.minValidityMs ?? 0);
				const needsRefresh = (secret: StoredOAuthSecret, now: number) =>
					secret.expiresAt !== undefined && secret.expiresAt > 0 && now + minValidity >= secret.expiresAt;

				let activeSecret = cred.secret;
				if (needsRefresh(activeSecret, yield* Clock.currentTimeMillis)) {
					const lockKey = `${row.id}:${subject.type}:${subject.id}`;
					const lock = semaphoreFor(lockKey);
					activeSecret = yield* lock.withPermits(1)(
						Effect.gen(function* () {
							// Re-check authoritative DB state inside the lock (another fiber/process may have refreshed).
							const latest = db.getCredential(row.id, subject.type, subject.id);
							if (latest === undefined || latest.secret.type !== "oauth") {
								return yield* new AuthRequiredError({
									connectionId: row.id,
									uid: row.uid,
									connectorId: row.connectorId,
									reason: "not_connected",
									message: `Connection "${row.uid}" was disconnected`,
								});
							}
							if (!needsRefresh(latest.secret, yield* Clock.currentTimeMillis)) {
								return latest.secret;
							}
							// Once the refresh request starts, do not drop a rotated refresh token on fiber cancel.
							return yield* Effect.uninterruptible(
								Effect.tryPromise({
									try: () => refreshOAuthSecret(spec, latest.secret as StoredOAuthSecret, options.fetch),
									catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
								}).pipe(
									Effect.tap((refreshed) =>
										Clock.currentTimeMillis.pipe(
											Effect.map((now) => {
												db.withImmediateTx(() => {
													db.upsertCredential({
														connectionId: row.id,
														subjectType: subject.type,
														subjectId: subject.id,
														secret: refreshed,
														status: "active",
														...(refreshed.expiresAt !== undefined
															? { expiresAt: refreshed.expiresAt }
															: {}),
														now,
													});
												});
											}),
										),
									),
									Effect.catch((message) =>
										Clock.currentTimeMillis.pipe(
											Effect.flatMap((now) =>
												Effect.sync(() => {
													db.markCredentialStatus(
														row.id,
														subject.type,
														subject.id,
														"expired",
														message,
														now,
													);
												}),
											),
											Effect.flatMap(() =>
												Effect.fail(
													new AuthRequiredError({
														connectionId: row.id,
														uid: row.uid,
														connectorId: row.connectorId,
														reason: "expired",
														message: `OAuth refresh failed for "${row.uid}": ${message}`,
													}),
												),
											),
										),
									),
								),
							);
						}),
					);
				}

				const derived = deriveOAuthRequestAuth(spec, activeSecret);
				return {
					connectionId: row.id,
					uid: row.uid,
					token: Redacted.make(derived.token),
					...(derived.headers !== undefined ? { headers: derived.headers } : {}),
					...(derived.baseUrl !== undefined ? { baseUrl: derived.baseUrl } : {}),
					...(fields !== undefined ? { fields } : {}),
					sourceLabel: `OAuth (${row.ownership})`,
					...(activeSecret.expiresAt !== undefined ? { expiresAt: activeSecret.expiresAt } : {}),
				};
			});

			const resolveEnvFallback = (
				spec: ConnectorSpec,
				targetHost: string | undefined,
			): Effect.Effect<Connector.ResolvedCredential | undefined, ConnectorError> =>
				Effect.gen(function* () {
					const envSpec = spec.auth.env;
					if (envSpec === undefined) return undefined;
					const found = readEnvVar(getEnv(), envSpec.vars);
					if (found === undefined) return undefined;
					const id = `env:${spec.id}`;
					const uid = formatUid(spec.id, "env");
					yield* validateHost(id, uid, spec.allowedHosts, targetHost);
					const headers = applyHeaderInjection(envSpec.inject, found.value);
					return {
						connectionId: id,
						uid,
						token: Redacted.make(found.value),
						...(headers !== undefined ? { headers } : {}),
						...(spec.capabilities.provider?.baseUrl !== undefined
							? { baseUrl: spec.capabilities.provider.baseUrl }
							: {}),
						sourceLabel: `$${found.name}`,
					};
				});

			const service: ServiceInterface = {
				catalog: (filter = {}) =>
					Effect.gen(function* () {
						const cat = yield* currentCatalog(filter.refresh);
						const catalogFilter: CatalogFilter = {
							kind: filter.kind,
							category: filter.category,
							query: filter.query,
						};
						return {
							schemaVersion: cat.schemaVersion,
							generatedAt: cat.generatedAt,
							categories: cat.categories,
							connectors: filterConnectors(cat, catalogFilter),
						};
					}),

				list: (filter = {}) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const rows = db.listConnections(actor.scope, {
							kind: filter.kind,
							connectorId: filter.connectorId,
							enabled: filter.enabled,
						});
						const summaries: Array<ConnectionSummary> = rows.map((row) => {
							const subject = subjectFor(row, actor);
							return summarizeStored(row, db.getCredential(row.id, subject.type, subject.id), now);
						});

						if (filter.includeEnv !== false && filter.enabled !== false) {
							const env = getEnv();
							for (const spec of Object.values(cachedCatalog.connectors)) {
								if (filter.kind !== undefined && !spec.kinds.includes(filter.kind)) continue;
								if (filter.connectorId !== undefined && spec.id !== filter.connectorId) continue;
								if (spec.auth.env === undefined) continue;
								const found = readEnvVar(env, spec.auth.env.vars);
								if (found !== undefined) {
									summaries.push(summarizeEnv(spec, actor.scope, found.name));
								}
							}
						}
						return summaries;
					}),

				get: (ref) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const row = db.findConnection(actor.scope, ref);
						if (row !== undefined) {
							const subject = subjectFor(row, actor);
							return summarizeStored(row, db.getCredential(row.id, subject.type, subject.id), now);
						}
						// Check ambient env projection (`env:<id>` or `<id>/env`)
						for (const spec of Object.values(cachedCatalog.connectors)) {
							if (spec.auth.env === undefined) continue;
							if (ref === `env:${spec.id}` || ref === formatUid(spec.id, "env")) {
								const found = readEnvVar(getEnv(), spec.auth.env.vars);
								if (found !== undefined) return summarizeEnv(spec, actor.scope, found.name);
							}
						}
						return yield* new ConnectionNotFoundError({
							ref,
							message: `Connection "${ref}" not found`,
						});
					}),

				create: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const spec = findConnector(cachedCatalog, input.connector);
						if (spec === undefined) {
							return yield* new ConnectorNotFoundError({
								connectorId: input.connector,
								message: `Unknown connector "${input.connector}"`,
							});
						}
						const slug = (input.slug ?? "default").trim().toLowerCase();
						if (!CONNECTION_SLUG_PATTERN.test(slug)) {
							return yield* new ConnectorValidationError({
								message: `Invalid connection name "${slug}". Use lowercase letters, numbers, and hyphens.`,
							});
						}
						const uid = formatUid(spec.id, slug);
						if (db.findConnection(actor.scope, uid) !== undefined) {
							return yield* new ConnectionConflictError({
								uid,
								message: `Connection "${uid}" already exists in this workspace`,
							});
						}

						const chosenAuth: StoredAuthType | undefined =
							input.authType ??
							(spec.auth.oauth !== undefined ? "oauth" : spec.auth.apikey !== undefined ? "apikey" : undefined);
						if (chosenAuth === undefined) {
							return yield* new ConnectorValidationError({
								message: `Connector "${spec.id}" has no storable auth method`,
							});
						}
						if (chosenAuth === "oauth" && spec.auth.oauth === undefined) {
							return yield* new ConnectorValidationError({
								message: `Connector "${spec.id}" does not support OAuth`,
							});
						}
						if (chosenAuth === "apikey" && spec.auth.apikey === undefined) {
							return yield* new ConnectorValidationError({
								message: `Connector "${spec.id}" does not support API key authentication`,
							});
						}

						const ownership: Ownership =
							input.ownership ??
							(chosenAuth === "oauth"
								? (spec.auth.oauth?.defaultOwnership ?? "personal")
								: (spec.auth.apikey?.defaultOwnership ?? "shared"));

						const existingSame = db.listConnections(actor.scope, { connectorId: spec.id });
						const isDefault = input.isDefault ?? existingSame.length === 0;

						const now = yield* Clock.currentTimeMillis;
						const row = db.insertConnection({
							id: ConnectionID.create(),
							workspaceId: actor.scope,
							uid,
							label: input.label ?? spec.name,
							source: "catalog",
							connectorId: spec.id,
							kinds: spec.kinds,
							authType: chosenAuth,
							ownership,
							enabled: input.enabled ?? true,
							isDefault,
							allowedHosts: spec.allowedHosts,
							config: input.config ?? {},
							now,
						});
						return summarizeStored(row, undefined, now);
					}),

				update: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const row = db.findConnection(actor.scope, input.ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref: input.ref,
								message: `Connection "${input.ref}" not found`,
							});
						}
						if (input.uid !== undefined && input.uid !== row.uid) {
							if (!CONNECTION_UID_PATTERN.test(input.uid)) {
								return yield* new ConnectorValidationError({
									message: `Invalid connection uid "${input.uid}"`,
								});
							}
							if (db.findConnection(actor.scope, input.uid) !== undefined) {
								return yield* new ConnectionConflictError({
									uid: input.uid,
									message: `Connection "${input.uid}" already exists in this workspace`,
								});
							}
						}
						const now = yield* Clock.currentTimeMillis;
						const updated = db.updateConnection(row.id, {
							uid: input.uid,
							label: input.label,
							ownership: input.ownership,
							enabled: input.enabled,
							isDefault: input.isDefault,
							config: input.config,
							now,
						});
						if (updated === undefined) {
							return yield* new ConnectionNotFoundError({
								ref: input.ref,
								message: `Connection "${input.ref}" not found`,
							});
						}
						const subject = subjectFor(updated, actor);
						return summarizeStored(updated, db.getCredential(updated.id, subject.type, subject.id), now);
					}),

				remove: (ref) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const row = db.findConnection(actor.scope, ref);
						if (row === undefined) return false;
						return db.deleteConnection(row.id);
					}),

				setApiKey: (ref, apiKey) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const trimmed = apiKey.trim();
						if (trimmed.length === 0) {
							return yield* new ConnectorValidationError({ message: "API key cannot be empty" });
						}
						const row = db.findConnection(actor.scope, ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref,
								message: `Connection "${ref}" not found`,
							});
						}
						if (row.authType !== "apikey") {
							return yield* new ConnectorValidationError({
								message: `Connection "${row.uid}" uses ${row.authType}, not apikey`,
							});
						}
						const now = yield* Clock.currentTimeMillis;
						const subject = subjectFor(row, actor);
						const cred = db.upsertCredential({
							connectionId: row.id,
							subjectType: subject.type,
							subjectId: subject.id,
							secret: { type: "apikey", apiKey: trimmed },
							status: "active",
							now,
						});
						return summarizeStored(row, cred, now);
					}),

				disconnect: (ref) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const row = db.findConnection(actor.scope, ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref,
								message: `Connection "${ref}" not found`,
							});
						}
						const subject = subjectFor(row, actor);
						db.deleteCredential(row.id, subject.type, subject.id);
						return summarizeStored(row, undefined, now);
					}),

				oauthStart: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const row = db.findConnection(actor.scope, input.ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref: input.ref,
								message: `Connection "${input.ref}" not found`,
							});
						}
						if (row.authType !== "oauth") {
							return yield* new ConnectorValidationError({
								message: `Connection "${row.uid}" uses ${row.authType}, not oauth`,
							});
						}
						const spec = specForRow(row);
						if (spec === undefined) {
							return yield* new ConnectorNotFoundError({
								connectorId: row.connectorId,
								message: `Connector "${row.connectorId}" is not in the catalog`,
							});
						}
						return yield* startAuthCodeFlow({
							store: pendingOAuth,
							connector: spec,
							connection: row,
							redirectUrl: input.redirectUrl,
							scopes: input.scopes,
							workspaceId: actor.scope,
							actorId: actor.id,
							fetch: options.fetch,
						});
					}),

				oauthFinish: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const { connectionId, secret } = yield* finishAuthCodeFlow({
							store: pendingOAuth,
							state: input.state,
							codeOrUrl: input.code,
							workspaceId: actor.scope,
							actorId: actor.id,
							fetch: options.fetch,
						});
						const row = db.findConnectionById(connectionId);
						if (row === undefined || row.workspaceId !== actor.scope) {
							return yield* new ConnectionNotFoundError({
								ref: connectionId,
								message: `Connection "${connectionId}" no longer exists`,
							});
						}
						const now = yield* Clock.currentTimeMillis;
						const subject = subjectFor(row, actor);
						const cred = db.upsertCredential({
							connectionId: row.id,
							subjectType: subject.type,
							subjectId: subject.id,
							secret,
							status: "active",
							...(secret.expiresAt !== undefined ? { expiresAt: secret.expiresAt } : {}),
							now,
						});
						return summarizeStored(row, cred, now);
					}),

				deviceStart: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const row = db.findConnection(actor.scope, input.ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref: input.ref,
								message: `Connection "${input.ref}" not found`,
							});
						}
						if (row.authType !== "oauth") {
							return yield* new ConnectorValidationError({
								message: `Connection "${row.uid}" uses ${row.authType}, not oauth`,
							});
						}
						const spec = specForRow(row);
						if (spec === undefined) {
							return yield* new ConnectorNotFoundError({
								connectorId: row.connectorId,
								message: `Connector "${row.connectorId}" is not in the catalog`,
							});
						}
						if (input.enterpriseUrl !== undefined) {
							const now = yield* Clock.currentTimeMillis;
							db.updateConnection(row.id, {
								config: {
									...row.config,
									fields: { ...row.config.fields, enterpriseUrl: input.enterpriseUrl },
								},
								now,
							});
						}
						return yield* startDeviceCodeFlow({
							store: pendingOAuth,
							connector: spec,
							connection: row,
							enterpriseUrl: input.enterpriseUrl,
							workspaceId: actor.scope,
							actorId: actor.id,
							fetch: options.fetch,
						});
					}),

				devicePoll: (state) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const step = yield* pollDeviceCodeStep({
							store: pendingOAuth,
							state,
							workspaceId: actor.scope,
							actorId: actor.id,
							fetch: options.fetch,
						});
						if (step.status === "pending") {
							return {
								status: "pending" as const,
								...(step.intervalSeconds !== undefined ? { intervalSeconds: step.intervalSeconds } : {}),
							};
						}
						const row = db.findConnectionById(step.connectionId);
						if (row === undefined || row.workspaceId !== actor.scope) {
							return yield* new ConnectionNotFoundError({
								ref: step.connectionId,
								message: `Connection "${step.connectionId}" no longer exists`,
							});
						}
						const now = yield* Clock.currentTimeMillis;
						const subject = subjectFor(row, actor);
						const cred = db.upsertCredential({
							connectionId: row.id,
							subjectType: subject.type,
							subjectId: subject.id,
							secret: step.secret,
							status: "active",
							...(step.secret.expiresAt !== undefined ? { expiresAt: step.secret.expiresAt } : {}),
							now,
						});
						return {
							status: "complete" as const,
							connection: summarizeStored(row, cred, now),
						};
					}),

				resolve: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const row = db.findConnection(actor.scope, input.ref);
						if (row !== undefined) {
							return yield* resolveRowSecret(row, actor, {
								targetHost: input.targetHost,
								minValidityMs: input.minValidityMs,
							});
						}
						// Support resolving an ambient env projection (`env:<id>` or `<id>/env`).
						for (const spec of Object.values(cachedCatalog.connectors)) {
							if (input.ref === `env:${spec.id}` || input.ref === formatUid(spec.id, "env")) {
								const resolved = yield* resolveEnvFallback(spec, input.targetHost);
								if (resolved !== undefined) return resolved;
							}
						}
						return yield* new ConnectionNotFoundError({
							ref: input.ref,
							message: `Connection "${input.ref}" not found`,
						});
					}),

				resolveProvider: (providerId) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const spec = findConnectorByProviderId(cachedCatalog, providerId);
						if (spec === undefined) return undefined;

						// Stored-first precedence: an explicit stored Connection owns the provider;
						// ambient env is consulted only when no explicit enabled Connection exists.
						const rows = db.listConnections(actor.scope, { connectorId: spec.id, enabled: true });
						const chosen = rows.find((r) => r.isDefault) ?? rows[0];
						if (chosen !== undefined) {
							return yield* resolveRowSecret(chosen, actor, {});
						}
						return yield* resolveEnvFallback(spec, undefined);
					}),

				listMcpConnections: () =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const rows = db.listConnections(actor.scope, { kind: "mcp", enabled: true });
						const active: Array<Connector.ActiveMcpConnection> = [];
						const seenConnectors = new Set<string>();

						for (const row of rows) {
							const spec = specForRow(row);
							const mcp = spec?.capabilities.mcp;
							if (spec === undefined || mcp === undefined) continue;
							seenConnectors.add(row.connectorId);
							active.push({
								id: row.id,
								uid: row.uid,
								connectorId: row.connectorId,
								name: row.label ?? spec.name,
								url: mcp.url,
								transport: mcp.transport ?? "http",
								exposure: row.config.mcp?.exposure ?? mcp.defaultExposure ?? "eager",
								authType: row.authType,
								...(row.authType === "apikey" && spec.auth.apikey?.inject !== undefined
									? { inject: spec.auth.apikey.inject }
									: {}),
								allowedHosts: row.allowedHosts,
							});
						}

						// Also surface ambient env MCP connections if no explicit connection exists for that connector.
						const env = getEnv();
						for (const spec of Object.values(cachedCatalog.connectors)) {
							if (seenConnectors.has(spec.id)) continue;
							const mcp = spec.capabilities.mcp;
							if (mcp === undefined || spec.auth.env === undefined) continue;
							const found = readEnvVar(env, spec.auth.env.vars);
							if (found === undefined) continue;
							active.push({
								id: `env:${spec.id}`,
								uid: formatUid(spec.id, "env"),
								connectorId: spec.id,
								name: spec.name,
								url: mcp.url,
								transport: mcp.transport ?? "http",
								exposure: mcp.defaultExposure ?? "eager",
								authType: "env",
								...(spec.auth.env.inject !== undefined ? { inject: spec.auth.env.inject } : {}),
								allowedHosts: spec.allowedHosts,
							});
						}
						return active;
					}),

				listProviderStates: () =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const states: Array<Connector.ProviderConnectionState> = [];
						const env = getEnv();
						for (const spec of Object.values(cachedCatalog.connectors)) {
							const providerId = spec.capabilities.provider?.providerId;
							if (providerId === undefined) continue;
							const rows = db.listConnections(actor.scope, { connectorId: spec.id, enabled: true });
							const chosen = rows.find((r) => r.isDefault) ?? rows[0];
							if (chosen !== undefined) {
								const subject = subjectFor(chosen, actor);
								const cred = db.getCredential(chosen.id, subject.type, subject.id);
								const summary = summarizeStored(chosen, cred, now);
								const oauthSecret = cred?.secret.type === "oauth" ? cred.secret : undefined;
								states.push({
									providerId,
									connectorId: spec.id,
									uid: chosen.uid,
									authType: chosen.authType,
									status: summary.status,
									sourceLabel: summary.sourceLabel,
									...(oauthSecret?.apiEndpoint !== undefined ? { apiEndpoint: oauthSecret.apiEndpoint } : {}),
									...(oauthSecret?.availableModelIds !== undefined
										? { availableModelIds: oauthSecret.availableModelIds }
										: {}),
								});
								continue;
							}
							if (spec.auth.env !== undefined) {
								const found = readEnvVar(env, spec.auth.env.vars);
								if (found !== undefined) {
									states.push({
										providerId,
										connectorId: spec.id,
										uid: formatUid(spec.id, "env"),
										authType: "env",
										status: "active",
										sourceLabel: `$${found.name}`,
									});
								}
							}
						}
						return states;
					}),
			};

			return { db, service };
		}),
		({ db }) => Effect.sync(() => db.close()),
	).pipe(Effect.map(({ service }) => service));

/**
 * Provides both the full host `Connector.Service` and the narrowed `@codeworksh/plugin/connector` `Broker`
 * backed by the exact same `<home>/connections.db` instance.
 */
export const layer = (options: LayerOptions = {}) =>
	Layer.effectContext(
		make(options).pipe(
			Effect.map((service) =>
				Context.empty().pipe(Context.add(Service, service), Context.add(Connector.Broker, service)),
			),
		),
	);
