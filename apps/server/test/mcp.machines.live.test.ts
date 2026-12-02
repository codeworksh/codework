/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs CodeWork servers on OrbStack Linux machines. */
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import "../../../packages/harness/test/utils/env.ts";
import { available, ensure, machine, type Machine } from "./machines/orb.ts";

/*
 * MCP layers live on the machine that runs the session: three CodeWork servers on OrbStack Linux
 * machines, each with its own connection vault and its own Project Settings and This Session layers,
 * driven from the Mac. The same project mcp.json names Linear on every machine; each resolves it
 * against its own vault only, and an edit on one machine never shows on another.
 */

const machines = [machine("cw-a"), machine("cw-b"), machine("cw-c")] as const;
const [a] = machines;

/** Linear connections each machine holds: two, one, none. */
const vaults: Record<string, ReadonlyArray<string>> = { "cw-a": ["work", "side"], "cw-b": ["solo"], "cw-c": [] };

const project = (cw: Machine) => `${cw.cwHome}/../mcp-demo`;

const prepare = async (cw: Machine) => {
	await cw.stop("KILL").catch(() => undefined);
	await cw.wipe();
	const dir = project(cw);
	await cw.sh(
		`rm -rf ${dir} && mkdir -p ${dir}/.codework && cd ${dir} && git init -q && echo demo > README.md && git add -A && git -c user.email=t@t -c user.name=t commit -qm init`,
	);
	await cw.sh(
		`cat > ${dir}/.codework/mcp.json`,
		JSON.stringify({ mcpServers: { linear: { connector: "app.linear" } } }),
	);
	await cw.start();
};

/** A session in the project on `cw`, its machine's Linear connections, and the session's view. */
const seed = (cw: Machine) =>
	cw.run((rpc) =>
		Effect.gen(function* () {
			for (const slug of vaults[cw.name] ?? []) {
				const made = yield* rpc["connections.create"]({ connector: "app.linear", slug, authType: "apikey" });
				yield* rpc["connections.setApiKey"]({ ref: made.uid, apiKey: `lin_api_${cw.name}_${slug}` });
			}
			const dir = yield* Effect.promise(() => cw.sh(`cd ${project(cw)} && pwd -P`));
			const created = yield* rpc["session.create"]({ directory: dir.trim(), hostDir: dir.trim() as never });
			return { sessionId: created.session.id, projectId: created.session.project?.id ?? "" };
		}),
	);

const linearOf = (view: {
	readonly rows: ReadonlyArray<{
		readonly slot: string;
		readonly on: boolean;
		readonly connection?: string | undefined;
		readonly state?: string | undefined;
		readonly accounts: ReadonlyArray<{ readonly uid: string }>;
	}>;
}) => {
	const row = view.rows.find((one) => one.slot === "app.linear");
	return row === undefined
		? null
		: {
				on: row.on,
				connection: row.connection ?? null,
				state: row.state ?? null,
				accounts: row.accounts.map((one) => one.uid),
			};
};

describe.skipIf(!available)("mcp layers across machines", () => {
	beforeAll(async () => {
		await Promise.all(machines.map((cw) => ensure(cw.name)));
		await Promise.all(machines.map((cw) => cw.setup()));
		await Promise.all(machines.map(prepare));
	}, 2_400_000);

	afterAll(async () => {
		await Promise.all(machines.map((cw) => cw.stop("KILL").catch(() => undefined)));
	}, 120_000);

	it("each machine resolves its own vault and layers, and an edit on one never reaches another", async () => {
		const seeded = await Promise.all(machines.map(seed));
		const onA = seeded[0]!;

		// On cw-a only: Project Settings runs Linear on the side account; This Session switches it off.
		await a.run((rpc) =>
			Effect.gen(function* () {
				yield* rpc["mcp.edit"]({
					projectId: onA.projectId,
					edit: { _tag: "account", connector: "app.linear", connection: "app.linear/side" },
				});
				yield* rpc["mcp.edit"]({
					sessionId: onA.sessionId as never,
					edit: { _tag: "switch", slot: "app.linear", on: false },
				});
			}),
		);

		const views = await Promise.all(
			machines.map((cw, index) =>
				cw.run((rpc) => rpc["mcp.view"]({ sessionId: seeded[index]!.sessionId as never })),
			),
		);
		const artifact = Object.fromEntries(
			machines.map((cw, index) => {
				const view = views[index]!;
				return [
					cw.name,
					{
						project: { layer: view.project.layer, linear: linearOf(view.project) },
						session: {
							layer: view.session?.layer ?? null,
							linear: view.session === undefined ? null : linearOf(view.session),
						},
					},
				];
			}),
		);

		expect(artifact["cw-a"]?.project.linear).toEqual({
			on: true,
			connection: "app.linear/side",
			state: "connected",
			accounts: ["app.linear/work", "app.linear/side"],
		});
		expect(artifact["cw-a"]?.session.linear?.on).toBe(false);
		expect(artifact["cw-b"]?.project.linear).toEqual({
			on: true,
			connection: "app.linear/solo",
			state: "connected",
			accounts: ["app.linear/solo"],
		});
		expect(artifact["cw-b"]?.project.layer).toEqual({ off: [], added: [], account: {} });
		expect(artifact["cw-c"]?.project.linear).toEqual({
			on: true,
			connection: null,
			state: "not_connected",
			accounts: [],
		});
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/mcp.machines.json",
		);
	}, 300_000);
});
