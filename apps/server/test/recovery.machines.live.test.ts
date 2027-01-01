/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs a CodeWork server on an OrbStack Linux machine. */
import { Effect, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { Session } from "../../../packages/harness/src/effect.ts";
import { testModel } from "../../../packages/harness/test/fixtures/model.ts";
import { snapshot as match, waitFor } from "./fixtures/apps.ts";
import { available, ensure, machine, orb } from "./machines/orb.ts";

/*
 * Durable runs across real failures of a real computer: the fixture CodeWork server (scripted model)
 * runs on the OrbStack machine cw-a while the suite SIGKILLs it, shuts the whole machine down,
 * crash-loops it, and cuts and throttles its network. What the store holds is read inside the
 * machine with sqlite3; `recovery.machines.<name>.json` records the log and the rows across each
 * failure, with log positions named by the event at them.
 */

const cw = machine("cw-a");
const work = `${cw.cwHome}/work`;
type Ids = { readonly sessionId: string; readonly threadId: string };
type Row = Record<string, unknown>;

/**
 * Waits until the Mac reaches the server: after the machine boots, OrbStack takes up to a minute to
 * route `<name>.orb.local` to it again.
 */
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

/** A fresh store, with retries fast and many so a crash loop is the host's, not the request's. */
const fresh = async (overrides: Record<string, unknown> = {}) => {
	await cw.net("restore");
	await cw.net("fast");
	await cw.stop("KILL");
	await cw.wipe();
	await cw.sh(
		// No provider is configured on the machine, so settings name the model the scripted server answers as.
		`mkdir -p ${work} && printf '%s' '${JSON.stringify({ model: testModel, retry: { maxRetries: 10, baseDelayMs: 10, maxDelayMs: 1000 }, server: { allowInsecureHttp: true }, ...overrides })}' > ${cw.cwHome}/settings.jsonc`,
	);
	await cw.start();
	await reachable();
};

const create = () =>
	cw.run((rpc) =>
		rpc["session.create"]({ directory: work }).pipe(
			Effect.map((created): Ids => ({ sessionId: created.session.id, threadId: created.id })),
		),
	);

const prompt = (ids: Ids, text: string, options: { delivery?: "steer" | "followUp"; id?: string } = {}) =>
	cw.run((rpc) =>
		rpc["thread.prompt"]({
			sessionId: Session.SessionSchema.ID.make(ids.sessionId),
			threadId: Session.ThreadSchema.ID.make(ids.threadId),
			text,
			...(options.delivery === undefined ? {} : { delivery: options.delivery }),
			...(options.id === undefined ? {} : { id: Session.SessionMessageSchema.ID.make(options.id) }),
		}),
	);

const ref = (ids: Ids) => ({
	sessionId: Session.SessionSchema.ID.make(ids.sessionId),
	threadId: Session.ThreadSchema.ID.make(ids.threadId),
});
const idle = (ids: Ids) => cw.run((rpc) => rpc["thread.wait"](ref(ids)));
const queue = (ids: Ids) =>
	cw.run((rpc) => rpc["thread.queue"](ref(ids)).pipe(Effect.map(({ entries }) => entries.map((one) => one.text))));

type Event = { readonly seq: number; readonly type: string; readonly data: Row };

/** The session's durable log, read in the machine; the type without its version. */
const events = async (ids: Ids): Promise<Array<Event>> =>
	(await cw.sql(`SELECT seq, type, data FROM event WHERE aggregate_id = '${ids.sessionId}' ORDER BY seq`)).map(
		(row) => ({
			seq: Number(row["seq"]),
			type: (row["type"] as string).replace(/\.\d+$/, ""),
			data: JSON.parse(row["data"] as string) as Row,
		}),
	);

const textOf = (data: Row) =>
	((data["prompt"] as { parts?: ReadonlyArray<{ text?: string }> } | undefined)?.parts ?? [])
		.map((part) => part.text ?? "")
		.join("");

const shown = new Set([
	"session.prompt.admitted",
	"session.prompt.promoted",
	"session.prompt.updated",
	"session.execution.started",
	"session.execution.succeeded",
	"session.execution.failed",
	"session.execution.stopping",
	"session.execution.interrupted",
	"session.run.failed",
	"session.llm.started",
	"session.llm.failed",
]);

/** What an event says, without ids, times or messages that carry them. */
const describeEvent = (event: Event) => {
	const { type, data } = event;
	if (type === "session.prompt.admitted" || type === "session.prompt.promoted")
		return `${type} ${data["delivery"] as string} "${textOf(data)}"`;
	if (type === "session.prompt.updated") return `${type} ${(data["delivery"] as string | undefined) ?? ""}`.trim();
	if (type === "session.execution.started") return `${type} resumed=${String(data["resumed"] as boolean)}`;
	if (type === "session.execution.interrupted" || type === "session.run.failed")
		return `${type} ${data["reason"] as string}`;
	return type;
};

const count = (log: ReadonlyArray<Event>, type: string) => log.filter((event) => event.type === type).length;

/** The thread's row and its prompts, log positions named by the event at them. */
const rows = async (ids: Ids) => {
	const log = await events(ids);
	const at = (seq: unknown) => {
		if (seq === null || seq === undefined || seq === 0) return null;
		const event = log.find((one) => one.seq === Number(seq));
		return event === undefined ? `unmatched ${seq as number}` : describeEvent(event);
	};
	const [thread] = await cw.sql(
		`SELECT head, restarts, run_state, run_outcome, run_error FROM thread WHERE id = '${ids.threadId}'`,
	);
	const prompts = await cw.sql(
		`SELECT data, delivery, admitted_seq, tail, promoted_seq FROM inbox WHERE thread_id = '${ids.threadId}' ORDER BY admitted_seq`,
	);
	const head = Number(thread!["head"]);
	return {
		head: at(head),
		restarts: thread!["restarts"],
		runState: thread!["run_state"],
		outcome: thread!["run_outcome"],
		error: thread!["run_error"] === null ? null : (JSON.parse(thread!["run_error"] as string) as Row),
		prompts: prompts.map((row) => ({
			text: textOf({ prompt: JSON.parse(row["data"] as string) }),
			delivery: row["delivery"],
			tail: at(row["tail"]),
			promoted: at(row["promoted_seq"]),
			runnable: row["promoted_seq"] === null && Number(row["tail"]) > head,
		})),
	};
};

/** The lifecycle part of the log, in order. */
const lifecycle = async (ids: Ids) =>
	(await events(ids)).filter((event) => shown.has(event.type)).map((event) => describeEvent(event));

/** Waits until the log holds `n` events of `type`, and returns it. */
const logged = (ids: Ids, type: string, n = 1, timeout = 120_000) =>
	waitFor(
		async () => {
			const log = await events(ids);
			return count(log, type) >= n ? log : undefined;
		},
		`${n} × ${type}`,
		timeout,
	);

/** Waits until the thread's request is out, as the store records it. */
const inFlight = (ids: Ids, timeout = 120_000) =>
	waitFor(
		async () => {
			const [row] = await cw.sql(`SELECT run_state, attempt FROM thread WHERE id = '${ids.threadId}'`);
			return row?.["run_state"] === "running" && row["attempt"] !== null ? row : undefined;
		},
		"the request in flight",
		timeout,
	);

const attemptOf = async (ids: Ids) => {
	const [row] = await cw.sql(`SELECT attempt FROM thread WHERE id = '${ids.threadId}'`);
	return row?.["attempt"] ?? null;
};

/** Gives a server that just started time to resume what it owes, then says what ran since `from`. */
const settledSince = async (ids: Ids, from: number) => {
	await new Promise((resolve) => setTimeout(resolve, 3_000));
	await idle(ids);
	return (await events(ids)).filter((event) => event.seq > from && shown.has(event.type)).map(describeEvent);
};

const lastSeq = async (ids: Ids) => (await events(ids)).at(-1)?.seq ?? 0;

const releases = async (n: number) => {
	for (let step = 0; step < n; step++) await cw.release();
};

const snapshot = (name: string, artifact: unknown) => match(`recovery.machines.${name}`, artifact);

const describeMachines = available ? describe : describe.skip;

describeMachines("durable runs across real machine failures", () => {
	beforeAll(async () => {
		await ensure(cw.name);
		await cw.setup();
	}, 1_800_000);

	afterAll(async () => {
		await cw.net("fast").catch(() => undefined);
		await cw.net("restore").catch(() => undefined);
		await cw.stop("KILL").catch(() => undefined);
	}, 120_000);

	it("1. a host SIGKILLed mid-request is swept as a crash, resumed with one restart, and finishes", async () => {
		await fresh();
		const ids = await create();
		const steps: Array<{ step: string } & Awaited<ReturnType<typeof rows>>> = [];
		const record = async (step: string) => steps.push({ step, ...(await rows(ids)) });

		await prompt(ids, "gate");
		await inFlight(ids);
		await record("in flight");
		await cw.stop("KILL");
		await record("killed");

		await cw.start();
		await logged(ids, "session.execution.started", 2);
		await inFlight(ids);
		await record("resumed");
		// Entering retry backoff reset restarts to 0 and advanced to attempt 2.
		expect(steps.at(-1)).toMatchObject({ restarts: 0, runState: "running" });
		expect(await attemptOf(ids)).toBe(2);
		// The resumed request is the scripted `gate` again: one step at once, four held.
		await releases(4);
		await logged(ids, "session.execution.succeeded");
		await idle(ids);
		await record("finished");

		expect(steps.at(-1)).toMatchObject({ restarts: 0, outcome: "succeeded" });
		const log = await lifecycle(ids);
		expect(log).toContain("session.execution.interrupted crash");
		expect(log).toContain("session.execution.started resumed=true");
		await snapshot("crash", { log, steps });
	}, 300_000);

	it("2. a machine shut down mid-request and booted again resumes the run, its queue intact", async () => {
		await fresh();
		const ids = await create();
		const steps: Array<{ step: string } & Awaited<ReturnType<typeof rows>>> = [];
		const record = async (step: string) => steps.push({ step, ...(await rows(ids)) });

		await prompt(ids, "gate");
		await inFlight(ids);
		await prompt(ids, "after the boot", { delivery: "followUp" });
		await record("in flight");

		const init = () => cw.sh("ps -o lstart= -p 1");
		const bootedAt = await init();
		await orb(["stop", cw.name], { timeout: 300_000 });
		const machines = JSON.parse(await orb(["list", "--format", "json"])) as Array<{ name: string; state: string }>;
		expect(machines.find((one) => one.name === cw.name)?.state).toBe("stopped");
		await orb(["start", cw.name], { timeout: 300_000 });
		expect(await init()).not.toBe(bootedAt);
		// A boot starts nothing: the server runs only once start.sh starts it.
		expect((await cw.sh(`pgrep -f '[f]ixtures/codework.ts' || true`)).trim()).toBe("");
		await cw.sh(`rm -f $HOME/cw.pid`);
		await record("booted");
		const ended = steps.at(-1)!.error as { reason?: string } | null;

		await cw.start();
		await reachable();
		await logged(ids, "session.execution.started", 2);
		await inFlight(ids);
		await record("resumed");
		const resumedAttempt = await attemptOf(ids);
		await releases(4);
		await logged(ids, "session.execution.succeeded", 2, 120_000);
		await waitFor(async () => ((await queue(ids)).length === 0 ? true : undefined), "the follow-up to run", 120_000);
		await idle(ids);
		await record("finished");

		// A shutdown that published its own end resends attempt 1 uncounted; one the OS cut off first is a
		// crash that enters retry backoff (resetting restarts to 0) and sends attempt 2.
		const reason = ended === null ? "crash" : ended.reason;
		expect(["shutdown", "crash"]).toContain(reason);
		expect(steps.find((step) => step.step === "resumed")).toMatchObject({ restarts: 0 });
		expect(resumedAttempt).toBe(reason === "shutdown" ? 1 : 2);
		const finished = steps.at(-1)!;
		expect(finished).toMatchObject({ restarts: 0, outcome: "succeeded" });
		expect(finished.prompts.map((one) => [one.text, one.promoted !== null])).toEqual([
			["gate", true],
			["after the boot", true],
		]);
		await snapshot("shutdown", { reason, log: await lifecycle(ids), steps });
	}, 900_000);

	it("3. a user stop parks the queue: a SIGKILL and restart run nothing, the next prompt runs it all", async () => {
		await fresh();
		const ids = await create();
		const steps: Array<{ step: string } & Awaited<ReturnType<typeof rows>>> = [];
		const record = async (step: string) => steps.push({ step, ...(await rows(ids)) });

		await prompt(ids, "hold");
		await inFlight(ids);
		await prompt(ids, "after the stop", { delivery: "followUp" });
		await cw.run((rpc) => rpc["thread.interrupt"](ref(ids)));
		await logged(ids, "session.execution.interrupted");
		await idle(ids);
		await record("stopped");
		const stopped = steps.at(-1)!;
		expect(stopped.head).toBe("session.execution.interrupted user");
		expect(stopped.prompts.find((one) => one.text === "after the stop")).toMatchObject({ runnable: false });

		const before = await lastSeq(ids);
		await cw.stop("KILL");
		await cw.start();
		expect(await settledSince(ids, before)).toEqual([]);
		expect(await queue(ids)).toEqual(["after the stop"]);
		await record("restarted");

		await prompt(ids, "next");
		await waitFor(async () => ((await queue(ids)).length === 0 ? true : undefined), "the queue to run", 120_000);
		await idle(ids);
		await record("next prompt");
		const ran = (await lifecycle(ids)).filter((line) => line.startsWith("session.prompt.promoted"));
		// The parked follow-up and the new steer go in together, in the order they were sent.
		expect(ran).toEqual([
			'session.prompt.promoted steer "hold"',
			'session.prompt.promoted followUp "after the stop"',
			'session.prompt.promoted steer "next"',
		]);
		await snapshot("stop", { log: await lifecycle(ids), steps });
	}, 300_000);

	it("4. a host that keeps dying without progress ends at restartLimit: its follow-up stays parked across another restart", async () => {
		const limit = 3;
		await fresh({ restartLimit: limit });
		const ids = await create();
		const steps: Array<{ step: string } & Awaited<ReturnType<typeof rows>>> = [];
		const record = async (step: string) => steps.push({ step, ...(await rows(ids)) });

		// `bash-loop` re-issues a long-running tool call every turn so each kill happens mid-tool (no progress).
		await prompt(ids, "bash-loop sleep 20");
		await logged(ids, "session.llm.ended", 1);
		await prompt(ids, "parked by the loop", { delivery: "followUp" });
		for (let started = 1; started <= limit; started++) {
			await logged(ids, "session.llm.ended", started);
			await cw.stop("KILL");
			await cw.start();
		}
		await logged(ids, "session.run.failed");
		await idle(ids);
		await record("crash loop");
		const looped = steps.at(-1)!;
		expect(looped.error).toMatchObject({ _tag: "runFailed", reason: "crashloop" });
		expect(looped.head).toBe("session.run.failed crashloop");
		expect(looped.prompts.find((one) => one.text === "parked by the loop")).toMatchObject({ runnable: false });

		const before = await lastSeq(ids);
		await cw.stop("KILL");
		await cw.start();
		expect(await settledSince(ids, before)).toEqual([]);
		await record("restarted");

		await prompt(ids, "next");
		await waitFor(async () => ((await queue(ids)).length === 0 ? true : undefined), "the queue to run", 120_000);
		await idle(ids);
		await record("next prompt");
		expect(steps.at(-1)).toMatchObject({ restarts: 0, outcome: "succeeded" });
		const log = await lifecycle(ids);
		expect(count(await events(ids), "session.llm.started")).toBe(limit + 1);
		await snapshot("crashloop", { log, steps });
	}, 900_000);

	it("5. a cut network leaves the run going; a retried prompt id lands once; the client catches up, also on a slow link", async () => {
		await fresh();
		const ids = await create();
		const steps: Array<{ step: string } & Awaited<ReturnType<typeof rows>>> = [];
		const record = async (step: string) => steps.push({ step, ...(await rows(ids)) });
		const sent = Session.SessionMessageSchema.ID.create();

		await prompt(ids, "gate", { id: sent });
		await inFlight(ids);
		await cw.net("cut");
		const unreachable = await cw
			.run((rpc) => rpc["thread.info"](ref(ids)))
			.then(
				() => false,
				() => true,
			);
		expect(unreachable).toBe(true);

		// Inside the machine, over loopback: a follow-up, and the held reply let through.
		await cw.drive([["thread.prompt", { ...ref(ids), text: "sent while cut", delivery: "followUp" }]]);
		await releases(4);
		await logged(ids, "session.execution.succeeded", 2, 120_000);
		await waitFor(
			async () => ((await rows(ids)).prompts.every((one) => one.promoted !== null) ? true : undefined),
			"the follow-up to run",
			120_000,
		);
		await record("cut");
		await cw.net("restore");

		// The client never heard back about its prompt before the cut; retrying it is the same prompt.
		await prompt(ids, "gate", { id: sent });
		await idle(ids);
		await record("retried");
		const log = await events(ids);
		expect(
			log.filter((event) => event.type === "session.prompt.admitted" && event.data["messageId"] === sent),
		).toHaveLength(1);
		expect(steps.at(-1)!.prompts).toEqual(steps.at(-2)!.prompts);

		const succeeded = count(await events(ids), "session.execution.succeeded");
		await cw.net("slow");
		await prompt(ids, "on a slow link");
		await logged(ids, "session.execution.succeeded", succeeded + 1);
		await idle(ids);
		const caught = await cw.run((rpc) =>
			rpc["session.log"]({ sessionId: Session.SessionSchema.ID.make(ids.sessionId) }).pipe(
				Stream.runCollect,
				Effect.map((items) => Array.from(items).filter((item) => item.type !== "log.synced").length),
			),
		);
		await cw.net("fast");
		await record("slow link");
		expect(caught).toBe((await events(ids)).length);
		await snapshot("network", { unreachable, log: await lifecycle(ids), steps });
	}, 600_000);

	it("6. progress-based restart reset and deferred steers survive repeated SIGKILLs beyond restartLimit", async () => {
		// `restartLimit: 2` is lower than `maxRetries: 3`: crashing once per attempt must reset restarts
		// on retry progress and keep the queued steer deferred until the recovered request answers.
		await fresh({ restartLimit: 2, retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 1000 } });
		const ids = await create();
		const steps: Array<{ step: string; attempt: unknown } & Awaited<ReturnType<typeof rows>>> = [];
		const record = async (step: string) => steps.push({ step, attempt: await attemptOf(ids), ...(await rows(ids)) });

		await prompt(ids, "gate");
		await inFlight(ids);
		await prompt(ids, "steer while streaming", { delivery: "steer" });
		await record("attempt 1 in flight");

		// Crash on attempt 1 and attempt 2: both enter retry backoff (resetting restarts), and steer stays queued.
		for (let nextAttempt = 2; nextAttempt <= 3; nextAttempt++) {
			await cw.stop("KILL");
			await cw.start();
			await logged(ids, "session.llm.started", nextAttempt);
			await inFlight(ids);
			await record(`attempt ${nextAttempt} in flight`);
			const current = steps.at(-1)!;
			expect(current.attempt).toBe(nextAttempt);
			expect(current.restarts).toBe(0);
			// Steer queued during attempt 1 must NOT be promoted before the recovered request answers.
			expect(current.prompts.find((one) => one.text === "steer while streaming")?.promoted).toBeNull();
		}

		// Let attempt 3 finish: `gate` completes, then the deferred steer promotes at the next run's final boundary.
		await releases(4);
		await logged(ids, "session.execution.succeeded", 2);
		await idle(ids);
		await record("finished");

		const finished = steps.at(-1)!;
		expect(finished).toMatchObject({ restarts: 0, outcome: "succeeded", attempt: null });
		expect(finished.prompts.map((one) => [one.text, one.promoted !== null])).toEqual([
			["gate", true],
			["steer while streaming", true],
		]);
		const log = await lifecycle(ids);
		expect(log).not.toContain("session.run.failed crashloop");
		// Verify steer promotion happened strictly AFTER attempt 3 started (`llm.started` #3).
		const thirdStart = log.map((e, i) => (e === "session.llm.started" ? i : -1)).filter((i) => i >= 0)[2]!;
		const steerPromoted = log.indexOf('session.prompt.promoted steer "steer while streaming"');
		expect(steerPromoted).toBeGreaterThan(thirdStart);
		await snapshot("progress-steer", { log, steps });
	}, 600_000);

	it("7. SIGKILL mid sequential tool batch resumes pending calls, and maxTurns survives SIGKILL to end as turn_limit", async () => {
		await fresh({ maxTurns: 2 });
		const ids = await create();
		const marker1 = `${work}/batch-first`;
		const marker2 = `${work}/batch-second`;

		// Part A: 2-tool sequential batch killed while tool 1 runs -> tool 1 aborted (never re-run), tool 2 runs on resume!
		await prompt(ids, `bash-pair echo ran >> ${marker1} && sleep 30 ||| echo second_ran > ${marker2}`);
		await waitFor(
			async () => ((await cw.sh(`[ -f ${marker1} ] && echo yes || echo no`)).trim() === "yes" ? true : undefined),
			"first bash tool marker on VM",
			60_000,
		);
		expect((await cw.sh(`[ -f ${marker2} ] && echo yes || echo no`)).trim()).toBe("no");
		await cw.stop("KILL");

		await cw.start();
		await logged(ids, "session.execution.succeeded");
		await idle(ids);

		expect((await cw.sh(`wc -l < ${marker1}`)).trim()).toBe("1");
		expect((await cw.sh(`cat ${marker2}`)).trim()).toBe("second_ran");
		const batchParts = await cw.sql(
			`SELECT status, replay FROM part WHERE thread_id = '${ids.threadId}' AND type = 'toolCall' ORDER BY part_index`,
		);
		expect(batchParts).toEqual([
			{ status: "aborted", replay: "unsafe" },
			{ status: "completed", replay: "unsafe" },
		]);

		// Part B: maxTurns=2 survives a SIGKILL between tool-calling turns and ends with turn_limit (turns reset to 0).
		const loopMarker = `${work}/loop-count`;
		const ids2 = await create();
		await prompt(
			ids2,
			'bash-loop count=$(wc -l < loop-count 2>/dev/null || echo 0); echo x >> loop-count; [ "$count" -eq 0 ] || sleep 30',
		);
		await waitFor(
			async () => {
				const n = Number((await cw.sh(`wc -l < ${loopMarker} 2>/dev/null || echo 0`)).trim());
				return n >= 2 ? n : undefined;
			},
			"second bash-loop tool start on VM",
			60_000,
		);
		await prompt(ids2, "parked by turn limit", { delivery: "followUp" });
		await cw.stop("KILL");

		await cw.start();
		await logged(ids2, "session.run.failed");
		await idle(ids2);

		const [thread2] = await cw.sql(
			`SELECT turns, restarts, run_outcome, run_error FROM thread WHERE id = '${ids2.threadId}'`,
		);
		expect(thread2?.["turns"]).toBe(0);
		expect(thread2?.["restarts"]).toBe(0);
		expect(thread2?.["run_outcome"]).toBe("failed");
		expect(JSON.parse(String(thread2?.["run_error"]))).toMatchObject({ _tag: "runFailed", reason: "turn_limit" });
		const row2 = await rows(ids2);
		expect(row2.prompts.find((one) => one.text === "parked by turn limit")).toMatchObject({ runnable: false });
		// Total tool-calling turns committed must be exactly 2 (never 3!).
		expect(count(await events(ids2), "session.turn.ended")).toBe(2);

		await snapshot("tool-batch-and-turn-limit", {
			batchParts,
			batchLog: (await events(ids))
				.filter((e) =>
					[
						"session.execution.started",
						"session.execution.interrupted",
						"session.execution.succeeded",
						"session.tool.started",
						"session.tool.settled",
						"session.turn.ended",
					].includes(e.type),
				)
				.map((e) =>
					e.type === "session.tool.settled"
						? `${e.type} ${(e.data["part"] as Row)["status"] as string}`
						: e.type === "session.turn.ended" && e.data["recovered"] === true
							? `${e.type} recovered=true`
							: describeEvent(e),
				),
			turnLimitLog: await lifecycle(ids2),
			turnLimitRow: row2,
		});
	}, 600_000);
});
