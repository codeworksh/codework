import type { Message, Model } from "@codeworksh/aikit";
import type { SessionID, ThreadID } from "@codeworksh/schema/ids";
import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { uuidv7 } from "uuidv7";

export interface RecordInput {
	readonly sessionId: SessionID;
	readonly threadId: ThreadID;
	readonly callId?: string;
	readonly capability: Model.Capability;
	readonly provider: string;
	readonly model: string;
	readonly usage: Message.Usage;
	readonly durationMs: number;
	readonly responseId?: string;
	readonly createdAt?: number;
}

export interface Entry {
	readonly id: string;
	readonly sessionId: string;
	readonly threadId: string;
	readonly callId: string | null;
	readonly capability: Model.Capability;
	readonly provider: string;
	readonly model: string;
	readonly input: number;
	readonly output: number;
	readonly imageInput: number;
	readonly imageOutput: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly reasoning: number;
	readonly cost: number;
	readonly costInput: number;
	readonly costOutput: number;
	readonly costCacheRead: number;
	readonly costCacheWrite: number;
	readonly durationMs: number;
	readonly responseId: string | null;
	readonly createdAt: number;
}

export interface Summary {
	readonly calls: number;
	readonly input: number;
	readonly output: number;
	readonly imageInput: number;
	readonly imageOutput: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly reasoning: number;
	readonly cost: number;
}

export interface Interface {
	readonly record: (input: RecordInput) => Effect.Effect<Entry>;
	readonly listForSession: (sessionId: SessionID) => Effect.Effect<ReadonlyArray<Entry>>;
	readonly listForThread: (threadId: ThreadID) => Effect.Effect<ReadonlyArray<Entry>>;
	readonly summaryForSession: (sessionId: SessionID) => Effect.Effect<Summary>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/usage/multimodal/Service") {}

interface RawRow {
	readonly id: string;
	readonly sessionId: string;
	readonly threadId: string;
	readonly callId: string | null;
	readonly capability: Model.Capability;
	readonly provider: string;
	readonly model: string;
	readonly input: number;
	readonly output: number;
	readonly imageInput: number;
	readonly imageOutput: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly reasoning: number;
	readonly cost: number;
	readonly costInput: number;
	readonly costOutput: number;
	readonly costCacheRead: number;
	readonly costCacheWrite: number;
	readonly durationMs: number;
	readonly responseId: string | null;
	readonly createdAt: number;
}

const toEntry = (row: RawRow): Entry => ({
	id: row.id,
	sessionId: row.sessionId,
	threadId: row.threadId,
	callId: row.callId,
	capability: row.capability,
	provider: row.provider,
	model: row.model,
	input: Number(row.input),
	output: Number(row.output),
	imageInput: Number(row.imageInput),
	imageOutput: Number(row.imageOutput),
	cacheRead: Number(row.cacheRead),
	cacheWrite: Number(row.cacheWrite),
	reasoning: Number(row.reasoning),
	cost: Number(row.cost),
	costInput: Number(row.costInput),
	costOutput: Number(row.costOutput),
	costCacheRead: Number(row.costCacheRead),
	costCacheWrite: Number(row.costCacheWrite),
	durationMs: Number(row.durationMs),
	responseId: row.responseId,
	createdAt: Number(row.createdAt),
});

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		const record = Effect.fn("MultimodalUsage.record")(function* (input: RecordInput) {
			const id = uuidv7();
			const createdAt = input.createdAt ?? (yield* Clock.currentTimeMillis);
			const entry: Entry = {
				id,
				sessionId: input.sessionId,
				threadId: input.threadId,
				callId: input.callId ?? null,
				capability: input.capability,
				provider: input.provider,
				model: input.model,
				input: Math.max(0, Math.round(input.usage.input)),
				output: Math.max(0, Math.round(input.usage.output)),
				imageInput: Math.max(0, Math.round(input.usage.imageInput ?? 0)),
				imageOutput: Math.max(0, Math.round(input.usage.imageOutput ?? 0)),
				cacheRead: Math.max(0, Math.round(input.usage.cacheRead)),
				cacheWrite: Math.max(0, Math.round(input.usage.cacheWrite)),
				reasoning: Math.max(0, Math.round(input.usage.reasoning ?? 0)),
				cost: input.usage.cost.total,
				costInput: input.usage.cost.input,
				costOutput: input.usage.cost.output,
				costCacheRead: input.usage.cost.cacheRead,
				costCacheWrite: input.usage.cost.cacheWrite,
				durationMs: Math.max(0, Math.round(input.durationMs)),
				responseId: input.responseId ?? null,
				createdAt,
			};
			yield* sql`
				INSERT INTO multimodal_usage (
					id, session_id, thread_id, call_id, capability, provider, model,
					input, output, image_input, image_output, cache_read, cache_write, reasoning,
					cost, cost_input, cost_output, cost_cache_read, cost_cache_write,
					duration_ms, response_id, created_at
				) VALUES (
					${entry.id}, ${entry.sessionId}, ${entry.threadId}, ${entry.callId},
					${entry.capability}, ${entry.provider}, ${entry.model},
					${entry.input}, ${entry.output}, ${entry.imageInput}, ${entry.imageOutput},
					${entry.cacheRead}, ${entry.cacheWrite}, ${entry.reasoning},
					${entry.cost}, ${entry.costInput}, ${entry.costOutput}, ${entry.costCacheRead}, ${entry.costCacheWrite},
					${entry.durationMs}, ${entry.responseId}, ${entry.createdAt}
				)
			`.pipe(Effect.orDie);
			return entry;
		});

		const listForSession = Effect.fn("MultimodalUsage.listForSession")(function* (sessionId: SessionID) {
			const rows = yield* sql<RawRow>`
				SELECT * FROM multimodal_usage
				WHERE session_id = ${sessionId}
				ORDER BY created_at ASC, id ASC
			`.pipe(Effect.orDie);
			return rows.map(toEntry);
		});

		const listForThread = Effect.fn("MultimodalUsage.listForThread")(function* (threadId: ThreadID) {
			const rows = yield* sql<RawRow>`
				SELECT * FROM multimodal_usage
				WHERE thread_id = ${threadId}
				ORDER BY created_at ASC, id ASC
			`.pipe(Effect.orDie);
			return rows.map(toEntry);
		});

		const summaryForSession = Effect.fn("MultimodalUsage.summaryForSession")(function* (sessionId: SessionID) {
			const entries = yield* listForSession(sessionId);
			return entries.reduce<Summary>(
				(acc, entry) => ({
					calls: acc.calls + 1,
					input: acc.input + entry.input,
					output: acc.output + entry.output,
					imageInput: acc.imageInput + entry.imageInput,
					imageOutput: acc.imageOutput + entry.imageOutput,
					cacheRead: acc.cacheRead + entry.cacheRead,
					cacheWrite: acc.cacheWrite + entry.cacheWrite,
					reasoning: acc.reasoning + entry.reasoning,
					cost: acc.cost + entry.cost,
				}),
				{
					calls: 0,
					input: 0,
					output: 0,
					imageInput: 0,
					imageOutput: 0,
					cacheRead: 0,
					cacheWrite: 0,
					reasoning: 0,
					cost: 0,
				},
			);
		});

		return Service.of({ record, listForSession, listForThread, summaryForSession });
	}),
);
