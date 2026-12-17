import { DateTime, Effect, Option, Schema } from "effect";
import { VariantSchema } from "effect/schema";
import { SqlClient, SqlSchema } from "effect/sql";
import { InboxRow } from "../db/schema.sql.ts";
import * as Store from "../db/store.ts";
import * as Event from "../event/event.ts";
import * as EventList from "../event/list.ts";
import * as SessionMessageSchema from "../session/message/schema.ts";
import { Delivery, type MaterializedSkill, Prompt } from "../session/prompt/schema.ts";
import * as SessionSchema from "../session/schema.ts";
import * as ThreadSchema from "../thread/schema.ts";
import { DateTimeUtcFromMillis } from "../schema.ts";
import { Admitted } from "./schema.ts";

/**
 * Raised when a durable input is already past the lifecycle point being
 * projected -- a second admission of the same id, or a second promotion.
 *
 * It is a defect, not an error: projectors run inside the event commit, so
 * raising it rolls the event back and leaves the store untouched. `admit` and
 * `promote*` then recover by reading the row that won.
 */
export class LifecycleConflict extends Schema.TaggedError<LifecycleConflict>()("Inbox.LifecycleConflict", {
	id: SessionMessageSchema.ID,
}) {}

const isLifecycleConflict = Schema.is(LifecycleConflict);

export const fromRow = (row: InboxRow): Admitted =>
	Admitted.make({
		admittedSeq: row.admittedSeq,
		id: SessionMessageSchema.ID.make(row.id),
		sessionId: SessionSchema.ID.make(row.sessionId),
		threadId: ThreadSchema.ID.make(row.threadId),
		prompt: row.data,
		delivery: row.delivery,
		timeCreated: row.createdAt,
		...(Option.isNone(row.promotedSeq) ? {} : { promotedSeq: row.promotedSeq.value }),
		...(Option.isNone(row.cancelledSeq) ? {} : { cancelledSeq: row.cancelledSeq.value }),
	});

/**
 * Whether a stored input carries the prompt the caller believes it admitted.
 * A retry that reuses an id with different content is a conflict, not an
 * idempotent replay.
 */
export const equivalent = (
	input: Admitted,
	expected: {
		readonly threadId: ThreadSchema.ID;
		readonly prompt: Prompt;
		readonly delivery: Delivery;
	},
) =>
	input.delivery === expected.delivery &&
	input.threadId === expected.threadId &&
	Prompt.equivalence(input.prompt, expected.prompt);

const matchesProjection = (
	input: Admitted,
	expected: {
		readonly threadId: ThreadSchema.ID;
		readonly prompt: Prompt;
		readonly delivery: Delivery;
		readonly timeCreated: DateTime.Utc;
	},
) =>
	equivalent(input, expected) &&
	DateTime.toEpochMillis(input.timeCreated) === DateTime.toEpochMillis(expected.timeCreated);

export interface AdmitInput {
	readonly id: SessionMessageSchema.ID;
	readonly sessionId: SessionSchema.ID;
	readonly threadId: ThreadSchema.ID;
	readonly prompt: Prompt;
	readonly delivery: Delivery;
}

export interface ProjectAdmittedInput extends AdmitInput {
	readonly admittedSeq: number;
	readonly timeCreated: DateTime.Utc;
}

export interface ProjectCancelledInput {
	readonly id: SessionMessageSchema.ID;
	readonly threadId: ThreadSchema.ID;
	readonly cancelledSeq: number;
}

export interface ProjectUpdatedInput {
	readonly id: SessionMessageSchema.ID;
	readonly threadId: ThreadSchema.ID;
	/** The update event's seq: a move to the steer lane wakes the prompt there. */
	readonly seq: number;
	readonly prompt?: Prompt | undefined;
	readonly delivery?: Delivery | undefined;
}

/** What `update` changes; an absent field stays as it is. */
export interface UpdatePatch {
	readonly prompt?: Prompt;
	readonly delivery?: Delivery;
}

export interface ProjectPromptedInput extends AdmitInput {
	readonly promotedSeq: number;
	readonly timeCreated: DateTime.Utc;
}

/** Where a run promotes: before a reply without tool results (`final`), or after tool results. */
export type Boundary = "final" | "postTools";

export interface Interface {
	readonly find: (id: SessionMessageSchema.ID) => Effect.Effect<Option.Option<Admitted>>;
	/** Records a prompt durably. Re-admitting the same id returns the stored row. */
	readonly admit: (input: AdmitInput) => Effect.Effect<Admitted>;
	/** Projector for `PromptAdmitted`. Runs inside the event commit. */
	readonly projectAdmitted: (input: ProjectAdmittedInput) => Effect.Effect<void>;
	/** Projector for `Prompted`. Runs inside the event commit. */
	readonly projectPrompted: (input: ProjectPromptedInput) => Effect.Effect<void>;
	/** Projector for `PromptCancelled`. Runs inside the event commit. */
	readonly projectCancelled: (input: ProjectCancelledInput) => Effect.Effect<void>;
	/** Projector for `PromptUpdated`. Runs inside the event commit. */
	readonly projectUpdated: (input: ProjectUpdatedInput) => Effect.Effect<void>;
	/**
	 * Moves a pending input to the other lane, or rewrites it, keeping its place in admission
	 * order. The stored input after the change, or none when it was promoted, cancelled, or unknown.
	 */
	readonly update: (
		threadId: ThreadSchema.ID,
		id: SessionMessageSchema.ID,
		patch: UpdatePatch,
	) => Effect.Effect<Option.Option<Admitted>>;
	/**
	 * Withdraws a pending input of the thread. False when there is none by that id, or it was
	 * promoted or cancelled first: a cancel that loses to promotion leaves the prompt in the
	 * conversation.
	 */
	readonly cancel: (threadId: ThreadSchema.ID, id: SessionMessageSchema.ID) => Effect.Effect<boolean>;
	/** Inputs not promoted yet, both lanes, in admission order. */
	readonly pending: (threadId: ThreadSchema.ID) => Effect.Effect<ReadonlyArray<Admitted>>;
	/** Whether the lane holds an input that has not been promoted yet. */
	readonly hasPending: (threadId: ThreadSchema.ID, delivery: Delivery) => Effect.Effect<boolean>;
	/**
	 * Promotes, in admission order, every pending input admitted at or before `cutoff` that the boundary
	 * takes: at `final` (a run's first promotion, or a reply without tool results) every steer and the
	 * oldest follow-up, placed together; at `postTools` (tool results waiting for a reply) steers only.
	 * One follow-up per boundary is what makes that lane turn-at-a-time. The cutoff keeps an input that
	 * lands mid-promotion out of a request that is already being assembled.
	 *
	 * Counts promotions *this* caller won. A row another drainer promoted first
	 * is not counted: callers treat a positive count as new work to answer, and
	 * counting a promotion someone else committed would have two workers answer
	 * one prompt.
	 */
	readonly promote: (
		threadId: ThreadSchema.ID,
		cutoff: number,
		boundary: Boundary,
		resolveSkills?: (skills: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<MaterializedSkill>>,
	) => Effect.Effect<number>;
}

export const make = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const store = yield* Store.Service;
	const events = yield* Event.Service;

	const findRow = SqlSchema.findOneOption({
		Request: Schema.String,
		Result: InboxRow,
		execute: (id) => sql`SELECT * FROM inbox WHERE id = ${id}`,
	});

	// RETURNING distinguishes "inserted" from "already there" without a
	// preceding read, so the conflict is detected by the write itself.
	const insertRow = SqlSchema.findAll({
		Request: InboxRow.insert,
		Result: Schema.Struct({ id: Schema.String }),
		execute: (row) => sql`
      INSERT INTO inbox ${sql.insert(row)}
      ON CONFLICT(id) DO NOTHING
      RETURNING id
    `,
	});

	const updateRow = SqlSchema.findAll({
		Request: Schema.Struct({
			id: Schema.String,
			threadId: Schema.String,
			data: Schema.NullOr(Schema.fromJsonString(Prompt)),
			delivery: Schema.NullOr(Delivery),
			tail: Schema.NullOr(Schema.Int),
			rev: Schema.Int,
		}),
		Result: Schema.Struct({ id: Schema.String }),
		// A null field is one the update left alone.
		execute: ({ id, threadId, data, delivery, tail, rev }) => sql`
      UPDATE inbox
      SET data = COALESCE(${data}, data), delivery = COALESCE(${delivery}, delivery), tail = COALESCE(${tail}, tail),
        rev = ${rev}
      WHERE id = ${id} AND thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL
      RETURNING id
    `,
	});

	// A cancelled id may be admitted again: its kept row becomes pending once more, as a fresh admission.
	const reviveRow = SqlSchema.findAll({
		Request: Schema.Struct({
			id: Schema.String,
			threadId: Schema.String,
			data: Schema.fromJsonString(Prompt),
			delivery: Delivery,
			admittedSeq: Schema.Int,
			createdAt: DateTimeUtcFromMillis,
			rev: Schema.Int,
		}),
		Result: Schema.Struct({ id: Schema.String }),
		execute: ({ id, threadId, data, delivery, admittedSeq, createdAt, rev }) => sql`
      UPDATE inbox
      SET data = ${data}, delivery = ${delivery}, admitted_seq = ${admittedSeq}, tail = ${admittedSeq},
        created_at = ${createdAt}, cancelled_seq = NULL, rev = ${rev}
      WHERE id = ${id} AND thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NOT NULL
      RETURNING id
    `,
	});

	// `promoted_seq IS NULL` is the guard: it makes promotion a compare-and-set,
	// so a second promotion updates nothing instead of silently re-delivering.
	const promoteRow = SqlSchema.findAll({
		Request: Schema.Struct({
			id: Schema.String,
			threadId: Schema.String,
			promotedSeq: Schema.Int,
			rev: Schema.Int,
		}),
		Result: InboxRow,
		execute: ({ id, threadId, promotedSeq, rev }) => sql`
      UPDATE inbox SET promoted_seq = ${promotedSeq}, rev = ${rev}
      WHERE id = ${id} AND thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL
      RETURNING *
    `,
	});

	// The same compare-and-set as promotion: whichever of the two commits first wins the row.
	const cancelRow = SqlSchema.findAll({
		Request: Schema.Struct({ id: Schema.String, threadId: Schema.String, cancelledSeq: Schema.Int, rev: Schema.Int }),
		Result: Schema.Struct({ id: Schema.String }),
		execute: ({ id, threadId, cancelledSeq, rev }) => sql`
      UPDATE inbox SET cancelled_seq = ${cancelledSeq}, rev = ${rev}
      WHERE id = ${id} AND thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL
      RETURNING id
    `,
	});

	// An input id becomes the entry id once the Loop materializes it, so an
	// existing entry means this input has already graduated out of the inbox.
	const selectEntry = SqlSchema.findAll({
		Request: Schema.String,
		Result: Schema.Struct({ id: Schema.String }),
		execute: (id) => sql`SELECT id FROM entry WHERE id = ${id}`,
	});

	const selectPendingOne = SqlSchema.findAll({
		Request: Schema.Struct({ threadId: Schema.String, delivery: Delivery }),
		Result: Schema.Struct({ id: Schema.String }),
		execute: ({ threadId, delivery }) => sql`
      SELECT id FROM inbox
      WHERE thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL AND delivery = ${delivery}
      LIMIT 1
    `,
	});

	const selectPending = SqlSchema.findAll({
		Request: Schema.String,
		Result: InboxRow,
		execute: (threadId) => sql`
      SELECT * FROM inbox
      WHERE thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL
      ORDER BY admitted_seq
    `,
	});

	const selectBoundary = SqlSchema.findAll({
		Request: Schema.Struct({ threadId: Schema.String, cutoff: Schema.Int, final: Schema.Boolean }),
		Result: InboxRow,
		execute: ({ threadId, cutoff, final }) => sql`
      SELECT * FROM inbox
      WHERE thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL AND admitted_seq <= ${cutoff}
        AND (delivery = 'steer' OR (${final ? 1 : 0} = 1 AND id = (
          SELECT id FROM inbox
          WHERE thread_id = ${threadId} AND promoted_seq IS NULL AND cancelled_seq IS NULL
            AND admitted_seq <= ${cutoff} AND delivery = 'followUp'
          ORDER BY admitted_seq
          LIMIT 1
        )))
      ORDER BY admitted_seq
    `,
	});

	const find = Effect.fn("Inbox.find")(function* (id: SessionMessageSchema.ID) {
		return yield* findRow(id).pipe(Effect.map(Option.map(fromRow)));
	}, Effect.orDie);

	const admit = Effect.fn("Inbox.admit")(function* (input: AdmitInput) {
		// Read before publishing, never inside it: the commit transaction must open
		// with a write, and a stored row makes re-admission a no-op anyway.
		const existing = yield* find(input.id);
		// A cancelled one is admitted afresh, as if it had never been sent.
		if (Option.isSome(existing) && existing.value.cancelledSeq === undefined) return existing.value;
		const timestamp = yield* DateTime.now;
		return yield* events
			.publish(EventList.PromptAdmitted, {
				messageId: input.id,
				sessionId: input.sessionId,
				threadId: input.threadId,
				timestamp,
				prompt: input.prompt,
				delivery: input.delivery,
			})
			.pipe(
				Effect.flatMap((event) =>
					event.durable === undefined
						? Effect.die("Prompt admission event is missing aggregate sequence")
						: Effect.succeed(
								Admitted.make({
									admittedSeq: event.durable.seq,
									id: input.id,
									sessionId: input.sessionId,
									threadId: input.threadId,
									prompt: input.prompt,
									delivery: input.delivery,
									timeCreated: timestamp,
								}),
							),
				),
				// Two admissions of one id race: the loser's projector conflicts, its
				// event rolls back, and it adopts the winner's row. A row still cancelled
				// means no admission won, so the failure stands.
				Effect.catchDefect((defect) =>
					find(input.id).pipe(
						Effect.flatMap((stored) =>
							Option.isSome(stored) && stored.value.cancelledSeq === undefined
								? Effect.succeed(stored.value)
								: Effect.die(defect),
						),
					),
				),
			);
	});

	// A thread's `parked` is derived from what is pending, so a change to it carries the thread's revision
	// forward: a client that follows by revision reads the thread again.
	const followed = Effect.fnUntraced(function* (threadId: string) {
		yield* sql`UPDATE thread SET rev = ${yield* store.rev} WHERE id = ${threadId}`;
	});

	const projectAdmitted = Effect.fn("Inbox.projectAdmitted")(
		function* (input: ProjectAdmittedInput) {
			// Safe to read first here: the commit transaction already opened with the
			// event's sequence bump, so this cannot upgrade a read lock.
			const entry = yield* selectEntry(input.id);
			if (entry.length > 0) return yield* Effect.die(new LifecycleConflict({ id: input.id }));
			const stored = yield* insertRow({
				id: input.id,
				sessionId: input.sessionId,
				threadId: input.threadId,
				kind: "prompt",
				data: input.prompt,
				delivery: input.delivery,
				admittedSeq: input.admittedSeq,
				tail: input.admittedSeq,
				promotedSeq: Option.none(),
				cancelledSeq: Option.none(),
				createdAt: VariantSchema.Override(input.timeCreated),
				rev: yield* store.rev,
			});
			if (stored.length > 0) return yield* followed(input.threadId);
			const revived = yield* reviveRow({
				id: input.id,
				threadId: input.threadId,
				data: input.prompt,
				delivery: input.delivery,
				admittedSeq: input.admittedSeq,
				createdAt: input.timeCreated,
				rev: yield* store.rev,
			});
			if (revived.length === 0) return yield* Effect.die(new LifecycleConflict({ id: input.id }));
			yield* followed(input.threadId);
		},
		store.write,
		Effect.orDie,
	);

	const projectPrompted = Effect.fn("Inbox.projectPrompted")(
		function* (input: ProjectPromptedInput) {
			const updated = yield* promoteRow({
				id: input.id,
				threadId: input.threadId,
				promotedSeq: input.promotedSeq,
				rev: yield* store.rev,
			});
			const promoted = updated[0];
			if (promoted) {
				if (!matchesProjection(fromRow(promoted), input))
					return yield* Effect.die(new LifecycleConflict({ id: input.id }));
				return;
			}

			// Nothing moved: either this exact promotion is being replayed, or the row
			// is already promoted at a different sequence, which is a conflict.
			const stored = yield* find(input.id);
			if (Option.isSome(stored)) {
				if (
					!matchesProjection(stored.value, input) ||
					stored.value.promotedSeq !== input.promotedSeq ||
					stored.value.cancelledSeq !== undefined
				)
					return yield* Effect.die(new LifecycleConflict({ id: input.id }));
				return;
			}

			// Promotion of an input this store never admitted -- replayed onto an empty
			// projection. Both sequences collapse onto the promotion.
			yield* insertRow({
				id: input.id,
				sessionId: input.sessionId,
				threadId: input.threadId,
				kind: "prompt",
				data: input.prompt,
				delivery: input.delivery,
				admittedSeq: input.promotedSeq,
				tail: input.promotedSeq,
				promotedSeq: Option.some(input.promotedSeq),
				cancelledSeq: Option.none(),
				createdAt: VariantSchema.Override(input.timeCreated),
				rev: yield* store.rev,
			});
		},
		store.write,
		Effect.orDie,
	);

	const projectCancelled = Effect.fn("Inbox.projectCancelled")(
		function* (input: ProjectCancelledInput) {
			const updated = yield* cancelRow({ ...input, rev: yield* store.rev });
			if (updated.length > 0) return yield* followed(input.threadId);
			// Nothing moved: this exact cancel being replayed, or the row was promoted or cancelled first.
			const stored = yield* find(input.id);
			if (Option.isSome(stored) && stored.value.cancelledSeq === input.cancelledSeq) return;
			return yield* Effect.die(new LifecycleConflict({ id: input.id }));
		},
		store.write,
		Effect.orDie,
	);

	const projectUpdated = Effect.fn("Inbox.projectUpdated")(
		function* (input: ProjectUpdatedInput) {
			const updated = yield* updateRow({
				id: input.id,
				threadId: input.threadId,
				data: input.prompt ?? null,
				delivery: input.delivery ?? null,
				tail: input.delivery === "steer" ? input.seq : null,
				rev: yield* store.rev,
			});
			if (updated.length > 0) return yield* followed(input.threadId);
			// Promoted or cancelled first: the update lost, and its event rolls back.
			return yield* Effect.die(new LifecycleConflict({ id: input.id }));
		},
		store.write,
		Effect.orDie,
	);

	const pendingOf = (threadId: ThreadSchema.ID, id: SessionMessageSchema.ID) =>
		find(id).pipe(
			Effect.map(
				Option.filter(
					(stored) =>
						stored.threadId === threadId && stored.promotedSeq === undefined && stored.cancelledSeq === undefined,
				),
			),
		);

	const update = Effect.fn("Inbox.update")(function* (
		threadId: ThreadSchema.ID,
		id: SessionMessageSchema.ID,
		patch: UpdatePatch,
	) {
		// Read before publishing, as `admit` does: the commit must open with a write.
		const stored = yield* pendingOf(threadId, id);
		if (Option.isNone(stored)) return Option.none<Admitted>();
		const prompt =
			patch.prompt === undefined || Prompt.equivalence(patch.prompt, stored.value.prompt) ? undefined : patch.prompt;
		// Asking for the steer lane is recorded even for a steer: it wakes the prompt, so a parked one runs now.
		const delivery =
			patch.delivery === undefined || (patch.delivery === stored.value.delivery && patch.delivery !== "steer")
				? undefined
				: patch.delivery;
		if (prompt === undefined && delivery === undefined) return stored;
		const timestamp = yield* DateTime.now;
		return yield* events
			.publish(EventList.PromptUpdated, {
				sessionId: stored.value.sessionId,
				threadId,
				messageId: id,
				timestamp,
				...(prompt === undefined ? {} : { prompt }),
				...(delivery === undefined ? {} : { delivery }),
			})
			.pipe(
				// Read back: another update may have changed the field this one left alone.
				Effect.andThen(find(id)),
				// Promoted or cancelled between the read and the commit.
				Effect.catchDefect((defect) =>
					isLifecycleConflict(defect) ? Effect.succeed(Option.none<Admitted>()) : Effect.die(defect),
				),
			);
	});

	const cancel = Effect.fn("Inbox.cancel")(function* (threadId: ThreadSchema.ID, id: SessionMessageSchema.ID) {
		// Read before publishing, as `admit` does: the commit must open with a write.
		const stored = yield* pendingOf(threadId, id);
		if (Option.isNone(stored)) return false;
		const timestamp = yield* DateTime.now;
		return yield* events
			.publish(EventList.PromptCancelled, { sessionId: stored.value.sessionId, threadId, messageId: id, timestamp })
			.pipe(
				Effect.as(true),
				// Promoted (or cancelled) between the read and the commit: the projector conflicted and
				// the event rolled back.
				Effect.catchDefect((defect) => (isLifecycleConflict(defect) ? Effect.succeed(false) : Effect.die(defect))),
			);
	});

	// Publishing `Prompted` is what promotes: the projector stamps promoted_seq
	// with that event's own sequence, so delivery order lives in the same space
	// as the rest of the session's history.
	const publishPrompted = Effect.fn("Inbox.publishPrompted")(function* (
		rows: ReadonlyArray<InboxRow>,
		resolveSkills?: (skills: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<MaterializedSkill>>,
	) {
		let promoted = 0;
		for (const row of rows) {
			const id = SessionMessageSchema.ID.make(row.id);
			const attached = row.data.skills;
			const skills =
				attached !== undefined && attached.length > 0 && resolveSkills !== undefined
					? yield* resolveSkills(attached)
					: [];
			const won = yield* events
				.publish(EventList.Prompted, {
					sessionId: SessionSchema.ID.make(row.sessionId),
					threadId: ThreadSchema.ID.make(row.threadId),
					timestamp: row.createdAt,
					messageId: id,
					prompt: row.data,
					delivery: row.delivery,
					...(skills.length === 0 ? {} : { skills }),
				})
				.pipe(
					Effect.as(true),
					// Someone else promoted this row first. That is the intended outcome
					// so long as it really is promoted now -- but it is their promotion,
					// not ours, so it does not count as work for this caller.
					Effect.catchDefect((defect) =>
						isLifecycleConflict(defect)
							? find(id).pipe(
									Effect.flatMap((stored) =>
										// Promoted by someone else, cancelled, re-admitted or updated since it was
										// selected; one still pending is read afresh by the next promotion.
										Option.isSome(stored) &&
										(stored.value.promotedSeq !== undefined ||
											stored.value.cancelledSeq !== undefined ||
											stored.value.admittedSeq !== row.admittedSeq ||
											stored.value.delivery !== row.delivery ||
											!Prompt.equivalence(stored.value.prompt, row.data))
											? Effect.succeed(false)
											: Effect.die(defect),
									),
								)
							: Effect.die(defect),
					),
				);
			if (won) promoted += 1;
		}
		return promoted;
	});

	const pending = Effect.fn("Inbox.pending")(function* (threadId: ThreadSchema.ID) {
		return (yield* selectPending(threadId)).map(fromRow);
	}, Effect.orDie);

	const hasPending = Effect.fn("Inbox.hasPending")(function* (threadId: ThreadSchema.ID, delivery: Delivery) {
		const rows = yield* selectPendingOne({ threadId, delivery });
		return rows.length > 0;
	}, Effect.orDie);

	const promote = Effect.fn("Inbox.promote")(function* (
		threadId: ThreadSchema.ID,
		cutoff: number,
		boundary: Boundary,
		resolveSkills?: (skills: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<MaterializedSkill>>,
	) {
		const rows = yield* selectBoundary({ threadId, cutoff, final: boundary === "final" }).pipe(Effect.orDie);
		return yield* publishPrompted(rows, resolveSkills);
	});

	return {
		find,
		admit,
		projectAdmitted,
		projectPrompted,
		projectCancelled,
		projectUpdated,
		update,
		cancel,
		pending,
		hasPending,
		promote,
	} satisfies Interface;
});
