/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs a CodeWork server on an OrbStack Linux machine. */
import { Effect, Fiber, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { Session } from "../../../packages/harness/src/effect.ts";
import { testModel } from "../../../packages/harness/test/fixtures/model.ts";
import { snapshot as match, waitFor } from "./fixtures/apps.ts";
import { available, ensure, machine } from "./machines/orb.ts";

/*
 * Nested tool calls end-to-end on a real Linux OrbStack machine (`cw-a`) over real WebSocket RPC:
 * - live `session.tool.nested.{started,progress,settled}` streaming via `event.subscribe`
 * - `thread.sync` filtered cleanly (zero nested events entering `thread.sync`)
 * - real nested `write` (>8 KiB), `codemode_read` -> `read`, `bash`, `model`-only rejection, unknown tool
 * - zero nested rows in SQLite `event` table, bounded `nestedCalls` persisted on parent `part.data` and in `session.log`
 * - real `thread.interrupt` over WebSocket killing an in-flight nested Linux `bash` subprocess and preserving partial `nestedCalls`
 * - real `SIGKILL` crash & restart recovery mid-nested-call
 */

const cw = machine("cw-a");
const work = `${cw.cwHome}/work`;
type Ids = { readonly sessionId: string; readonly threadId: string };
type Row = Record<string, unknown>;

const reachable = () =>
	waitFor(
		() =>
			fetch(cw.url.replace(/^ws/, "http"), { signal: AbortSignal.timeout(3_000) }).then(
				() => true,
				() => undefined,
			),
		"the server from the Mac",
		180_000,
	);

const fresh = async () => {
	await cw.net("restore");
	await cw.net("fast");
	await cw.stop("KILL");
	await cw.wipe();
	await cw.sh(
		`mkdir -p ${work} && printf '%s' '${JSON.stringify({
			model: testModel,
			retry: { maxRetries: 10, baseDelayMs: 10, maxDelayMs: 1000 },
			server: { allowInsecureHttp: true },
		})}' > ${cw.cwHome}/settings.jsonc`,
	);
	await cw.start({ CODEWORK_FIXTURE_NESTED: "1" });
	await reachable();
};

const ref = (ids: Ids) => ({
	sessionId: Session.SessionSchema.ID.make(ids.sessionId),
	threadId: Session.ThreadSchema.ID.make(ids.threadId),
});

const create = () =>
	cw.run((rpc) =>
		rpc["session.create"]({ directory: work }).pipe(
			Effect.map((created): Ids => ({ sessionId: created.session.id, threadId: created.id })),
		),
	);

const idle = (ids: Ids) => cw.run((rpc) => rpc["thread.wait"](ref(ids)));

const normalizeCallId = (id: string) => id.replace(/^call_\d+_\d+_0/, "call_root");

const normalizeNestedRecord = (record: Row) => ({
	callID: normalizeCallId(String(record["callID"])),
	parentCallId: normalizeCallId(String(record["parentCallId"])),
	name: record["name"],
	status: record["status"],
	...(record["arguments"] === undefined ? {} : { arguments: record["arguments"] }),
	...(record["argumentsBytes"] === undefined ? {} : { argumentsBytes: record["argumentsBytes"] }),
	...(record["subject"] === undefined ? {} : { subject: record["subject"] }),
	...(record["error"] === undefined ? {} : { error: record["error"] }),
});

const describeMachines = available ? describe : describe.skip;

describeMachines("nested tool calls on OrbStack machine", () => {
	beforeAll(async () => {
		await ensure(cw.name);
		await cw.setup();
	}, 1_800_000);

	afterAll(async () => {
		await cw.net("fast").catch(() => undefined);
		await cw.net("restore").catch(() => undefined);
		await cw.stop("KILL").catch(() => undefined);
	}, 120_000);

	it("1. runs nested tools on Linux, streams ephemeral nested events, isolates thread.sync, and persists bounded nestedCalls", async () => {
		await fresh();
		const ids = await create();

		const liveNested: Array<Row> = [];
		const syncTags = new Set<string>();

		// Open both `event.subscribe` and `thread.sync` over real WebSocket while running `nested-run`.
		await cw.run((rpc) =>
			Effect.gen(function* () {
				const subFiber = yield* rpc["event.subscribe"]({}).pipe(
					Stream.runForEach((envelope) =>
						Effect.sync(() => {
							if (!envelope.type.startsWith("session.tool.nested.")) return;
							const data = envelope.data as Row;
							if (data["threadId"] !== ids.threadId) return;
							liveNested.push({
								type: envelope.type,
								callID: normalizeCallId(String(data["callID"])),
								parentCallId: normalizeCallId(String(data["parentCallId"])),
								rootCallId: normalizeCallId(String(data["rootCallId"])),
								...(data["name"] === undefined ? {} : { name: data["name"] }),
								...(data["status"] === undefined ? {} : { status: data["status"] }),
								...(data["arguments"] === undefined ? {} : { arguments: data["arguments"] }),
								...(data["argumentsBytes"] === undefined ? {} : { argumentsBytes: data["argumentsBytes"] }),
								...(data["subject"] === undefined ? {} : { subject: data["subject"] }),
								...(data["error"] === undefined ? {} : { error: data["error"] }),
							});
						}),
					),
					Effect.forkChild,
				);
				const syncFiber = yield* rpc["thread.sync"](ref(ids)).pipe(
					Stream.runForEach((item) =>
						Effect.sync(() => {
							syncTags.add(item._tag);
						}),
					),
					Effect.forkChild,
				);
				yield* Effect.sleep("250 millis");
				yield* rpc["thread.prompt"]({ ...ref(ids), text: "nested-run" });
				yield* rpc["thread.wait"](ref(ids));
				yield* Effect.sleep("150 millis");
				yield* Fiber.interrupt(subFiber);
				yield* Fiber.interrupt(syncFiber);
			}),
		);

		// Real file written on Linux VM by nested `write` call.
		const fileLines = Number((await cw.sh(`wc -l < ${work}/nested-large.txt`)).trim());
		expect(fileLines).toBe(900);

		// Durable SQLite event table has zero nested rows; part row stores bounded `nestedCalls`.
		const durableEvents = (
			await cw.sql(`SELECT type FROM event WHERE aggregate_id = '${ids.sessionId}' ORDER BY seq`)
		).map((row) => String(row["type"]).replace(/\.\d+$/, ""));
		expect(durableEvents.filter((t) => t.includes("nested"))).toEqual([]);

		const parts = await cw.sql(
			`SELECT call_id, tool_name, status, data FROM part WHERE type = 'toolCall' ORDER BY part_index`,
		);
		expect(parts).toHaveLength(1);
		const stored = JSON.parse(String(parts[0]!["data"])) as {
			readonly status: string;
			readonly result: {
				readonly details?: Row;
				readonly nestedCalls?: { readonly complete: boolean; readonly calls: ReadonlyArray<Row> };
			};
		};
		expect(stored.status).toBe("completed");
		expect(stored.result.nestedCalls?.complete).toBe(false);
		expect(stored.result.nestedCalls?.calls).toHaveLength(6);

		// Verify `session.log` carries `nestedCalls` in `ToolSettled` over WebSocket RPC.
		const logNestedCount = await cw.run((rpc) =>
			rpc["session.log"]({
				sessionId: Session.SessionSchema.ID.make(ids.sessionId),
				threadId: Session.ThreadSchema.ID.make(ids.threadId),
				follow: false,
			}).pipe(
				Stream.runCollect,
				Effect.map((items) => {
					const settled = [...items].find((item) => "type" in item && item.type === "session.tool.settled") as
						| {
								readonly data?: {
									readonly part?: {
										readonly result?: { readonly nestedCalls?: { readonly calls: unknown[] } };
									};
								};
						  }
						| undefined;
					return settled?.data?.part?.result?.nestedCalls?.calls.length ?? 0;
				}),
			),
		);
		expect(logNestedCount).toBe(6);

		// `thread.sync` only received standard sync tags (never nested events).
		expect([...syncTags].every((tag) => ["Entry", "Inbox", "Delta", "Synced"].includes(tag))).toBe(true);

		await match("nested.machines.run", {
			fileLines,
			orchestrateDetails: stored.result.details,
			nestedCalls: {
				complete: stored.result.nestedCalls!.complete,
				calls: stored.result.nestedCalls!.calls.map(normalizeNestedRecord),
			},
			// Filter out volatile bash progress chunks, keep started/settled lifecycle + codemode_read progress.
			liveLifecycle: liveNested.filter((e) => e["type"] !== "session.tool.nested.progress"),
			hasProgressEvents: liveNested.some((e) => e["type"] === "session.tool.nested.progress"),
			durableToolEvents: durableEvents.filter((t) => t.includes("tool")),
		});
	}, 300_000);

	it("2. interrupts an in-flight nested Linux bash process over WebSocket and preserves partial nestedCalls", async () => {
		await fresh();
		const ids = await create();

		const settledEvents: Array<Row> = [];
		let readyForInterrupt = false;

		await cw.run((rpc) =>
			Effect.gen(function* () {
				const subFiber = yield* rpc["event.subscribe"]({}).pipe(
					Stream.runForEach((envelope) =>
						Effect.sync(() => {
							const data = envelope.data as Row;
							if (data["threadId"] !== ids.threadId) return;
							if (
								envelope.type === "session.tool.nested.progress" &&
								normalizeCallId(String(data["callID"])) === "call_root/2" &&
								JSON.stringify(data["partial"]).includes("interrupt-ready")
							) {
								readyForInterrupt = true;
							}
							if (envelope.type === "session.tool.nested.settled") {
								settledEvents.push({
									callID: normalizeCallId(String(data["callID"])),
									parentCallId: normalizeCallId(String(data["parentCallId"])),
									name: data["name"],
									status: data["status"],
									isError: data["isError"],
								});
							}
						}),
					),
					Effect.forkChild,
				);

				yield* Effect.sleep("200 millis");
				yield* rpc["thread.prompt"]({ ...ref(ids), text: "nested-interrupt" });
				yield* Effect.promise(() =>
					waitFor(() => (readyForInterrupt ? true : undefined), "nested bash interrupt-ready output", 30_000),
				);
				const ack = yield* rpc["thread.interrupt"](ref(ids));
				expect(ack.interrupted).toBe(true);
				yield* rpc["thread.wait"](ref(ids));
				yield* Effect.sleep("150 millis");
				yield* Fiber.interrupt(subFiber);
			}),
		);

		// Verify the exact nested `sleep 60` PID was killed on the Linux machine (no leaked subprocess).
		const pidState = (
			await cw.sh(`pid=$(cat ${work}/interrupt.pid) && (kill -0 "$pid" 2>/dev/null && echo alive || echo dead)`)
		).trim();
		expect(pidState).toBe("dead");

		const parts = await cw.sql(`SELECT status, data FROM part WHERE type = 'toolCall' ORDER BY part_index`);
		expect(parts).toHaveLength(1);
		const stored = JSON.parse(String(parts[0]!["data"])) as {
			readonly status: string;
			readonly result: {
				readonly content: ReadonlyArray<{ readonly text?: string }>;
				readonly nestedCalls?: { readonly complete: boolean; readonly calls: ReadonlyArray<Row> };
			};
		};
		expect(stored.status).toBe("aborted");
		expect(stored.result.content[0]?.text).toBe("Tool Execution Interrupted");
		expect(settledEvents).toEqual([
			{ callID: "call_root/1", parentCallId: "call_root", name: "bash", status: "completed", isError: false },
			{ callID: "call_root/2", parentCallId: "call_root", name: "bash", status: "aborted", isError: true },
		]);
		expect(stored.result.nestedCalls?.complete).toBe(true);
		expect(stored.result.nestedCalls?.calls.map(normalizeNestedRecord)).toEqual([
			{
				callID: "call_root/1",
				parentCallId: "call_root",
				name: "bash",
				status: "completed",
				arguments: { command: "echo before-interrupt" },
			},
			{
				callID: "call_root/2",
				parentCallId: "call_root",
				name: "bash",
				status: "aborted",
				arguments: { command: "echo $$ > interrupt.pid && echo interrupt-ready && exec sleep 60" },
			},
		]);
	}, 300_000);

	it("3. recovers cleanly after SIGKILL mid-nested-call without corrupting SQLite", async () => {
		await fresh();
		const ids = await create();

		let secondStarted = false;
		await cw.run((rpc) =>
			Effect.gen(function* () {
				const subFiber = yield* rpc["event.subscribe"]({}).pipe(
					Stream.runForEach((envelope) =>
						Effect.sync(() => {
							const data = envelope.data as Row;
							if (
								envelope.type === "session.tool.nested.started" &&
								data["threadId"] === ids.threadId &&
								normalizeCallId(String(data["callID"])) === "call_root/2"
							) {
								secondStarted = true;
							}
						}),
					),
					Effect.forkChild,
				);
				yield* Effect.sleep("200 millis");
				yield* rpc["thread.prompt"]({ ...ref(ids), text: "nested-crash" });
				yield* Effect.promise(() =>
					waitFor(() => (secondStarted ? true : undefined), "nested crash child start", 30_000),
				);
				yield* Fiber.interrupt(subFiber);
			}),
		);

		// Hard SIGKILL while the nested child bash is running.
		await cw.stop("KILL");
		// Restart server: recovery aborts the unsafe running parent call and commits cleanly.
		await cw.start({ CODEWORK_FIXTURE_NESTED: "1" });
		await reachable();
		await idle(ids);

		const parts = await cw.sql(`SELECT status FROM part WHERE type = 'toolCall'`);
		expect(parts.map((row) => row["status"])).toEqual(["aborted"]);
		const [thread] = await cw.sql(`SELECT run_state, run_outcome FROM thread WHERE id = '${ids.threadId}'`);
		expect(thread).toMatchObject({ run_state: "idle", run_outcome: "succeeded" });
	}, 300_000);
});
