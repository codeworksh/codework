import {
	ToolBeforeResult,
	type HookReturn,
	type ToolAfterResult,
	type ToolBefore,
	type ToolRegistration,
} from "../plugin/tool/schema.ts";
import { Message, normalizeOptionalNulls } from "@codeworksh/aikit";
import {
	Cause,
	type Context,
	Duration,
	Effect,
	Exit,
	Fiber,
	Option,
	Predicate,
	Queue,
	Ref,
	Result,
	Schedule,
	Schema,
	type Scope,
	Semaphore,
} from "effect";
import { isAikitToolCallTerminalPart } from "../schema.ts";
import { errorMessage } from "../util/error.ts";
import { ToolExecutionError, ToolUnavailable } from "./error.ts";
import {
	NestedCallRecorder,
	boundArguments,
	computeSubject,
	isPlainObject,
	textOfContent,
	truncateError,
} from "./nested.ts";
import { type Offer, ToolOffer } from "./offer.ts";
import { ToolProgress, type ToolProgressPartial } from "./progress.ts";
import {
	type AnyToolDef,
	type ModelContent,
	type NestedCallOptions,
	type NestedToolResult,
	type RegisteredTool,
	ToolCaller,
	callable,
	isFromJsonSchema,
	toAikitTool,
	toProviderJsonSchema,
	type ToolCallContext,
} from "./tool.ts";

/**
 * `ToolExecutor` — the uniform pipeline run for every tool call (both model-issued
 * and nested calls invoked via `ToolCaller`):
 *
 *   resolve def → decode args → before → handler (scoped, exit) →
 *   encode / normalize terminal → after → apply result patch.
 *
 * Tool handlers never touch event plumbing or aikit message shapes. The executor owns
 * the whole pending → terminal value transition. Result mapping:
 *   - success            → completed   (content + encoded details)
 *   - declared failure   → error       (content + encoded details), fed to the model
 *   - interruption       → aborted
 *   - undeclared / defect → error terminal
 */

/** A complete terminal tool-call part, ready for persistence and event publication. */
export type ToolOutcome = Message.ToolCallTerminalPart;

/** One progress emission handed to an observer, including the complete running part. */
export interface ProgressEvent {
	readonly partial: ToolProgressPartial;
	readonly toolCall: Message.ToolCallRunningPart;
	readonly ctx: ToolCallContext;
}

export interface NestedStartedEvent {
	readonly callID: string;
	readonly parentCallId: string;
	readonly rootCallId: string;
	readonly name: string;
	readonly label?: string;
	readonly arguments?: Record<string, Schema.Json>;
	readonly argumentsBytes?: number;
	readonly subject?: Record<string, Schema.Json>;
}

export interface NestedProgressEvent {
	readonly callID: string;
	readonly parentCallId: string;
	readonly rootCallId: string;
	readonly partial: ToolProgressPartial;
}

export interface NestedSettledEvent {
	readonly callID: string;
	readonly parentCallId: string;
	readonly rootCallId: string;
	readonly name: string;
	readonly status: "completed" | "error" | "aborted";
	readonly isError: boolean;
	readonly durationMs: number;
	readonly subject?: Record<string, Schema.Json>;
	readonly error?: string;
}

export interface NestedObserver<RProgress = never, EProgress = never> {
	readonly onStarted?: (event: NestedStartedEvent) => Effect.Effect<void, EProgress, RProgress>;
	readonly onProgress?: (event: NestedProgressEvent) => Effect.Effect<void, EProgress, RProgress>;
	readonly onSettled?: (event: NestedSettledEvent) => Effect.Effect<void, EProgress, RProgress>;
	/** Called on external interruption when nested calls occurred, so Loop can keep them on `abortedPart`. */
	readonly onInterrupted?: (nestedCalls: Message.NestedToolCalls) => void;
}

/**
 * Per-call execution options (owned here; the registry only forwards them). Progress is
 * best-effort UI telemetry — see the `handle` progress path in {@link make}.
 */
export interface HandleOptions<RProgress = never, EProgress = never> {
	readonly sessionId?: ToolBefore["sessionId"];
	readonly threadId?: ToolBefore["threadId"];
	readonly messageId?: ToolBefore["messageId"];
	readonly modelId?: ToolCallContext["modelId"];
	readonly modelInput?: ToolCallContext["modelInput"];
	/** Sliding-queue capacity for best-effort progress. Bounded default (64); tunable. */
	readonly progressBuffer?: number;
	/**
	 * On NORMAL completion, how long to let the sink flush the queue backlog before the scope
	 * closes and the drain fiber stops (default 3s). Ignored on interruption — abort stays snappy.
	 */
	readonly progressDrainGrace?: Duration.Input;
	/**
	 * Best-effort progress observer, drained on a scoped background fiber — never in the tool
	 * hot path. It MAY fail and MAY require services (`RProgress`): failures are logged/dropped,
	 * and intermediate updates may be dropped under load. Not part of tool correctness.
	 */
	readonly onProgress?: (event: ProgressEvent) => Effect.Effect<void, EProgress, RProgress>;
	/** When true, sibling nested calls serialize via a per-root semaphore (with re-entrancy guard). */
	readonly sequential?: boolean;
	/** Live lifecycle observer for nested calls made by this tool. */
	readonly nested?: NestedObserver<RProgress, EProgress>;
}

export interface Executor {
	/** aikit wire view of the tool set, for the loop context (`convertTools`). */
	readonly wire: Message.Tool[];
	/**
	 * Atomically transform one complete pending tool-call part into a complete terminal
	 * part. Most failures become a terminal
	 * `ToolOutcome`; declared failures retain their encoded details, while undeclared
	 * failures/defects become error terminals.
	 *
	 * Tools enter as {@link RegisteredTool}s (capability `R` already discharged at
	 * registration), so the only requirement left in the result is a progress sink's own
	 * `RProgress`. `options.onProgress` observes live progress off the hot path.
	 */
	readonly handle: <RProgress = never, EProgress = never>(
		call: Message.ToolCallPendingPart,
		options?: HandleOptions<RProgress, EProgress>,
	) => Effect.Effect<ToolOutcome, never, RProgress>;
}

/** Default sliding-queue capacity for best-effort progress. */
const DEFAULT_PROGRESS_BUFFER = 64;
/** How long, on normal completion, to let a progress sink flush the backlog before teardown. */
const DEFAULT_DRAIN_GRACE: Duration.Input = Duration.seconds(3);
/** Poll interval while waiting for the progress queue to drain. */
const DRAIN_POLL: Duration.Input = Duration.millis(20);

// Erase a schema's services to `never` for decode/encode. Sound for tool schemas
// (none require services) and keeps the executor's `R` clean of schema services.
const asCodec = (schema: AnyToolDef["parameters"]): Schema.Codec<unknown, unknown> =>
	schema as unknown as Schema.Codec<unknown, unknown>;

const text = (value: string): Message.TextContent => ({ type: "text", text: value });
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const jsonText = (value: unknown): Effect.Effect<Message.TextContent> =>
	encodeUnknownJson(value).pipe(Effect.orDie, Effect.map(text));

const endTime = (call: Message.ToolCallPendingPart, now: number) => Math.max(call.time.end, now);
const result = <IsError extends boolean>(content: ModelContent, isError: IsError, details?: unknown) => ({
	content: [...content],
	...(details === undefined ? {} : { details }),
	isError,
});

const completed = (
	call: Message.ToolCallPendingPart,
	content: ModelContent,
	now: number,
	details?: unknown,
): ToolOutcome => ({
	...call,
	status: "completed",
	result: result(content, false, details),
	time: { ...call.time, end: endTime(call, now) },
});
const errored = (
	call: Message.ToolCallPendingPart,
	content: ModelContent,
	now: number,
	details?: unknown,
): ToolOutcome => ({
	...call,
	status: "error",
	result: result(content, true, details),
	time: { ...call.time, end: endTime(call, now) },
});
const aborted = (
	call: Message.ToolCallPendingPart,
	content: ModelContent,
	now: number,
	details?: unknown,
): ToolOutcome => ({
	...call,
	status: "aborted",
	result: result(content, true, details),
	time: { ...call.time, end: endTime(call, now) },
});

const running = (
	call: Message.ToolCallPendingPart,
	partial: ToolProgressPartial,
	now: number,
): Message.ToolCallRunningPart => ({
	...call,
	status: "running",
	partial: {
		...(partial.content === undefined ? {} : { content: [...partial.content] }),
		...(partial.details === undefined ? {} : { details: partial.details }),
	},
	time: { ...call.time, end: endTime(call, now) },
});

const withNestedCalls = (terminal: ToolOutcome, nestedCalls: Message.NestedToolCalls | undefined): ToolOutcome =>
	nestedCalls === undefined
		? terminal
		: ({
				...terminal,
				result: { ...terminal.result, nestedCalls },
			} as ToolOutcome);

const encodeOutcome = (
	def: AnyToolDef,
	call: Message.ToolCallPendingPart,
	exit: Exit.Exit<unknown, ToolExecutionError>,
	latest: Ref.Ref<Option.Option<ToolProgressPartial>>,
): Effect.Effect<ToolOutcome> =>
	Effect.gen(function* () {
		if (Exit.isSuccess(exit)) {
			const encoded = yield* Schema.encodeUnknownEffect(asCodec(def.success))(exit.value).pipe(Effect.orDie);
			const content = def.encodeContent ? def.encodeContent(exit.value) : [yield* jsonText(encoded)];
			const details = def.encodeDetails ? def.encodeDetails(exit.value) : encoded;
			const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
			return completed(call, content, now, details);
		}

		const cause = exit.cause;
		if (Cause.hasInterrupts(cause)) {
			// Surface whatever the tool last reported via ToolProgress, so an aborted
			// streaming command still shows the output it produced before the interrupt.
			const last = yield* Ref.get(latest);
			const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
			if (Option.isSome(last) && last.value.content !== undefined && last.value.content.length > 0) {
				return aborted(call, [...last.value.content], now, last.value.details);
			}
			return aborted(call, [text("Tool Call Aborted.")], now);
		}

		const executionError = Cause.findErrorOption(cause);
		if (Option.isSome(executionError)) {
			const failure = executionError.value.cause;
			if (def.failure === undefined || !Schema.is(asCodec(def.failure))(failure)) {
				return yield* Effect.die(failure);
			}
			// A failing finalizer alongside the declared failure is not model-facing, but losing
			// it entirely makes the tool look like it failed cleanly.
			if (Cause.hasDies(cause))
				yield* Effect.logError("tool finalizer defect alongside a declared failure", Cause.pretty(cause));
			// Encode declared failures as model-facing tool error results.
			const encoded = yield* Schema.encodeUnknownEffect(asCodec(def.failure))(failure).pipe(Effect.orDie);
			const content = def.encodeFailureContent ? def.encodeFailureContent(failure) : [yield* jsonText(encoded)];
			const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
			return errored(call, content, now, encoded);
		}

		// The execution boundary below normalizes undeclared failures and defects for after.
		return yield* Effect.die(Cause.squash(cause));
	});

class HookExecutionError extends Schema.TaggedError<HookExecutionError>()("HookExecutionError", {
	cause: Schema.Unknown,
}) {}

class ArgumentCloneError extends Schema.TaggedError<ArgumentCloneError>()("ArgumentCloneError", {
	message: Schema.String,
}) {}

/** Invoke author callbacks only when the returned Effect runs. */
const invoke = <A>(callback: () => HookReturn<A>): Effect.Effect<A | void, HookExecutionError> =>
	Effect.suspend(() => {
		const value = callback();
		if (Effect.isEffect(value)) {
			const result: Effect.Effect<A | void, unknown> = value;
			// Normalize arbitrary plugin errors at the executor boundary.
			// @effect-diagnostics-next-line anyUnknownInErrorContext:off
			return result.pipe(Effect.mapError((cause) => new HookExecutionError({ cause })));
		}
		// Any thenable: a foreign-realm or userland promise would otherwise fall through and be
		// read as the hook's own return value.
		if (Predicate.isPromiseLike(value))
			return Effect.tryPromise({
				try: () => Promise.resolve(value),
				catch: (cause) => new HookExecutionError({ cause }),
			});
		return Effect.succeed(value);
	});

const failureOutcome = (call: Message.ToolCallPendingPart, cause: Cause.Cause<unknown>, phase: string) =>
	Effect.map(
		Effect.clockWith((clock) => clock.currentTimeMillis),
		// Never `Cause.pretty` here: this text goes to the model, and it joins stack traces.
		(now) => errored(call, [text(`${phase}: ${errorMessage(cause)}`)], now),
	);

const patchOutcome = (terminal: ToolOutcome, patch: ToolAfterResult | void): ToolOutcome => {
	if (!patch || (terminal.status !== "completed" && terminal.status !== "error")) return terminal;
	const isError = patch.isError ?? terminal.result.isError;
	return {
		...terminal,
		status: isError ? "error" : "completed",
		result: {
			...terminal.result,
			...(patch.content === undefined ? {} : { content: [...patch.content] }),
			...(patch.details === undefined ? {} : { details: patch.details }),
			isError,
		},
	} as ToolOutcome;
};

const ignoreObserver = <E, R>(effect: Effect.Effect<void, E, R>): Effect.Effect<void, never, R> =>
	effect.pipe(
		Effect.catchCause((cause) =>
			Cause.hasInterrupts(cause)
				? Effect.failCause(cause as Cause.Cause<never>)
				: Effect.logWarning("nested tool observer failed", Cause.pretty(cause)),
		),
	);

const ABORT_HOOK_GRACE = Duration.seconds(1);

const encodeUnavailable = Schema.encodeEffect(ToolUnavailable);

const toRegistration = (item: RegisteredTool | ToolRegistration): ToolRegistration =>
	"tool" in item ? item : { tool: item, hooks: {} };

interface HookOwner {
	readonly sessionId: ToolBefore["sessionId"];
	readonly threadId: ToolBefore["threadId"];
	readonly messageId: ToolBefore["messageId"];
}

interface RootNestedState {
	readonly rootCallId: string;
	readonly recorder: NestedCallRecorder;
	readonly semaphore: Semaphore.Semaphore | undefined;
	readonly owner: HookOwner | undefined;
	readonly modelId: ToolCallContext["modelId"];
	readonly modelInput: ToolCallContext["modelInput"];
	readonly notifyStarted: (event: NestedStartedEvent) => Effect.Effect<void>;
	readonly notifyProgress: (event: NestedProgressEvent) => Effect.Effect<void>;
	readonly notifySettled: (event: NestedSettledEvent) => Effect.Effect<void>;
}

const toNestedResult = (outcome: ToolOutcome, startedAtMs: number, finishedAtMs: number): NestedToolResult => {
	const status = outcome.status === "completed" ? "completed" : outcome.status === "aborted" ? "aborted" : "error";
	return {
		callID: outcome.callID,
		name: outcome.name,
		status,
		content: outcome.result.content,
		...(outcome.result.details === undefined ? {} : { details: outcome.result.details }),
		isError: outcome.result.isError,
		durationMs: Math.max(0, Math.round(finishedAtMs - startedAtMs)),
	};
};

export interface MakeOptions extends Partial<Offer> {
	/**
	 * Every registered tool in the catalog, whatever its exposure or model-side withholding.
	 * Model calls run only `tools` (offered) and treat the rest of `catalog` as unavailable;
	 * nested calls resolve against `Tool.callable` entries in `catalog` (or `tools` when omitted).
	 */
	readonly catalog?: ReadonlyArray<RegisteredTool | ToolRegistration>;
}

/**
 * Build an executor over a set of {@link RegisteredTool}s — tools whose capability `R` was
 * already discharged at registration (`Tool.provide`). The executor therefore needs no tool
 * `R`; only a progress sink's `RProgress` (if any) surfaces from `handle`.
 */
export const make = (tools: ReadonlyArray<RegisteredTool | ToolRegistration>, options?: MakeOptions): Executor => {
	const offer: Offer = { deferred: options?.deferred ?? Effect.succeed([]) };
	const impls = new Map<string, ToolRegistration>();
	for (const item of tools) {
		const entry = toRegistration(item);
		const name = entry.tool.definition.name;
		// Fail fast: a duplicate name would expose two tools on the wire but only
		// run the last-registered handler.
		if (impls.has(name)) {
			throw new Error(`Executor.make: duplicate tool name "${name}" — tool names must be unique.`);
		}
		impls.set(name, entry);
	}

	const catalog = new Map<string, ToolRegistration>();
	for (const item of options?.catalog ?? tools) {
		const entry = toRegistration(item);
		catalog.set(entry.tool.definition.name, entry);
	}
	for (const [name, entry] of impls) {
		if (!catalog.has(name)) catalog.set(name, entry);
	}

	const wire = [...impls.values()].map(({ tool }) => toAikitTool(tool.definition));
	const wireByName = new Map(wire.map((tool) => [tool.name, tool.parameters] as const));

	// Build decoders for both offered tools and callable catalog tools so codemode, unloaded
	// deferred, and model-withheld direct tools decode identically to offered ones.
	const makeDecoder = (def: AnyToolDef) => {
		const wireParameters = wireByName.get(def.name) ?? toProviderJsonSchema(def.parameters);
		const decode = Schema.decodeUnknownEffect(
			Schema.toCodecJson(asCodec(def.parameters)),
			isFromJsonSchema(def.parameters) ? { onExcessProperty: "error" } : undefined,
		);
		return (args: unknown) =>
			Effect.try({
				try: () => {
					const normalized = structuredClone(args);
					normalizeOptionalNulls(normalized, wireParameters);
					return normalized;
				},
				catch: (cause) =>
					new ArgumentCloneError({ message: cause instanceof Error ? cause.message : String(cause) }),
			}).pipe(Effect.flatMap((normalized) => decode(normalized)));
	};

	const decoders = new Map<string, ReturnType<typeof makeDecoder>>();
	for (const [name, entry] of impls) {
		decoders.set(name, makeDecoder(entry.tool.definition));
	}
	for (const [name, entry] of catalog) {
		if (!decoders.has(name) && callable(entry.tool.definition)) {
			decoders.set(name, makeDecoder(entry.tool.definition));
		}
	}

	const prepareAndDecode = (
		def: AnyToolDef,
		call: Message.ToolCallPendingPart,
	): Effect.Effect<Result.Result<unknown, ToolOutcome>> =>
		Effect.gen(function* () {
			// A repair that throws leaves arguments no schema can accept.
			const prepared = yield* Effect.result(
				Effect.try({
					try: () => (def.prepareArguments ? def.prepareArguments(call.arguments) : call.arguments),
					catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
				}),
			);
			if (Result.isFailure(prepared)) {
				const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				return Result.fail(
					errored(call, [text(`Invalid Arguments for ${call.name}: ${prepared.failure}`)], now, {
						error: "invalid-arguments",
						name: call.name,
					}),
				);
			}
			if (call.argumentsError !== undefined) {
				const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				const reason = `arguments are not a valid JSON object: ${call.argumentsError}`;
				return Result.fail(
					errored(call, [text(`Invalid Arguments for ${call.name}: ${reason}`)], now, {
						error: "invalid-arguments",
						name: call.name,
					}),
				);
			}
			const decoded = yield* Effect.result(decoders.get(call.name)!(prepared.success));
			if (Result.isFailure(decoded)) {
				const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				return Result.fail(
					errored(call, [text(`Invalid Arguments for ${call.name}: ${decoded.failure.message}`)], now, {
						error: "invalid-arguments",
						name: call.name,
					}),
				);
			}
			return Result.succeed(decoded.success);
		});

	const makeCaller = (
		parentCallID: string,
		root: RootNestedState,
		holdsQueue: boolean,
		isSettled: () => boolean,
		activeChildren: Set<Fiber.Fiber<NestedToolResult, never>>,
	) => {
		let nextChildSeq = 0;

		const runChild = (
			childCallID: string,
			name: string,
			rawInput: Record<string, unknown> | undefined,
			callOpts: NestedCallOptions | undefined,
		): Effect.Effect<NestedToolResult> => {
			const childHoldsQueue = holdsQueue || root.semaphore !== undefined;
			const body = Effect.gen(function* () {
				const entry = catalog.get(name);
				const isCallable = entry !== undefined && callable(entry.tool.definition);
				const label = isCallable ? entry.tool.definition.label : undefined;

				const hasPlainArgs = rawInput === undefined || isPlainObject(rawInput);
				const argsObj: Record<string, unknown> =
					rawInput === undefined ? {} : isPlainObject(rawInput) ? rawInput : {};
				const bounded = boundArguments(rawInput === undefined ? {} : rawInput);

				const startedAtMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				const pending: Message.ToolCallPendingPart = {
					type: "toolCall",
					callID: childCallID,
					name,
					arguments: argsObj,
					status: "pending",
					time: { start: startedAtMs, end: startedAtMs },
				};

				let decodedResult: Result.Result<unknown, ToolOutcome> | undefined;
				let subject: Record<string, Schema.Json> | undefined;

				if (isCallable) {
					if (!hasPlainArgs) {
						decodedResult = Result.fail(
							errored(
								pending,
								[text(`Invalid Arguments for ${name}: arguments must be a plain object`)],
								startedAtMs,
								{ error: "invalid-arguments", name },
							),
						);
					} else {
						decodedResult = yield* prepareAndDecode(entry.tool.definition, pending);
						if (Result.isSuccess(decodedResult)) {
							subject = yield* computeSubject(entry.tool.definition, decodedResult.success);
						}
					}
				}

				const record = root.recorder.start({
					callID: childCallID,
					parentCallId: parentCallID,
					name,
					bounded,
					...(subject === undefined ? {} : { subject }),
					startedAtMs,
				});

				yield* root.notifyStarted({
					callID: childCallID,
					parentCallId: parentCallID,
					rootCallId: root.rootCallId,
					name,
					...(label === undefined ? {} : { label }),
					...(bounded.arguments === undefined
						? { argumentsBytes: bounded.bytes }
						: { arguments: bounded.arguments }),
					...(subject === undefined ? {} : { subject }),
				});

				let finalized = false;
				const finalize = (status: "completed" | "error" | "aborted", finishedAtMs: number, errorText?: string) =>
					Effect.gen(function* () {
						if (finalized) return;
						finalized = true;
						root.recorder.finish(record, {
							status,
							finishedAtMs,
							...(errorText === undefined ? {} : { errorText }),
						});
						const durationMs = Math.max(0, Math.round(finishedAtMs - startedAtMs));
						yield* root.notifySettled({
							callID: childCallID,
							parentCallId: parentCallID,
							rootCallId: root.rootCallId,
							name,
							status,
							isError: status !== "completed",
							durationMs,
							...(subject === undefined ? {} : { subject }),
							...(status === "error" && errorText !== undefined && errorText.length > 0
								? { error: truncateError(errorText) }
								: {}),
						});
					});

				const runPhase = Effect.gen(function* () {
					if (!isCallable) {
						const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
						let outcome: ToolOutcome;
						if (entry !== undefined && entry.tool.definition.exposure === "model") {
							outcome = errored(
								pending,
								[text(`Tool "${name}" can only be called by the model, not from other tools.`)],
								now,
								{ error: "model-only-tool", name },
							);
						} else if (entry !== undefined) {
							const unavailable = new ToolUnavailable({ name });
							const details = yield* encodeUnavailable(unavailable).pipe(Effect.orDie);
							outcome = errored(pending, [text(unavailable.message)], now, details);
						} else {
							outcome = errored(pending, [text(`Unknown Tool: ${name}`)], now, {
								error: "unknown-tool",
								name,
							});
						}
						yield* finalize("error", now, textOfContent(outcome.result.content));
						return toNestedResult(outcome, startedAtMs, now);
					}

					if (decodedResult === undefined || Result.isFailure(decodedResult)) {
						const outcome = decodedResult!.failure;
						const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
						yield* finalize("error", now, textOfContent(outcome.result.content));
						return toNestedResult(outcome, startedAtMs, now);
					}

					const ctx: ToolCallContext = {
						callID: childCallID,
						toolName: name,
						rawArgs: argsObj,
						caller: "tools",
						parentCallId: parentCallID,
						rootCallId: root.rootCallId,
						...(root.modelId === undefined ? {} : { modelId: root.modelId }),
						...(root.modelInput === undefined ? {} : { modelInput: root.modelInput }),
					};

					const outcome = yield* runValidatedCall({
						entry,
						call: pending,
						decoded: decodedResult.success,
						ctx,
						root,
						holdsQueue: childHoldsQueue,
						isRoot: false,
						nestedProgress: {
							...(callOpts?.onProgress === undefined ? {} : { onProgress: callOpts.onProgress }),
							parentCallId: parentCallID,
						},
					});
					const finishedAtMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
					const status =
						outcome.status === "completed" ? "completed" : outcome.status === "aborted" ? "aborted" : "error";
					yield* finalize(
						status,
						finishedAtMs,
						status === "error" ? textOfContent(outcome.result.content) : undefined,
					);
					return toNestedResult(outcome, startedAtMs, finishedAtMs);
				});

				return yield* runPhase.pipe(
					Effect.onExit((exit) =>
						Exit.isSuccess(exit)
							? Effect.void
							: Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
									Effect.flatMap((now) => finalize("aborted", now)),
								),
					),
				);
			});

			return root.semaphore !== undefined && !holdsQueue ? root.semaphore.withPermits(1)(body) : body;
		};

		return ToolCaller.of({
			execute: (name, args, callOpts) =>
				Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						if (isSettled()) {
							return {
								callID: `${parentCallID}/settled`,
								name,
								status: "error",
								content: [text(`Tool call ${parentCallID} has already settled`)],
								isError: true,
								durationMs: 0,
							} satisfies NestedToolResult;
						}
						const childCallID = `${parentCallID}/${++nextChildSeq}`;
						let childRef: Fiber.Fiber<NestedToolResult, never> | undefined;
						let completedSync = false;
						// Do not use `startImmediately: true`: synchronous Deferred signals inside the child
						// can resume the parent before `activeChildren.add(child)` runs.
						const child = yield* Effect.forkDetach(
							restore(runChild(childCallID, name, args, callOpts)).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										completedSync = true;
										if (childRef !== undefined) activeChildren.delete(childRef);
									}),
								),
							),
						);
						childRef = child;
						if (!completedSync) activeChildren.add(child);
						return yield* restore(Fiber.join(child)).pipe(Effect.onInterrupt(() => Fiber.interrupt(child)));
					}),
				),
		});
	};

	const runValidatedCall = <RProgress = never, EProgress = never>(input: {
		readonly entry: ToolRegistration;
		readonly call: Message.ToolCallPendingPart;
		readonly decoded: unknown;
		readonly ctx: ToolCallContext;
		readonly root: RootNestedState;
		readonly holdsQueue: boolean;
		readonly isRoot: boolean;
		readonly rootProgress?: {
			readonly onProgress?: (event: ProgressEvent) => Effect.Effect<void, EProgress, RProgress>;
			readonly progressBuffer?: number;
			readonly progressDrainGrace?: Duration.Input;
			readonly onInterrupted?: (nestedCalls: Message.NestedToolCalls) => void;
		};
		readonly nestedProgress?: {
			readonly onProgress?: (partial: ToolProgressPartial) => Effect.Effect<void>;
			readonly parentCallId: string;
		};
	}): Effect.Effect<ToolOutcome, never, RProgress> =>
		Effect.gen(function* () {
			const { entry, call, decoded, ctx, root, holdsQueue, isRoot } = input;
			const { tool: impl, hooks } = entry;
			const def = impl.definition;

			const hasHooks = hooks.beforeToolCall !== undefined || hooks.afterToolCall !== undefined;
			const owner = root.owner;
			if (hasHooks && owner === undefined) {
				return yield* Effect.die(new Error("Hooked tools require sessionId, threadId and messageId"));
			}
			const hookCall: ToolBefore | undefined =
				owner === undefined ? undefined : { ...ctx, ...owner, params: decoded };
			if (hooks.beforeToolCall && hookCall) {
				const before = yield* invoke(() => hooks.beforeToolCall!(hookCall)).pipe(Effect.exit);
				if (Exit.isFailure(before)) {
					if (Cause.hasInterrupts(before.cause))
						return yield* Effect.failCause(before.cause as Cause.Cause<never>);
					return yield* failureOutcome(call, before.cause, "beforeToolCall failed");
				}
				// A malformed verdict is as much a hook failure as a thrown one: silently
				// reading `.block` off arbitrary data would let `{block: "yes"}` block and
				// `"denied"` run the handler.
				if (before.value !== undefined && !Schema.is(ToolBeforeResult)(before.value)) {
					return yield* failureOutcome(
						call,
						Cause.die(new Error("beforeToolCall returned an invalid result")),
						"beforeToolCall failed",
					);
				}
				if (before.value?.block) {
					const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
					return errored(call, [text(before.value?.reason || "Tool execution was blocked")], now);
				}
			}

			// Latest partial: captured for aborted-call output regardless of any sink.
			const latest = yield* Ref.make(Option.none<ToolProgressPartial>());
			let handlerStarted = false;
			let afterStarted = false;
			let callSettled = false;
			const activeChildren = new Set<Fiber.Fiber<NestedToolResult, never>>();
			const childCaller = makeCaller(call.callID, root, holdsQueue, () => callSettled, activeChildren);

			const teardownChildren = Effect.gen(function* () {
				callSettled = true;
				if (activeChildren.size === 0) return;
				const orphans = [...activeChildren];
				const interruptor = yield* Effect.forkDetach(Fiber.interruptAll(orphans));
				yield* Fiber.await(interruptor).pipe(Effect.interruptible, Effect.timeout(ABORT_HOOK_GRACE), Effect.ignore);
			});

			const notifyAbort = Effect.fn("ToolExecutor.notifyAbort")(function* (terminal: ToolOutcome) {
				if (!handlerStarted || afterStarted || !hooks.afterToolCall || !hookCall) return;
				const callback = hooks.afterToolCall;
				// `invoke` suspends, so the marker and the call land in one step: a scheduler
				// yield between them would let cancellation skip the hook entirely.
				const fiber = yield* invoke(() => {
					afterStarted = true;
					return callback({ ...hookCall, terminal });
				}).pipe(
					Effect.interruptible,
					Effect.timeout(ABORT_HOOK_GRACE),
					Effect.catchCause((cause) =>
						Effect.logWarning("afterToolCall abort notification failed", Cause.pretty(cause)),
					),
					Effect.forkChild({ startImmediately: true }),
				);
				yield* Fiber.join(fiber);
			});

			const execute = Effect.gen(function* () {
				// True while an onProgress write is in flight, so "drained" means the queue is empty
				// AND the last sink write finished — not merely dequeued.
				const activeProgress = yield* Ref.make(false);

				const onProgress = input.rootProgress?.onProgress;
				const progressQueue =
					isRoot && onProgress
						? yield* Queue.sliding<ProgressEvent>(input.rootProgress?.progressBuffer ?? DEFAULT_PROGRESS_BUFFER)
						: undefined;

				// Best-effort delivery off the hot path: swallow (log-drop) sink failures, never fail the
				// tool. This is the only place onProgress runs, so its RProgress/error live here. Typed
				// explicitly so `RProgress` is pinned through `Effect.gen`'s requirement inference.
				const forkDrain: Effect.Effect<void, never, RProgress | Scope.Scope> =
					progressQueue && onProgress
						? Queue.take(progressQueue).pipe(
								Effect.flatMap((event) =>
									Ref.set(activeProgress, true).pipe(
										Effect.andThen(onProgress(event).pipe(Effect.ignore)),
										Effect.ensuring(Ref.set(activeProgress, false)),
									),
								),
								Effect.forever,
								Effect.forkScoped,
								Effect.asVoid,
							)
						: Effect.void;
				yield* forkDrain;

				const progress = isRoot
					? ToolProgress.of({
							report: Effect.fn("ToolExecutor.reportProgress")(function* (partial: ToolProgressPartial) {
								yield* Ref.set(latest, Option.some(partial));
								if (progressQueue === undefined) return;
								const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
								yield* Queue.offer(progressQueue, { partial, toolCall: running(call, partial, now), ctx });
							}),
						})
					: ToolProgress.of({
							report: Effect.fn("ToolExecutor.reportNestedProgress")(function* (partial: ToolProgressPartial) {
								yield* Ref.set(latest, Option.some(partial));
								if (input.nestedProgress?.onProgress !== undefined) {
									yield* ignoreObserver(input.nestedProgress.onProgress(partial));
								}
								yield* root.notifyProgress({
									callID: call.callID,
									parentCallId: input.nestedProgress!.parentCallId,
									rootCallId: root.rootCallId,
									partial,
								});
							}),
						});

				// The handler keeps its OWN inner scope, so its resources release the moment it finishes
				// — not after the drain grace (which is bounded by the outer `Effect.scoped` below).
				// Orphaned nested children are interrupted right after the handler exits, before
				// `recorder.snapshot()` is taken.
				handlerStarted = true;
				const exit = yield* Effect.suspend(() => impl.handler(decoded, ctx)).pipe(
					Effect.scoped,
					Effect.ensuring(teardownChildren),
					Effect.provideService(ToolProgress, progress),
					Effect.provideService(ToolOffer, offer),
					Effect.provideService(ToolCaller, childCaller),
					Effect.exit,
				);

				// Graceful bounded drain on NORMAL completion: wait until the queue is empty AND no sink
				// write is in flight, bounded by progressDrainGrace. Skipped on interruption (snappy abort).
				const interrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
				if (progressQueue && !interrupted) {
					const drained = Effect.gen(function* () {
						const size = yield* Queue.size(progressQueue);
						const active = yield* Ref.get(activeProgress);
						return size === 0 && !active;
					});
					yield* drained.pipe(
						Effect.repeat({ schedule: Schedule.spaced(DRAIN_POLL), until: (done) => done }),
						Effect.timeout(input.rootProgress?.progressDrainGrace ?? DEFAULT_DRAIN_GRACE),
						Effect.ignore,
					);
				}

				const terminal = yield* encodeOutcome(def, call, exit, latest).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterrupts(cause)
							? Effect.failCause(cause as Cause.Cause<never>)
							: failureOutcome(call, cause, "Tool execution failed"),
					),
				);
				return isRoot ? withNestedCalls(terminal, root.recorder.snapshot()) : terminal;
			}).pipe(Effect.scoped);

			return yield* execute.pipe(
				Effect.flatMap((terminal) => {
					if (terminal.status === "aborted")
						return notifyAbort(terminal).pipe(Effect.uninterruptible, Effect.as(terminal));
					if (!hooks.afterToolCall || !hookCall) return Effect.succeed(terminal);
					const callback = hooks.afterToolCall;
					return invoke(() => {
						afterStarted = true;
						return callback({ ...hookCall, terminal });
					}).pipe(
						Effect.flatMap((patch) => {
							const patched = patchOutcome(terminal, patch);
							// A patch is arbitrary plugin data and the journal validates the part on
							// write. Reject it here, or one bad hook aborts the whole turn and takes
							// its sibling calls with it.
							if (isAikitToolCallTerminalPart(patched)) return Effect.succeed(patched);
							return failureOutcome(
								call,
								Cause.die(new Error("afterToolCall returned an invalid result patch")),
								"afterToolCall failed",
							).pipe(
								Effect.map((failed) => (isRoot ? withNestedCalls(failed, root.recorder.snapshot()) : failed)),
							);
						}),
						Effect.catchCause((cause) =>
							Cause.hasInterrupts(cause)
								? Effect.failCause(cause as Cause.Cause<never>)
								: failureOutcome(call, cause, "afterToolCall failed").pipe(
										Effect.map((failed) =>
											isRoot ? withNestedCalls(failed, root.recorder.snapshot()) : failed,
										),
									),
						),
					);
				}),
				Effect.onExit((exit) =>
					Effect.gen(function* () {
						if (Exit.isSuccess(exit)) return;
						// A failing author finalizer can replace its interruption in Effect. Probe the
						// pending cancellation while cleanup coordination is protected, retaining both.
						const pending = yield* Effect.void.pipe(Effect.interruptible, Effect.exit);
						const cause = Exit.isFailure(pending) ? Cause.combine(exit.cause, pending.cause) : exit.cause;
						if (!Cause.hasInterrupts(cause)) return;
						const nestedCalls = isRoot ? root.recorder.snapshot() : undefined;
						if (isRoot && nestedCalls !== undefined) {
							input.rootProgress?.onInterrupted?.(nestedCalls);
						}
						yield* encodeOutcome(
							def,
							call,
							Exit.failCause(cause as Cause.Cause<ToolExecutionError>),
							latest,
						).pipe(
							Effect.map((terminal) => withNestedCalls(terminal, nestedCalls)),
							Effect.flatMap(notifyAbort),
						);
						if (!Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(cause);
					}),
				),
			);
		}).pipe(Effect.scoped);

	const handle = <RProgress = never, EProgress = never>(
		call: Message.ToolCallPendingPart,
		options?: HandleOptions<RProgress, EProgress>,
	): Effect.Effect<ToolOutcome, never, RProgress> =>
		Effect.gen(function* () {
			const entry = impls.get(call.name);
			if (entry === undefined) {
				const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				if (catalog.has(call.name)) {
					const unavailable = new ToolUnavailable({ name: call.name });
					const details = yield* encodeUnavailable(unavailable).pipe(Effect.orDie);
					return errored(call, [text(unavailable.message)], now, details);
				}
				return errored(call, [text(`Unknown Tool: ${call.name}`)], now, {
					error: "unknown-tool",
					name: call.name,
				});
			}

			const decoded = yield* prepareAndDecode(entry.tool.definition, call);
			if (Result.isFailure(decoded)) return decoded.failure;

			const env: Context.Context<RProgress> = yield* Effect.context<RProgress>();
			const nestedObserver = options?.nested;
			const owner: HookOwner | undefined =
				options?.sessionId !== undefined && options.threadId !== undefined && options.messageId !== undefined
					? { sessionId: options.sessionId, threadId: options.threadId, messageId: options.messageId }
					: undefined;

			const root: RootNestedState = {
				rootCallId: call.callID,
				recorder: new NestedCallRecorder(),
				semaphore: options?.sequential ? yield* Semaphore.make(1) : undefined,
				owner,
				modelId: options?.modelId,
				modelInput: options?.modelInput,
				notifyStarted: (event) =>
					nestedObserver?.onStarted === undefined
						? Effect.void
						: ignoreObserver(nestedObserver.onStarted(event).pipe(Effect.provide(env))),
				notifyProgress: (event) =>
					nestedObserver?.onProgress === undefined
						? Effect.void
						: ignoreObserver(nestedObserver.onProgress(event).pipe(Effect.provide(env))),
				notifySettled: (event) =>
					nestedObserver?.onSettled === undefined
						? Effect.void
						: ignoreObserver(nestedObserver.onSettled(event).pipe(Effect.provide(env))),
			};

			const ctx: ToolCallContext = {
				callID: call.callID,
				toolName: call.name,
				rawArgs: call.arguments,
				caller: "model",
				...(options?.modelId === undefined ? {} : { modelId: options.modelId }),
				...(options?.modelInput === undefined ? {} : { modelInput: options.modelInput }),
			};

			return yield* runValidatedCall({
				entry,
				call,
				decoded: decoded.success,
				ctx,
				root,
				holdsQueue: false,
				isRoot: true,
				rootProgress: {
					...(options?.onProgress === undefined ? {} : { onProgress: options.onProgress }),
					...(options?.progressBuffer === undefined ? {} : { progressBuffer: options.progressBuffer }),
					...(options?.progressDrainGrace === undefined ? {} : { progressDrainGrace: options.progressDrainGrace }),
					...(nestedObserver?.onInterrupted === undefined ? {} : { onInterrupted: nestedObserver.onInterrupted }),
				},
			});
		});

	return { wire, handle };
};
