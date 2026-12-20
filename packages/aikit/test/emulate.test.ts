import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	clearEmulateScenarios,
	createEmulate,
	createEmulateScript,
	emulateModel,
	getEmulateScenario,
	isEmulateModelId,
	isEmulateProvider,
	listEmulateScenarios,
	llm,
	Message,
	Model,
	registerEmulateScenario,
	stream,
	Type,
	unregisterEmulateScenario,
	type Event,
} from "../src/index.ts";
import { convertMessages } from "../src/llm/transform.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
import { makeCompletedToolCall, makeModel, makeUserMessage } from "./utils/fixtures.ts";

/** Strip volatile timestamps and random ids so test artifacts are exact byte-for-byte snapshots. */
function normalizeMessage(message: Message.AssistantMessage) {
	return {
		role: message.role,
		protocol: message.protocol,
		provider: message.provider.id,
		model: message.model,
		thinkingLevel: message.thinkingLevel,
		...(message.providerThinkingLevel !== undefined && { providerThinkingLevel: message.providerThinkingLevel }),
		...(message.responseId !== undefined && { responseId: message.responseId }),
		stopReason: message.stopReason,
		...(message.errorMessage !== undefined && { errorMessage: message.errorMessage }),
		...(message.failure !== undefined && { failure: message.failure }),
		usage: message.usage,
		parts: message.parts.map((part) => {
			if (part.type === "toolCall") {
				return {
					type: part.type,
					callID: part.callID,
					name: part.name,
					arguments: part.arguments,
					status: part.status,
				};
			}
			return part;
		}),
	};
}

function summarizeEvent(event: Event.LLMMessageEvent) {
	switch (event.type) {
		case "start":
			return { type: event.type };
		case "text.start":
		case "thinking.start":
		case "toolcall.start":
			return { type: event.type, partIndex: event.partIndex };
		case "text.delta":
		case "thinking.delta":
		case "toolcall.delta":
			return { type: event.type, partIndex: event.partIndex, delta: event.delta };
		case "text.end":
		case "thinking.end":
			return { type: event.type, partIndex: event.partIndex, content: event.content };
		case "toolcall.end":
		case "toolcall.final":
			return {
				type: event.type,
				partIndex: event.partIndex,
				toolCall: {
					callID: event.toolCall.callID,
					name: event.toolCall.name,
					arguments: event.toolCall.arguments,
				},
			};
		case "done":
			return { type: event.type, reason: event.reason };
		case "error":
			return { type: event.type, reason: event.reason };
	}
}

async function collect(
	eventStream: AsyncIterable<Event.LLMMessageEvent> & { result(): Promise<Message.AssistantMessage> },
) {
	const events: Array<ReturnType<typeof summarizeEvent>> = [];
	for await (const event of eventStream) {
		events.push(summarizeEvent(event));
	}
	const message = await eventStream.result();
	return { events, message };
}

afterEach(() => {
	clearEmulateScenarios();
});

describe("emulate model resolution", () => {
	it("resolves emulate and emulate.* providers without polluting catalog listings", async () => {
		expect(isEmulateProvider("emulate")).toBe(true);
		expect(isEmulateProvider("emulate.echo")).toBe(true);
		expect(isEmulateProvider("emulate.anthropic")).toBe(true);
		expect(isEmulateProvider("anthropic")).toBe(false);
		expect(isEmulateModelId("emulate.echo")).toBe(true);
		expect(isEmulateModelId("gpt-5")).toBe(false);

		const byProvider = await llm("emulate", "emulate.echo");
		expect(byProvider?.protocol).toBe("emulate");
		expect(byProvider?.npm).toBe("@codeworksh/ai-sdk-emulate");
		expect(byProvider?.provider.id).toBe("emulate");
		expect(byProvider?.id).toBe("emulate.echo");

		const byPrefixedProvider = await llm("emulate.reasoning", "default");
		expect(byPrefixedProvider?.protocol).toBe("emulate");
		expect(byPrefixedProvider?.provider.id).toBe("emulate.reasoning");
		expect(byPrefixedProvider?.id).toBe("default");

		const incompatible = await llm("emulate", "emulate.echo", { protocol: "openai" });
		expect(incompatible).toBeUndefined();

		const providers = await Model.getProviders();
		expect(providers).not.toContain("emulate");
	});

	it("inherits catalog limits and pricing for emulate.<catalog-provider>", async () => {
		const real = await llm("anthropic", "claude-sonnet-4-6");
		const emulated = await llm("emulate.anthropic", "claude-sonnet-4-6");

		expect(real).toBeDefined();
		expect(emulated).toBeDefined();
		expect(emulated?.protocol).toBe("emulate");
		expect(emulated?.provider.id).toBe("emulate.anthropic");
		expect(emulated?.contextWindow).toBe(real?.contextWindow);
		expect(emulated?.maxTokens).toBe(real?.maxTokens);
		expect(emulated?.cost).toEqual(real?.cost);
		expect(emulated?.reasoning).toBe(real?.reasoning);
	});
});

describe("emulate streaming", () => {
	it("streams text deltas for built-in echo and scripted turns", async () => {
		const echoModel = await llm("emulate", "emulate.echo");
		expect(echoModel).toBeDefined();
		const echoResult = await collect(stream(echoModel!, { messages: [makeUserMessage("hello emulate")] }));

		const script = createEmulateScript({
			text: ["Hello, ", "emulate", "!"],
			usage: { input: 10, output: 6 },
		});
		const scriptedModel = emulateModel("emulate.custom-text");
		const scriptedResult = await collect(
			stream(scriptedModel, { messages: [makeUserMessage("greet me")] }, { factoryOptions: { script } }),
		);

		expect(script.requests).toHaveLength(1);
		expect(script.requests[0]?.lastUserText).toBe("greet me");

		const artifact = {
			echo: {
				events: echoResult.events,
				message: normalizeMessage(echoResult.message),
			},
			scripted: {
				events: scriptedResult.events,
				message: normalizeMessage(scriptedResult.message),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/emulate.text.json",
		);
	});

	it("streams reasoning deltas, captures signatures, and isolates cross-provider replay", async () => {
		const model = await llm("emulate", "emulate.reasoning");
		expect(model).toBeDefined();

		const first = await collect(
			stream(model!, { messages: [makeUserMessage("explain recursion")] }, { reasoning: "high" }),
		);

		expect(first.message.providerThinkingLevel).toBe("high");
		expect(first.message.usage.reasoning).toBe(16);

		// Replaying back to emulate keeps the emulate signature under `emulate`, never `anthropic`.
		const sameProvider = convertMessages(
			{ messages: [makeUserMessage("explain recursion"), first.message, makeUserMessage("continue")] },
			model!,
		);
		const assistantTurn = sameProvider.find((entry) => entry.role === "assistant");
		const reasoningPart = Array.isArray(assistantTurn?.content)
			? assistantTurn.content.find((part) => part.type === "reasoning")
			: undefined;
		expect(reasoningPart).toMatchObject({
			type: "reasoning",
			providerOptions: { emulate: { signature: "emulate_sig_high" } },
		});

		// Switching to Anthropic drops the emulate signature instead of sending foreign opaque state.
		const anthropic = makeModel({
			id: "claude-sonnet-4-6",
			protocol: "anthropic",
			npm: "@ai-sdk/anthropic",
			provider: { id: "anthropic", name: "Anthropic", source: "api", env: ["ANTHROPIC_API_KEY"] },
		});
		const crossProvider = convertMessages(
			{ messages: [makeUserMessage("explain recursion"), first.message, makeUserMessage("continue")] },
			anthropic,
		);
		const crossAssistant = crossProvider.find((entry) => entry.role === "assistant");
		expect(JSON.stringify(crossAssistant)).not.toContain("emulate_sig_high");

		const artifact = {
			events: first.events,
			message: normalizeMessage(first.message),
			replayedToEmulate: reasoningPart,
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/emulate.reasoning.json",
		);
	});

	it("handles single and multi-turn tool calls with tool results", async () => {
		const readTool = Message.defineTool({
			name: "read_file",
			description: "Read a file from disk",
			parameters: Type.Object({
				path: Type.String(),
			}),
		});

		const script = createEmulateScript([
			{
				toolCalls: [
					{
						id: "call_read_1",
						name: "read_file",
						arguments: { path: "README.md" },
						deltas: ['{"path":', '"README.md"}'],
					},
				],
				usage: { input: 50, output: 18 },
			},
			(req) => ({
				text: [`File contents: ${req.lastToolResultText}`],
				usage: { input: 90, output: 14 },
			}),
		]);

		const model = emulateModel("emulate.tool-script");
		const user = makeUserMessage("Read README.md");
		const turn1 = await collect(
			stream(model, { messages: [user], tools: [readTool] }, { factoryOptions: { script } }),
		);

		const pendingCall = turn1.message.parts.find(
			(part): part is Message.ToolCallPendingPart => part.type === "toolCall",
		);
		expect(pendingCall).toBeDefined();
		const completedAssistant: Message.AssistantMessage = {
			...turn1.message,
			parts: [
				makeCompletedToolCall(
					pendingCall!.callID,
					pendingCall!.name,
					[{ type: "text", text: "# CodeWork" }],
					pendingCall!.arguments,
				),
			],
		};

		const turn2 = await collect(
			stream(model, { messages: [user, completedAssistant], tools: [readTool] }, { factoryOptions: { script } }),
		);

		// Also exercise the built-in zero-config `emulate.tool` scenario.
		const builtInModel = await llm("emulate", "emulate.tool");
		const builtInTurn1 = await stream.complete(builtInModel!, {
			messages: [makeUserMessage("notes.txt")],
			tools: [readTool],
		});
		const builtInCall = builtInTurn1.parts.find(
			(part): part is Message.ToolCallPendingPart => part.type === "toolCall",
		);
		const builtInTurn2 = await stream.complete(builtInModel!, {
			messages: [
				makeUserMessage("notes.txt"),
				{
					...builtInTurn1,
					parts: [
						makeCompletedToolCall(
							builtInCall!.callID,
							builtInCall!.name,
							[{ type: "text", text: "all clear" }],
							builtInCall!.arguments,
						),
					],
				},
			],
			tools: [readTool],
		});

		const artifact = {
			scripted: {
				turn1: { events: turn1.events, message: normalizeMessage(turn1.message) },
				turn2: { events: turn2.events, message: normalizeMessage(turn2.message) },
				recordedRequests: script.requests.map((req) => ({
					turnIndex: req.turnIndex,
					tools: req.tools.map((tool) => tool.name),
					lastUserText: req.lastUserText,
					lastToolResults: req.lastToolResults,
				})),
			},
			builtIn: {
				turn1: normalizeMessage(builtInTurn1),
				turn2: normalizeMessage(builtInTurn2),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/emulate.tools.json",
		);
	});

	it("reports input, output, cache, reasoning tokens and computes model cost", async () => {
		const pricedModel = emulateModel("emulate.usage", {
			cost: {
				input: 3,
				output: 15,
				cacheRead: 0.3,
				cacheWrite: 3.75,
			},
		});

		const builtInUsage = await stream.complete(pricedModel, {
			messages: [makeUserMessage("price check")],
		});

		const customUsage = await stream.complete(
			pricedModel,
			{ messages: [makeUserMessage("custom usage")] },
			{
				providerOptions: {
					emulate: {
						turn: {
							text: ["Done."],
							usage: {
								input: 1_000,
								output: 500,
								cacheRead: 2_000,
								cacheWrite: 1_000,
								reasoning: 250,
							},
						},
					},
				},
			},
		);

		const artifact = {
			builtIn: normalizeMessage(builtInUsage),
			custom: normalizeMessage(customUsage),
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/emulate.usage.json",
		);
	});

	it("normalizes transient, rate-limit, flaky, overflow, quota, auth, and mid-stream errors", async () => {
		const ctx = { messages: [makeUserMessage("trigger error")] };
		const noSdkRetry = { maxRetries: 0 };

		const transient = await stream.complete((await llm("emulate", "emulate.transient"))!, ctx, noSdkRetry);
		const rateLimit = await stream.complete((await llm("emulate", "emulate.rate-limit"))!, ctx, noSdkRetry);
		const overflow = await stream.complete((await llm("emulate", "emulate.overflow"))!, ctx, noSdkRetry);
		const quota = await stream.complete((await llm("emulate", "emulate.quota"))!, ctx, noSdkRetry);
		const auth = await stream.complete((await llm("emulate", "emulate.auth"))!, ctx, noSdkRetry);

		const flakyModel = (await llm("emulate", "emulate.flaky"))!;
		const flakyFirst = await stream.complete(flakyModel, ctx, { ...noSdkRetry, sessionId: "flaky-session" });
		const flakySecond = await stream.complete(flakyModel, ctx, { ...noSdkRetry, sessionId: "flaky-session" });

		const midStream = await collect(
			stream(emulateModel("emulate.midstream"), ctx, {
				...noSdkRetry,
				factoryOptions: {
					turn: {
						text: ["Partial ", "answer"],
						error: { kind: "stream", message: "Stream disconnected mid-response", statusCode: 503 },
					},
				},
			}),
		);

		expect(transient.failure?.retryable).toBe(true);
		expect(rateLimit.failure?.retryable).toBe(true);
		expect(rateLimit.failure?.retryAfterMs).toBe(100);
		expect(overflow.failure?.retryable).toBe(false);
		expect(isContextOverflow(overflow)).toBe(true);
		expect(quota.failure?.retryable).toBe(false);
		expect(auth.failure?.retryable).toBe(false);
		expect(flakyFirst.stopReason).toBe("error");
		expect(flakyFirst.failure?.retryable).toBe(true);
		expect(flakySecond.stopReason).toBe("stop");

		const exhaustedScript = createEmulateScript([{ text: ["Only once"] }]);
		const exhaustedModel = emulateModel("emulate.once");
		const once = await stream.complete(exhaustedModel, ctx, { factoryOptions: { script: exhaustedScript } });
		const twice = await stream.complete(exhaustedModel, ctx, { factoryOptions: { script: exhaustedScript } });
		expect(once.stopReason).toBe("stop");
		expect(twice.stopReason).toBe("error");
		expect(twice.errorMessage).toContain("exhausted");

		const artifact = {
			transient: normalizeMessage(transient),
			rateLimit: normalizeMessage(rateLimit),
			overflow: {
				isContextOverflow: isContextOverflow(overflow),
				message: normalizeMessage(overflow),
			},
			quota: normalizeMessage(quota),
			auth: normalizeMessage(auth),
			flaky: {
				first: normalizeMessage(flakyFirst),
				second: normalizeMessage(flakySecond),
			},
			midStream: {
				events: midStream.events,
				message: normalizeMessage(midStream.message),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/emulate.errors.json",
		);
	});

	it("handles AbortSignal cancellation and distinguishes SDK timeouts", async () => {
		const ctx = { messages: [makeUserMessage("cancel me")] };

		// 1. Pre-aborted caller signal.
		const preAborted = new AbortController();
		preAborted.abort("cancelled before start");
		const preResult = await stream.complete(emulateModel("emulate.echo"), ctx, { signal: preAborted.signal });
		expect(preResult.stopReason).toBe("aborted");
		expect(preResult.failure).toBeUndefined();

		// 2. Abort mid-stream after receiving first delta.
		const midAbort = new AbortController();
		const midStream = stream(emulateModel("emulate.delayed"), ctx, {
			signal: midAbort.signal,
			factoryOptions: {
				turn: {
					text: ["first ", "second ", "third"],
					delayMs: 30,
				},
			},
		});
		const seenDeltas: string[] = [];
		for await (const event of midStream) {
			if (event.type === "text.delta") {
				seenDeltas.push(event.delta);
				if (seenDeltas.length === 1) midAbort.abort("stop after first chunk");
			}
		}
		const midResult = await midStream.result();
		expect(seenDeltas).toEqual(["first "]);
		expect(midResult.stopReason).toBe("aborted");
		expect(midResult.failure).toBeUndefined();

		// 3. Abort a hung stream.
		const hangAbort = new AbortController();
		setTimeout(() => hangAbort.abort("cancelled hang"), 20);
		const hangResult = await stream.complete((await llm("emulate", "emulate.hang"))!, ctx, {
			signal: hangAbort.signal,
		});
		expect(hangResult.stopReason).toBe("aborted");
		expect(hangResult.failure).toBeUndefined();

		// 4. SDK timeoutMs is a retryable Timeout failure, not a caller abort.
		const timeoutResult = await stream.complete((await llm("emulate", "emulate.hang"))!, ctx, {
			maxRetries: 0,
			timeoutMs: 25,
		});
		expect(timeoutResult.stopReason).toBe("error");
		expect(timeoutResult.failure).toMatchObject({ _tag: "Timeout", retryable: true });

		// 5. SDK idleTimeoutMs after initial chunk preserves partial output and classifies Timeout.
		const idleResult = await stream.complete(emulateModel("emulate.stall"), ctx, {
			maxRetries: 0,
			idleTimeoutMs: 30,
			factoryOptions: {
				turn: {
					text: ["partial before stall"],
					hang: true,
				},
			},
		});
		expect(idleResult.stopReason).toBe("error");
		expect(idleResult.failure).toMatchObject({ _tag: "Timeout", retryable: true });
		expect(idleResult.parts).toEqual([{ type: "text", text: "partial before stall" }]);

		const artifact = {
			preAborted: {
				stopReason: preResult.stopReason,
				hasFailure: preResult.failure !== undefined,
				parts: preResult.parts,
			},
			midStreamAbort: {
				seenDeltas,
				stopReason: midResult.stopReason,
				hasFailure: midResult.failure !== undefined,
				parts: midResult.parts,
			},
			hangAbort: {
				stopReason: hangResult.stopReason,
				hasFailure: hangResult.failure !== undefined,
			},
			sdkTimeout: {
				stopReason: timeoutResult.stopReason,
				failureTag: timeoutResult.failure?._tag,
				retryable: timeoutResult.failure?.retryable,
			},
			idleTimeout: {
				stopReason: idleResult.stopReason,
				failureTag: idleResult.failure?._tag,
				retryable: idleResult.failure?.retryable,
				parts: idleResult.parts,
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/emulate.abort.json",
		);
	});

	it("supports scenario registration, cleanup, and direct AI SDK doGenerate()", async () => {
		const dispose = registerEmulateScenario("emulate.registered-case", [
			{ text: ["First turn"] },
			{ text: ["Second turn"] },
		]);
		expect(listEmulateScenarios()).toEqual(["registered-case"]);
		expect(getEmulateScenario("emulate.registered-case")).toBeDefined();

		const model = (await llm("emulate", "emulate.registered-case"))!;
		const first = await stream.complete(model, { messages: [makeUserMessage("one")] });
		const second = await stream.complete(model, { messages: [makeUserMessage("two")] });
		expect(first.parts).toEqual([{ type: "text", text: "First turn" }]);
		expect(second.parts).toEqual([{ type: "text", text: "Second turn" }]);

		dispose();
		expect(listEmulateScenarios()).toEqual([]);
		expect(unregisterEmulateScenario("emulate.registered-case")).toBe(false);

		// Once unregistered, it falls back cleanly to deterministic echo.
		const fallback = await stream.complete(model, { messages: [makeUserMessage("three")] });
		expect(fallback.parts).toEqual([{ type: "text", text: "Echo: three" }]);

		// Direct AI SDK ProviderV3 doGenerate() works too.
		const provider = createEmulate({
			turn: {
				thinking: ["plan"],
				text: ["direct generate"],
				usage: { input: 5, output: 3, reasoning: 1 },
			},
		});
		const generated = await provider("emulate.direct").doGenerate({
			prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
		});
		expect(generated.finishReason.unified).toBe("stop");
		expect(generated.content).toEqual([
			{ type: "reasoning", text: "plan" },
			{ type: "text", text: "direct generate" },
		]);
		expect(generated.usage.inputTokens.noCache).toBe(5);
		expect(generated.usage.outputTokens.total).toBe(3);
		expect(generated.usage.outputTokens.reasoning).toBe(1);
	});
});
