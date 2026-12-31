/* @effect-diagnostics processEnv:off -- machine-global env connector projection reads host process.env. */
import { normalizeGitHubDomain } from "@codeworksh/aikit/oauth/github/copilot";
import { settlePendingOAuthRefreshes } from "@codeworksh/aikit/oauth/openai/codex";
import { Actor } from "@codeworksh/schema/actor";
import { cliLogins, codexDetails } from "./cli.ts";
import {
	AuthRequiredError,
	CONNECTION_SLUG_PATTERN,
	CONNECTION_UID_PATTERN,
	CONNECTOR_ID_PATTERN,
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
	type CustomConnectorInput,
	type CustomProviderProtocol,
	type DevicePollResult,
	type DeviceStartResult,
	type HeaderInjection,
	HostNotAllowedError,
	type OAuthStartResult,
	type Ownership,
	type ProviderModelSpec,
	type StoredAuthType,
	formatUid,
	hostMatches,
} from "@codeworksh/schema/connector";
import { Connector, Global } from "@codeworksh/harness/effect";
import { Clock, Context, Deferred, Effect, Exit, Layer, Redacted, Semaphore } from "effect";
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

export interface CreateCustomConnectionInput {
	readonly custom: CustomConnectorInput;
	readonly slug?: string | undefined;
	readonly label?: string | undefined;
	readonly apiKey?: string | undefined;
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

export interface UpdateCustomConnectionPatch {
	readonly ref: string;
	readonly custom: CustomConnectorInput;
	readonly label?: string | null | undefined;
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
	readonly createCustom: (input: CreateCustomConnectionInput) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly update: (input: UpdateConnectionPatch) => Effect.Effect<ConnectionSummary, ConnectorError>;
	readonly updateCustom: (input: UpdateCustomConnectionPatch) => Effect.Effect<ConnectionSummary, ConnectorError>;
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
	const sourceLabel =
		row.authType === "oauth"
			? `OAuth (${row.ownership})`
			: row.source === "custom" && cred?.secret.type === "apikey" && cred.secret.apiKey.length === 0
				? "No API Key"
				: `API key (${row.ownership})`;
	const oauth = cred?.secret.type === "oauth" ? cred.secret : undefined;
	const { accountLabel, plan } =
		oauth && row.connectorId === "com.openai.codex"
			? codexDetails(oauth)
			: { accountLabel: oauth?.accountLabel, plan: undefined };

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
		...(plan !== undefined ? { plan } : {}),
		...(cred?.lastError !== undefined ? { lastError: cred.lastError } : {}),
		...(cred?.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
		allowedHosts: row.allowedHosts,
		config: row.config,
		...(row.source === "custom" && row.spec !== undefined ? { spec: row.spec } : {}),
		readOnly: false,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
};

const withDefault = (summary: ConnectionSummary, isDefault: boolean): ConnectionSummary =>
	summary.isDefault === isDefault ? summary : Object.assign({}, summary, { isDefault });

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

const DEFAULT_CUSTOM_PROVIDER_DESCRIPTION = "A custom provider requires custom integration";

const slugifyName = (name: string): string =>
	name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 40)
		.replace(/-+$/, "");

const hostOfUrl = (rawUrl: string): string | undefined => {
	const trimmed = rawUrl.trim();
	if (!/^https?:\/\//i.test(trimmed)) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.hostname.length > 0 ? parsed.hostname.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
};

const defaultAuthHeaderForProtocol = (protocol: CustomProviderProtocol): HeaderInjection => {
	if (protocol === "anthropic" || protocol === "google-vertex-anthropic") {
		return { in: "header", name: "x-api-key" };
	}
	if (protocol === "google") {
		return { in: "header", name: "x-goog-api-key" };
	}
	return { in: "header", name: "Authorization", prefix: "Bearer " };
};

const compileCustomSpec = (
	custom: CustomConnectorInput,
	catalog: ConnectorCatalog,
	existing?: ConnectionRow,
): Effect.Effect<ConnectorSpec, ConnectorValidationError> => {
	switch (custom.kind) {
		case "provider": {
			const name = custom.name.trim();
			if (name.length < 2) {
				return Effect.fail(
					new ConnectorValidationError({ message: "Provider name must be at least two characters" }),
				);
			}

			let connectorId: string;
			if (existing !== undefined) {
				if (!existing.kinds.includes("provider")) {
					return Effect.fail(
						new ConnectorValidationError({
							message: `Connection "${existing.uid}" is not a provider connector`,
						}),
					);
				}
				connectorId = existing.connectorId;
			} else {
				const slug = slugifyName(name);
				if (!CONNECTION_SLUG_PATTERN.test(slug)) {
					return Effect.fail(
						new ConnectorValidationError({
							message: `Provider name "${name}" must contain letters or numbers`,
						}),
					);
				}
				if (findConnectorByProviderId(catalog, slug) !== undefined) {
					return Effect.fail(
						new ConnectorValidationError({
							message: `"${slug}" is reserved by a built-in catalog provider`,
						}),
					);
				}
				connectorId = `custom.${slug}`;
				if (!CONNECTOR_ID_PATTERN.test(connectorId) || catalog.connectors[connectorId] !== undefined) {
					return Effect.fail(
						new ConnectorValidationError({
							message: `Custom connector id "${connectorId}" conflicts with a catalog connector`,
						}),
					);
				}
			}

			const providerId = existing?.spec?.capabilities.provider?.providerId ?? connectorId;
			if (findConnectorByProviderId(catalog, providerId) !== undefined) {
				return Effect.fail(
					new ConnectorValidationError({
						message: `Custom providerId "${providerId}" conflicts with a built-in catalog provider`,
					}),
				);
			}

			const baseUrl = custom.baseUrl.trim();
			const defaultHost = hostOfUrl(baseUrl);
			if (defaultHost === undefined) {
				return Effect.fail(
					new ConnectorValidationError({
						message: "Custom provider requires a valid http:// or https:// baseUrl",
					}),
				);
			}

			let icon: string | undefined;
			if (custom.icon !== undefined && custom.icon.trim().length > 0) {
				if (hostOfUrl(custom.icon) === undefined) {
					return Effect.fail(
						new ConnectorValidationError({
							message: "Custom provider icon must be a valid http:// or https:// URL",
						}),
					);
				}
				icon = custom.icon.trim();
			}

			const allowedHosts =
				custom.allowedHosts !== undefined
					? custom.allowedHosts.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0)
					: [defaultHost];
			if (allowedHosts.length === 0) {
				return Effect.fail(
					new ConnectorValidationError({ message: "Custom provider must specify at least one allowed host" }),
				);
			}

			if (custom.models.length === 0) {
				return Effect.fail(
					new ConnectorValidationError({ message: "Custom provider requires at least one model" }),
				);
			}
			const seenModels = new Set<string>();
			const models: Array<ProviderModelSpec> = [];
			for (const model of custom.models) {
				const id = model.id.trim();
				if (id.length === 0) {
					return Effect.fail(
						new ConnectorValidationError({ message: "Each custom model must have a non-empty id" }),
					);
				}
				if (seenModels.has(id)) {
					return Effect.fail(new ConnectorValidationError({ message: `Duplicate custom model id "${id}"` }));
				}
				seenModels.add(id);
				models.push(model.id === id ? model : Object.assign({}, model, { id }));
			}

			const description =
				custom.description !== undefined && custom.description.trim().length > 0
					? custom.description.trim()
					: DEFAULT_CUSTOM_PROVIDER_DESCRIPTION;

			return Effect.succeed({
				id: connectorId,
				name,
				description,
				...(icon !== undefined ? { icon } : {}),
				kinds: ["provider"],
				categories: [],
				allowedHosts,
				capabilities: {
					provider: {
						providerId,
						protocol: custom.protocol,
						baseUrl,
						models,
						...(custom.headers !== undefined && Object.keys(custom.headers).length > 0
							? { headers: custom.headers }
							: {}),
						...(custom.options !== undefined && Object.keys(custom.options).length > 0
							? { options: custom.options }
							: {}),
						...(custom.providerOptions !== undefined && Object.keys(custom.providerOptions).length > 0
							? { providerOptions: custom.providerOptions }
							: {}),
						...(custom.providerOptionsKey !== undefined && custom.providerOptionsKey.trim().length > 0
							? { providerOptionsKey: custom.providerOptionsKey.trim() }
							: {}),
					},
				},
				auth: {
					apikey: {
						defaultOwnership: "shared",
						inject: custom.authHeader ?? defaultAuthHeaderForProtocol(custom.protocol),
					},
				},
			});
		}
	}
};

const make = (options: LayerOptions = {}) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const paths = yield* Global.resolve(options.home === undefined ? {} : { home: options.home });
			const home = paths.home;
			const dbFile = options.dbPath ?? connectionsDbPath(home);
			const db = new ConnectionsDb(dbFile);
			const cli = cliLogins(db, Global.authFile(options.home === undefined ? undefined : home));

			let cachedCatalog = loadLocalCatalog(home);
			const pendingOAuth = new PendingOAuthStore();
			const refreshLocks = new Map<string, Semaphore.Semaphore>();
			const pendingRefreshes = new Map<string, Deferred.Deferred<StoredOAuthSecret, ConnectorError>>();
			const pendingVaultRefreshes = new Set<Deferred.Deferred<void>>();
			let disposed = false;
			const getEnv = () => options.env ?? process.env;

			const trackVaultRefresh = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
				Effect.suspend(() => {
					const done = Deferred.makeUnsafe<void>();
					pendingVaultRefreshes.add(done);
					return effect.pipe(
						Effect.ensuring(
							Effect.sync(() => {
								pendingVaultRefreshes.delete(done);
								Deferred.doneUnsafe(done, Exit.void);
							}),
						),
					);
				});

			const disposeVault = Effect.gen(function* () {
				disposed = true;
				while (pendingVaultRefreshes.size > 0) {
					yield* Effect.forEach([...pendingVaultRefreshes], Deferred.await, {
						concurrency: "unbounded",
						discard: true,
					});
				}
			}).pipe(Effect.timeoutOption("20 seconds"), Effect.asVoid);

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

				if (cred.status === "revoked" || cred.status === "error") {
					return yield* new AuthRequiredError({
						connectionId: row.id,
						uid: row.uid,
						connectorId: row.connectorId,
						reason: cred.status === "revoked" ? "revoked" : "expired",
						message: cred.lastError ?? `Connection "${row.uid}" requires re-authentication`,
					});
				}

				if (row.authType === "apikey") {
					if (cred.status === "expired") {
						return yield* new AuthRequiredError({
							connectionId: row.id,
							uid: row.uid,
							connectorId: row.connectorId,
							reason: "expired",
							message: cred.lastError ?? `Connection "${row.uid}" credentials expired; please sign in again`,
						});
					}
					if (cred.secret.type !== "apikey" || (row.source !== "custom" && cred.secret.apiKey.length === 0)) {
						return yield* new AuthRequiredError({
							connectionId: row.id,
							uid: row.uid,
							connectorId: row.connectorId,
							reason: "not_connected",
							message: `Connection "${row.uid}" has no API key stored`,
						});
					}
					const headers =
						cred.secret.apiKey.length > 0
							? applyHeaderInjection(spec.auth.apikey?.inject, cred.secret.apiKey)
							: undefined;
					return {
						connectionId: row.id,
						uid: row.uid,
						token: Redacted.make(cred.secret.apiKey),
						...(headers !== undefined ? { headers } : {}),
						...(spec.capabilities.provider?.baseUrl !== undefined
							? { baseUrl: spec.capabilities.provider.baseUrl }
							: {}),
						...(fields !== undefined ? { fields } : {}),
						sourceLabel: cred.secret.apiKey.length === 0 ? "No API Key" : `API key (${row.ownership})`,
					};
				}

				// OAuth resolution with single-flight coalescing & uncancellable refresh write.
				if (cred.secret.type !== "oauth") {
					return yield* new AuthRequiredError({
						connectionId: row.id,
						uid: row.uid,
						connectorId: row.connectorId,
						reason: "not_connected",
						message: `Connection "${row.uid}" is missing OAuth credentials`,
					});
				}

				if (cred.status === "expired" && !cred.secret.refreshToken) {
					return yield* new AuthRequiredError({
						connectionId: row.id,
						uid: row.uid,
						connectorId: row.connectorId,
						reason: "expired",
						message: cred.lastError ?? `Connection "${row.uid}" credentials expired; please sign in again`,
					});
				}

				const minValidity = Math.max(DEFAULT_OAUTH_MIN_VALIDITY_MS, input.minValidityMs ?? 0);
				const needsRefresh = (secret: StoredOAuthSecret, now: number) =>
					secret.expiresAt !== undefined && secret.expiresAt > 0 && now + minValidity >= secret.expiresAt;

				let activeSecret = cred.secret;
				if (cred.status === "expired" || needsRefresh(activeSecret, yield* Clock.currentTimeMillis)) {
					const lockKey = `${row.id}:${subject.type}:${subject.id}`;
					activeSecret = yield* Effect.suspend((): Effect.Effect<StoredOAuthSecret, ConnectorError> => {
						const inFlight = pendingRefreshes.get(lockKey);
						if (inFlight !== undefined) return Deferred.await(inFlight);
						const deferred = Deferred.makeUnsafe<StoredOAuthSecret, ConnectorError>();
						pendingRefreshes.set(lockKey, deferred);
						return trackVaultRefresh(
							Effect.uninterruptible(
								Effect.gen(function* () {
									// Re-check authoritative DB state before calling the token endpoint.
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
									if (latest.status === "revoked" || latest.status === "error") {
										return yield* new AuthRequiredError({
											connectionId: row.id,
											uid: row.uid,
											connectorId: row.connectorId,
											reason: latest.status === "revoked" ? "revoked" : "expired",
											message: latest.lastError ?? `Connection "${row.uid}" requires re-authentication`,
										});
									}
									if (latest.status === "expired" && !latest.secret.refreshToken) {
										return yield* new AuthRequiredError({
											connectionId: row.id,
											uid: row.uid,
											connectorId: row.connectorId,
											reason: "expired",
											message:
												latest.lastError ??
												`Connection "${row.uid}" credentials expired; please sign in again`,
										});
									}
									if (
										latest.status === "active" &&
										!needsRefresh(latest.secret, yield* Clock.currentTimeMillis)
									) {
										return latest.secret;
									}
									const attemptedSecret = latest.secret;
									if (disposed) {
										return yield* new AuthRequiredError({
											connectionId: row.id,
											uid: row.uid,
											connectorId: row.connectorId,
											reason: "expired",
											message: `Connector service is shutting down before refreshing "${row.uid}"`,
										});
									}
									// Once the refresh request starts, do not drop a rotated refresh token on fiber cancel or shutdown.
									return yield* Effect.tryPromise({
										try: () => refreshOAuthSecret(spec, attemptedSecret, options.fetch),
										catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
									}).pipe(
										Effect.matchEffect({
											onSuccess: (refreshed) =>
												Clock.currentTimeMillis.pipe(
													Effect.flatMap((now) => {
														const outcome = db.withImmediateTx(
															():
																| { readonly ok: true; readonly secret: StoredOAuthSecret }
																| {
																		readonly ok: false;
																		readonly reason: "not_connected" | "expired";
																		readonly message: string;
																  } => {
																const current = db.getCredential(row.id, subject.type, subject.id);
																if (current === undefined || current.secret.type !== "oauth") {
																	return {
																		ok: false,
																		reason: "not_connected",
																		message: `Connection "${row.uid}" was disconnected`,
																	};
																}
																if (
																	current.secret.accessToken !== attemptedSecret.accessToken ||
																	current.secret.refreshToken !== attemptedSecret.refreshToken
																) {
																	if (
																		current.status === "active" &&
																		!needsRefresh(current.secret, now)
																	) {
																		return { ok: true, secret: current.secret };
																	}
																	return {
																		ok: false,
																		reason: "expired",
																		message: `Connection "${row.uid}" changed during OAuth refresh`,
																	};
																}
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
																return { ok: true, secret: refreshed };
															},
														);
														return outcome.ok
															? Effect.succeed(outcome.secret)
															: Effect.fail(
																	new AuthRequiredError({
																		connectionId: row.id,
																		uid: row.uid,
																		connectorId: row.connectorId,
																		reason: outcome.reason,
																		message: outcome.message,
																	}),
																);
													}),
												),
											onFailure: (message) =>
												Clock.currentTimeMillis.pipe(
													Effect.flatMap((now) => {
														const outcome = db.withImmediateTx(
															():
																| { readonly ok: true; readonly secret: StoredOAuthSecret }
																| {
																		readonly ok: false;
																		readonly reason: "not_connected" | "expired";
																		readonly message: string;
																  } => {
																const current = db.getCredential(row.id, subject.type, subject.id);
																if (current === undefined || current.secret.type !== "oauth") {
																	return {
																		ok: false,
																		reason: "not_connected",
																		message: `Connection "${row.uid}" was disconnected`,
																	};
																}
																if (
																	current.secret.accessToken !== attemptedSecret.accessToken ||
																	current.secret.refreshToken !== attemptedSecret.refreshToken
																) {
																	if (
																		current.status === "active" &&
																		!needsRefresh(current.secret, now)
																	) {
																		return { ok: true, secret: current.secret };
																	}
																	return {
																		ok: false,
																		reason: "expired",
																		message: `OAuth refresh failed for "${row.uid}": ${message}`,
																	};
																}
																db.markCredentialStatus(
																	row.id,
																	subject.type,
																	subject.id,
																	"expired",
																	message,
																	now,
																);
																return {
																	ok: false,
																	reason: "expired",
																	message: `OAuth refresh failed for "${row.uid}": ${message}`,
																};
															},
														);
														return outcome.ok
															? Effect.succeed(outcome.secret)
															: Effect.fail(
																	new AuthRequiredError({
																		connectionId: row.id,
																		uid: row.uid,
																		connectorId: row.connectorId,
																		reason: outcome.reason,
																		message: outcome.message,
																	}),
																);
													}),
												),
										}),
									);
								}),
							),
						).pipe(
							Effect.onExit((exit) =>
								Effect.sync(() => {
									if (pendingRefreshes.get(lockKey) === deferred) pendingRefreshes.delete(lockKey);
									Deferred.doneUnsafe(deferred, exit);
								}),
							),
						);
					});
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

			const isCliConnector = (spec: ConnectorSpec | undefined): spec is ConnectorSpec =>
				spec !== undefined &&
				spec.capabilities.provider !== undefined &&
				(spec.id === "com.openai.codex" || spec.id === "com.github.copilot");

			const isProviderConnector = (spec: ConnectorSpec | undefined): spec is ConnectorSpec =>
				spec !== undefined && spec.capabilities.provider !== undefined;

			const providerSources = Effect.fn("Connector.providerSources")(function* (
				spec: ConnectorSpec,
				actor: Actor.ActorRef,
				now: number,
			) {
				const allRows = db.listConnections(actor.scope, { connectorId: spec.id });
				const enabledRows = allRows.filter((row) => row.enabled);
				const stored = enabledRows[0];
				const statusOf = (row: ConnectionRow) => {
					const subject = subjectFor(row, actor);
					return summarizeStored(row, db.getCredential(row.id, subject.type, subject.id), now).status;
				};
				const defaultRow = enabledRows.find((row) => row.isDefault);
				const defaultStatus = defaultRow === undefined ? undefined : statusOf(defaultRow);
				// Keep an explicitly chosen default stored profile pinned when expired/revoked/error so we fail
				// closed instead of silently failing over to another stored account.
				const pinnedFailedDefault =
					defaultRow !== undefined &&
					(defaultStatus === "expired" || defaultStatus === "revoked" || defaultStatus === "error")
						? defaultRow
						: undefined;
				const activeStored =
					pinnedFailedDefault !== undefined ? undefined : enabledRows.find((row) => statusOf(row) === "active");
				const selectedStored = pinnedFailedDefault ?? activeStored ?? stored;
				const env = spec.auth.env && readEnvVar(getEnv(), spec.auth.env.vars);
				const login = isCliConnector(spec) ? yield* cli.read(spec, actor, allRows, now) : undefined;
				const cliActive = login !== undefined && login.summary.status === "active";
				const useCli =
					pinnedFailedDefault === undefined &&
					login !== undefined &&
					((login.preferred && cliActive) ||
						(activeStored === undefined && !env && (cliActive || stored === undefined)));
				return {
					activeStored,
					stored,
					selectedStored,
					env,
					login,
					useCli,
					defaultId: useCli ? login.summary.id : (selectedStored?.id ?? (env ? `env:${spec.id}` : undefined)),
				};
			});

			const findCliRef = Effect.fn("Connector.findCliRef")(function* (
				ref: string,
				actor: Actor.ActorRef,
				now: number,
			) {
				if (!ref.startsWith("cli:") && !ref.includes("/cli")) return undefined;
				const connectorId = ref.startsWith("cli:") ? ref.slice(4) : ref.split("/")[0]!;
				const spec = cachedCatalog.connectors[connectorId];
				if (!isCliConnector(spec)) return undefined;
				const sources = yield* providerSources(spec, actor, now);
				if (!sources.login || (sources.login.summary.id !== ref && sources.login.summary.uid !== ref)) {
					return undefined;
				}
				return { spec, sources, login: sources.login };
			});

			const findEnvRef = (
				ref: string,
			):
				| { readonly spec: ConnectorSpec; readonly found: { readonly name: string; readonly value: string } }
				| undefined => {
				const connectorId = ref.startsWith("env:")
					? ref.slice(4)
					: ref.endsWith("/env")
						? ref.slice(0, -4)
						: undefined;
				if (connectorId === undefined) return undefined;
				const spec = cachedCatalog.connectors[connectorId];
				if (spec?.auth.env === undefined) return undefined;
				const found = readEnvVar(getEnv(), spec.auth.env.vars);
				return found === undefined ? undefined : { spec, found };
			};

			const resolveCli = Effect.fn("Connector.resolveCli")(function* (
				spec: ConnectorSpec,
				summary: ConnectionSummary,
				secret: StoredOAuthSecret,
				targetHost?: string,
			) {
				yield* validateHost(summary.id, summary.uid, summary.allowedHosts, targetHost);
				const current =
					spec.id === "com.openai.codex"
						? yield* semaphoreFor(summary.id).withPermits(1)(cli.refresh(summary))
						: secret;
				const derived = deriveOAuthRequestAuth(spec, current);
				return {
					connectionId: summary.id,
					uid: summary.uid,
					token: Redacted.make(derived.token),
					sourceLabel: summary.sourceLabel,
					...(derived.headers ? { headers: derived.headers } : {}),
					...(derived.baseUrl ? { baseUrl: derived.baseUrl } : {}),
					...(current.expiresAt !== undefined && current.expiresAt > 0 ? { expiresAt: current.expiresAt } : {}),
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

						const defaults = new Map<string, string>();
						if (filter.enabled !== false) {
							for (const spec of Object.values(cachedCatalog.connectors)) {
								if (filter.kind !== undefined && !spec.kinds.includes(filter.kind)) continue;
								if (filter.connectorId !== undefined && spec.id !== filter.connectorId) continue;
								if (isProviderConnector(spec)) {
									const { login, defaultId } = yield* providerSources(spec, actor, now);
									if (login) summaries.push(login.summary);
									if (defaultId) defaults.set(spec.id, defaultId);
								}
								if (filter.includeEnv === false || !spec.auth.env) continue;
								const found = readEnvVar(getEnv(), spec.auth.env.vars);
								if (found) summaries.push(summarizeEnv(spec, actor.scope, found.name));
							}
						}
						return summaries.map((s) =>
							defaults.has(s.connectorId) ? withDefault(s, s.id === defaults.get(s.connectorId)) : s,
						);
					}),

				get: (ref) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const row = db.findConnection(actor.scope, ref);
						if (row !== undefined) {
							const subject = subjectFor(row, actor);
							const summary = summarizeStored(row, db.getCredential(row.id, subject.type, subject.id), now);
							const spec = specForRow(row);
							if (isProviderConnector(spec)) {
								const { defaultId } = yield* providerSources(spec, actor, now);
								if (defaultId !== undefined) return withDefault(summary, summary.id === defaultId);
							}
							return summary;
						}
						const cliMatch = yield* findCliRef(ref, actor, now);
						if (cliMatch !== undefined) {
							return withDefault(
								cliMatch.login.summary,
								cliMatch.login.summary.id === cliMatch.sources.defaultId,
							);
						}
						const envMatch = findEnvRef(ref);
						if (envMatch !== undefined) {
							const summary = summarizeEnv(envMatch.spec, actor.scope, envMatch.found.name);
							if (isProviderConnector(envMatch.spec)) {
								const { defaultId } = yield* providerSources(envMatch.spec, actor, now);
								if (defaultId !== undefined) return withDefault(summary, summary.id === defaultId);
							}
							return summary;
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

						const enabled = input.enabled ?? true;
						if (input.isDefault === true && !enabled) {
							return yield* new ConnectorValidationError({
								message: `Disabled connection "${uid}" cannot be set as default`,
							});
						}
						const existingEnabled = db.listConnections(actor.scope, { connectorId: spec.id, enabled: true });
						const isDefault = enabled ? (input.isDefault ?? existingEnabled.length === 0) : false;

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
							enabled,
							isDefault,
							clearCliDefault: isDefault && input.isDefault === true,
							allowedHosts: spec.allowedHosts,
							config: input.config ?? {},
							now,
						});
						return summarizeStored(row, undefined, now);
					}),

				createCustom: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const spec = yield* compileCustomSpec(input.custom, cachedCatalog);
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
						const apiKey = input.apiKey?.trim() ?? "";

						const enabled = input.enabled ?? true;
						if (input.isDefault === true && !enabled) {
							return yield* new ConnectorValidationError({
								message: `Disabled connection "${uid}" cannot be set as default`,
							});
						}
						const ownership: Ownership = input.ownership ?? spec.auth.apikey?.defaultOwnership ?? "shared";
						const existingEnabled = db.listConnections(actor.scope, { connectorId: spec.id, enabled: true });
						const isDefault = enabled ? (input.isDefault ?? existingEnabled.length === 0) : false;

						const now = yield* Clock.currentTimeMillis;
						const row = db.insertConnection({
							id: ConnectionID.create(),
							workspaceId: actor.scope,
							uid,
							label: input.label ?? spec.name,
							source: "custom",
							connectorId: spec.id,
							kinds: spec.kinds,
							authType: "apikey",
							ownership,
							enabled,
							isDefault,
							clearCliDefault: isDefault && input.isDefault === true,
							allowedHosts: spec.allowedHosts,
							config: input.config ?? {},
							spec,
							now,
						});
						const subject = subjectFor(row, actor);
						const cred = db.upsertCredential({
							connectionId: row.id,
							subjectType: subject.type,
							subjectId: subject.id,
							secret: { type: "apikey", apiKey },
							status: "active",
							now,
						});
						return summarizeStored(row, cred, now);
					}),

				update: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const row = db.findConnection(actor.scope, input.ref);
						if (row === undefined) {
							const hasUnsupportedPatch =
								!input.isDefault ||
								input.uid !== undefined ||
								input.label !== undefined ||
								input.ownership !== undefined ||
								input.enabled !== undefined ||
								input.config !== undefined;
							const cliMatch = yield* findCliRef(input.ref, actor, now);
							if (cliMatch !== undefined) {
								if (hasUnsupportedPatch || cliMatch.login.summary.status !== "active") {
									return yield* new ConnectorValidationError({
										message:
											"Only active CLI logins can be made default. Manage credentials with codework auth.",
									});
								}
								db.selectCli(actor.scope, cliMatch.login.summary.connectorId, cliMatch.login.identity);
								return withDefault(cliMatch.login.summary, true);
							}
							const envMatch = findEnvRef(input.ref);
							if (envMatch !== undefined) {
								if (hasUnsupportedPatch) {
									return yield* new ConnectorValidationError({
										message:
											"Host environment connections are read-only and can only be selected as default.",
									});
								}
								const { stored } = yield* providerSources(envMatch.spec, actor, now);
								if (stored !== undefined) {
									return yield* new ConnectorValidationError({
										message: "Stored connections take precedence over host environment variables.",
									});
								}
								db.clearCliDefault(actor.scope, envMatch.spec.id);
								return withDefault(summarizeEnv(envMatch.spec, actor.scope, envMatch.found.name), true);
							}
							return yield* new ConnectionNotFoundError({
								ref: input.ref,
								message: input.ref.startsWith("cli:")
									? "CLI login no longer available"
									: `Connection "${input.ref}" not found`,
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
						if (input.isDefault === true && !(input.enabled ?? row.enabled)) {
							return yield* new ConnectorValidationError({
								message: `Disabled connection "${row.uid}" cannot be set as default`,
							});
						}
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
						const summary = summarizeStored(updated, db.getCredential(updated.id, subject.type, subject.id), now);
						const spec = specForRow(updated);
						if (isProviderConnector(spec)) {
							const { defaultId } = yield* providerSources(spec, actor, now);
							if (defaultId !== undefined) return withDefault(summary, summary.id === defaultId);
						}
						return summary;
					}),

				updateCustom: (input) =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const row = db.findConnection(actor.scope, input.ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref: input.ref,
								message: `Connection "${input.ref}" not found`,
							});
						}
						if (row.source !== "custom") {
							return yield* new ConnectorValidationError({
								message: `Connection "${row.uid}" is a catalog connection and cannot be edited as custom`,
							});
						}
						const spec = yield* compileCustomSpec(input.custom, cachedCatalog, row);
						const now = yield* Clock.currentTimeMillis;
						const updated = db.updateConnection(row.id, {
							label: input.label !== undefined ? input.label : spec.name,
							allowedHosts: spec.allowedHosts,
							spec,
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
						const row = db.findConnection(actor.scope, ref);
						if (row === undefined) {
							return yield* new ConnectionNotFoundError({
								ref,
								message: `Connection "${ref}" not found`,
							});
						}
						if (row.source !== "custom" && trimmed.length === 0) {
							return yield* new ConnectorValidationError({ message: "API key cannot be empty" });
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
							const trimmedEnterpriseUrl = input.enterpriseUrl.trim();
							if (trimmedEnterpriseUrl.length > 0 && normalizeGitHubDomain(trimmedEnterpriseUrl) === undefined) {
								return yield* new ConnectorValidationError({
									message: "Invalid GitHub Enterprise URL/domain",
								});
							}
							const now = yield* Clock.currentTimeMillis;
							db.updateConnection(row.id, {
								config: {
									...row.config,
									fields: { ...row.config.fields, enterpriseUrl: trimmedEnterpriseUrl },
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
						const cliMatch = yield* findCliRef(input.ref, actor, yield* Clock.currentTimeMillis);
						if (cliMatch !== undefined) {
							return yield* resolveCli(
								cliMatch.spec,
								cliMatch.login.summary,
								cliMatch.login.secret,
								input.targetHost,
							);
						}
						// Support resolving an ambient env projection (`env:<id>` or `<id>/env`).
						const envMatch = findEnvRef(input.ref);
						if (envMatch !== undefined) {
							const resolved = yield* resolveEnvFallback(envMatch.spec, input.targetHost);
							if (resolved !== undefined) return resolved;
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
						if (spec !== undefined) {
							const { selectedStored, login, useCli } = yield* providerSources(
								spec,
								actor,
								yield* Clock.currentTimeMillis,
							);
							if (useCli && login) return yield* resolveCli(spec, login.summary, login.secret);
							if (selectedStored !== undefined) {
								return yield* resolveRowSecret(selectedStored, actor, {});
							}
							return yield* resolveEnvFallback(spec, undefined);
						}
						const customRows = db
							.listConnections(actor.scope, { kind: "provider", enabled: true })
							.filter((r) => r.source === "custom" && r.spec?.capabilities.provider?.providerId === providerId);
						const chosen = customRows.find((r) => r.isDefault) ?? customRows[0];
						if (chosen !== undefined) {
							return yield* resolveRowSecret(chosen, actor, {});
						}
						return undefined;
					}),

				mcpConnections: () =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const rows = db.listConnections(actor.scope, { kind: "mcp" });
						const out: Array<Connector.McpConnection> = [];
						for (const row of rows) {
							const spec = specForRow(row);
							const mcp = spec?.capabilities.mcp;
							if (spec === undefined || mcp === undefined) continue;
							const subject = subjectFor(row, actor);
							const summary = summarizeStored(row, db.getCredential(row.id, subject.type, subject.id), now);
							const account = summary.accountLabel ?? (row.label !== spec.name ? row.label : undefined);
							out.push({
								uid: row.uid,
								connectorId: row.connectorId,
								name: spec.name,
								// The provider's account name, else a label the person gave it.
								...(account === undefined ? {} : { account }),
								isDefault: row.isDefault,
								enabled: row.enabled,
								status: summary.status,
								url: mcp.url,
								transport: mcp.transport ?? "http",
								exposure: row.config.mcp?.exposure ?? mcp.defaultExposure ?? "eager",
								authType: row.authType,
								...(row.authType === "apikey" && spec.auth.apikey?.inject !== undefined
									? { inject: spec.auth.apikey.inject }
									: {}),
								allowedHosts: row.allowedHosts,
								createdAt: row.createdAt,
							});
						}
						return out.toSorted((a, b) => a.createdAt - b.createdAt);
					}),

				listProviderStates: () =>
					Effect.gen(function* () {
						const actor = yield* Actor.Current;
						const now = yield* Clock.currentTimeMillis;
						const states: Array<Connector.ProviderConnectionState> = [];
						for (const spec of Object.values(cachedCatalog.connectors)) {
							const providerId = spec.capabilities.provider?.providerId;
							if (providerId === undefined) continue;
							const { selectedStored, login, useCli, env: found } = yield* providerSources(spec, actor, now);
							if (useCli && login) {
								const { summary, secret } = login;
								states.push({
									providerId,
									connectorId: spec.id,
									uid: summary.uid,
									authType: "oauth",
									status: summary.status,
									sourceLabel: summary.sourceLabel,
									...(secret.apiEndpoint ? { apiEndpoint: secret.apiEndpoint } : {}),
									...(secret.availableModelIds !== undefined
										? { availableModelIds: secret.availableModelIds }
										: {}),
								});
								continue;
							}
							const chosen = selectedStored;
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
						const seenCustom = new Set<string>();
						for (const row of db.listConnections(actor.scope, { kind: "provider", enabled: true })) {
							if (row.source !== "custom" || row.spec === undefined) continue;
							const provider = row.spec.capabilities.provider;
							if (provider === undefined || seenCustom.has(provider.providerId)) continue;
							seenCustom.add(provider.providerId);
							const subject = subjectFor(row, actor);
							const cred = db.getCredential(row.id, subject.type, subject.id);
							const summary = summarizeStored(row, cred, now);
							states.push({
								providerId: provider.providerId,
								connectorId: row.connectorId,
								uid: row.uid,
								name: row.label ?? row.spec.name,
								...(row.spec.icon !== undefined ? { icon: row.spec.icon } : {}),
								source: "custom",
								...(provider.protocol !== undefined ? { protocol: provider.protocol } : {}),
								...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
								...(provider.models !== undefined ? { models: provider.models } : {}),
								...(provider.headers !== undefined ? { headers: provider.headers } : {}),
								...(provider.options !== undefined ? { options: provider.options } : {}),
								...(provider.providerOptions !== undefined
									? { providerOptions: provider.providerOptions }
									: {}),
								...(provider.providerOptionsKey !== undefined
									? { providerOptionsKey: provider.providerOptionsKey }
									: {}),
								authType: row.authType,
								status: summary.status,
								sourceLabel: summary.sourceLabel,
							});
						}
						return states;
					}),
			};

			return { db, cli, disposeVault, service };
		}),
		({ db, cli, disposeVault }) =>
			disposeVault.pipe(
				Effect.andThen(cli.dispose),
				Effect.andThen(Effect.promise(() => settlePendingOAuthRefreshes())),
				Effect.ensuring(Effect.sync(() => db.close())),
			),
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
