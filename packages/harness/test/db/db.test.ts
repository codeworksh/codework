import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";
import path from "node:path";
import { describe, expect } from "vite-plus/test";
import * as Database from "../../src/db/db.ts";
import { ProjectRow, SpaceRow } from "../../src/db/schema.sql.ts";
import { SandboxInstance } from "../../src/sandbox/instance.ts";
import * as SandboxStore from "../../src/sandbox/store.ts";
import { AbsolutePath } from "../../src/schema.ts";
import { testEffect } from "../utils/effect.ts";

const layer = Layer.unwrap(
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const dir = yield* fs.makeTempDirectoryScoped();
		return Database.layer(path.join(dir, "test.db"));
	}),
).pipe(Layer.provide(NodeFileSystem.layer));

const { effect: it } = testEffect(layer);

// `:memory:` must behave like any other database — the node:sqlite client keeps
// a single connection per layer, so the data survives transactions. (The
// previous libsql client swapped connections inside `transaction()`, which
// silently replaced an in-memory database with an empty one.)
const { effect: memoryIt } = testEffect(Database.layer(":memory:"));

// Model-encoded queries shared by the tests; column names derive from the
// camelCase field names via the client's name transforms.
const queries = (sql: SqlClient.SqlClient) => ({
	insertProject: Database.SqlSchema.void({
		Request: ProjectRow.insert,
		execute: (row) => sql`INSERT INTO project ${sql.insert(row)}`,
	}),
	findProject: Database.SqlSchema.findOneOption({
		Request: ProjectRow.fields.id,
		Result: ProjectRow,
		execute: (id) => sql`SELECT * FROM project WHERE id = ${id}`,
	}),
	insertSpace: Database.SqlSchema.void({
		Request: SpaceRow.insert,
		execute: (row) => sql`INSERT INTO space ${sql.insert(row)}`,
	}),
	selectSpaces: Database.SqlSchema.findAll({
		Request: ProjectRow.fields.id,
		Result: SpaceRow,
		execute: (projectId) => sql`SELECT * FROM space WHERE project_id = ${projectId} ORDER BY id`,
	}),
});

// Spaces are foreign-keyed to sandbox, so a namespace has to exist
// before anything can claim to live in it. Registering here keeps these tests
// about the schema rather than about the Controller.
const instanceId = (id: string) => SandboxInstance.ID.make(id);
// Row models carry the namespace as an Option, since NULL is the host.
const instance = (id: string) => SandboxInstance.toField(instanceId(id));

const space = (input: {
	readonly id: string;
	readonly projectId: string;
	readonly location: string;
	readonly kind: SpaceRow["kind"];
	readonly env: string;
}) =>
	SpaceRow.insert.makeEffect({
		id: input.id,
		projectId: input.projectId,
		location: AbsolutePath.make(input.location),
		kind: input.kind,
		env: instance(input.env),
		status: "active",
		// Nothing here takes a revision, so the store is still at 0.
		rev: 0,
	});

const registerInstances = (...ids: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const store = yield* SandboxStore.make;
		yield* Effect.forEach(ids, (id) =>
			store.register({ id: instanceId(id), driver: "memory", kind: "virtual", ownership: "managed" }),
		);
	});

describe("Database", () => {
	describe("migrations", () => {
		memoryIt(
			"applies the migrations and creates their tables",
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const applied = yield* sql<{ migrationId: number; name: string }>`
					SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
				`;
				expect(applied.map((row) => `${row.migrationId}_${row.name}`)).toEqual([
					"1_init",
					"2_document_thread_indexes",
					"3_multimodal_usage",
					"4_thread_stop_seq",
				]);
				const tables = yield* sql<{ name: string }>`
					SELECT name FROM sqlite_master
					WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'effect_sql_migrations'
					ORDER BY name
				`;
				expect(tables.map((row) => row.name)).toEqual([
					"boot",
					"document",
					"entry",
					"event",
					"inbox",
					"mcp_account",
					"multimodal_usage",
					"part",
					"project",
					"project_mcp",
					"removed",
					"revision",
					"sandbox",
					"sequence",
					"session",
					"session_mcp",
					"space",
					"space_state",
					"store",
					"tally",
					"thread",
					"usage",
				]);
			}),
		);

		memoryIt(
			"uses indexes for document lookups and thread/session ordering",
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const explain = (query: string) =>
					sql
						.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
						.pipe(Effect.map((rows) => rows.map((row) => row.detail)));

				const findLive = yield* explain(
					"SELECT * FROM document WHERE thread_id = 'thr_1' AND kind = 'agent' AND retired_seq IS NULL",
				);
				expect(findLive).toContain("SEARCH document USING INDEX document_thread_idx (thread_id=? AND kind=?)");

				const ofThread = yield* explain(
					"SELECT * FROM document WHERE thread_id = 'thr_1' AND retired_seq IS NULL ORDER BY created_seq",
				);
				expect(ofThread).toContain("SEARCH document USING INDEX document_thread_idx (thread_id=?)");

				const allThreads = yield* explain("SELECT * FROM thread ORDER BY updated_at DESC");
				expect(allThreads).toContain("SCAN thread USING INDEX thread_updated_idx");
				expect(allThreads.some((line) => line.includes("TEMP B-TREE"))).toBe(false);

				const sessionThreads = yield* explain(
					"SELECT * FROM thread WHERE session_id = 'ses_1' ORDER BY updated_at DESC",
				);
				expect(sessionThreads).toContain("SEARCH thread USING INDEX thread_session_idx (session_id=?)");
				expect(sessionThreads.some((line) => line.includes("TEMP B-TREE"))).toBe(false);

				const openThreads = yield* explain("SELECT * FROM thread WHERE run_state <> 'idle' ORDER BY updated_at");
				expect(openThreads).toContain("SCAN thread USING INDEX thread_updated_idx");
				expect(openThreads.some((line) => line.includes("TEMP B-TREE"))).toBe(false);

				const allSessions = yield* explain(
					"SELECT s.* FROM session s ORDER BY (SELECT MAX(t.updated_at) FROM thread t WHERE t.session_id = s.id) DESC",
				);
				expect(allSessions).toContain("SEARCH t USING COVERING INDEX thread_session_idx (session_id=?)");

				const spaceSessions = yield* explain(
					"SELECT s.* FROM session s WHERE s.space_id = 'spc_1' ORDER BY (SELECT MAX(t.updated_at) FROM thread t WHERE t.session_id = s.id) DESC",
				);
				expect(spaceSessions).toContain("SEARCH s USING INDEX session_space_idx (space_id=?)");
				expect(spaceSessions).toContain("SEARCH t USING COVERING INDEX thread_session_idx (session_id=?)");

				const projectSessions = yield* explain(
					"SELECT s.* FROM session s JOIN space p ON p.id = s.space_id WHERE p.project_id = 'prj_1' ORDER BY (SELECT MAX(t.updated_at) FROM thread t WHERE t.session_id = s.id) DESC",
				);
				expect(projectSessions).toContain("SEARCH p USING INDEX space_project_idx (project_id=?)");
				expect(projectSessions).toContain("SEARCH s USING INDEX session_space_idx (space_id=?)");
				expect(projectSessions).toContain("SEARCH t USING COVERING INDEX thread_session_idx (session_id=?)");
			}),
		);
	});

	describe("models", () => {
		it(
			"enforces foreign keys, one row per place, and one primary per env",
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const db = queries(sql);
				yield* registerInstances("sandbox-1", "sandbox-2", "sandbox-orphan");

				const orphan = yield* space({
					id: "orphan",
					projectId: "missing-project",
					location: "/workspace/orphan",
					kind: "plain",
					env: "sandbox-orphan",
				});
				const orphanExit = yield* db.insertSpace(orphan).pipe(Effect.exit);
				expect(orphanExit._tag).toBe("Failure");

				yield* db.insertProject(
					yield* ProjectRow.insert.makeEffect({ id: "project-1", name: "codework", status: "active", rev: 0 }),
				);
				yield* db.insertSpace(
					yield* space({
						id: "space-1",
						projectId: "project-1",
						location: "/workspace/codework",
						kind: "primary",
						env: "sandbox-1",
					}),
				);

				// The same path in a different sandbox is a different place, so it
				// registers independently — and may be that env's primary.
				const otherEnv = yield* space({
					id: "space-2",
					projectId: "project-1",
					location: "/workspace/codework",
					kind: "primary",
					env: "sandbox-2",
				});
				const otherEnvExit = yield* db.insertSpace(otherEnv).pipe(Effect.exit);
				expect(otherEnvExit._tag).toBe("Success");

				// The same path in the same sandbox is a genuine duplicate.
				const duplicate = yield* space({
					id: "space-3",
					projectId: "project-1",
					location: "/workspace/codework",
					kind: "copy",
					env: "sandbox-1",
				});
				const duplicateExit = yield* db.insertSpace(duplicate).pipe(Effect.exit);
				expect(duplicateExit._tag).toBe("Failure");

				// A second primary in the same (project, env) is refused.
				const secondPrimary = yield* space({
					id: "space-4",
					projectId: "project-1",
					location: "/workspace/codework-clone",
					kind: "primary",
					env: "sandbox-1",
				});
				const secondPrimaryExit = yield* db.insertSpace(secondPrimary).pipe(Effect.exit);
				expect(secondPrimaryExit._tag).toBe("Failure");
			}),
		);

		it(
			"restricts deleting a project that still has spaces",
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const db = queries(sql);
				yield* registerInstances("sandbox-1", "sandbox-2", "sandbox-orphan");

				yield* db.insertProject(
					yield* ProjectRow.insert.makeEffect({ id: "project-1", name: "codework", status: "active", rev: 0 }),
				);
				yield* db.insertSpace(
					yield* space({
						id: "space-1",
						projectId: "project-1",
						location: "/workspace/codework",
						kind: "primary",
						env: "sandbox-1",
					}),
				);

				const exit = yield* sql`DELETE FROM project WHERE id = ${"project-1"}`.pipe(Effect.exit);
				expect(exit._tag).toBe("Failure");
				expect(yield* db.selectSpaces("project-1")).toHaveLength(1);
			}),
		);
	});

	describe(":memory:", () => {
		memoryIt(
			"keeps an in-memory database intact across transactions",
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const db = queries(sql);
				yield* registerInstances("sandbox-1", "sandbox-2", "sandbox-orphan");

				yield* db.insertProject(
					yield* ProjectRow.insert.makeEffect({ id: "project-1", name: "codework", status: "active", rev: 0 }),
				);

				yield* sql.withTransaction(
					Effect.gen(function* () {
						// transactions are statement-based (BEGIN/COMMIT on the same
						// connection), so crossing an async boundary is fine — the
						// old drizzle wrapper had to forbid this
						yield* Effect.promise(() => Promise.resolve());
						yield* db.insertProject(
							yield* ProjectRow.insert.makeEffect({ id: "project-2", name: "widget", status: "active", rev: 0 }),
						);
					}),
				);

				const rows = yield* sql`SELECT id FROM project ORDER BY id`;
				expect(rows.map((row) => row.id)).toEqual(["project-1", "project-2"]);
			}),
		);

		memoryIt(
			"rolls back a failed transaction without losing the database",
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const db = queries(sql);
				yield* registerInstances("sandbox-1", "sandbox-2", "sandbox-orphan");

				yield* db.insertProject(
					yield* ProjectRow.insert.makeEffect({ id: "project-1", name: "codework", status: "active", rev: 0 }),
				);

				const exit = yield* sql
					.withTransaction(
						Effect.gen(function* () {
							yield* db.insertProject(
								yield* ProjectRow.insert.makeEffect({
									id: "project-2",
									name: "widget",
									status: "active",
									rev: 0,
								}),
							);
							// duplicate primary key forces the transaction to fail
							yield* db.insertProject(
								yield* ProjectRow.insert.makeEffect({
									id: "project-1",
									name: "dupe",
									status: "active",
									rev: 0,
								}),
							);
						}),
					)
					.pipe(Effect.exit);
				expect(exit._tag).toBe("Failure");

				const rows = yield* sql`SELECT id FROM project`;
				expect(rows.map((row) => row.id)).toEqual(["project-1"]);
			}),
		);
	});
});
