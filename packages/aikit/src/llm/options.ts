import type { AnthropicLanguageModelOptions, AnthropicProviderSettings } from "@ai-sdk/anthropic";
import type { GoogleGenerativeAIProviderSettings, GoogleLanguageModelOptions } from "@ai-sdk/google";
import type { GoogleVertexProviderSettings } from "@ai-sdk/google-vertex";
import type { GoogleVertexAnthropicProviderSettings } from "@ai-sdk/google-vertex/anthropic";
import type {
	OpenAILanguageModelChatOptions,
	OpenAILanguageModelCompletionOptions,
	OpenAILanguageModelResponsesOptions,
	OpenAIProviderSettings,
} from "@ai-sdk/openai";
import type {
	OpenAICompatibleLanguageModelChatOptions,
	OpenAICompatibleLanguageModelCompletionOptions,
	OpenAICompatibleProviderSettings,
} from "@ai-sdk/openai-compatible";
import type { XaiLanguageModelResponsesOptions, XaiProviderSettings } from "@ai-sdk/xai";
import type { OpenRouterProviderOptions, OpenRouterProviderSettings } from "@openrouter/ai-sdk-provider";
import { Type, type Static } from "typebox";
import * as Model from "../model/model.ts";
import type { EmulateLanguageModelOptions, EmulateProviderSettings } from "../providers/emulate/index.ts";
import type { GitHubCopilotProviderSettings } from "../providers/github-copilot/index.ts";
import type { OpenAICodexProviderSettings } from "../providers/openai-codex/index.ts";
import type { ResponsesLanguageModelOptions } from "../providers/responses/model.ts";
import type * as Protocol from "./protocol.ts";
import { SharedOptions, ThinkingBudgets } from "./shared.ts";

export const Options = Type.Evaluate(
	Type.Intersect([
		SharedOptions,
		Type.Object({
			baseURL: Type.Optional(Type.String()),
			method: Type.Optional(Model.APIMethodEnumSchema),
			modelId: Type.Optional(Type.String()),
			reasoning: Type.Optional(Model.ActiveThinkingLevel),
			thinkingBudgets: Type.Optional(ThinkingBudgets),
			toolChoice: Type.Optional(Type.Any()),
			activeTools: Type.Optional(Type.Array(Type.String())),
			factoryOptions: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
			providerOptions: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()))),
		}),
	]),
);

export type ProviderOptionBag = Record<string, Record<string, unknown> | undefined>;

/** Caller options as the transport sees them, after protocol-level fields are merged in. */
export type RuntimeOptions = Options & Protocol.CommonOptions;

export type AISDKOptions<
	TFactoryOptions,
	TProviderOptions extends ProviderOptionBag = ProviderOptionBag,
> = Protocol.CommonOptions & {
	baseURL?: string;
	method?: Model.APIMethodEnum;
	modelId?: string;
	toolChoice?: unknown;
	activeTools?: string[];
	factoryOptions?: Partial<TFactoryOptions> & Record<string, unknown>;
	providerOptions?: TProviderOptions & ProviderOptionBag;
};

type OpenAILanguageOptions =
	| OpenAILanguageModelResponsesOptions
	| OpenAILanguageModelChatOptions
	| OpenAILanguageModelCompletionOptions;
type OpenAICompatibleLanguageOptions =
	| OpenAICompatibleLanguageModelChatOptions
	| OpenAICompatibleLanguageModelCompletionOptions;
// xAI serves only the Responses API.
type XaiLanguageOptions = XaiLanguageModelResponsesOptions;
type GitHubCopilotLanguageOptions =
	| AnthropicLanguageModelOptions
	| ResponsesLanguageModelOptions
	| OpenAICompatibleLanguageModelChatOptions;

export type OpenAIOptions = AISDKOptions<OpenAIProviderSettings, { openai?: OpenAILanguageOptions }>;
export type AnthropicOptions = AISDKOptions<AnthropicProviderSettings, { anthropic?: AnthropicLanguageModelOptions }>;
export type GoogleOptions = AISDKOptions<GoogleGenerativeAIProviderSettings, { google?: GoogleLanguageModelOptions }>;
export type GoogleVertexOptions = AISDKOptions<GoogleVertexProviderSettings>;
export type GoogleVertexAnthropicOptions = AISDKOptions<GoogleVertexAnthropicProviderSettings>;
export type OpenAICompatibleOptions = AISDKOptions<
	OpenAICompatibleProviderSettings,
	{ "openai-compatible"?: OpenAICompatibleLanguageOptions }
>;
export type OpenAICodexOptions = AISDKOptions<
	OpenAICodexProviderSettings,
	{ "openai-codex"?: ResponsesLanguageModelOptions }
>;
export type GitHubCopilotOptions = AISDKOptions<
	GitHubCopilotProviderSettings,
	{ "github-copilot"?: GitHubCopilotLanguageOptions }
>;
export type OpenRouterOptions = AISDKOptions<OpenRouterProviderSettings, { openrouter?: OpenRouterProviderOptions }>;
export type XaiOptions = AISDKOptions<XaiProviderSettings, { xai?: XaiLanguageOptions }>;
export type EmulateOptions = AISDKOptions<EmulateProviderSettings, { emulate?: EmulateLanguageModelOptions }>;

export type Options = Static<typeof Options>;
