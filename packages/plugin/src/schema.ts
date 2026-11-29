import { Message, Model } from "@codeworksh/aikit";
import type { Static, TSchema } from "typebox";
import TypeBoxSchema from "typebox/schema";

const aikitValidators = new WeakMap<TSchema, ReturnType<typeof TypeBoxSchema.Compile>>();

const aikitValidatorFor = <T extends TSchema>(schema: T): ReturnType<typeof TypeBoxSchema.Compile<T>> => {
	const cached = aikitValidators.get(schema) as ReturnType<typeof TypeBoxSchema.Compile<T>> | undefined;
	if (cached !== undefined) return cached;
	const compiled = TypeBoxSchema.Compile(schema);
	aikitValidators.set(schema, compiled);
	return compiled;
};

const aikitErrorPath = (error: {
	readonly instancePath?: string;
	readonly params?: Record<string, unknown>;
}): string => {
	if (error.instancePath) return error.instancePath.substring(1);
	const required = error.params?.requiredProperties;
	return Array.isArray(required) ? required.join(", ") : "root";
};

const validateAikitSchema = <T extends TSchema>(schema: T, value: unknown, label: string): Static<T> => {
	const validator = aikitValidatorFor(schema);
	if (validator.Check(value)) return value;

	const [, issues] = validator.Errors(value);
	const details = issues.map((issue) => ` - ${aikitErrorPath(issue)}: ${issue.message}`).join("\n") || "unknown error";
	throw new Error(`validation failed for ${label}\n${details}`);
};

/** Validate an aikit message without coercing or rewriting durable data. */
export const validateAikitMessage = (value: unknown, label: string): Message.Message =>
	validateAikitSchema(Message.MessageSchema, value, label);

export const validateAikitUserMessage = (value: unknown, label: string): Message.UserMessage =>
	validateAikitSchema(Message.UserMessageSchema, value, label);

export const validateAikitAssistantMessage = (value: unknown, label: string): Message.AssistantMessage =>
	validateAikitSchema(Message.AssistantMessageSchema, value, label);

export const validateAikitAssistantPart = (value: unknown, label: string): Message.AssistantMessage["parts"][number] =>
	validateAikitSchema(Message.AssistantMessageSchema.properties.parts.items, value, label);

export const validateAikitToolCallTerminalPart = (value: unknown, label: string): Message.ToolCallTerminalPart =>
	validateAikitSchema(Message.ToolCallTerminalPartSchema, value, label);

export const validateAikitModelInfo = (value: unknown, label: string): Model.Info =>
	validateAikitSchema(Model.Info, value, label);

export const isAikitModelInfo = (value: unknown): value is Model.Info => aikitValidatorFor(Model.Info).Check(value);

export const isAikitAssistantMessage = (value: unknown): value is Message.AssistantMessage =>
	aikitValidatorFor(Message.AssistantMessageSchema).Check(value);

export const isAikitAssistantPart = (value: unknown): value is Message.AssistantMessage["parts"][number] =>
	aikitValidatorFor(Message.AssistantMessageSchema.properties.parts.items).Check(value);

export const isAikitToolCallTerminalPart = (value: unknown): value is Message.ToolCallTerminalPart =>
	aikitValidatorFor(Message.ToolCallTerminalPartSchema).Check(value);
