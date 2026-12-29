import { LoadAPIKeyError, NoSuchModelError, type LanguageModelV3, type ProviderV3 } from "@ai-sdk/provider";
import type { TSchema } from "typebox";
import { parseHttpOrigin } from "../../llm/runtime.ts";
import type * as Message from "../../message/message.ts";
import { getOpenAICodexAccountId } from "../../oauth/openai/codex.ts";
import {
	ResponsesLanguageModel,
	clampPromptCacheKey,
	type ResponsesCompatibility,
	type ResponsesRequestProfile,
	type ResponsesServiceTier,
} from "../responses/model.ts";

const OPENAI_CODEX_API_KEY_ENV = "OPENAI_CODEX_API_KEY";
const OPENAI_CODEX_DEFAULT_BASE_URL = "https://chatgpt.com/backend-api";
const OPENAI_CODEX_DEFAULT_ORIGIN = parseHttpOrigin(OPENAI_CODEX_DEFAULT_BASE_URL)!;

export type OpenAICodexModelId =
	| "gpt-5.6-luna"
	| "gpt-5.6-sol"
	| "gpt-5.6-terra"
	| "gpt-6-astra"
	| "gpt-6-luna"
	| "gpt-6-sol"
	| "gpt-6.1-sol"
	| "gpt-6.1-terra"
	| "gpt-6.2-astra"
	| "gpt-6.2-sol"
	| "gpt-6.3-astra"
	| (string & {});

export type OpenAICodexCompatibility = ResponsesCompatibility;

/** The ChatGPT Codex backend takes a zstd-compressed body and forwards `max_output_tokens` unless disabled via compat. */
const CODEX_REQUEST: ResponsesRequestProfile = {
	maxOutputTokens: true,
	encryptedReasoning: "always",
	compress: true,
	toolDefaults: true,
	textVerbosity: "low",
	// On Codex, a medium request effort with a high update can reason less than a high request.
	effortBaseline: "initial",
};

/**
 * Resolve the Codex responses endpoint from a base URL that may already
 * include the `/codex` or `/codex/responses` suffix.
 */
export function resolveOpenAICodexUrl(baseUrl?: string): string {
	const raw = baseUrl?.trim() ? baseUrl : OPENAI_CODEX_DEFAULT_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

/** Tool helpers for Responses-only tool kinds. */
export const openAICodexTools = {
	custom<TParameters extends TSchema>(args: {
		name: string;
		description: string;
		parameters: TParameters;
		format: { type: "grammar"; syntax: "lark" | "regex"; definition: string };
	}): Message.Tool<TParameters> {
		return {
			name: args.name,
			description: args.description,
			parameters: args.parameters,
			constrainedSampling: {
				type: "grammar",
				variants:
					args.format.syntax === "lark"
						? { openai_lark: args.format.definition }
						: { openai_regex: args.format.definition },
			},
		};
	},
};

const DEFAULT_ORIGINATOR = "codework";

export interface OpenAICodexProvider extends ProviderV3 {
	(modelId: OpenAICodexModelId): LanguageModelV3;

	languageModel(modelId: OpenAICodexModelId): LanguageModelV3;

	/** Alias for `languageModel`; the Codex API only speaks the Responses protocol. */
	responses(modelId: OpenAICodexModelId): LanguageModelV3;
}

export interface OpenAICodexProviderSettings {
	/**
	 * Base URL for the Codex backend.
	 * Defaults to `https://chatgpt.com/backend-api`.
	 */
	baseURL?: string;

	/**
	 * ChatGPT OAuth access token (JWT) used as the API key.
	 * Defaults to the `OPENAI_CODEX_API_KEY` environment variable.
	 * A function can be passed to resolve a fresh token per request.
	 */
	apiKey?: string | (() => string | PromiseLike<string>);

	/**
	 * ChatGPT account id sent as the `chatgpt-account-id` header.
	 * Extracted from the JWT access token when omitted.
	 */
	accountId?: string;

	/** Custom headers merged into every request. */
	headers?: Record<string, string>;

	/** Custom fetch implementation. */
	fetch?: typeof globalThis.fetch;

	/** Session id used for request identity, the `session-id` header, and prompt cache affinity. */
	sessionId?: string;

	/** Default service tier for requests. */
	serviceTier?: ResponsesServiceTier;

	/** `originator` header value; defaults to `codework`. */
	originator?: string;

	/** Model capabilities supplied by aikit or the direct caller; absent flags are disabled. */
	compat?: OpenAICodexCompatibility;
}

async function resolveApiKey(settings: OpenAICodexProviderSettings, baseURL: string): Promise<string> {
	if (settings.apiKey !== undefined) {
		const apiKey = typeof settings.apiKey === "function" ? await settings.apiKey() : settings.apiKey;
		if (!apiKey) {
			throw new LoadAPIKeyError({
				message: `OpenAI Codex API key is missing. Pass it using the 'apiKey' option or the ${OPENAI_CODEX_API_KEY_ENV} environment variable.`,
			});
		}
		return apiKey;
	}

	if (parseHttpOrigin(baseURL) !== OPENAI_CODEX_DEFAULT_ORIGIN) {
		throw new LoadAPIKeyError({
			message: `Refusing to send ambient ${OPENAI_CODEX_API_KEY_ENV} credentials to custom baseURL "${baseURL}". Pass an explicit 'apiKey' option for this host or use the default OpenAI Codex endpoint (${OPENAI_CODEX_DEFAULT_BASE_URL}).`,
		});
	}

	const apiKey = typeof process === "undefined" ? undefined : process.env[OPENAI_CODEX_API_KEY_ENV];
	if (!apiKey) {
		throw new LoadAPIKeyError({
			message: `OpenAI Codex API key is missing. Pass it using the 'apiKey' option or the ${OPENAI_CODEX_API_KEY_ENV} environment variable.`,
		});
	}

	return apiKey;
}

function resolveAccountId(settings: OpenAICodexProviderSettings, apiKey: string): string {
	const accountId = settings.accountId ?? getOpenAICodexAccountId(apiKey);
	if (!accountId) {
		throw new LoadAPIKeyError({
			message:
				"Failed to extract the ChatGPT account id from the OpenAI Codex access token. " +
				"Provide it using the 'accountId' option or pass a valid ChatGPT OAuth JWT as the API key.",
		});
	}
	return accountId;
}

export function createOpenAICodex(options: OpenAICodexProviderSettings = {}): OpenAICodexProvider {
	const baseURL = options.baseURL?.replace(/\/+$/, "") || OPENAI_CODEX_DEFAULT_BASE_URL;
	const sessionId = clampPromptCacheKey(options.sessionId);

	const getHeaders = async (): Promise<Record<string, string | undefined>> => {
		const apiKey = await resolveApiKey(options, baseURL);
		const accountId = resolveAccountId(options, apiKey);

		return {
			originator: options.originator ?? DEFAULT_ORIGINATOR,
			"x-codex-exclude": "tools,usage.attribution",
			"x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
			...options.headers,
			Authorization: `Bearer ${apiKey}`,
			"chatgpt-account-id": accountId,
			"OpenAI-Beta": "responses=experimental",
			accept: "text/event-stream",
			"content-type": "application/json",
			...(sessionId ? { "session-id": sessionId, "x-client-request-id": sessionId } : {}),
		};
	};

	const createLanguageModel = (modelId: OpenAICodexModelId) =>
		new ResponsesLanguageModel(modelId, {
			provider: "openai-codex",
			label: "OpenAI Codex",
			url: resolveOpenAICodexUrl(baseURL),
			headers: getHeaders,
			request: CODEX_REQUEST,
			...(options.fetch !== undefined && { fetch: options.fetch }),
			...(sessionId !== undefined && { promptCacheKey: sessionId }),
			...(options.serviceTier !== undefined && { serviceTier: options.serviceTier }),
			...(options.compat !== undefined && { compat: options.compat }),
		});

	const provider = function (modelId: OpenAICodexModelId) {
		if (new.target) {
			throw new Error("openAI codex model function cannot be called with the new keyword.");
		}
		return createLanguageModel(modelId);
	};

	provider.specificationVersion = "v3" as const;
	provider.languageModel = createLanguageModel;
	provider.responses = createLanguageModel;

	provider.embeddingModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
	};
	provider.textEmbeddingModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
	};
	provider.imageModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "imageModel" });
	};

	return provider as OpenAICodexProvider;
}

/**
 * Default provider instance using `OPENAI_CODEX_API_KEY`.
 */
export const openaiCodex = createOpenAICodex();
