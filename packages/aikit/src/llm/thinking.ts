/*
 * @file How a thinking level becomes a budget, a ceiling, and provider options.
 *
 * Every provider spells reasoning differently -- an effort string, a token budget,
 * a level -- but they all draw from the same two numbers, and those two numbers
 * are decided together because the budget and the answer share one ceiling.
 */

import * as Message from "../message/message.ts";
import * as Model from "../model/model.ts";
import type { ProviderOptionBag, RuntimeOptions } from "./options.ts";
import {
	adjustMaxTokensForThinking,
	clampMaxTokensToContext,
	clampThinkingBudgetToAnswerRoom,
	thinkingBudgetForLevel,
} from "./shared.ts";

/**
 * The thinking budget and response ceiling for one request, resolved together.
 *
 * A budget and the answer share `model.maxTokens`, so neither can be decided
 * alone. `maxTokens` is what the request should ask for; `budget` is what fits
 * inside it once the answer keeps its floor.
 */
export interface Plan {
	readonly level: Model.ThinkingLevel;
	/** Fitted tokens, or Google's -1 sentinel for provider-managed dynamic thinking. */
	readonly budget: number;
	readonly maxTokens: number | undefined;
	/** The caller configured a budget for this level, rather than inheriting a default. */
	readonly explicit: boolean;
}

/** Anthropic rejects an enabled thinking block whose budget is under 1024 tokens. */
const ANTHROPIC_MIN_THINKING_BUDGET = 1024;

/**
 * The smallest budget this model will accept, for providers that take one at all.
 *
 * Adaptive models are exempt: they are sent an effort level and no budget, so
 * there is no floor to fall under.
 */
/** Whether the model talks Anthropic Messages — directly, or via Copilot's `/v1/messages` route. */
export function isAnthropicMessagesModel(model: Model.Info): boolean {
	const key = Model.optionsKey(model);
	if (key === "anthropic" || key === "google-vertex-anthropic") return true;
	return key === "github-copilot" && model.api?.method === Model.APIMethodEnum.messages;
}

function usesGoogleThinkingLevel(model: Model.Info): boolean {
	return model.compat?.supportsThinkingLevel ?? Model.usesGoogleThinkingLevelById(model.api?.id ?? model.id);
}

function minimumThinkingBudget(model: Model.Info): number {
	if (!isAnthropicMessagesModel(model)) return 0;
	return model.compat?.forceAdaptiveThinking ? 0 : ANTHROPIC_MIN_THINKING_BUDGET;
}

export function resolvePlan(model: Model.Info, context: Message.Context, options: RuntimeOptions): Plan {
	const clampToContext = (maxTokens: number | undefined) =>
		maxTokens === undefined ? undefined : clampMaxTokensToContext(model, context, maxTokens);

	const requested = options.reasoning;
	const level = requested ? Model.clampThinkingLevel(model, requested) : "off";
	if (level === "off") return { level, budget: 0, maxTokens: clampToContext(options.maxTokens), explicit: false };

	const budgets = { ...model.thinkingBudgets, ...options.thinkingBudgets };
	const explicit = options.thinkingBudgets?.[level] !== undefined;
	const key = Model.optionsKey(model);
	const usesGoogleBudget = (key === "google" || key === "google-vertex") && !usesGoogleThinkingLevel(model);
	const requestedBudget = thinkingBudgetForLevel(level, budgets);

	// A catalog entry without a ceiling gives the fit nothing to work against.
	if (model.maxTokens <= 0) {
		return { level, budget: requestedBudget, maxTokens: clampToContext(options.maxTokens), explicit };
	}

	// Google's -1 is a dynamic-thinking sentinel, not a negative token count.
	const dynamic = usesGoogleBudget && requestedBudget === -1;
	const adjusted = adjustMaxTokensForThinking(options.maxTokens, model.maxTokens, level, {
		[level]: dynamic ? 0 : requestedBudget,
	});
	const maxTokens = clampMaxTokensToContext(model, context, adjusted.maxTokens);

	/*
	 * Preserve an explicit small answer allowance when it fits, and apply the
	 * 1024-token reserve only when context pressure reduces it, rather than always:
	 * aikit deliberately permits small answers.
	 */
	const budget =
		maxTokens < adjusted.maxTokens
			? clampThinkingBudgetToAnswerRoom(adjusted.thinkingBudget, maxTokens)
			: adjusted.thinkingBudget;

	/*
	 * A budget below the provider's own floor is not a smaller amount of thinking,
	 * it is an invalid request. When the room has gone -- a nearly full window is
	 * the way there -- the turn goes out without thinking rather than not at all.
	 */
	if (budget < minimumThinkingBudget(model)) {
		return { level: "off", budget: 0, maxTokens, explicit };
	}

	return { level, budget: dynamic ? -1 : budget, maxTokens, explicit };
}

/**
 * Turn thinking off, in the provider's own words.
 *
 * Several models reason by default, so declining to *ask* for thinking is not the
 * same as asking for none: the caller ends up paying output tokens for reasoning
 * they never requested.
 *
 * OpenRouter fronts hundreds of third-party endpoints whose support varies per
 * endpoint -- several reject `"none"` with "reasoning is mandatory for this
 * endpoint and cannot be disabled" -- so an off effort is sent only when the
 * model's level map explicitly names one.
 */
function disabledProviderOptions(model: Model.Info): ProviderOptionBag {
	// A model that cannot reason has nothing to switch off.
	if (!model.reasoning) return {};

	const key = Model.optionsKey(model);

	if (key === "openrouter") {
		const off = model.thinkingLevelMap?.off;
		return typeof off === "string" ? { [key]: { reasoning: { effort: off } } } : {};
	}

	if (key === "anthropic" || key === "google-vertex-anthropic") {
		// `null` means this model cannot disable thinking and rejects the request. It
		// reasons at the API's default effort regardless, so name that effort on the
		// wire and the response records the level the model really ran at.
		if (model.thinkingLevelMap?.off === null) return { [key]: { effort: ANTHROPIC_DEFAULT_EFFORT } };
		return { [key]: { thinking: { type: "disabled" } } };
	}

	if (key === "github-copilot") {
		// Copilot accepts `thinking: {type:"disabled"}` on the Messages route, except for a
		// Claude that cannot disable thinking: it rejects the request, so the field is left
		// out and Copilot's default applies. On Responses, and for chat models that take
		// `reasoning_effort`, only the models mapped to an off effort take one.
		const off = model.thinkingLevelMap?.off;
		if (model.api?.method === Model.APIMethodEnum.messages) {
			return off === null ? {} : { [key]: { thinking: { type: "disabled" } } };
		}
		const takesEffort =
			model.api?.method === Model.APIMethodEnum.responses || model.compat?.supportsReasoningEffort === true;
		if (takesEffort && typeof off === "string") {
			return { [key]: { reasoningEffort: off } };
		}
		return {};
	}

	if (key === "google" || key === "google-vertex") {
		const thinkingConfig = googleDisabledThinkingConfig(model);
		return thinkingConfig ? { [key]: { thinkingConfig } } : {};
	}

	if (key === "openai" || key === "xai" || key === "openai-codex") {
		const off = model.thinkingLevelMap?.off;
		// `null` means this model cannot disable reasoning; sending an effort it
		// does not accept would fail the request outright.
		if (off === null) return {};
		return { [key]: { reasoningEffort: off ?? "none" } };
	}

	return {};
}

/**
 * Level models cannot fully disable thinking. For those, ask for the lowest level
 * the model takes and leave `includeThoughts` off so the thinking stays hidden.
 * Gemini 2.x takes a zero budget, unless its map says it cannot disable thinking.
 */
function googleDisabledThinkingConfig(model: Model.Info): Record<string, unknown> | undefined {
	const off = model.thinkingLevelMap?.off;
	if (!usesGoogleThinkingLevel(model)) return off === null ? undefined : { thinkingBudget: 0 };
	if (typeof off === "string") return { thinkingLevel: off };
	const lowest = Model.clampThinkingLevel(model, "off");
	const thinkingLevel = lowest === "off" ? "minimal" : (model.thinkingLevelMap?.[lowest] ?? lowest);
	return { thinkingLevel };
}

type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

// TODO(sanchitrk): should we go lower here like low or medium?
/** The effort Anthropic applies when a request names none. */
const ANTHROPIC_DEFAULT_EFFORT: AnthropicEffort = "high";

/**
 * The effort level an adaptive Claude model reasons at.
 *
 * A model's own `thinkingLevelMap` wins where it has an opinion -- that is where
 * per-model support for `xhigh` and `max` is recorded -- and the rest collapse onto
 * the three levels every adaptive model accepts.
 */
function anthropicEffort(model: Model.Info, level: Model.ActiveThinkingLevel): AnthropicEffort {
	const mapped = model.thinkingLevelMap?.[level];
	if (typeof mapped === "string") return mapped as AnthropicEffort;

	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "xhigh":
			return "xhigh";
		case "max":
			return "max";
		default:
			return "high";
	}
}

/**
 * The level of a request whose thinking level travels in the conversation instead of the top-level
 * effort, so a change keeps the cached prefix: Anthropic effort-only system messages, or Responses
 * `configuration_update` items. Each earlier reply is preceded by the level it ran at, and the
 * request ends with this one.
 */
export interface EffortMarkers {
	readonly wire: "anthropic" | "openai";
	readonly effort: string;
	/** Thinking off is sent as a level too (Codex), so a reply that ran with it off carries one. */
	readonly off: boolean;
}

const RESPONSES_MARKER_PROTOCOLS = new Set<string>([
	Model.KnownProviderEnum.openai,
	Model.KnownProviderEnum.openaiCodex,
	Model.KnownProviderEnum.githubCopilot,
]);

export function effortMarkers(model: Model.Info, plan: Plan, method: Model.APIMethodEnum): EffortMarkers | undefined {
	if (model.compat?.supportsMidConvoEffort !== true) return;
	const key = Model.optionsKey(model);
	const anthropic =
		key === "github-copilot" ? method === Model.APIMethodEnum.messages : isAnthropicMessagesModel(model);
	if (anthropic) {
		// Anthropic rejects markers that change level while thinking is disabled.
		if (plan.level === "off" && model.reasoning && model.thinkingLevelMap?.off !== null) return;
		return {
			wire: "anthropic",
			effort: plan.level === "off" ? ANTHROPIC_DEFAULT_EFFORT : anthropicEffort(model, plan.level),
			off: false,
		};
	}
	if (!RESPONSES_MARKER_PROTOCOLS.has(model.protocol) || method !== Model.APIMethodEnum.responses) return;
	const codex = model.protocol === Model.KnownProviderEnum.openaiCodex;
	if (plan.level === "off") {
		// Codex sends off as effort "none", so switching to off keeps the cache too.
		if (!codex || !model.reasoning) return;
		const off = model.thinkingLevelMap?.off === undefined ? "none" : model.thinkingLevelMap.off;
		return off ? { wire: "openai", effort: off, off: true } : undefined;
	}
	const effort = model.thinkingLevelMap?.[plan.level] ?? plan.level;
	return effort ? { wire: "openai", effort, off: codex } : undefined;
}

/**
 * The top-level effort is part of the cached prompt, so with markers it never changes. Claude's is
 * "low" because organizations can cap effort and reject a request that names any level above it.
 */
function markedProviderOptions(model: Model.Info, markers: EffortMarkers): ProviderOptionBag {
	const key = Model.optionsKey(model);
	if (markers.wire === "openai") {
		// Codex's transport takes the first marker as the request's effort instead.
		return model.protocol === Model.KnownProviderEnum.openaiCodex ? {} : { [key]: { reasoningEffort: "medium" } };
	}
	return {
		[key]: {
			// A thinking block bound to a different prefix is dropped instead of failing the request.
			thinking: { type: "adaptive", display: "summarized", blockBinding: { prefixMismatchBehavior: "drop_block" } },
			effort: "low",
		},
	};
}

export function reasoningProviderOptions(model: Model.Info, plan: Plan, markers?: EffortMarkers): ProviderOptionBag {
	if (markers) return markedProviderOptions(model, markers);
	const level = plan.level;
	if (level === "off") return disabledProviderOptions(model);

	const mapped = model.thinkingLevelMap?.[level] ?? level;
	if (!mapped) return {};

	const key = Model.optionsKey(model);
	const budget = plan.budget;

	if (key === "openai" || key === "xai" || key === "openai-codex") {
		return { [key]: { reasoningEffort: mapped } };
	}

	if (key === "github-copilot") {
		const method = model.api?.method;
		if (method === Model.APIMethodEnum.responses) {
			return { [key]: { reasoningEffort: mapped } };
		}
		if (method === Model.APIMethodEnum.messages) {
			if (model.compat?.forceAdaptiveThinking) {
				return {
					[key]: {
						thinking: { type: "adaptive", display: "summarized" },
						effort: anthropicEffort(model, level),
					},
				};
			}
			return {
				[key]: {
					thinking: {
						type: "enabled",
						budgetTokens: budget,
					},
				},
			};
		}
		// On the chat route the catalog says whether a model takes `reasoning_effort`;
		// models that take a budget field carry `compat.supportsThinkingTokenBudget`.
		if (model.compat?.supportsReasoningEffort) return { [key]: { reasoningEffort: mapped } };
		return {};
	}

	if (key === "openrouter") {
		return {
			[key]: {
				reasoning: {
					effort: mapped,
				},
			},
		};
	}

	if (key === "google" || key === "google-vertex") {
		// Gemini 3 and later and Gemma 4 take a level; earlier families take a token budget.
		// The shared clamp reaches xhigh only where the model's level map takes it.
		if (usesGoogleThinkingLevel(model)) {
			return { [key]: { thinkingConfig: { thinkingLevel: mapped, includeThoughts: true } } };
		}
		return {
			[key]: {
				thinkingConfig: {
					includeThoughts: true,
					thinkingBudget: budget,
				},
			},
		};
	}

	if (key === "anthropic" || key === "google-vertex-anthropic") {
		// Newer Claude models size their own thinking from an effort level. Handing
		// them a fixed budget pins every turn to one depth instead.
		if (model.compat?.forceAdaptiveThinking) {
			return {
				[key]: {
					thinking: { type: "adaptive", display: "summarized" },
					effort: anthropicEffort(model, level),
				},
			};
		}

		return {
			[key]: {
				thinking: {
					type: "enabled",
					// Already fitted under `plan.maxTokens` with the answer floor reserved.
					// Re-clamping here would reserve that floor a second time.
					budgetTokens: budget,
				},
			},
		};
	}

	return {};
}

/**
 * The provider-native thinking value a request carried, read off the exact body the
 * adapter sent. Adapters drop efforts they believe a model rejects, so the options
 * aikit hands them can say more than the wire did.
 */
export function providerThinkingLevel(body: unknown): string | undefined {
	const value =
		lastMarker(field(body, "messages"), (message) => field(message, "role") === "system", "output_config") ??
		lastMarker(field(body, "input"), (item) => field(item, "type") === "configuration_update", "reasoning") ??
		field(body, "reasoning", "effort") ??
		field(body, "reasoning_effort") ??
		field(body, "generationConfig", "thinkingConfig", "thinkingLevel") ??
		// An effort sent alongside disabled thinking only shapes the answer; it is not a thinking level.
		(field(body, "thinking", "type") === "disabled" ? undefined : field(body, "output_config", "effort"));
	return typeof value === "string" ? value : undefined;
}

/** With effort markers the last one sets the level the reply runs at, not the fixed top-level effort. */
function lastMarker(list: unknown, matches: (item: unknown) => boolean, key: string): unknown {
	if (!Array.isArray(list)) return;
	return field(
		list.findLast((item: unknown) => matches(item) && typeof field(item, key, "effort") === "string"),
		key,
		"effort",
	);
}

function field(value: unknown, ...keys: string[]): unknown {
	return keys.reduce<unknown>(
		(at, key) => (typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined),
		value,
	);
}
