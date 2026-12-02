import { emptyLayer, McpLayer } from "@codeworksh/schema/mcp";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

/** The soft layers and a thread's run pins, as the host stores them. */
export interface Interface {
	/** The project a session's Project Settings layer belongs to, and the host directory its files resolve at. */
	readonly owner: (
		sessionId: string,
	) => Effect.Effect<{ readonly projectId: string; readonly hostDir: string | undefined } | undefined>;
	/** The project a host directory is in: the active host space with the deepest location at or above it. */
	readonly projectAt: (directory: string) => Effect.Effect<string | undefined>;
	readonly project: (projectId: string) => Effect.Effect<McpLayer>;
	readonly setProject: (projectId: string, layer: McpLayer) => Effect.Effect<void>;
	readonly session: (sessionId: string) => Effect.Effect<McpLayer>;
	readonly setSession: (sessionId: string, layer: McpLayer) => Effect.Effect<void>;
	/** Connector → connection the thread's current run uses. */
	readonly pins: (threadId: string) => Effect.Effect<Readonly<Record<string, string>>>;
	/** Record what the run now uses; pins it already has stay. */
	readonly pin: (threadId: string, accounts: Readonly<Record<string, string>>) => Effect.Effect<void>;
	/** A fresh run picks its accounts again. */
	readonly unpin: (threadId: string) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/mcp/store/Service") {}

const LayerJson = Schema.fromJsonString(McpLayer);
const decode = Schema.decodeUnknownEffect(LayerJson);
const encode = Schema.encodeEffect(LayerJson);

/** Duplicates dropped, so a layer written twice reads the same. */
const tidy = (layer: McpLayer): McpLayer => ({
	off: [...new Set(layer.off)],
	added: [...new Set(layer.added)],
	account: layer.account,
});

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		const read = (rows: ReadonlyArray<{ readonly layer: string }>) => {
			const [first] = rows;
			return first === undefined ? Effect.succeed(emptyLayer) : decode(first.layer).pipe(Effect.orDie);
		};

		const owner = Effect.fn("McpStore.owner")(function* (sessionId: string) {
			// Result names arrive camelCased (db/db.ts).
			const [row] = yield* sql<{ projectId: string; hostDir: string | null }>`
				SELECT space.project_id, session.host_dir FROM session JOIN space ON space.id = session.space_id
				WHERE session.id = ${sessionId}
			`;
			return row === undefined ? undefined : { projectId: row.projectId, hostDir: row.hostDir ?? undefined };
		}, Effect.orDie);

		const projectAt = Effect.fn("McpStore.projectAt")(function* (directory: string) {
			const spaces = yield* sql<{ projectId: string; location: string }>`
				SELECT project_id, location FROM space WHERE env IS NULL AND status = 'active'
			`;
			const inside = spaces.filter(
				(one) => directory === one.location || directory.startsWith(`${one.location.replace(/\/$/, "")}/`),
			);
			return inside.toSorted((a, b) => b.location.length - a.location.length)[0]?.projectId;
		}, Effect.orDie);

		const project = Effect.fn("McpStore.project")(function* (projectId: string) {
			return yield* read(
				yield* sql<{ layer: string }>`SELECT layer FROM project_mcp WHERE project_id = ${projectId}`,
			);
		}, Effect.orDie);

		const setProject = Effect.fn("McpStore.setProject")(function* (projectId: string, layer: McpLayer) {
			const value = yield* encode(tidy(layer)).pipe(Effect.orDie);
			const now = yield* Clock.currentTimeMillis;
			yield* sql`
				INSERT INTO project_mcp (project_id, layer, updated_at) VALUES (${projectId}, ${value}, ${now})
				ON CONFLICT (project_id) DO UPDATE SET layer = excluded.layer, updated_at = excluded.updated_at
			`;
		}, Effect.orDie);

		const session = Effect.fn("McpStore.session")(function* (sessionId: string) {
			return yield* read(
				yield* sql<{ layer: string }>`SELECT layer FROM session_mcp WHERE session_id = ${sessionId}`,
			);
		}, Effect.orDie);

		const setSession = Effect.fn("McpStore.setSession")(function* (sessionId: string, layer: McpLayer) {
			const value = yield* encode(tidy(layer)).pipe(Effect.orDie);
			const now = yield* Clock.currentTimeMillis;
			yield* sql`
				INSERT INTO session_mcp (session_id, layer, updated_at) VALUES (${sessionId}, ${value}, ${now})
				ON CONFLICT (session_id) DO UPDATE SET layer = excluded.layer, updated_at = excluded.updated_at
			`;
		}, Effect.orDie);

		const pins = Effect.fn("McpStore.pins")(function* (threadId: string) {
			const rows = yield* sql<{ connector: string; connection: string }>`
				SELECT connector, connection FROM mcp_account WHERE thread_id = ${threadId}
			`;
			return Object.fromEntries(rows.map((row) => [row.connector, row.connection]));
		}, Effect.orDie);

		const pin = Effect.fn("McpStore.pin")(function* (threadId: string, accounts: Readonly<Record<string, string>>) {
			for (const [connector, connection] of Object.entries(accounts))
				yield* sql`
					INSERT INTO mcp_account (thread_id, connector, connection) VALUES (${threadId}, ${connector}, ${connection})
					ON CONFLICT (thread_id, connector) DO NOTHING
				`;
		}, Effect.orDie);

		const unpin = Effect.fn("McpStore.unpin")(function* (threadId: string) {
			yield* sql`DELETE FROM mcp_account WHERE thread_id = ${threadId}`;
		}, Effect.orDie);

		return Service.of({ owner, projectAt, project, setProject, session, setSession, pins, pin, unpin });
	}),
);
