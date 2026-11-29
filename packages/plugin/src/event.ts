import { Message } from "@codeworksh/aikit";
import type { Definition } from "@codeworksh/schema/event";
import { Effect, Schema, type SchemaAST, SchemaGetter, SchemaIssue } from "effect";
import {
	isAikitAssistantMessage,
	isAikitAssistantPart,
	isAikitToolCallTerminalPart,
	validateAikitAssistantMessage,
	validateAikitAssistantPart,
	validateAikitToolCallTerminalPart,
} from "./schema.ts";

export { define, ID } from "@codeworksh/schema/event";
export type { Data, Definition, Payload, PublishOptions } from "@codeworksh/schema/event";

type AssistantPart = Message.AssistantMessage["parts"][number];

/** Undeclared fields used only while aikit is assembling a streamed part. */
const aikitTransientFields: Readonly<Record<AssistantPart["type"], ReadonlyArray<string>>> = {
	text: ["streamId"],
	image: [],
	thinking: ["streamId"],
	toolCall: ["partialJson"],
};

const omit = <T extends object>(value: T, keys: ReadonlyArray<string>): T => {
	if (!keys.some((key) => key in value)) return value;
	const copy = { ...value } as T & Record<string, unknown>;
	for (const key of keys) delete copy[key];
	return copy;
};

const canonicalizeAikitAssistantPart = (part: AssistantPart): AssistantPart =>
	omit(part, aikitTransientFields[part.type]);

const canonicalizeAikitAssistantMessage = (message: Message.AssistantMessage): Message.AssistantMessage => ({
	...message,
	parts: message.parts.map(canonicalizeAikitAssistantPart),
});

const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const decodeAikitAssistantMessage = (value: unknown, options: SchemaAST.ParseOptions) =>
	Effect.try({
		try: () => canonicalizeAikitAssistantMessage(validateAikitAssistantMessage(value, "aikit assistant message")),
		catch: (cause) => new SchemaIssue.InvalidValue({ message: reasonOf(cause) }, value, options),
	});

const aikitAssistantMessageDeclared = Schema.declare<Message.AssistantMessage>(isAikitAssistantMessage, {
	expected: "aikit AssistantMessage",
});

/**
 * Effect Schema adapter for aikit's TypeBox assistant message. Durable LLM
 * events use it to validate their payload and strip streaming-only fields.
 */
export const AikitAssistantMessage = Schema.Unknown.pipe(
	Schema.decodeTo(aikitAssistantMessageDeclared, {
		decode: SchemaGetter.transformEffect(decodeAikitAssistantMessage),
		encode: SchemaGetter.transformEffect(decodeAikitAssistantMessage),
	}),
);
export type AikitAssistantMessage = typeof AikitAssistantMessage.Type;

const decodeAikitAssistantPart = (value: unknown, options: SchemaAST.ParseOptions) =>
	Effect.try({
		try: () => canonicalizeAikitAssistantPart(validateAikitAssistantPart(value, "aikit assistant part")),
		catch: (cause) => new SchemaIssue.InvalidValue({ message: reasonOf(cause) }, value, options),
	});

const aikitAssistantPartDeclared = Schema.declare<AssistantPart>(isAikitAssistantPart, {
	expected: "aikit assistant part",
});

/** One part of an aikit assistant message, streaming-only fields stripped like {@link AikitAssistantMessage}. */
export const AikitAssistantPart = Schema.Unknown.pipe(
	Schema.decodeTo(aikitAssistantPartDeclared, {
		decode: SchemaGetter.transformEffect(decodeAikitAssistantPart),
		encode: SchemaGetter.transformEffect(decodeAikitAssistantPart),
	}),
);
export type AikitAssistantPart = typeof AikitAssistantPart.Type;

const decodeAikitToolCallTerminalPart = (value: unknown, options: SchemaAST.ParseOptions) =>
	Effect.try({
		try: () => validateAikitToolCallTerminalPart(value, "aikit terminal toolcall part"),
		catch: (cause) => new SchemaIssue.InvalidValue({ message: reasonOf(cause) }, value, options),
	});

const aikitToolCallTerminalPartDeclared = Schema.declare<Message.ToolCallTerminalPart>(isAikitToolCallTerminalPart, {
	expected: "aikit terminal toolcall part",
});

export const AikitToolCallTerminalPart = Schema.Unknown.pipe(
	Schema.decodeTo(aikitToolCallTerminalPartDeclared, {
		decode: SchemaGetter.transformEffect(decodeAikitToolCallTerminalPart),
		encode: SchemaGetter.transformEffect(decodeAikitToolCallTerminalPart),
	}),
);
export type AikitToolCallTerminalPart = typeof AikitToolCallTerminalPart.Type;

// Register all the event definitions.
export function inventory<const Definitions extends ReadonlyArray<Definition>>(...definitions: Definitions) {
	return Object.freeze(definitions);
}

export function versionedType(type: string, version: number) {
	return `${type}.${version}`;
}

export function durable<const Definitions extends ReadonlyArray<Definition>>(definitions: Definitions) {
	return readonlyMap(
		definitions.reduce((result, definition) => {
			if (!definition.durable) return result;
			const key = versionedType(definition.type, definition.durable.version);
			if (result.has(key)) throw new Error(`duplicate durable event definition for ${key}`);
			result.set(key, definition);
			return result;
		}, new Map<string, Definitions[number]>()),
	);
}

function readonlyMap<Key, Value>(map: Map<Key, Value>): ReadonlyMap<Key, Value> {
	const result: ReadonlyMap<Key, Value> = Object.freeze({
		get size() {
			return map.size;
		},
		entries: () => map.entries(),
		forEach: (callback: (value: Value, key: Key, map: ReadonlyMap<Key, Value>) => void, thisArg?: unknown) =>
			map.forEach((value, key) => callback.call(thisArg, value, key, result)),
		get: (key: Key) => map.get(key),
		has: (key: Key) => map.has(key),
		keys: () => map.keys(),
		values: () => map.values(),
		[Symbol.iterator]: () => map[Symbol.iterator](),
	});
	return result;
}

export function latest(definitions: ReadonlyArray<Definition>) {
	return readonlyMap(
		definitions.reduce((result, definition) => {
			const existing = result.get(definition.type);
			if (!existing) {
				result.set(definition.type, definition);
				return result;
			}
			if (definition.durable && existing.durable && definition.durable.version !== existing.durable.version) {
				if (definition.durable.version > existing.durable.version) result.set(definition.type, definition);
				return result;
			}
			if (definition !== existing) throw new Error(`duplicate latest event definition for ${definition.type}`);
			return result;
		}, new Map<string, Definition>()),
	);
}

export * as EventSchema from "./event.ts";
