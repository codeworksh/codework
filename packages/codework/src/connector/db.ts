/* @effect-diagnostics nodeBuiltinImport:off -- machine-local connections store uses node:sqlite and 0600 file permissions. */
/* @effect-diagnostics preferSchemaOverJson:off -- SQLite columns store JSON payloads validated at boundary. */
/* @effect-diagnostics schemaSync:off -- synchronous node:sqlite rows decode immediately inside transactions. */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	ConnectionConfig,
	ConnectionID,
	type ConnectorKind,
	type ConnectorSource,
	ConnectorSpec,
	type CredentialStatus,
	DEFAULT_CONNECTOR_CATALOG,
	type Ownership,
	type StoredAuthType,
	formatUid,
} from "@codeworksh/schema/connector";
import { Schema } from "effect";

const decodeConfig = Schema.decodeUnknownSync(ConnectionConfig);
const decodeSpec = Schema.decodeUnknownSync(ConnectorSpec);

export type SubjectType = "app" | "user";

export interface StoredApiKeySecret {
	readonly type: "apikey";
	readonly apiKey: string;
}

export interface StoredOAuthClient {
	readonly clientId: string;
	readonly clientSecret?: string | undefined;
	readonly tokenEndpoint?: string | undefined;
	readonly authorizeEndpoint?: string | undefined;
	readonly resource?: string | undefined;
}

export interface StoredOAuthSecret {
	readonly type: "oauth";
	readonly accessToken: string;
	readonly refreshToken?: string | undefined;
	readonly expiresAt?: number | undefined;
	readonly tokenType?: string | undefined;
	readonly scopes?: ReadonlyArray<string> | undefined;
	readonly accountId?: string | undefined;
	readonly accountLabel?: string | undefined;
	readonly apiEndpoint?: string | undefined;
	readonly enterpriseUrl?: string | undefined;
	readonly availableModelIds?: ReadonlyArray<string> | undefined;
	readonly client?: StoredOAuthClient | undefined;
}

export type StoredSecret = StoredApiKeySecret | StoredOAuthSecret;

export interface ConnectionRow {
	readonly id: ConnectionID;
	readonly workspaceId: string;
	readonly uid: string;
	readonly label: string | undefined;
	readonly source: ConnectorSource;
	readonly connectorId: string;
	readonly kinds: ReadonlyArray<ConnectorKind>;
	readonly authType: StoredAuthType;
	readonly ownership: Ownership;
	readonly enabled: boolean;
	readonly isDefault: boolean;
	readonly allowedHosts: ReadonlyArray<string>;
	readonly config: ConnectionConfig;
	readonly spec: ConnectorSpec | undefined;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface CredentialRow {
	readonly connectionId: ConnectionID;
	readonly subjectType: SubjectType;
	readonly subjectId: string;
	readonly secret: StoredSecret;
	readonly status: CredentialStatus;
	readonly lastError: string | undefined;
	readonly expiresAt: number | undefined;
	readonly updatedAt: number;
}

interface RawConnectionRow {
	id: string;
	workspace_id: string;
	uid: string;
	label: string | null;
	source: string;
	connector_id: string;
	kinds: string;
	auth_type: string;
	ownership: string;
	enabled: number;
	is_default: number;
	allowed_hosts: string;
	config: string;
	spec: string | null;
	created_at: number;
	updated_at: number;
}

interface RawCredentialRow {
	connection_id: string;
	subject_type: string;
	subject_id: string;
	secret: string;
	status: string;
	last_error: string | null;
	expires_at: number | null;
	updated_at: number;
}

const parseJsonArray = (raw: string): ReadonlyArray<string> => {
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
};

const parseKinds = (raw: string): ReadonlyArray<ConnectorKind> =>
	parseJsonArray(raw).filter(
		(item): item is ConnectorKind => item === "provider" || item === "mcp" || item === "integration",
	);

const parseConfig = (raw: string): ConnectionConfig => {
	try {
		return decodeConfig(JSON.parse(raw));
	} catch {
		return {};
	}
};

const parseSpec = (raw: string | null): ConnectorSpec | undefined => {
	if (raw === null) return undefined;
	try {
		return decodeSpec(JSON.parse(raw));
	} catch {
		return undefined;
	}
};

const toConnectionRow = (raw: RawConnectionRow): ConnectionRow => ({
	id: ConnectionID.from(raw.id),
	workspaceId: raw.workspace_id,
	uid: raw.uid,
	label: raw.label ?? undefined,
	source: raw.source === "custom" ? "custom" : "catalog",
	connectorId: raw.connector_id,
	kinds: parseKinds(raw.kinds),
	authType: raw.auth_type === "oauth" ? "oauth" : "apikey",
	ownership: raw.ownership === "personal" ? "personal" : "shared",
	enabled: raw.enabled !== 0,
	isDefault: raw.is_default !== 0,
	allowedHosts: parseJsonArray(raw.allowed_hosts),
	config: parseConfig(raw.config),
	spec: parseSpec(raw.spec),
	createdAt: raw.created_at,
	updatedAt: raw.updated_at,
});

const toCredentialRow = (raw: RawCredentialRow): CredentialRow => ({
	connectionId: ConnectionID.from(raw.connection_id),
	subjectType: raw.subject_type === "user" ? "user" : "app",
	subjectId: raw.subject_id,
	secret: JSON.parse(raw.secret) as StoredSecret,
	status:
		raw.status === "active" ||
		raw.status === "not_connected" ||
		raw.status === "expired" ||
		raw.status === "revoked" ||
		raw.status === "error"
			? raw.status
			: "active",
	lastError: raw.last_error ?? undefined,
	expiresAt: raw.expires_at ?? undefined,
	updatedAt: raw.updated_at,
});

export const connectionsDbPath = (home: string): string => join(home, "connections.db");

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connection (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  uid           TEXT NOT NULL,
  label         TEXT,
  source        TEXT NOT NULL DEFAULT 'catalog',
  connector_id  TEXT NOT NULL,
  kinds         TEXT NOT NULL,
  auth_type     TEXT NOT NULL,
  ownership     TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  is_default    INTEGER NOT NULL DEFAULT 0,
  allowed_hosts TEXT NOT NULL,
  config        TEXT NOT NULL DEFAULT '{}',
  spec          TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (workspace_id, uid)
);

CREATE INDEX IF NOT EXISTS idx_connection_workspace ON connection(workspace_id);
CREATE INDEX IF NOT EXISTS idx_connection_connector ON connection(workspace_id, connector_id);

CREATE TABLE IF NOT EXISTS credential (
  connection_id TEXT NOT NULL REFERENCES connection(id) ON DELETE CASCADE,
  subject_type  TEXT NOT NULL,
  subject_id    TEXT NOT NULL,
  secret        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  last_error    TEXT,
  expires_at    INTEGER,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (connection_id, subject_type, subject_id)
);
`;

export interface InsertConnectionInput {
	readonly id: ConnectionID;
	readonly workspaceId: string;
	readonly uid: string;
	readonly label?: string | undefined;
	readonly source: ConnectorSource;
	readonly connectorId: string;
	readonly kinds: ReadonlyArray<ConnectorKind>;
	readonly authType: StoredAuthType;
	readonly ownership: Ownership;
	readonly enabled: boolean;
	readonly isDefault: boolean;
	readonly allowedHosts: ReadonlyArray<string>;
	readonly config: ConnectionConfig;
	readonly spec?: ConnectorSpec | undefined;
	readonly now: number;
}

export interface UpdateConnectionInput {
	readonly uid?: string | undefined;
	readonly label?: string | null | undefined;
	readonly ownership?: Ownership | undefined;
	readonly enabled?: boolean | undefined;
	readonly isDefault?: boolean | undefined;
	readonly allowedHosts?: ReadonlyArray<string> | undefined;
	readonly config?: ConnectionConfig | undefined;
	readonly spec?: ConnectorSpec | undefined;
	readonly now: number;
}

/**
 * Machine-local SQLite store for workspace connections and secrets (`<home>/connections.db`).
 */
export class ConnectionsDb {
	readonly path: string;
	private readonly db: DatabaseSync;

	constructor(filePath: string) {
		this.path = filePath;
		if (filePath !== ":memory:") {
			mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
		}
		this.db = new DatabaseSync(filePath);
		if (filePath !== ":memory:") {
			try {
				chmodSync(filePath, 0o600);
			} catch {
				// Best-effort on filesystems that ignore POSIX mode bits.
			}
		}
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA busy_timeout = 5000;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.db.exec(MIGRATION_V1);
		this.setMetaIfMissing("schema_version", "1");
	}

	close(): void {
		this.db.close();
	}

	getMeta(key: string): string | undefined {
		const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
		return row?.value;
	}

	setMeta(key: string, value: string): void {
		this.db
			.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	private setMetaIfMissing(key: string, value: string): void {
		this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)").run(key, value);
	}

	withImmediateTx<A>(fn: () => A): A {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failure after a failed transaction.
			}
			throw error;
		}
	}

	listConnections(
		workspaceId: string,
		filter: {
			readonly kind?: ConnectorKind | undefined;
			readonly connectorId?: string | undefined;
			readonly enabled?: boolean | undefined;
		} = {},
	): ReadonlyArray<ConnectionRow> {
		const clauses = ["workspace_id = ?"];
		const params: Array<string | number> = [workspaceId];
		if (filter.connectorId !== undefined) {
			clauses.push("connector_id = ?");
			params.push(filter.connectorId);
		}
		if (filter.enabled !== undefined) {
			clauses.push("enabled = ?");
			params.push(filter.enabled ? 1 : 0);
		}
		const sql = `SELECT * FROM connection WHERE ${clauses.join(" AND ")} ORDER BY is_default DESC, created_at ASC`;
		const rows = (this.db.prepare(sql).all(...params) as unknown as Array<RawConnectionRow>).map(toConnectionRow);
		if (filter.kind === undefined) return rows;
		return rows.filter((row) => row.kinds.includes(filter.kind!));
	}

	findConnection(workspaceId: string, ref: string): ConnectionRow | undefined {
		const row = this.db
			.prepare("SELECT * FROM connection WHERE workspace_id = ? AND (id = ? OR uid = ?) LIMIT 1")
			.get(workspaceId, ref, ref) as unknown as RawConnectionRow | undefined;
		return row === undefined ? undefined : toConnectionRow(row);
	}

	findConnectionById(id: string): ConnectionRow | undefined {
		const row = this.db.prepare("SELECT * FROM connection WHERE id = ? LIMIT 1").get(id) as unknown as
			| RawConnectionRow
			| undefined;
		return row === undefined ? undefined : toConnectionRow(row);
	}

	insertConnection(input: InsertConnectionInput): ConnectionRow {
		this.withImmediateTx(() => {
			if (input.isDefault) {
				this.db
					.prepare("UPDATE connection SET is_default = 0 WHERE workspace_id = ? AND connector_id = ?")
					.run(input.workspaceId, input.connectorId);
			}
			this.db
				.prepare(
					`INSERT INTO connection (
						id, workspace_id, uid, label, source, connector_id, kinds,
						auth_type, ownership, enabled, is_default, allowed_hosts,
						config, spec, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					input.id,
					input.workspaceId,
					input.uid,
					input.label ?? null,
					input.source,
					input.connectorId,
					JSON.stringify(input.kinds),
					input.authType,
					input.ownership,
					input.enabled ? 1 : 0,
					input.isDefault ? 1 : 0,
					JSON.stringify(input.allowedHosts),
					JSON.stringify(input.config),
					input.spec === undefined ? null : JSON.stringify(input.spec),
					input.now,
					input.now,
				);
		});
		return this.findConnectionById(input.id)!;
	}

	updateConnection(id: string, input: UpdateConnectionInput): ConnectionRow | undefined {
		return this.withImmediateTx(() => {
			const existing = this.findConnectionById(id);
			if (existing === undefined) return undefined;
			if (input.isDefault === true) {
				this.db
					.prepare("UPDATE connection SET is_default = 0 WHERE workspace_id = ? AND connector_id = ? AND id != ?")
					.run(existing.workspaceId, existing.connectorId, id);
			}
			const nextUid = input.uid ?? existing.uid;
			const nextLabel = input.label === undefined ? (existing.label ?? null) : input.label;
			const nextOwnership = input.ownership ?? existing.ownership;
			const nextEnabled = input.enabled === undefined ? existing.enabled : input.enabled;
			const nextDefault = input.isDefault === undefined ? existing.isDefault : input.isDefault;
			const nextAllowedHosts = input.allowedHosts === undefined ? existing.allowedHosts : input.allowedHosts;
			const nextConfig = input.config === undefined ? existing.config : input.config;
			const nextSpec = input.spec === undefined ? existing.spec : input.spec;
			this.db
				.prepare(
					`UPDATE connection
					 SET uid = ?, label = ?, ownership = ?, enabled = ?, is_default = ?, allowed_hosts = ?, config = ?, spec = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextUid,
					nextLabel,
					nextOwnership,
					nextEnabled ? 1 : 0,
					nextDefault ? 1 : 0,
					JSON.stringify(nextAllowedHosts),
					JSON.stringify(nextConfig),
					nextSpec === undefined ? null : JSON.stringify(nextSpec),
					input.now,
					id,
				);
			return this.findConnectionById(id);
		});
	}

	/**
	 * Deleting the Default makes the oldest remaining connection of its connector the Default, an
	 * enabled one first: the person deleting it sees the badge move, and a connector with connections
	 * never has none.
	 */
	deleteConnection(id: string): boolean {
		return this.withImmediateTx(() => {
			const existing = this.findConnectionById(id);
			const info = this.db.prepare("DELETE FROM connection WHERE id = ?").run(id);
			if (info.changes === 0 || existing === undefined || !existing.isDefault) return info.changes > 0;
			const next = this.db
				.prepare(
					"SELECT id FROM connection WHERE workspace_id = ? AND connector_id = ? ORDER BY enabled DESC, created_at ASC LIMIT 1",
				)
				.get(existing.workspaceId, existing.connectorId) as { id: string } | undefined;
			if (next !== undefined) this.db.prepare("UPDATE connection SET is_default = 1 WHERE id = ?").run(next.id);
			return true;
		});
	}

	getCredential(connectionId: string, subjectType: SubjectType, subjectId: string): CredentialRow | undefined {
		const row = this.db
			.prepare("SELECT * FROM credential WHERE connection_id = ? AND subject_type = ? AND subject_id = ? LIMIT 1")
			.get(connectionId, subjectType, subjectId) as unknown as RawCredentialRow | undefined;
		return row === undefined ? undefined : toCredentialRow(row);
	}

	upsertCredential(input: {
		readonly connectionId: string;
		readonly subjectType: SubjectType;
		readonly subjectId: string;
		readonly secret: StoredSecret;
		readonly status?: CredentialStatus | undefined;
		readonly lastError?: string | undefined;
		readonly expiresAt?: number | undefined;
		readonly now: number;
	}): CredentialRow {
		this.db
			.prepare(
				`INSERT INTO credential (connection_id, subject_type, subject_id, secret, status, last_error, expires_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(connection_id, subject_type, subject_id) DO UPDATE SET
				   secret = excluded.secret,
				   status = excluded.status,
				   last_error = excluded.last_error,
				   expires_at = excluded.expires_at,
				   updated_at = excluded.updated_at`,
			)
			.run(
				input.connectionId,
				input.subjectType,
				input.subjectId,
				JSON.stringify(input.secret),
				input.status ?? "active",
				input.lastError ?? null,
				input.expiresAt ?? null,
				input.now,
			);
		return this.getCredential(input.connectionId, input.subjectType, input.subjectId)!;
	}

	markCredentialStatus(
		connectionId: string,
		subjectType: SubjectType,
		subjectId: string,
		status: CredentialStatus,
		lastError: string | undefined,
		now: number,
	): void {
		this.db
			.prepare(
				`UPDATE credential SET status = ?, last_error = ?, updated_at = ?
				 WHERE connection_id = ? AND subject_type = ? AND subject_id = ?`,
			)
			.run(status, lastError ?? null, now, connectionId, subjectType, subjectId);
	}

	deleteCredential(connectionId: string, subjectType: SubjectType, subjectId: string): boolean {
		const info = this.db
			.prepare("DELETE FROM credential WHERE connection_id = ? AND subject_type = ? AND subject_id = ?")
			.run(connectionId, subjectType, subjectId);
		return info.changes > 0;
	}

	/**
	 * Non-destructive one-time import of existing `<home>/aikit/auth.json` Codex / Copilot OAuth logins
	 * into the `local` workspace so existing users stay signed in when upgrading to connections.db.
	 */
	importLegacyAikitAuth(authFile: string | undefined, now: number): void {
		if (authFile === undefined || !existsSync(authFile)) return;
		if (this.getMeta("legacy_aikit_imported") === "1") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(authFile, "utf-8"));
		} catch {
			return;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
		const entries = parsed as Record<string, unknown>;

		const importOne = (
			legacyKey: "openai-codex" | "github-copilot",
			connectorId: "com.openai.codex" | "com.github.copilot",
		) => {
			const raw = entries[legacyKey];
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
			const record = raw as Record<string, unknown>;
			if (typeof record["access"] !== "string" || record["access"].length === 0) return;
			const spec = DEFAULT_CONNECTOR_CATALOG.connectors[connectorId];
			if (spec === undefined) return;
			const uid = formatUid(connectorId, "default");
			if (this.findConnection("local", uid) !== undefined) return;
			const id = ConnectionID.create();
			const existingSame = this.listConnections("local", { connectorId });
			const enterpriseUrl = typeof record["enterpriseUrl"] === "string" ? record["enterpriseUrl"] : undefined;
			this.insertConnection({
				id,
				workspaceId: "local",
				uid,
				label: spec.name,
				source: "catalog",
				connectorId,
				kinds: spec.kinds,
				authType: "oauth",
				ownership: "personal",
				enabled: true,
				isDefault: existingSame.length === 0,
				allowedHosts: spec.allowedHosts,
				config: enterpriseUrl ? { fields: { enterpriseUrl } } : {},
				now,
			});
			const expires = typeof record["expires"] === "number" && record["expires"] > 0 ? record["expires"] : undefined;
			const availableModelIds = Array.isArray(record["availableModelIds"])
				? record["availableModelIds"].filter((m): m is string => typeof m === "string")
				: undefined;
			const secret: StoredOAuthSecret = {
				type: "oauth",
				accessToken: record["access"],
				...(typeof record["refresh"] === "string" && record["refresh"].length > 0
					? { refreshToken: record["refresh"] }
					: {}),
				...(expires !== undefined ? { expiresAt: expires } : {}),
				...(typeof record["accountId"] === "string" ? { accountId: record["accountId"] } : {}),
				...(typeof record["apiEndpoint"] === "string" ? { apiEndpoint: record["apiEndpoint"] } : {}),
				...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
				...(availableModelIds !== undefined ? { availableModelIds } : {}),
			};
			this.upsertCredential({
				connectionId: id,
				subjectType: "user",
				subjectId: "local",
				secret,
				status: "active",
				...(expires !== undefined ? { expiresAt: expires } : {}),
				now,
			});
		};

		importOne("openai-codex", "com.openai.codex");
		importOne("github-copilot", "com.github.copilot");
		this.setMeta("legacy_aikit_imported", "1");
	}
}
