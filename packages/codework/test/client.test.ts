import { EventList, EventSchema, PromptSchema, Session } from "@codeworksh/harness/effect";
import { DateTime, Effect, Exit, Queue, Stream } from "effect";
import { describe, expect, it } from "vite-plus/test";
import * as Client from "../src/server/client.ts";
import * as Envelope from "../src/server/envelope.ts";
import { type EventEnvelope } from "../src/server/envelope.ts";

/*
 * Notifications of one thread may arrive out of log order: a prompt's admission is published by the
 * RPC that sent it, a run's events by the run. A real server cannot be made to reorder them on
 * demand, so a stub delivers them in the order under test.
 */

const sessionId = Session.SessionSchema.ID.create();
const threadId = Session.ThreadSchema.ID.create();
const durable = (seq: number) => ({ aggregateId: sessionId, seq, version: 1 });

const envelope = (type: string, seq: number, data: Record<string, unknown>) =>
	Envelope.encode({
		id: EventSchema.ID.create(),
		type,
		durable: durable(seq),
		data: { sessionId, threadId, timestamp: DateTime.makeUnsafe(seq), ...data },
	} as EventSchema.Payload);

/**
 * A client whose server answers its prompt with `events` on the live stream (in the order given)
 * and stores `durableLog` (defaults to the durable events of `events`, sorted by `seq`) for
 * `session.log`.
 */
const stub = (
	events: (messageId: Session.SessionMessageSchema.ID) => ReadonlyArray<ReturnType<typeof Envelope.encode>>,
	options?: {
		readonly durableLog?: (
			messageId: Session.SessionMessageSchema.ID,
		) => ReadonlyArray<ReturnType<typeof Envelope.encode>>;
		readonly found?: boolean;
	},
) =>
	Effect.gen(function* () {
		const queue = yield* Queue.unbounded<EventEnvelope>();
		let stored: ReadonlyArray<EventEnvelope> = [];
		yield* Queue.offer(
			queue,
			yield* Envelope.encode({ id: EventSchema.ID.create(), type: Envelope.Connected.type, data: {} }),
		);
		const rpc = {
			"event.subscribe": () => Stream.fromQueue(queue),
			"thread.prompt": ({ id }: { readonly id: Session.SessionMessageSchema.ID }) =>
				Effect.gen(function* () {
					const live = yield* Effect.forEach(events(id), (next) => next).pipe(Effect.orDie);
					const durable =
						options?.durableLog === undefined
							? live
							: yield* Effect.forEach(options.durableLog(id), (next) => next).pipe(Effect.orDie);
					stored = [...durable]
						.filter((item) => item.durable !== undefined)
						.sort((a, b) => (a.durable?.seq ?? 0) - (b.durable?.seq ?? 0));
					yield* Effect.forEach(live, (one) => Queue.offer(queue, one), { discard: true });
					return { threadId };
				}),
			"thread.wait": () => Effect.void,
			"thread.message": () => Effect.succeed({ found: options?.found ?? false }),
			"session.log": ({ after }: { readonly after?: number }) =>
				Stream.fromIterable([
					...stored.filter((item) => after === undefined || (item.durable?.seq ?? 0) > after),
					{ type: "log.synced" as const },
				]),
		};
		return rpc as unknown as Client.Client;
	});

const admitted = (messageId: Session.SessionMessageSchema.ID, seq: number) =>
	envelope(EventList.PromptAdmitted.type, seq, {
		messageId,
		prompt: PromptSchema.Prompt.fromText("ours"),
		delivery: "followUp",
	});
const prompted = (messageId: Session.SessionMessageSchema.ID, seq: number) =>
	envelope(EventList.Prompted.type, seq, {
		messageId,
		prompt: PromptSchema.Prompt.fromText("prompt"),
		delivery: "followUp",
	});
const cancelled = (messageId: Session.SessionMessageSchema.ID, seq: number) =>
	envelope(EventList.PromptCancelled.type, seq, { messageId });
const started = (seq: number) => envelope(EventList.ExecutionStarted.type, seq, { resumed: false });
const succeeded = (seq: number) => envelope(EventList.ExecutionSucceeded.type, seq, {});
const failed = (seq: number, message = "their run failed") =>
	envelope(EventList.ExecutionFailed.type, seq, { error: { type: "provider", message } });

const run = (events: Parameters<typeof stub>[0], options?: Parameters<typeof stub>[1]) =>
	Effect.gen(function* () {
		const rpc = yield* stub(events, options);
		return yield* Client.run(rpc, { sessionId, threadId, text: "ours" }, () => Effect.void).pipe(Effect.exit);
	}).pipe(Effect.timeout("5 seconds"), Effect.runPromise);

const failure = (exit: Exit.Exit<void, unknown>) =>
	Exit.isFailure(exit) ? (exit.cause.reasons[0] as { readonly error?: unknown } | undefined)?.error : undefined;

describe("Client.run attribution", () => {
	// Another client's run started at 10 and failed at 12; our prompt was admitted at 11, between them.
	it("does not hang or adopt another run's failure notified before its own admission", async () => {
		const exit = await run((id) => [started(10), failed(12), admitted(id, 11)]);
		expect(failure(exit)).toMatchObject({ type: "unknown", message: "Prompt was not promoted" });
	});

	it("does not adopt another run's failure when its start is notified after the admission", async () => {
		const exit = await run((id) => [admitted(id, 11), started(10), failed(12)]);
		expect(failure(exit)).toMatchObject({ type: "unknown", message: "Prompt was not promoted" });
	});

	it("adopts the failure of the run its prompt woke, before promoting it", async () => {
		const exit = await run((id) => [admitted(id, 11), started(12), failed(13)]);
		expect(failure(exit)).toMatchObject({ type: "provider", message: "their run failed" });
	});

	it("does not adopt a later run's error when that run promoted another client's prompt", async () => {
		const other = Session.SessionMessageSchema.ID.create();
		const exit = await run((id) => [
			admitted(id, 11),
			succeeded(12),
			started(13),
			prompted(other, 14),
			failed(15, "client B failed"),
		]);
		expect(failure(exit)).toMatchObject({ type: "unknown", message: "Prompt was not promoted" });
	});

	it("recovers a successor run's pre-promotion error from session.log even when reconcile beats live delivery", async () => {
		const exit = await run((id) => [admitted(id, 11), succeeded(12)], {
			durableLog: (id) => [admitted(id, 11), succeeded(12), started(13), failed(14, "model missing")],
		});
		expect(failure(exit)).toMatchObject({ type: "provider", message: "model missing" });
	});

	it("does not adopt a later pre-promotion failure after our prompt was cancelled", async () => {
		const exit = await run((id) => [
			admitted(id, 11),
			cancelled(id, 12),
			succeeded(13),
			started(14),
			failed(15, "unrelated failure"),
		]);
		expect(failure(exit)).toMatchObject({ type: "unknown", message: "Prompt was not promoted" });
	});

	it("ignores an out-of-order terminal from before our prompt was promoted", async () => {
		const exit = await run(
			(id) => [admitted(id, 11), started(13), prompted(id, 14), failed(12, "stale error"), succeeded(15)],
			{ found: true },
		);
		expect(Exit.isSuccess(exit)).toBe(true);
	});
});
