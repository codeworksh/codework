import * as CallError from "../llm/call-error.ts";
import * as Model from "../model/model.ts";
import { runAISDKDecision } from "./aisdk.ts";
import { getDecisionTransport, registerDecisionTransport } from "./registry.ts";
import { runSystemOneDecision } from "./system-one.ts";
import type { Options, Question, Request, Result } from "./types.ts";

registerDecisionTransport(Model.APIMethodEnum.decisionModel, runAISDKDecision);
registerDecisionTransport(Model.APIMethodEnum.evaluationModel, runAISDKDecision);
registerDecisionTransport(Model.APIMethodEnum.systemOne, runSystemOneDecision);

const DEFAULT_QUESTION_TYPES: ReadonlyArray<Model.DecisionQuestionType> = ["choice", "score", "boolean"];

function validateQuestion(id: string, question: Question): CallError.InvalidInputError | undefined {
	if (question.type === "choice") {
		if (
			!question.criteria ||
			typeof question.criteria !== "object" ||
			Array.isArray(question.criteria) ||
			Object.keys(question.criteria).length === 0
		) {
			return CallError.invalidInput(
				`choice question "${id}" must define at least one criterion`,
				`questions.${id}.criteria`,
			);
		}
		return undefined;
	}
	if (question.type === "score") {
		if (!Array.isArray(question.criteria) || question.criteria.length < 2) {
			return CallError.invalidInput(
				`score question "${id}" must define at least two criteria levels`,
				`questions.${id}.criteria`,
			);
		}
		return undefined;
	}
	if (question.type === "boolean") {
		const hasInstructions = question.instructions !== undefined && question.instructions !== null;
		const hasTrue = question.criteria?.true !== undefined && question.criteria?.true !== null;
		const hasFalse = question.criteria?.false !== undefined && question.criteria?.false !== null;
		if (!hasInstructions && !hasTrue && !hasFalse) {
			return CallError.invalidInput(
				`boolean question "${id}" must provide instructions or at least one criterion description`,
				`questions.${id}`,
			);
		}
		return undefined;
	}
	return undefined;
}

function validateRequest(model: Model.Info, request: Request): CallError.CallError | undefined {
	if (!Model.hasCapability(model, Model.CapabilityEnum.decision)) {
		return CallError.unsupportedCapability(model, Model.CapabilityEnum.decision);
	}

	if (typeof request.state === "string") {
		if (request.state.trim().length === 0) {
			return CallError.invalidInput("state must not be empty", "state");
		}
	} else if (Array.isArray(request.state)) {
		if (request.state.length === 0) {
			return CallError.invalidInput("state must contain at least one part", "state");
		}
		const hasImage = request.state.some((part) => part.type === "image");
		if (hasImage && !model.input.includes("image")) {
			return CallError.unsupportedInput(model, "image", "model accepts text input only");
		}
	} else if (typeof request.state !== "object" || request.state === null) {
		return CallError.invalidInput("state must be a string, object, or array of state parts", "state");
	}

	if (
		typeof request.questions !== "object" ||
		request.questions === null ||
		Array.isArray(request.questions) ||
		Object.keys(request.questions).length === 0
	) {
		return CallError.invalidInput("questions must be a non-empty record", "questions");
	}

	const supportedTypes = new Set<Model.DecisionQuestionType>(
		Model.capabilitiesOf(model).decision?.questionTypes ?? DEFAULT_QUESTION_TYPES,
	);

	for (const [id, question] of Object.entries(request.questions)) {
		if (!supportedTypes.has(question.type)) {
			return CallError.unsupportedOption(
				model,
				`questions.${id}.type`,
				`question type "${question.type}" is not supported (supported: ${[...supportedTypes].join(", ")})`,
			);
		}
		const shapeError = validateQuestion(id, question);
		if (shapeError) return shapeError;
	}

	return undefined;
}

/**
 * Run a decision/evaluation call against a decision-capable model.
 * Fails fast pre-flight with typed error values (zero network calls or spend on invalid requests).
 */
export async function decide(model: Model.Info, request: Request, options: Options = {}): Promise<Result> {
	const created = Date.now();
	const preflightError = validateRequest(model, request);
	if (preflightError) {
		return { ok: false, error: preflightError, time: { created, completed: Date.now() } };
	}

	const method = Model.capabilityApi(model, Model.CapabilityEnum.decision)?.method;
	if (!method) {
		return {
			ok: false,
			error: CallError.unsupportedMethod(model, "<unset>"),
			time: { created, completed: Date.now() },
		};
	}

	const transport = getDecisionTransport(method);
	if (!transport) {
		return {
			ok: false,
			error: CallError.unsupportedMethod(model, method),
			time: { created, completed: Date.now() },
		};
	}

	try {
		return await transport(model, request, options, created);
	} catch (error) {
		return {
			ok: false,
			error: CallError.normalizeCallError(model, error, options.signal),
			time: { created, completed: Date.now() },
		};
	}
}
