export { createEmulate, emulate } from "./emulate-provider.ts";
export {
	EMULATE_NPM_PACKAGE,
	EMULATE_PREFIX,
	EMULATE_PROVIDER,
	emulateCatalogModel,
	emulateModel,
	isEmulateModelId,
	isEmulateProvider,
} from "./model.ts";
export {
	clearEmulateScenarios,
	createEmulateScript,
	getEmulateScenario,
	isBuiltInEmulateScenario,
	listEmulateScenarios,
	registerEmulateScenario,
	unregisterEmulateScenario,
} from "./script.ts";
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
} from "./types.ts";
