import type * as CallError from "../llm/call-error.ts";
import type * as Message from "../message/message.ts";
import type * as Model from "../model/model.ts";

/** Structured or plain-text content for decision instructions and criteria. */
export type DecisionInput = string | Readonly<Record<string, unknown>> | readonly unknown[];

export type DecisionStatePart =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string }
	| { readonly type: "json"; readonly value: unknown };

export type DecisionState = string | Readonly<Record<string, unknown>> | readonly DecisionStatePart[];

export interface ChoiceQuestion {
	readonly type: "choice";
	readonly instructions?: DecisionInput | null;
	readonly criteria: Readonly<Record<string, DecisionInput | null>>;
}

export interface ScoreQuestion {
	readonly type: "score";
	readonly instructions?: DecisionInput | null;
	readonly criteria: readonly (DecisionInput | null)[];
}

export interface BooleanQuestion {
	readonly type: "boolean";
	readonly instructions?: DecisionInput | null;
	readonly criteria?: {
		readonly true?: DecisionInput | null;
		readonly false?: DecisionInput | null;
	} | null;
}

export interface BoxQuestion {
	readonly type: "box";
	readonly instructions?: DecisionInput | null;
}

export type Question = ChoiceQuestion | ScoreQuestion | BooleanQuestion | BoxQuestion;

export interface Request {
	readonly state: DecisionState;
	readonly questions: Readonly<Record<string, Question>>;
}

export interface Options {
	readonly apiKey?: string;
	readonly baseURL?: string;
	readonly headers?: Record<string, string>;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly maxRetries?: number;
	readonly maxOutputTokens?: number;
	readonly reasoning?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
	readonly factoryOptions?: Record<string, unknown>;
	readonly providerOptions?: Record<string, Record<string, unknown>>;
}

export type Answer =
	| { readonly type: "choice"; readonly choice: string; readonly probabilities?: Record<string, number> }
	| { readonly type: "score"; readonly score: number; readonly probabilities?: Record<string, number> }
	| { readonly type: "boolean"; readonly probability: number }
	| {
			readonly type: "box";
			readonly box: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number };
	  }
	| { readonly type: "refusal" };

export interface TimeSpan {
	readonly created: number;
	readonly completed: number;
}

export interface SuccessResult {
	readonly ok: true;
	readonly answers: Record<string, Answer>;
	readonly usage: Message.Usage;
	readonly responseId?: string;
	readonly responseModel?: string;
	readonly warnings?: string[];
	readonly time: TimeSpan;
}

export interface ErrorResult {
	readonly ok: false;
	readonly error: CallError.CallError;
	/** Present only when the provider reported billed usage despite returning a failure (e.g. refusal). */
	readonly usage?: Message.Usage;
	readonly time: TimeSpan;
}

export type Result = SuccessResult | ErrorResult;

export type Transport = (model: Model.Info, request: Request, options: Options, created: number) => Promise<Result>;
