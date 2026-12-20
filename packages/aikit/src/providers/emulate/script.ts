import type { JSONSchema7 } from "@ai-sdk/provider";
import { EMULATE_PREFIX, EMULATE_PROVIDER } from "./model.ts";
import type {
	EmulateRequest,
	EmulateScenarioHandle,
	EmulateScript,
	EmulateScriptInput,
	EmulateScriptStep,
	EmulateTurn,
} from "./types.ts";

const registeredScenarios = new Map<string, EmulateScript>();
const flakyAttempts = new Map<string, number>();

function isEmulateScript(value: unknown): value is EmulateScript {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as EmulateScript).next === "function" &&
		typeof (value as EmulateScript).reset === "function" &&
		Array.isArray((value as EmulateScript).requests)
	);
}

/**
 * Create a stateful emulate script from a single turn, a resolver function, or an ordered turn sequence.
 *
 * - A single turn or resolver function serves every request.
 * - An array of turns/resolvers replays in order and throws once exhausted so unexpected turns fail loudly.
 */
export function createEmulateScript(input: EmulateScriptInput): EmulateScript {
	const sequence = Array.isArray(input) ? (input as readonly EmulateScriptStep[]) : undefined;
	const single = sequence ? undefined : (input as EmulateScriptStep);
	const requests: EmulateRequest[] = [];
	let cursor = 0;

	return {
		get requests(): readonly EmulateRequest[] {
			return requests;
		},
		async next(request: EmulateRequest): Promise<EmulateTurn> {
			const turnIndex = cursor;
			cursor += 1;
			const recorded: EmulateRequest = { ...request, turnIndex };
			requests.push(recorded);

			const step = sequence ? sequence[turnIndex] : single;
			if (step === undefined) {
				throw new Error(`emulate script exhausted after ${sequence?.length ?? 0} turn(s)`);
			}
			return typeof step === "function" ? await step(recorded) : step;
		},
		reset(): void {
			cursor = 0;
			requests.length = 0;
		},
	};
}

function normalizeScenarioKey(name: string): string {
	return name.startsWith(EMULATE_PREFIX) ? name.slice(EMULATE_PREFIX.length) : name;
}

/**
 * Register a named emulate scenario usable via `emulateModel("emulate.<name>")`,
 * `llm("emulate", "emulate.<name>")`, or `llm("emulate.<name>", ...)`.
 * Returns a dispose function (also supporting `using`) that removes the registration.
 */
export function registerEmulateScenario(
	name: string,
	script: EmulateScript | EmulateScriptInput,
): EmulateScenarioHandle {
	const key = normalizeScenarioKey(name);
	const resolved = isEmulateScript(script) ? script : createEmulateScript(script);
	registeredScenarios.set(key, resolved);

	const dispose = () => {
		if (registeredScenarios.get(key) === resolved) {
			registeredScenarios.delete(key);
		}
	};

	return Object.assign(dispose, { [Symbol.dispose]: dispose });
}

export function unregisterEmulateScenario(name: string): boolean {
	return registeredScenarios.delete(normalizeScenarioKey(name));
}

export function getEmulateScenario(name: string): EmulateScript | undefined {
	return registeredScenarios.get(normalizeScenarioKey(name));
}

export function listEmulateScenarios(): string[] {
	return Array.from(registeredScenarios.keys()).sort();
}

/** Remove all registered scenarios and reset built-in attempt counters (such as `flaky`). */
export function clearEmulateScenarios(): void {
	registeredScenarios.clear();
	flakyAttempts.clear();
}

/** Split text into small deterministic chunks so streaming paths are exercised reliably. */
function chunkText(text: string): string[] {
	if (!text) return [];
	const parts = text.match(/\S+\s*/g);
	return parts && parts.length > 0 ? parts : [text];
}

function defaultToolArguments(schema: JSONSchema7 | undefined, fallbackText: string): Record<string, unknown> {
	const properties = schema?.properties;
	if (!properties || typeof properties !== "object") {
		return fallbackText ? { input: fallbackText } : {};
	}
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const args: Record<string, unknown> = {};
	for (const [key, def] of Object.entries(properties)) {
		if (!required.has(key) && required.size > 0) continue;
		if (typeof def !== "object" || def === null) continue;
		const type = Array.isArray(def.type) ? def.type[0] : def.type;
		if (Array.isArray(def.enum) && def.enum.length > 0) {
			args[key] = def.enum[0];
		} else if (type === "string") {
			args[key] = fallbackText || "emulate";
		} else if (type === "number" || type === "integer") {
			args[key] = 1;
		} else if (type === "boolean") {
			args[key] = true;
		} else if (type === "array") {
			args[key] = [];
		} else if (type === "object") {
			args[key] = {};
		}
	}
	return args;
}

function echoScenario(request: EmulateRequest): EmulateTurn {
	if (request.lastToolResults.length > 0) {
		const text = `Tool results: ${request.lastToolResultText}`;
		return { text: chunkText(text) };
	}
	const text = request.lastUserText ? `Echo: ${request.lastUserText}` : "Emulated response.";
	const thinking =
		request.reasoningEffort && request.reasoningEffort !== "off"
			? chunkText(`Thinking (${request.reasoningEffort}): ${request.lastUserText || "ready"}`)
			: undefined;
	return {
		...(thinking !== undefined && { thinking }),
		text: chunkText(text),
	};
}

function reasoningScenario(request: EmulateRequest): EmulateTurn {
	const effort = request.reasoningEffort && request.reasoningEffort !== "off" ? request.reasoningEffort : "medium";
	const prompt = request.lastUserText || "request";
	return {
		thinking: ["Analyzing the request. ", `Reasoning at ${effort} effort.`],
		thinkingSignature: `emulate_sig_${effort}`,
		text: ["Reasoned answer: ", prompt],
		usage: {
			input: 40,
			output: 28,
			cacheRead: 0,
			cacheWrite: 0,
			reasoning: 16,
		},
	};
}

function toolScenario(request: EmulateRequest): EmulateTurn {
	if (request.lastToolResults.length > 0) {
		return {
			text: ["Tool completed: ", request.lastToolResultText],
		};
	}
	const tool = request.tools[0];
	const name = tool?.name ?? "emulate_tool";
	const args = defaultToolArguments(tool?.inputSchema, request.lastUserText);
	const serialized = JSON.stringify(args);
	const mid = Math.max(1, Math.floor(serialized.length / 2));
	const deltas = serialized.length > 2 ? [serialized.slice(0, mid), serialized.slice(mid)] : [serialized];
	return {
		toolCalls: [
			{
				id: `call_emulate_${request.turnIndex}_0`,
				name,
				arguments: args,
				deltas,
			},
		],
		finishReason: "tool-calls",
	};
}

function flakyScenario(request: EmulateRequest): EmulateTurn {
	const scope = `${request.sessionId ?? ""}:${request.providerId}:${request.modelId}`;
	const attempt = (flakyAttempts.get(scope) ?? 0) + 1;
	flakyAttempts.set(scope, attempt);
	if (attempt === 1) {
		return {
			error: {
				kind: "rate-limit",
				message: "Rate limit exceeded (emulated transient failure)",
				retryAfterMs: 50,
			},
		};
	}
	return echoScenario(request);
}

const BUILTIN_SCENARIOS: Readonly<Record<string, (request: EmulateRequest) => EmulateTurn>> = {
	default: echoScenario,
	echo: echoScenario,
	reasoning: reasoningScenario,
	thinking: reasoningScenario,
	tool: toolScenario,
	"tool-call": toolScenario,
	transient: () => ({
		error: {
			kind: "transient",
			message: "Service temporarily unavailable (emulated)",
			statusCode: 503,
			code: "server_unavailable",
		},
	}),
	"transient-error": () => ({
		error: {
			kind: "transient",
			message: "Service temporarily unavailable (emulated)",
			statusCode: 503,
			code: "server_unavailable",
		},
	}),
	"rate-limit": () => ({
		error: {
			kind: "rate-limit",
			message: "Rate limit exceeded (emulated)",
			statusCode: 429,
			code: "rate_limit_exceeded",
			retryAfterMs: 100,
		},
	}),
	flaky: flakyScenario,
	overflow: () => ({
		error: {
			kind: "overflow",
			message: "Your input exceeds the context window of this model",
			statusCode: 400,
			code: "context_length_exceeded",
		},
	}),
	quota: () => ({
		error: {
			kind: "quota",
			message: "Insufficient quota (emulated)",
			statusCode: 429,
			code: "insufficient_quota",
		},
	}),
	auth: () => ({
		error: {
			kind: "auth",
			message: "Invalid API key (emulated)",
			statusCode: 401,
			code: "invalid_api_key",
		},
	}),
	hang: () => ({ hang: true }),
	slow: (request) => ({
		...echoScenario(request),
		delayMs: 50,
	}),
	usage: (request) => ({
		...echoScenario(request),
		usage: {
			input: 120,
			output: 45,
			cacheRead: 800,
			cacheWrite: 200,
			reasoning: 15,
		},
	}),
	cache: (request) => ({
		...echoScenario(request),
		usage: {
			input: 120,
			output: 45,
			cacheRead: 800,
			cacheWrite: 200,
			reasoning: 15,
		},
	}),
	length: (request) => ({
		text: chunkText(request.lastUserText ? `Truncated: ${request.lastUserText}` : "Truncated response"),
		finishReason: "length",
	}),
};

export function isBuiltInEmulateScenario(name: string): boolean {
	return Object.hasOwn(BUILTIN_SCENARIOS, normalizeScenarioKey(name));
}

export function resolveRegisteredScenario(
	providerId: string,
	modelId: string,
	explicitScenario?: string,
): EmulateScript | undefined {
	if (explicitScenario) {
		const hit = getEmulateScenario(explicitScenario);
		if (hit) return hit;
	}
	const byModel = getEmulateScenario(modelId);
	if (byModel) return byModel;
	if (providerId.startsWith(EMULATE_PREFIX)) {
		return getEmulateScenario(providerId);
	}
	return undefined;
}

export function resolveBuiltInTurn(
	providerId: string,
	modelId: string,
	request: EmulateRequest,
	explicitScenario?: string,
): EmulateTurn {
	if (explicitScenario) {
		const normalized = normalizeScenarioKey(explicitScenario);
		const handler = BUILTIN_SCENARIOS[normalized];
		if (handler) return handler(request);
	}

	if (modelId.startsWith(EMULATE_PREFIX)) {
		const handler = BUILTIN_SCENARIOS[normalizeScenarioKey(modelId)];
		if (handler) return handler(request);
	}

	if (providerId === EMULATE_PROVIDER) {
		const handler = BUILTIN_SCENARIOS[normalizeScenarioKey(modelId)];
		if (handler) return handler(request);
	}

	if (providerId.startsWith(EMULATE_PREFIX)) {
		const fromProvider = BUILTIN_SCENARIOS[normalizeScenarioKey(providerId)];
		if (fromProvider) return fromProvider(request);
		const fromModel = BUILTIN_SCENARIOS[normalizeScenarioKey(modelId)];
		if (fromModel) return fromModel(request);
	}

	return echoScenario(request);
}
