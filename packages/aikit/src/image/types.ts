import type * as CallError from "../llm/call-error.ts";
import type * as Message from "../message/message.ts";
import type * as Model from "../model/model.ts";

export interface Request {
	readonly prompt?: string;
	readonly images?: readonly Message.ImageContent[];
	readonly mask?: Message.ImageContent;
	readonly count?: number;
	readonly aspectRatio?: string;
	readonly size?: string;
	readonly seed?: number;
}

export interface Options {
	readonly apiKey?: string;
	readonly baseURL?: string;
	readonly headers?: Record<string, string>;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly maxRetries?: number;
	readonly factoryOptions?: Record<string, unknown>;
	readonly providerOptions?: Record<string, Record<string, unknown>>;
}

export interface TimeSpan {
	readonly created: number;
	readonly completed: number;
}

export interface SuccessResult {
	readonly ok: true;
	readonly images: Message.ImageContent[];
	readonly text?: string;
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
