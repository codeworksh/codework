import type { Message } from "@codeworksh/aikit";
import { Effect, type Schema } from "effect";
import type { AnyToolDef } from "./tool.ts";

/**
 * Storage/streaming caps for nested call records and live nested events.
 * These bound persisted and streamed summaries only — they never block or cap execution.
 */
export const NESTED_RECORD_LIMITS = {
	maxCalls: 256,
	maxArgumentBytesPerCall: 8 * 1024,
	maxArgumentBytesTotal: 32 * 1024,
	maxErrorChars: 500,
	maxSubjectChars: 1024,
} as const;

const utf8 = new TextEncoder();

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

const isStrictJson = (value: unknown, seen: Set<unknown>): boolean => {
	if (value === null || typeof value === "boolean" || typeof value === "string") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object") return false;
	if (seen.has(value)) return false;
	seen.add(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!(i in value) || !isStrictJson(value[i], seen)) return false;
		}
		seen.delete(value);
		return true;
	}
	if (!isPlainObject(value)) return false;
	for (const entry of Object.values(value)) {
		if (entry === undefined) continue;
		if (!isStrictJson(entry, seen)) return false;
	}
	seen.delete(value);
	return true;
};

const safeErrorText = (cause: unknown): string => {
	if (cause instanceof Error) return cause.message;
	try {
		return String(cause);
	} catch {
		return "non-stringifiable error";
	}
};

export interface BoundedArguments {
	readonly arguments?: Record<string, Schema.Json>;
	readonly argumentsBytes?: number;
	readonly bytes: number;
}

/**
 * Produces a strict-JSON clone of `args` when it is a plain object within the per-call byte cap,
 * otherwise omits `arguments` and reports `argumentsBytes`. Always safe for `Schema.Json` encoding.
 */
export const boundArguments = (args: unknown): BoundedArguments => {
	if (!isPlainObject(args)) {
		try {
			const json = JSON.stringify(args);
			const bytes = json === undefined ? 0 : utf8.encode(json).length;
			return { argumentsBytes: bytes, bytes };
		} catch {
			return { argumentsBytes: 0, bytes: 0 };
		}
	}
	let json: string | undefined;
	try {
		json = JSON.stringify(args);
	} catch {
		return { argumentsBytes: 0, bytes: 0 };
	}
	if (json === undefined) return { argumentsBytes: 0, bytes: 0 };
	const bytes = utf8.encode(json).length;
	if (bytes > NESTED_RECORD_LIMITS.maxArgumentBytesPerCall) {
		return { argumentsBytes: bytes, bytes };
	}
	return { arguments: JSON.parse(json) as Record<string, Schema.Json>, bytes };
};

/**
 * Evaluates `def.subject(params)` safely. Dropped whole with a warning if it throws, returns
 * non-strict JSON (NaN, Infinity, cycles, sparse arrays, non-plain objects), or exceeds 1,024 chars.
 */
export const computeSubject = (
	def: AnyToolDef,
	params: unknown,
): Effect.Effect<Record<string, Schema.Json> | undefined> => {
	if (def.subject === undefined) return Effect.undefined;
	const subjectFn = def.subject;
	let raw: unknown;
	try {
		raw = subjectFn(params);
	} catch (cause) {
		return Effect.logWarning(`Tool ${def.name} subject() failed: ${safeErrorText(cause)}`).pipe(Effect.as(undefined));
	}
	if (!isPlainObject(raw) || !isStrictJson(raw, new Set())) {
		return Effect.logWarning(`Tool ${def.name} subject() returned a non-JSON value; dropping subject`).pipe(
			Effect.as(undefined),
		);
	}
	let json: string;
	try {
		json = JSON.stringify(raw);
	} catch (cause) {
		return Effect.logWarning(`Tool ${def.name} subject() failed to serialize: ${safeErrorText(cause)}`).pipe(
			Effect.as(undefined),
		);
	}
	if (json.length > NESTED_RECORD_LIMITS.maxSubjectChars) {
		return Effect.logWarning(
			`Tool ${def.name} subject() produced ${json.length} chars of JSON (max ${NESTED_RECORD_LIMITS.maxSubjectChars}); dropping subject`,
		).pipe(Effect.as(undefined));
	}
	return Effect.succeed(JSON.parse(json) as Record<string, Schema.Json>);
};

export const textOfContent = (content: ReadonlyArray<Message.TextContent | Message.ImageContent>): string =>
	content
		.filter((block): block is Message.TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");

export const truncateError = (text: string): string => text.slice(0, NESTED_RECORD_LIMITS.maxErrorChars);

export interface NestedRecordStartInput {
	readonly callID: string;
	readonly parentCallId: string;
	readonly name: string;
	readonly bounded: BoundedArguments;
	readonly subject?: Record<string, Schema.Json>;
	readonly startedAtMs: number;
}

export interface NestedRecordFinishInput {
	readonly status: "completed" | "error" | "aborted";
	readonly finishedAtMs: number;
	readonly errorText?: string;
}

/**
 * Collects bounded nested call summaries for one root model-issued tool call, shared across
 * every nesting level beneath it. Timestamps come from Effect's clock for deterministic tests.
 */
export class NestedCallRecorder {
	private readonly calls: Message.NestedToolCallRecord[] = [];
	private readonly startedAt = new Map<Message.NestedToolCallRecord, number>();
	private complete = true;
	private argumentBytes = 0;

	start(input: NestedRecordStartInput): Message.NestedToolCallRecord | undefined {
		if (this.calls.length >= NESTED_RECORD_LIMITS.maxCalls) {
			this.complete = false;
			return undefined;
		}
		const record: Message.NestedToolCallRecord = {
			callID: input.callID,
			parentCallId: input.parentCallId,
			name: input.name,
			status: "unfinished",
		};
		if (
			input.bounded.arguments !== undefined &&
			this.argumentBytes + input.bounded.bytes <= NESTED_RECORD_LIMITS.maxArgumentBytesTotal
		) {
			record.arguments = input.bounded.arguments;
			this.argumentBytes += input.bounded.bytes;
		} else {
			record.argumentsBytes = input.bounded.bytes;
			this.complete = false;
		}
		if (input.subject !== undefined) {
			record.subject = input.subject;
		}
		this.calls.push(record);
		this.startedAt.set(record, input.startedAtMs);
		return record;
	}

	finish(record: Message.NestedToolCallRecord | undefined, outcome: NestedRecordFinishInput): void {
		if (record === undefined) return;
		const started = this.startedAt.get(record) ?? outcome.finishedAtMs;
		this.startedAt.delete(record);
		record.status = outcome.status;
		record.durationMs = Math.max(0, Math.round(outcome.finishedAtMs - started));
		if (outcome.status === "error" && outcome.errorText !== undefined && outcome.errorText.length > 0) {
			record.error = truncateError(outcome.errorText);
		}
	}

	snapshot(): Message.NestedToolCalls | undefined {
		if (this.calls.length === 0 && this.complete) return undefined;
		const calls = this.calls.map((call) => ({ ...call }));
		return {
			calls,
			complete: this.complete && calls.every((call) => call.status !== "unfinished"),
		};
	}
}
