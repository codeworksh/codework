/* @effect-diagnostics nodeBuiltinImport:off -- the suite spawns the real server and inspects SQLite in a temp dir. */
import { Effect, Layer } from "effect";
import { RpcClient } from "effect/rpc";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import {
	Contract,
	DEFAULT_PREFS,
	type DockDefault,
	type PaneDock,
	type PaneNode,
	type Tab,
} from "@codeworksh/contract";
import * as Db from "../src/db.ts";
import * as Migrations from "../src/migrations.ts";
import { appProtocol, ready, type Ready } from "./fixtures/apps.ts";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "codework-shell-"));
let server: ChildProcess;
let started: Ready;

const emptyDock = (size: number): PaneDock => ({
	opened: false,
	size,
	panes: [{ tabs: [], ratio: 1 }],
	focused: 0,
});

const pane = (id: string, address: string, title?: string): PaneNode => ({
	_tag: "pane",
	id,
	kind: address.startsWith("codework://session/") ? "session:main" : "shell:newtab",
	address,
	...(title === undefined ? {} : { title }),
	rp: emptyDock(360),
	bp: emptyDock(240),
});

async function start() {
	server = spawn(process.execPath, ["--conditions=development", entry], {
		env: { ...process.env, CODEWORK_DATABASE: join(home, "app.db"), CODEWORK_HOME_DIR: home },
		stdio: ["ignore", "pipe", "inherit"],
	});
	started = await ready(server);
}

async function stop() {
	const exited = new Promise((resolve) => server.once("exit", resolve));
	server.kill("SIGKILL");
	await exited;
}

beforeAll(start, 20_000);

afterAll(async () => {
	await stop();
	rmSync(home, { recursive: true, force: true });
});

const protocol = () => appProtocol(started);

it("tabs, dock, and prefs round-trip across restart with >9 tabs and pinned prefix normalization", async () => {
	const steps = await Effect.gen(function* () {
		const rpc = yield* RpcClient.make(Contract.Api);
		const emptyTabs = yield* rpc["tabs.list"]();
		const emptyDockList = yield* rpc["dock.list"]();
		const emptyPrefs = yield* rpc["prefs.get"]();

		// Create 11 tabs (> old MAX = 9), with a split layout and pinned tabs mixed in.
		const tabs: Array<Tab> = [];
		for (let i = 0; i < 11; i++) {
			const id = `tab-${i}`;
			const p1 = pane(`p-${i}-a`, `codework://session/ses_${i}`, `Repo / Session ${i}`);
			const layout: Contract.LayoutNode =
				i === 2
					? {
							_tag: "split",
							direction: "horizontal",
							ratios: [0.5, 0.5],
							children: [p1, pane(`p-${i}-b`, "codework://newtab")],
						}
					: p1;
			tabs.push({
				id,
				pos: i,
				pinned: i === 5 || i === 10,
				...(i === 1 ? { label: "Custom Label" } : {}),
				layout,
				focused: p1.id,
				...(i === 2 ? { zoomed: { paneId: p1.id, target: "pane" } } : {}),
			});
		}

		const afterBatch = yield* rpc["tabs.batch"]({
			upserts: tabs,
			deletes: [],
			order: tabs.map((t) => t.id),
		});

		// Single-tab upsert updates label & zoomed.
		const updatedTab: Tab = { ...afterBatch[3]!, label: "Renamed", zoomed: undefined };
		yield* rpc["tabs.put"](updatedTab);

		// Invalid focused pane fails with Server.TabError.
		const badFocused = yield* rpc["tabs.put"]({ ...updatedTab, focused: "missing-pane" }).pipe(Effect.flip);

		// Delete one tab in batch.
		const afterDelete = yield* rpc["tabs.batch"]({
			upserts: [],
			deletes: ["tab-4"],
		});

		// Dock defaults and prefs.
		const sessionDock: DockDefault = {
			context: "session",
			rp: {
				opened: true,
				size: 380,
				panes: [{ tabs: ["changes:main"], active: "changes:main", ratio: 1 }],
				focused: 0,
			},
			bp: emptyDock(220),
		};
		yield* rpc["dock.put"](sessionDock);
		const docks = yield* rpc["dock.list"]();

		const savedPrefs: Contract.Prefs = {
			...DEFAULT_PREFS,
			activeTabId: "tab-5",
			theme: "light",
			lpWidth: 250,
			dockOverrides: { "changes:main": "bottom" },
		};
		yield* rpc["prefs.put"](savedPrefs);
		const readPrefs = yield* rpc["prefs.get"]();

		return {
			emptyTabs,
			emptyDockList,
			emptyPrefs,
			afterBatch,
			badFocused: { tag: badFocused._tag, message: badFocused.message },
			afterDelete,
			docks,
			readPrefs,
		};
	}).pipe(Effect.scoped, Effect.provide(protocol()), Effect.runPromise);

	expect(steps.emptyTabs).toEqual([]);
	expect(steps.emptyDockList).toEqual([]);
	expect(steps.emptyPrefs).toBeNull();
	expect(steps.afterBatch).toHaveLength(11);
	// Pinned tabs moved to contiguous prefix 0..1.
	expect(steps.afterBatch.slice(0, 2).map((t) => [t.id, t.pos, t.pinned])).toEqual([
		["tab-5", 0, true],
		["tab-10", 1, true],
	]);
	expect(steps.afterBatch.slice(2).every((t, idx) => !t.pinned && t.pos === idx + 2)).toBe(true);
	expect(steps.badFocused.tag).toBe("Server.TabError");
	expect(steps.afterDelete).toHaveLength(10);
	expect(steps.docks).toHaveLength(1);
	expect(steps.readPrefs?.theme).toBe("light");

	// Survives restart intact.
	await stop();
	await start();
	const afterRestart = await Effect.gen(function* () {
		const rpc = yield* RpcClient.make(Contract.Api);
		return {
			tabs: yield* rpc["tabs.list"](),
			docks: yield* rpc["dock.list"](),
			prefs: yield* rpc["prefs.get"](),
		};
	}).pipe(Effect.scoped, Effect.provide(protocol()), Effect.runPromise);

	expect(afterRestart.tabs).toHaveLength(10);
	expect(afterRestart.tabs[0]?.pinned).toBe(true);
	expect(afterRestart.tabs[3]?.label).toBe("Renamed");
	expect(afterRestart.docks).toEqual(steps.docks);
	expect(afterRestart.prefs).toEqual(steps.readPrefs);

	await expect(
		`${JSON.stringify({ tabs: afterRestart.tabs.map((t) => ({ id: t.id, pos: t.pos, pinned: t.pinned, label: t.label })), docks: afterRestart.docks, prefs: afterRestart.prefs, badFocused: steps.badFocused }, null, "\t")}\n`,
	).toMatchFileSnapshot("./__artifacts__/shell.json");
}, 30_000);

it("2_shell migration preserves machine, device, and non-widget kv while dropping v1 widget state", async () => {
	const dir = mkdtempSync(join(tmpdir(), "codework-mig2-"));
	const dbPath = join(dir, "app.db");
	try {
		// Boot at 1_init only and populate v1 rows.
		const v1Only: Migrations.MigrationRecord = { "1_init": Migrations.migrations["1_init"]! };
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { record: v1Only, announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);

		const db = new DatabaseSync(dbPath);
		db.prepare('INSERT INTO device (key) VALUES (\'{"kty":"OKP"}\')').run();
		db.prepare("INSERT INTO kv (package, key, value, updated) VALUES ('app', 'widget/foo', '1', 1)").run();
		db.prepare("INSERT INTO kv (package, key, value, updated) VALUES ('app', 'draft/thr_1', '\"hi\"', 1)").run();
		db.prepare(
			"INSERT INTO tab (id, bit, pos, name, layout, mfact, auto, created) VALUES ('old', 0, 0, 'Main', 'tile', 0.6, 0, 1)",
		).run();
		db.prepare(
			"INSERT INTO widget (id, kind, tags, tile_pos, focus_pos, pinned, props, created) VALUES ('w1', 'notes', 1, 0, 0, 0, '{}', 1)",
		).run();
		db.close();

		// Upgrade with full migrations (includes 2_shell).
		await Effect.gen(function* () {
			yield* Layer.build(Db.layer(dbPath, { announceProgress: false }));
		}).pipe(Effect.scoped, Effect.runPromise);

		const after = new DatabaseSync(dbPath);
		const tables = (
			after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
				name: string;
			}>
		).map((r) => r.name);
		expect(tables).not.toContain("widget");
		expect(tables).toContain("tab");
		expect(tables).toContain("dock");
		expect(tables).toContain("prefs");
		expect(after.prepare("SELECT key FROM device").all()).toHaveLength(1);
		expect(after.prepare("SELECT id FROM machine WHERE id = 'local'").all()).toHaveLength(1);
		expect(after.prepare("SELECT key FROM kv ORDER BY key").all()).toEqual([{ key: "draft/thr_1" }]);
		expect(after.prepare("SELECT id FROM tab").all()).toEqual([]);
		after.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 20_000);
