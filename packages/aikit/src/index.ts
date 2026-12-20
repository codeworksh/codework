export * as Event from "./event/event.ts";
export { llm } from "./llm.ts";
export * as Failure from "./llm/failure.ts";
export * as Protocol from "./llm/protocol.ts";
export { getEnvApiKey } from "./llm/runtime.ts";
export { ThinkingBudgets } from "./llm/shared.ts";
export * as Message from "./message/message.ts";
export * as Transcript from "./message/transcript.ts";
export * as Model from "./model/model.ts";
export { stream } from "./stream.ts";
export { createAssistantMessageEventStream, EventStream } from "./utils/eventstream.ts";
export { normalizeOptionalNulls, validateSchema, validateToolArguments, validateToolCall } from "./utils/validation.ts";

export { createOpenAICodex, openaiCodex, openAICodexTools } from "./providers/openai-codex/index.ts";
export type {
	OpenAICodexGrammarConstraint,
	OpenAICodexProvider,
	OpenAICodexProviderSettings,
} from "./providers/openai-codex/index.ts";
export { createGitHubCopilot, githubCopilot } from "./providers/github-copilot/index.ts";
export type {
	GitHubCopilotApiKey,
	GitHubCopilotInteractionType,
	GitHubCopilotProvider,
	GitHubCopilotProviderSettings,
} from "./providers/github-copilot/index.ts";
export {
	clearEmulateScenarios,
	createEmulate,
	createEmulateScript,
	EMULATE_PREFIX,
	EMULATE_PROVIDER,
	emulate,
	emulateModel,
	getEmulateScenario,
	isEmulateModelId,
	isEmulateProvider,
	listEmulateScenarios,
	registerEmulateScenario,
	unregisterEmulateScenario,
} from "./providers/emulate/index.ts";
export type {
	EmulateError,
	EmulateErrorKind,
	EmulateFinishReason,
	EmulateLanguageModelOptions,
	EmulateProvider,
	EmulateProviderSettings,
	EmulateRequest,
	EmulateScenarioHandle,
	EmulateScript,
	EmulateScriptInput,
	EmulateScriptStep,
	EmulateToolCall,
	EmulateToolResult,
	EmulateTurn,
	EmulateTurnResolver,
	EmulateUsage,
} from "./providers/emulate/index.ts";

export type {
	AnthropicOptions,
	EmulateOptions,
	GitHubCopilotOptions,
	GoogleOptions,
	GoogleVertexAnthropicOptions,
	GoogleVertexOptions,
	OpenAICodexOptions,
	OpenAICompatibleOptions,
	OpenAIOptions,
	OpenRouterOptions,
	XaiOptions,
} from "./llm/options.ts";
export type { AssistantMessageEventStream } from "./utils/eventstream.ts";

// re-export typebox
export { Type } from "typebox";
export type { Static, TSchema } from "typebox";
