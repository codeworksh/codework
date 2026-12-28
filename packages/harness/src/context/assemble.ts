import { Message } from "@codeworksh/aikit";
import { DateTime, Effect, Schema } from "effect";
import { optional } from "../schema.ts";
import * as SessionSchema from "../session/schema.ts";
import type * as Thread from "../thread/thread.ts";
import { decodeMessage, decodeSyntheticMessage } from "./codec.ts";
import { ContextDecodeError } from "./errors.ts";

export interface Snapshot {
	readonly threadId: string;
	readonly leafEntryId: string | null;
	readonly messages: ReadonlyArray<Message.Message>;
	/** True when a compaction or reset has no later `system` entry yet, so the next turn writes a full baseline. */
	readonly rebaseline: boolean;
	readonly lastAssistant?: {
		readonly entryId: string;
		readonly message: Message.AssistantMessage;
	};
}

const SyntheticData = Schema.fromJsonString(
	Schema.Struct({
		messageId: Schema.String,
		customType: Schema.String,
		display: Schema.Boolean,
		details: optional(Schema.Unknown),
	}),
);

// `handoff`: what the thread carries over the reset, if anything.
const ResetData = Schema.fromJsonString(Schema.Struct({ handoff: optional(Schema.String) }));

const CustomData = Schema.fromJsonString(
	Schema.Struct({
		customType: Schema.String,
		data: optional(Schema.Unknown),
	}),
);

const decodeSyntheticData = Schema.decodeUnknownEffect(SyntheticData);
const decodeCompactionData = Schema.decodeUnknownEffect(SessionSchema.CompactionData);
const decodeResetData = Schema.decodeUnknownEffect(ResetData);
const decodeCustomData = Schema.decodeUnknownEffect(CustomData);

const decodeFailure = (entry: Thread.HydratedEntry) => (error: { readonly message: string }) =>
	new ContextDecodeError({
		entryId: entry.entry.id,
		type: entry.entry.type,
		reason: error.message,
	});

const compactionText = (summary: string) =>
	`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;

const resetText = (handoff: string) =>
	`The conversation was started over. Carried over from before:\n\n<handoff>\n${handoff}\n</handoff>`;

const wrapperMessage = (entry: Thread.HydratedEntry, text: string): Message.UserMessage =>
	Message.createUserMessage({
		messageId: entry.entry.id,
		role: "user",
		time: { created: DateTime.toEpochMillis(entry.entry.createdAt) },
		parts: [{ type: "text", text }],
	});

/**
 * Builds a thread's LLM context from its line (own entries, then inherited ones, in seq order).
 * Only committed entries count, and the context starts at the newest `reset` or `compaction`.
 * `system` entries become transcript system messages; `custom` entries stay out of the context.
 */
export const assembleLine = Effect.fn("Context.assembleLine")(function* (
	threadId: string,
	line: ReadonlyArray<Thread.HydratedEntry>,
): Effect.fn.Return<Snapshot, ContextDecodeError> {
	const leafEntryId = line.at(-1)?.entry.id ?? null;
	const committedPath = line.filter((hydrated) => hydrated.entry.state === "committed");
	let lastAssistant: Snapshot["lastAssistant"];
	let latestStart:
		| { readonly index: number; readonly compaction: SessionSchema.CompactionData }
		| { readonly index: number; readonly handoff: string | undefined }
		| undefined;

	const messagesByEntry = new Map<string, Message.Message>();
	const compactions = new Map<string, SessionSchema.CompactionData>();
	const handoffs = new Map<string, string>();

	for (const [index, hydrated] of committedPath.entries()) {
		const { entry } = hydrated;
		switch (entry.type) {
			case "user": {
				messagesByEntry.set(entry.id, yield* decodeMessage(hydrated));
				break;
			}
			case "assistant": {
				const message = yield* decodeMessage(hydrated);
				if (message.role !== "assistant") {
					return yield* new ContextDecodeError({
						entryId: entry.id,
						type: entry.type,
						reason: "assistant entry decoded to a non-assistant message",
					});
				}
				messagesByEntry.set(entry.id, message);
				lastAssistant = { entryId: entry.id, message };
				break;
			}
			case "synthetic": {
				const data = yield* decodeSyntheticData(entry.data).pipe(Effect.mapError(decodeFailure(hydrated)));
				if (data.messageId !== entry.id) {
					return yield* new ContextDecodeError({
						entryId: entry.id,
						type: entry.type,
						reason: `messageId "${data.messageId}" does not match entry id`,
					});
				}
				messagesByEntry.set(entry.id, yield* decodeSyntheticMessage(hydrated));
				break;
			}
			case "compaction": {
				const data = yield* decodeCompactionData(entry.data).pipe(Effect.mapError(decodeFailure(hydrated)));
				compactions.set(entry.id, data);
				latestStart = { index, compaction: data };
				break;
			}
			case "reset": {
				const data = yield* decodeResetData(entry.data).pipe(Effect.mapError(decodeFailure(hydrated)));
				if (data.handoff !== undefined) handoffs.set(entry.id, data.handoff);
				latestStart = { index, handoff: data.handoff };
				break;
			}
			case "system": {
				messagesByEntry.set(entry.id, yield* decodeMessage(hydrated));
				break;
			}
			case "custom": {
				yield* decodeCustomData(entry.data).pipe(Effect.mapError(decodeFailure(hydrated)));
				break;
			}
		}
	}

	let effectivePath = committedPath;
	let rebaseline = false;
	if (latestStart !== undefined && !("compaction" in latestStart)) {
		effectivePath = committedPath.slice(latestStart.index);
		rebaseline = !committedPath.slice(latestStart.index + 1).some((item) => item.entry.type === "system");
	} else if (latestStart !== undefined) {
		const { index, compaction: data } = latestStart;
		let kept: ReadonlyArray<Thread.HydratedEntry> = [];
		if (data.firstKeptEntryId !== null) {
			const firstKeptIndex = committedPath.findIndex((item) => item.entry.id === data.firstKeptEntryId);
			if (firstKeptIndex < 0 || firstKeptIndex >= index) {
				const entry = committedPath[index]!;
				return yield* new ContextDecodeError({
					entryId: entry.entry.id,
					type: entry.entry.type,
					reason: `firstKeptEntryId "${data.firstKeptEntryId}" is not before the compaction on its path`,
				});
			}
			// Pre-compaction system entries are deltas against a compacted-away baseline; omit them so
			// the next turn writes a full baseline in canonical section order.
			kept = committedPath.slice(firstKeptIndex, index).filter((item) => item.entry.type !== "system");
		}
		const after = committedPath.slice(index + 1);
		rebaseline = !after.some((item) => item.entry.type === "system");
		effectivePath = [committedPath[index]!, ...kept, ...after];
	}

	const messages: Message.Message[] = [];
	for (const hydrated of effectivePath) {
		const { entry } = hydrated;
		const message = messagesByEntry.get(entry.id);
		if (message !== undefined) {
			messages.push(message);
			continue;
		}
		const compaction = compactions.get(entry.id);
		if (compaction !== undefined) {
			messages.push(wrapperMessage(hydrated, compactionText(compaction.summary)));
			continue;
		}
		const handoff = handoffs.get(entry.id);
		if (handoff !== undefined) {
			messages.push(wrapperMessage(hydrated, resetText(handoff)));
		}
	}

	return {
		threadId,
		leafEntryId,
		messages,
		rebaseline,
		...(lastAssistant === undefined ? {} : { lastAssistant }),
	};
});
