import { Experimental_DecisionUnsupportedQuestionTypeError } from "@ai-sdk/provider";
import Type, { type Static } from "typebox";
import * as Model from "../model/model.ts";
import * as Failure from "./failure.ts";

export const UnsupportedCapabilityErrorSchema = Type.Object({
	_tag: Type.Literal("UnsupportedCapability"),
	provider: Type.String(),
	model: Type.String(),
	required: Model.CapabilitySchema,
	supported: Type.Array(Model.CapabilitySchema),
	message: Type.String(),
});
export type UnsupportedCapabilityError = Static<typeof UnsupportedCapabilityErrorSchema>;

export const UnsupportedInputErrorSchema = Type.Object({
	_tag: Type.Literal("UnsupportedInput"),
	provider: Type.String(),
	model: Type.String(),
	modality: Type.String(),
	reason: Type.String(),
	message: Type.String(),
});
export type UnsupportedInputError = Static<typeof UnsupportedInputErrorSchema>;

export const UnsupportedOptionErrorSchema = Type.Object({
	_tag: Type.Literal("UnsupportedOption"),
	provider: Type.String(),
	model: Type.String(),
	option: Type.String(),
	reason: Type.String(),
	message: Type.String(),
});
export type UnsupportedOptionError = Static<typeof UnsupportedOptionErrorSchema>;

export const UnsupportedMethodErrorSchema = Type.Object({
	_tag: Type.Literal("UnsupportedMethod"),
	provider: Type.String(),
	model: Type.String(),
	method: Type.String(),
	message: Type.String(),
});
export type UnsupportedMethodError = Static<typeof UnsupportedMethodErrorSchema>;

export const InvalidInputErrorSchema = Type.Object({
	_tag: Type.Literal("InvalidInput"),
	field: Type.Optional(Type.String()),
	message: Type.String(),
});
export type InvalidInputError = Static<typeof InvalidInputErrorSchema>;

export const AbortedErrorSchema = Type.Object({
	_tag: Type.Literal("Aborted"),
	message: Type.String(),
});
export type AbortedError = Static<typeof AbortedErrorSchema>;

export const CallErrorSchema = Type.Union([
	UnsupportedCapabilityErrorSchema,
	UnsupportedInputErrorSchema,
	UnsupportedOptionErrorSchema,
	UnsupportedMethodErrorSchema,
	InvalidInputErrorSchema,
	AbortedErrorSchema,
	Failure.FailureSchema,
]);
export type CallError = Static<typeof CallErrorSchema>;

export function unsupportedCapability(model: Model.Info, required: Model.Capability): UnsupportedCapabilityError {
	const supported = Model.supportedCapabilities(model);
	const list = supported.length > 0 ? supported.join(", ") : "none";
	return {
		_tag: "UnsupportedCapability",
		provider: model.provider.id,
		model: model.id,
		required,
		supported,
		message: `model "${model.provider.id}/${model.id}" does not support "${required}" (supported: ${list})`,
	};
}

export function unsupportedInput(model: Model.Info, modality: string, reason: string): UnsupportedInputError {
	return {
		_tag: "UnsupportedInput",
		provider: model.provider.id,
		model: model.id,
		modality,
		reason,
		message: `model "${model.provider.id}/${model.id}" does not accept ${modality} input: ${reason}`,
	};
}

export function unsupportedOption(model: Model.Info, option: string, reason: string): UnsupportedOptionError {
	return {
		_tag: "UnsupportedOption",
		provider: model.provider.id,
		model: model.id,
		option,
		reason,
		message: `model "${model.provider.id}/${model.id}" does not support option "${option}": ${reason}`,
	};
}

export function unsupportedMethod(model: Model.Info, method: string): UnsupportedMethodError {
	return {
		_tag: "UnsupportedMethod",
		provider: model.provider.id,
		model: model.id,
		method,
		message: `model "${model.provider.id}/${model.id}" uses unsupported API method "${method}"`,
	};
}

export function invalidInput(message: string, field?: string): InvalidInputError {
	return {
		_tag: "InvalidInput",
		...(field !== undefined ? { field } : {}),
		message,
	};
}

export function aborted(message = "request was aborted"): AbortedError {
	return {
		_tag: "Aborted",
		message,
	};
}

export function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (error instanceof DOMException && error.name === "AbortError") return true;
	if (error instanceof Error && error.name === "AbortError") return true;
	return false;
}

export function normalizeCallError(model: Model.Info, error: unknown, signal?: AbortSignal): CallError {
	if (isAbortLike(error, signal)) return aborted();
	if (Experimental_DecisionUnsupportedQuestionTypeError.isInstance(error)) {
		return unsupportedOption(
			model,
			`questions.${error.questionId}.type`,
			`question type "${error.questionType}" is not supported by ${model.provider.id}/${model.id}`,
		);
	}
	return Failure.normalize(error);
}
