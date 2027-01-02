/*
 * @file Durable thread drain.
 *
 * The loop reads queues and projections, but every durable mutation is an
 * event. LLMStarted owns the speculative draft; TurnEnded is the only commit.
 */

import { type Message, Transcript } from "@codeworksh/aikit";
import type { ToolReplay } from "@codeworksh/plugin/tool";
import { Cause, DateTime, Duration, Effect, Exit, Layer, Option, Schema } from "effect";
import type * as ContextAssembly from "../context/assemble.ts";
import * as ContextCodec from "../context/codec.ts";
import * as Context from "../context/context.ts";
import * as Event from "../event/event.ts";
import * as EventList from "../event/list.ts";
import * as Inbox from "../inbox/inbox.ts";
import * as McpSection from "../mcp/section.ts";
import * as SkillPrompt from "../plugin/builtin/prompt/skill.ts";
import * as PromptRender from "../plugin/prompt/render.ts";
import { SandboxInstance } from "../sandbox/instance.ts";
import { SandboxIO } from "../sandbox/io.ts";
import * as SessionMessageSchema from "../session/message/schema.ts";
import * as SessionSchema from "../session/schema.ts";
import type * as ThreadSchema from "../thread/schema.ts";
import * as Thread from "../thread/thread.ts";
import * as State from "../state/state.ts";
import { errorMessage } from "../util/error.ts";
import * as Hash from "../util/hash.ts";
import * as LLMEventPublisher from "./event.ts";
import * as Hooks from "./hooks.ts";
import * as LLM from "./llm.ts";
import * as RunnerPart from "./part.ts";
import * as Retry from "./retry.ts";
import * as Runner from "./run.ts";

export type Promotion = Inbox.Boundary | undefined;

/** A turn that committed an assistant message; `undefined` when it sent no request. */
export type TurnResult =
	| (Pick<Hooks.Completed, "messageId" | "reason"> & {
			/** Whether the reply called tools, every one of them settled by now. */
			readonly toolCalls: boolean;
	  })
	| undefined;

export interface Options {
	/** Deterministic provider seam for tests. */
	readonly request?: LLM.Request;
}

const { abortedPart, endTime, terminalResult } = RunnerPart;

const encodeJson = (value: unknown) =>
	Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value).pipe(Effect.orDie);

type OpenToolCall = Message.ToolCallPendingPart | Message.ToolCallRunningPart;

const asPending = (call: OpenToolCall): Message.ToolCallPendingPart => {
	if (call.status === "pending") return call;
	const { status: _status, partial: _partial, ...base } = call;
	return { ...base, status: "pending" };
};

const skippedPart = (call: OpenToolCall, message: string, now: number): Message.ToolCallSkippedPart => {
	const { status: _status, ...base } = asPending(call);
	return {
		...base,
		status: "skipped",
		result: terminalResult(message),
		time: { ...call.time, end: endTime(call, now) },
	};
};

const truncatedCall = (name: string) =>
	`Tool call "${name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;

/** Replies in a row cut off at the output limit with tool calls before the run ends. */
const TRUNCATION_LIMIT = 2;

const hasToolCalls = (message: Message.AssistantMessage) => message.parts.some((part) => part.type === "toolCall");

/** Whether the leaf is a reply the model finished: a cut-off one with tool calls is answered once their results are in. */
const leafAnswered = (assembled: ContextAssembly.Snapshot) => {
	const leaf =
		assembled.lastAssistant?.entryId === assembled.leafEntryId ? assembled.lastAssistant.message : undefined;
	return leaf !== undefined && (leaf.stopReason === "stop" || (leaf.stopReason === "length" && !hasToolCalls(leaf)));
};

/**
 * A request the host died with in flight counts as a failed attempt, retried like a transient
 * provider failure.
 */
const hostStopped = (snapshot: State.Snapshot, message: string) =>
	new Runner.ProviderError({
		provider: snapshot.provider,
		model: snapshot.model,
		reason: new Runner.ProviderTransportError({ message, isRetryable: true }),
	});

/** Where a resumed run's retries start: the attempts already failed, and why the last one did. */
interface Carried {
	readonly retries: number;
	/** Set when the host's death failed an attempt: the resend waits out its retry first. */
	readonly failed?: string;
}

const errorPart = (call: OpenToolCall, cause: Cause.Cause<unknown>, now: number): Message.ToolCallErrorPart => {
	const { status: _status, ...base } = asPending(call);
	return {
		...base,
		status: "error",
		result: terminalResult(`tool execution failed: ${errorMessage(cause)}`),
		time: { ...call.time, end: endTime(call, now) },
	};
};

/** The `mcpservers` section is the one the run started with: servers that connect mid-run show at the next run. */
const holdServers = (start: State.Snapshot, next: State.Snapshot): State.Snapshot => {
	const { [McpSection.name]: _current, ...sections } = next.prompt.sections;
	const held = start.prompt.sections[McpSection.name];
	return {
		...next,
		prompt: { ...next.prompt, sections: held === undefined ? sections : { ...sections, [McpSection.name]: held } },
	};
};

export const layer = (options: Options = {}) =>
	Layer.effect(
		Runner.Service,
		Effect.gen(function* () {
			const context = yield* Context.Service;
			const events = yield* Event.Service;
			const hooks = yield* Hooks.Service;
			const inputs = yield* Inbox.make;
			const threads = yield* Thread.Service;
			const state = yield* State.Service;
			const requestLLM = options.request ?? LLM.run;
			const isRunStopping = Schema.is(Thread.RunStoppingError);

			const decodeDraft = Effect.fn("Loop.decodeDraft")(function* (draft: Thread.HydratedEntry) {
				const decoded = yield* ContextCodec.decodeMessage(draft).pipe(Effect.orDie);
				if (decoded.role !== "assistant") return yield* Effect.die(`draft ${draft.entry.id} is not an assistant`);
				return decoded;
			});

			/** The aborted entry: what streamed (`partial`, else what the draft holds), its tool calls never run. */
			const failureStub = Effect.fn("Loop.failureStub")(function* (
				draft: Thread.HydratedEntry,
				reason: "aborted" | "error",
				message: string,
				partial: Message.AssistantMessage | undefined,
			) {
				const decoded = yield* decodeDraft(draft);
				const completed = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				return RunnerPart.abortCalls(
					{
						...decoded,
						stopReason: reason,
						errorMessage: message,
						time: { ...decoded.time, completed },
						parts: (partial ?? decoded).parts,
					},
					completed,
				);
			});

			const publishFailure = (
				draft: Thread.HydratedEntry,
				cause: EventList.TurnAbortCause,
				partial?: Message.AssistantMessage,
			) =>
				cause._tag === "interrupted"
					? publishAborted(draft, "aborted", "turn interrupted before commit", partial)
					: publishAborted(draft, "error", cause.message, partial);

			const publishAborted = Effect.fn("Loop.publishAborted")(function* (
				draft: Thread.HydratedEntry,
				reason: "aborted" | "error",
				message: string,
				partial: Message.AssistantMessage | undefined,
			) {
				yield* events.publish(EventList.LLMFailed, {
					timestamp: yield* DateTime.now,
					sessionId: draft.entry.sessionId,
					threadId: draft.entry.threadId,
					messageId: SessionMessageSchema.ID.from(draft.entry.id),
					reason,
					message: yield* failureStub(draft, reason, message, partial),
				});
			});

			const publishSettled = Effect.fn("Loop.publishSettled")(function* (
				ids: { readonly sessionId: SessionSchema.ID; readonly threadId: ThreadSchema.ID },
				messageId: SessionMessageSchema.ID,
				part: Message.ToolCallTerminalPart,
			) {
				yield* events.publish(EventList.ToolSettled, {
					timestamp: yield* DateTime.now,
					sessionId: ids.sessionId,
					threadId: ids.threadId,
					messageId,
					callID: part.callID,
					part,
				});
			});

			const publishCommit = Effect.fn("Loop.publishCommit")(function* (
				ids: { readonly sessionId: SessionSchema.ID; readonly threadId: ThreadSchema.ID },
				messageId: SessionMessageSchema.ID,
				recovered?: true,
			) {
				yield* events.publish(EventList.TurnEnded, {
					timestamp: yield* DateTime.now,
					sessionId: ids.sessionId,
					threadId: ids.threadId,
					messageId,
					...(recovered === undefined ? {} : { recovered }),
				});
			});

			/**
			 * Settles the draft a dead process left. One whose request was in flight (`inFlight`, why it
			 * stopped) is aborted with what streamed: the host stopped it, the provider did not fail it. One whose response ended with tool calls had them
			 * running: those not settled are aborted, never run again, and the turn commits so the model
			 * sees what ran. Anything else is aborted as interrupted.
			 */
			const healDraft = Effect.fn("Loop.healDraft")(function* (
				threadId: ThreadSchema.ID,
				inFlight: string | undefined,
			) {
				const draft = yield* threads.draft(threadId);
				if (Option.isNone(draft)) return;
				if (inFlight !== undefined) return yield* publishAborted(draft.value, "aborted", inFlight, undefined);
				const decoded = yield* decodeDraft(draft.value);
				if (!hasToolCalls(decoded)) return yield* publishFailure(draft.value, { _tag: "interrupted" });
				const ids = { sessionId: draft.value.entry.sessionId, threadId };
				const messageId = SessionMessageSchema.ID.from(decoded.messageId);
				yield* Effect.uninterruptible(
					Effect.gen(function* () {
						for (const part of decoded.parts) {
							if (part.type !== "toolCall" || (part.status !== "pending" && part.status !== "running")) continue;
							const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
							yield* publishSettled(ids, messageId, abortedPart(part, now));
						}
						yield* publishCommit(ids, messageId, true);
					}),
				);
			});

			/** Publishes `RetryScheduled` (its projector bumps `attempt` and resets `restarts` atomically). */
			const publishRetryScheduled = Effect.fn("Loop.publishRetryScheduled")(function* (
				snapshot: State.Snapshot,
				attempt: number,
				delayMs: number,
				message: string,
			) {
				yield* events.publish(EventList.RetryScheduled, {
					timestamp: yield* DateTime.now,
					sessionId: snapshot.sessionId,
					threadId: snapshot.threadId,
					attempt,
					maxRetries: snapshot.retry.maxRetries,
					delayMs,
					message,
				});
			});

			/** Announces a retry of a failed request, then waits it out. */
			const scheduleRetry = Effect.fn("Loop.scheduleRetry")(function* (
				snapshot: State.Snapshot,
				attempt: number,
				delayMs: number,
				message: string,
			) {
				yield* publishRetryScheduled(snapshot, attempt, delayMs, message);
				yield* Effect.sleep(Duration.millis(delayMs));
			});

			/** A run that is not resumed: its execution records the end, which parks the queue. */
			const failed = (reason: ThreadSchema.RunFailedReason, message: string): Runner.Outcome => ({
				reason,
				message,
			});

			const isUserStop = (
				threadId: ThreadSchema.ID,
				interruptReason?: () => SessionSchema.InterruptReason | undefined,
			) =>
				Effect.gen(function* () {
					if (interruptReason?.() === "user") return true;
					const row = yield* threads.get(threadId);
					return Option.isSome(row) && Thread.stopping(row.value);
				});

			/** Whether any toolCall part on `entryId` settled as `aborted` (read durably across restarts). */
			const anyAbortedCall = (entryId: string) =>
				threads
					.entry(entryId)
					.pipe(
						Effect.map((found) =>
							Option.exists(found, (hydrated) =>
								hydrated.parts.some(
									(part) => part.type === "toolCall" && Option.getOrUndefined(part.status) === "aborted",
								),
							),
						),
					);

			/** Committed consecutive trailing `length`-with-tools replies on the thread line. */
			const trailingTruncations = Effect.fn("Loop.trailingTruncations")(function* (threadId: ThreadSchema.ID) {
				const entries = yield* threads.line(threadId);
				let count = 0;
				for (let i = entries.length - 1; i >= 0; i--) {
					const item = entries[i]!;
					if (item.entry.state !== "committed" || item.entry.type === "system") continue;
					if (item.entry.type !== "assistant") break;
					const decoded = yield* ContextCodec.decodeMessage(item).pipe(Effect.orDie);
					if (decoded.role === "assistant" && decoded.stopReason === "length" && hasToolCalls(decoded)) {
						count += 1;
						continue;
					}
					break;
				}
				return count;
			});

			const currentTurns = (threadId: ThreadSchema.ID) =>
				threads.get(threadId).pipe(
					Effect.map((row) =>
						Option.getOrElse(
							Option.map(row, (one) => one.turns),
							() => 0,
						),
					),
				);

			const turnLimitFailure = (maxTurns: number) =>
				failed(
					"turn_limit",
					`The run reached the turn limit of ${maxTurns} tool-calling ${maxTurns === 1 ? "turn" : "turns"}; the run is ended`,
				);

			const truncationFailure = (truncations: number) =>
				failed(
					"truncated",
					`The response hit the output token limit with tool calls ${truncations} times in a row; the run is ended`,
				);

			const executeToolBatch = Effect.fn("Loop.executeToolBatch")(function* (
				snapshot: State.Snapshot,
				messageId: SessionMessageSchema.ID,
				calls: ReadonlyArray<OpenToolCall>,
				interruptReason: (() => SessionSchema.InterruptReason | undefined) | undefined,
				callbacks?: { readonly onCommitted?: () => void; readonly onLeftOpen?: () => void },
			) {
				let interruptedCause: Cause.Cause<never> | undefined;
				const settle = (part: Message.ToolCallTerminalPart) => publishSettled(snapshot, messageId, part);

				yield* Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const settled = new Set<string>();
						const abortedNested = new Map<string, Message.NestedToolCalls>();
						const handle = Effect.fn("Loop.handleTool")(function* (call: OpenToolCall) {
							const def = snapshot.tools.defs.find((item) => item.name === call.name);
							const replay: ToolReplay = def?.replay ?? "unsafe";
							yield* events
								.publish(EventList.ToolStarted, {
									timestamp: yield* DateTime.now,
									sessionId: snapshot.sessionId,
									threadId: snapshot.threadId,
									messageId,
									callID: call.callID,
									name: call.name,
									...(def?.label === undefined ? {} : { label: def.label }),
									arguments: call.arguments,
									replay,
								})
								.pipe(
									Effect.catchDefect((defect) =>
										isRunStopping(defect) ? Effect.interrupt : Effect.die(defect),
									),
								);
							const pendingCall = asPending(call);
							const execute = snapshot.tools
								.handle(pendingCall, {
									sessionId: snapshot.sessionId,
									threadId: snapshot.threadId,
									messageId,
									modelId: snapshot.resolvedModel.id,
									modelInput: snapshot.resolvedModel.input,
									sequential: snapshot.toolExecution === "sequential",
									onProgress: (progress) =>
										events
											.publish(EventList.ToolProgress, {
												timestamp: DateTime.makeUnsafe(progress.toolCall.time.end),
												sessionId: snapshot.sessionId,
												threadId: snapshot.threadId,
												messageId,
												callID: call.callID,
												partial: progress.partial,
											})
											.pipe(Effect.asVoid),
									nested: {
										onStarted: (event) =>
											Effect.flatMap(DateTime.now, (timestamp) =>
												events.publish(EventList.ToolNestedStarted, {
													timestamp,
													sessionId: snapshot.sessionId,
													threadId: snapshot.threadId,
													messageId,
													...event,
												}),
											).pipe(Effect.asVoid),
										onProgress: (event) =>
											Effect.flatMap(DateTime.now, (timestamp) =>
												events.publish(EventList.ToolNestedProgress, {
													timestamp,
													sessionId: snapshot.sessionId,
													threadId: snapshot.threadId,
													messageId,
													...event,
												}),
											).pipe(Effect.asVoid),
										onSettled: (event) =>
											Effect.flatMap(DateTime.now, (timestamp) =>
												events.publish(EventList.ToolNestedSettled, {
													timestamp,
													sessionId: snapshot.sessionId,
													threadId: snapshot.threadId,
													messageId,
													...event,
												}),
											).pipe(Effect.asVoid),
										onInterrupted: (nestedCalls) => {
											abortedNested.set(call.callID, nestedCalls);
										},
									},
								})
								.pipe(
									Effect.catchCauseIf(
										(cause) => !Cause.hasInterrupts(cause),
										(cause) =>
											Effect.map(
												Effect.clockWith((clock) => clock.currentTimeMillis),
												(now) => errorPart(pendingCall, cause, now),
											),
									),
								);
							const handled = yield* execute;
							// The durable settlement and the in-memory completion marker form one
							// protected step. Otherwise an interrupt between them could make the
							// cleanup publish a second terminal transition for the same call.
							yield* Effect.uninterruptible(
								Effect.gen(function* () {
									yield* settle(handled);
									yield* Effect.sync(() => settled.add(call.callID));
								}),
							);
						});

						const execution = Effect.forEach(calls, handle, {
							discard: true,
							concurrency: snapshot.toolExecution === "parallel" ? "unbounded" : 1,
						});
						const exit = yield* restore(execution).pipe(Effect.exit);
						if (Exit.isFailure(exit)) {
							if (!Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(exit.cause);
							interruptedCause = exit.cause;
							// Clean shutdown leaves the draft open so restart recovery handles pending and
							// replayable calls through the same path as a crash and preserves `restarts`.
							if (!(yield* isUserStop(snapshot.threadId, interruptReason))) {
								callbacks?.onLeftOpen?.();
								return;
							}
							for (const call of calls) {
								if (settled.has(call.callID)) continue;
								const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
								yield* settle(abortedPart(call, now, abortedNested.get(call.callID)));
							}
						}
						const recovered = (yield* anyAbortedCall(messageId)) ? true : undefined;
						yield* publishCommit(snapshot, messageId, recovered);
						callbacks?.onCommitted?.();
					}),
				);

				return interruptedCause;
			});

			const settleTools = Effect.fn("Loop.settleTools")(function* (
				snapshot: State.Snapshot,
				message: Message.AssistantMessage,
				reason: "stop" | "length" | "toolUse",
				interruptReason: (() => SessionSchema.InterruptReason | undefined) | undefined,
				keepDraft: () => void,
			) {
				const pending = message.parts.filter(
					(part): part is Message.ToolCallPendingPart => part.type === "toolCall" && part.status === "pending",
				);
				const messageId = SessionMessageSchema.ID.from(message.messageId);

				if (reason === "length" || reason !== "toolUse") {
					const skipMessage =
						reason === "length" ? truncatedCall : () => "unexpected tool call for terminal response";
					yield* Effect.uninterruptible(
						Effect.gen(function* () {
							for (const call of pending) {
								const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
								yield* publishSettled(snapshot, messageId, skippedPart(call, skipMessage(call.name), now));
							}
							yield* publishCommit(snapshot, messageId);
							keepDraft();
						}),
					);
					return undefined;
				}

				return yield* executeToolBatch(snapshot, messageId, pending, interruptReason, {
					onCommitted: keepDraft,
					onLeftOpen: keepDraft,
				});
			});

			/**
			 * Finishes an open draft left by a crash or clean shutdown after `LLMEnded`.
			 * - `length`: skips remaining unsettled calls with the truncation notice and commits.
			 * - `toolUse`: aborts non-replayable `running` calls, then runs `pending` calls and `running`
			 *   calls marked `replay: "safe"` both when started and in the current tool catalog.
			 */
			const resumeDraft = Effect.fn("Loop.resumeDraft")(function* (
				snapshot: State.Snapshot,
				draft: Thread.HydratedEntry,
				decoded: Message.AssistantMessage,
				interruptReason: (() => SessionSchema.InterruptReason | undefined) | undefined,
			) {
				const messageId = SessionMessageSchema.ID.from(decoded.messageId);
				if (decoded.stopReason === "length") {
					yield* Effect.uninterruptible(
						Effect.gen(function* () {
							for (const part of decoded.parts) {
								if (part.type !== "toolCall" || (part.status !== "pending" && part.status !== "running"))
									continue;
								const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
								yield* publishSettled(snapshot, messageId, skippedPart(part, truncatedCall(part.name), now));
							}
							yield* publishCommit(snapshot, messageId);
						}),
					);
					return { messageId, reason: "length" as const, toolCalls: true } satisfies TurnResult;
				}

				const openByCallId = new Map<string, OpenToolCall>();
				for (const part of decoded.parts) {
					if (part.type === "toolCall" && (part.status === "pending" || part.status === "running")) {
						openByCallId.set(part.callID, part);
					}
				}
				const sortedParts = [...draft.parts].sort((left, right) => left.partIndex - right.partIndex);
				const toAbort: OpenToolCall[] = [];
				const toRun: OpenToolCall[] = [];
				for (const row of sortedParts) {
					if (row.type !== "toolCall") continue;
					const callId = Option.getOrUndefined(row.callId);
					const call = callId === undefined ? undefined : openByCallId.get(callId);
					if (call === undefined) continue;
					if (call.status === "running") {
						const storedReplay = Option.getOrUndefined(row.replay) ?? "unsafe";
						const currentReplay = snapshot.tools.defs.find((def) => def.name === call.name)?.replay ?? "unsafe";
						if (storedReplay === "safe" && currentReplay === "safe") toRun.push(call);
						else toAbort.push(call);
					} else {
						toRun.push(call);
					}
				}

				yield* Effect.uninterruptible(
					Effect.gen(function* () {
						for (const call of toAbort) {
							const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
							yield* publishSettled(snapshot, messageId, abortedPart(call, now));
						}
					}),
				);

				const interrupted = yield* executeToolBatch(snapshot, messageId, toRun, interruptReason);
				if (interrupted !== undefined) return yield* Effect.failCause(interrupted);
				return { messageId, reason: "toolUse" as const, toolCalls: true } satisfies TurnResult;
			});

			/**
			 * The request keeps the foundation as `systemPrompt` and the declared tools as `tools`. The
			 * prompt sections, and what the thread offers beyond those tools (or withholds), are declared
			 * by a `system` entry, published when the transcript's state differs from the snapshot's: the
			 * first request declares every section. Returns its message, for the request at hand.
			 */
			const declareSystemChanges = Effect.fn("Loop.declareSystemChanges")(function* (
				snapshot: State.Snapshot,
				messages: ReadonlyArray<Message.Message>,
				rebaseline: boolean,
			) {
				const previous = Transcript.resolveTranscriptTools(
					{ messages: [...messages], tools: [...snapshot.tools.wire] },
					"none",
				).requestTools;
				const tools = Transcript.getToolStateChanges(previous, snapshot.tools.offered);
				const sections = PromptRender.planSections(
					Transcript.getCurrentSections(messages),
					snapshot.prompt.sections,
					rebaseline,
				);
				if (sections === undefined && tools.toolsAdded.length === 0 && tools.toolsRemoved.length === 0) return [];
				const changes = { ...(sections === undefined ? {} : { sections }), ...tools };
				const messageId = SessionMessageSchema.ID.create();
				const timestamp = yield* DateTime.now;
				const hash = Hash.sha256(yield* encodeJson(snapshot.tools.offered.map(Transcript.toToolDeclaration)));
				yield* events.publish(EventList.SystemChanged, {
					timestamp,
					sessionId: snapshot.sessionId,
					threadId: snapshot.threadId,
					messageId,
					...changes,
					hash,
				});
				return [
					ContextCodec.systemMessage(messageId, DateTime.toEpochMillis(timestamp), changes),
				] satisfies ReadonlyArray<Message.SystemMessage>;
			});

			const runTurnAttempt = Effect.fn("Loop.runTurnAttempt")(function* (
				promotion: Promotion,
				snapshot: State.Snapshot,
				continuing: boolean,
				carried: Carried | undefined,
				interruptReason: (() => SessionSchema.InterruptReason | undefined) | undefined,
			) {
				const { sessionId, threadId } = snapshot;
				if (promotion !== undefined) {
					const fs = yield* SandboxIO.FileSystem;
					const cutoff = yield* events.latestSequence(sessionId);
					const promoted = yield* inputs.promote(threadId, cutoff, promotion, (skills) =>
						SkillPrompt.materialize(fs, snapshot.location.directory, skills, {
							local: snapshot.location.space.env === SandboxInstance.ID.local,
						}),
					);
					// The pending input this turn was started for was cancelled before promotion: with no
					// earlier work to continue there is nothing to answer, so no provider request.
					if (!continuing && promoted === 0) return undefined;
				}

				const assembled = yield* context.assemble(threadId);
				if (leafAnswered(assembled)) return undefined;
				const messages = [
					...assembled.messages,
					...(yield* declareSystemChanges(snapshot, assembled.messages, assembled.rebaseline)),
				];

				// The latest attempt's publisher; a retried turn has one per provider request.
				let publisher: LLMEventPublisher.Publisher | undefined;
				let committed = false;
				// A recovered run goes on counting from the request the host died with.
				let retries = carried?.retries ?? 0;
				let failed: string | undefined = carried?.failed;

				/** Abort the latest attempt's draft, unless its own terminal event already did. */
				const settleDraft = (cause: EventList.TurnAbortCause) =>
					Effect.gen(function* () {
						if (publisher === undefined) return;
						yield* publisher.stop;
						if (publisher.startedMessageId === undefined) return;
						const stored = yield* threads.entry(publisher.startedMessageId);
						if (Option.isSome(stored) && stored.value.entry.state === "draft") {
							yield* publishFailure(stored.value, cause, publisher.partial);
						}
					});

				const attempt = Effect.gen(function* () {
					publisher = yield* LLMEventPublisher.make({ sessionId, threadId }).pipe(
						Effect.provideService(Event.Service, events),
					);
					const prepared = yield* hooks.prepareRequest(
						{
							context: {
								systemPrompt: snapshot.prompt.foundation,
								messages: [...messages],
								tools: [...snapshot.tools.wire],
								deferredTools: [...snapshot.tools.deferred],
							},
							provider: snapshot.provider,
							model: snapshot.model,
							resolvedModel: snapshot.resolvedModel,
							thinkingLevel: snapshot.thinkingLevel,
							options: snapshot.request,
							settings: snapshot.settings,
						},
						{ retry: retries, ...(failed === undefined ? {} : { failed }) },
					);
					yield* threads.setAttempt(threadId, retries + 1);
					const terminal = yield* requestLLM({ threadId, ...prepared, publisher });

					if (terminal.outcome === "failed") {
						if (terminal.reason === "aborted") return yield* Effect.interrupt;
						return yield* LLM.providerError(
							{ provider: prepared.provider, model: prepared.model },
							LLM.messageFailure(terminal.message),
						);
					}
					return terminal;
				});

				/*
				 * Nothing is committed before TurnEnded, so a failed request can always be repeated
				 * against the same assembled context. Each failed attempt keeps its aborted draft in
				 * the journal and the next one starts a new draft. An interrupt during the backoff
				 * finds no open draft: the failed one was settled before the sleep.
				 */
				const request = (): Effect.Effect<
					Effect.Success<typeof attempt>,
					Effect.Error<typeof attempt>,
					Effect.Services<typeof attempt>
				> =>
					attempt.pipe(
						Effect.catch((error) => {
							const delayMs = Retry.delay(snapshot.retry, retries + 1, error);
							if (delayMs === undefined) return Effect.fail(error);
							return Effect.gen(function* () {
								retries += 1;
								failed = error.message;
								yield* Effect.uninterruptible(settleDraft({ _tag: "error", message: error.message }));
								yield* scheduleRetry(snapshot, retries, delayMs, error.message);
								return yield* request();
							});
						}),
					);

				const turnWindow = Effect.gen(function* () {
					yield* events.publish(EventList.TurnStarted, { timestamp: yield* DateTime.now, sessionId, threadId });
					const terminal = yield* request().pipe(
						Effect.onExit((exit) =>
							retries === 0
								? Effect.void
								: Effect.gen(function* () {
										yield* events.publish(EventList.RetryFinished, {
											timestamp: yield* DateTime.now,
											sessionId,
											threadId,
											attempt: retries,
											success: Exit.isSuccess(exit),
											...(Exit.isSuccess(exit)
												? {}
												: {
														message: Cause.hasInterrupts(exit.cause)
															? "interrupted"
															: errorMessage(exit.cause),
													}),
										});
									}),
						),
					);

					const interrupted = yield* settleTools(
						snapshot,
						terminal.message,
						terminal.reason,
						interruptReason,
						() => {
							committed = true;
						},
					);
					if (interrupted !== undefined) return yield* Effect.failCause(interrupted);
					return {
						messageId: terminal.message.messageId,
						reason: terminal.reason,
						toolCalls: hasToolCalls(terminal.message),
					} satisfies TurnResult;
				});

				// `onError`, not `catchCause`: a catch handler never runs on an interrupted fiber, and
				// an interrupt is exactly when the open draft most needs settling.
				return yield* turnWindow.pipe(
					Effect.onError((cause) => {
						if (committed) return Effect.void;
						const turnCause: EventList.TurnAbortCause = Cause.hasInterrupts(cause)
							? { _tag: "interrupted" }
							: { _tag: "error", message: errorMessage(cause) };
						return Effect.gen(function* () {
							yield* settleDraft(turnCause);
							yield* events.publish(EventList.TurnAborted, {
								timestamp: yield* DateTime.now,
								sessionId,
								threadId,
								cause: turnCause,
							});
						});
					}),
				);
			});

			/** `continuing`: earlier work (tool results, a forced resume) needs a reply even when nothing is promoted. */
			const runTurn = Effect.fn("Loop.runTurn")(function* (
				promotion: Promotion,
				snapshot: State.Snapshot,
				continuing: boolean,
				carried: Carried | undefined,
				interruptReason: (() => SessionSchema.InterruptReason | undefined) | undefined,
			) {
				return yield* runTurnAttempt(promotion, snapshot, continuing, carried, interruptReason);
			});

			const run = Effect.fn("Loop.run")(function* (input: {
				readonly threadId: ThreadSchema.ID;
				readonly force: boolean;
				readonly recovered?: boolean;
				readonly shutdown?: boolean;
				readonly interruptReason?: () => SessionSchema.InterruptReason | undefined;
			}) {
				// Only a host that stopped leaves an attempt marked: every run that ends otherwise clears it. It is
				// the request in flight, or the one a retry backoff waits for. A shutdown failed nothing: that
				// request goes again as itself. A crash failed that attempt, streaming or not: with no draft open
				// the restart went uncounted, so the retry budget is what bounds a host that keeps dying there.
				const threadRow = Option.getOrUndefined(yield* threads.get(input.threadId));
				const stored = threadRow === undefined ? undefined : Option.getOrUndefined(threadRow.attempt);
				const openDraft = yield* threads.draft(input.threadId);
				const streaming = Option.isSome(openDraft);
				const carried: Carried | undefined =
					stored === undefined
						? undefined
						: input.shutdown === true
							? { retries: stored - 1 }
							: {
									retries: stored,
									failed: streaming
										? `The host stopped while the model was answering, on attempt ${stored}`
										: `The host stopped before attempt ${stored} was sent`,
								};
				// When recovering a tool-calling or truncated draft (`carried === undefined`) that was NOT
				// superseded by a user stop or earlier run failure (`draft.entry.seq > stopSeq && > head`),
				// keep it open until `state.snapshot` finishes so `resumeDraft` can finish pending/replayable
				// tool calls (and a crash during `state.snapshot` still counts toward `restartLimit`). Any
				// other non-carried draft is healed now.
				let pendingDraft:
					| { readonly draft: Thread.HydratedEntry; readonly decoded: Message.AssistantMessage }
					| undefined;
				if (carried === undefined) {
					if (
						input.recovered === true &&
						Option.isSome(openDraft) &&
						threadRow !== undefined &&
						openDraft.value.entry.seq > threadRow.stopSeq &&
						openDraft.value.entry.seq > threadRow.head
					) {
						const decoded = yield* decodeDraft(openDraft.value);
						if (hasToolCalls(decoded) && (decoded.stopReason === "toolUse" || decoded.stopReason === "length")) {
							pendingDraft = { draft: openDraft.value, decoded };
						} else {
							yield* healDraft(input.threadId, undefined);
						}
					} else {
						yield* healDraft(input.threadId, undefined);
					}
				}

				const hasSteer = yield* inputs.hasPending(input.threadId, "steer");
				const hasFollowUp = yield* inputs.hasPending(input.threadId, "followUp");
				if (!input.force && !hasSteer && !hasFollowUp) return "drained" as const;

				/** The steers and the oldest follow-up, in admission order: what a run promotes first. */
				const peekPending = (threadId: ThreadSchema.ID) =>
					Effect.map(inputs.pending(threadId), (queued) => {
						const followUp = queued.find((item) => item.delivery === "followUp");
						return queued.filter((item) => item.delivery === "steer" || item === followUp);
					});

				const drain = Effect.gen(function* () {
					const start = yield* state.snapshot(input.threadId).pipe(
						Effect.onError((cause) => {
							if (carried === undefined && pendingDraft === undefined) return Effect.void;
							const inFlight = carried?.failed;
							if (!Cause.hasInterruptsOnly(cause)) return healDraft(input.threadId, inFlight);
							// A clean shutdown interrupts the fiber without failing the run; keep the draft
							// open for the next resume and settle it here only for an explicit user stop.
							return Effect.flatMap(isUserStop(input.threadId, input.interruptReason), (userStop) =>
								userStop ? healDraft(input.threadId, inFlight) : Effect.void,
							);
						}),
					);

					let promotion: Promotion;
					let firstResult: TurnResult | undefined;
					let hasFirstResult = false;
					let resent = carried;

					if (pendingDraft !== undefined) {
						firstResult = yield* resumeDraft(
							start,
							pendingDraft.draft,
							pendingDraft.decoded,
							input.interruptReason,
						);
						hasFirstResult = true;
					} else {
						// On recovery:
						// - An interrupted request (`carried !== undefined`) or an unanswered user prompt retries
						//   with no inbox boundary: queued steers and follow-ups wait for the next `postTools` or
						//   `final` boundary.
						// - A post-tool boundary (`carried === undefined` with tool calls at the leaf) promotes
						//   steers while follow-ups wait.
						// - Otherwise (fresh run, or crash before any prompt was promoted), promote at `final`.
						const assembled = yield* context.assemble(input.threadId);
						const unanswered = assembled.messages.length > 0 && !leafAnswered(assembled);
						const leaf =
							assembled.lastAssistant?.entryId === assembled.leafEntryId
								? assembled.lastAssistant.message
								: undefined;
						const awaitingTools = leaf !== undefined && hasToolCalls(leaf);
						const cutOff = (input.recovered === true || input.force) && unanswered;
						const pendingNow =
							hasSteer ||
							hasFollowUp ||
							(yield* inputs.hasPending(input.threadId, "steer")) ||
							(yield* inputs.hasPending(input.threadId, "followUp"));
						promotion = cutOff
							? carried === undefined && awaitingTools
								? "postTools"
								: undefined
							: pendingNow
								? "final"
								: undefined;

						if (input.recovered === true && awaitingTools) {
							if (carried === undefined && leaf.stopReason === "length") {
								const truncations = yield* trailingTruncations(input.threadId);
								if (truncations >= TRUNCATION_LIMIT) return truncationFailure(truncations);
							}
							if (start.maxTurns !== undefined) {
								const turns = yield* currentTurns(input.threadId);
								if (turns >= start.maxTurns) {
									if (carried !== undefined) yield* healDraft(input.threadId, carried.failed);
									return turnLimitFailure(start.maxTurns);
								}
							}
						}

						if (carried !== undefined) {
							const failure = carried.failed;
							if (failure !== undefined) {
								const delayMs = Retry.delay(start.retry, carried.retries, hostStopped(start, failure));
								if (delayMs === undefined) {
									yield* healDraft(input.threadId, failure);
									return failed("interrupted", failure);
								}
								// Abort the in-flight draft and enter retry backoff together so an interrupt cannot leave
								// the draft aborted without scheduling the retry (and resetting `restarts`).
								yield* Effect.uninterruptible(
									Effect.gen(function* () {
										yield* healDraft(input.threadId, failure);
										yield* publishRetryScheduled(start, carried.retries, delayMs, failure);
									}),
								);
								yield* Effect.sleep(Duration.millis(delayMs));
							} else {
								yield* healDraft(input.threadId, undefined);
							}
						}
					}

					let snapshot = start;
					let continuing = input.force;
					// Tool results (and hook continuations) keep this run going; once a turn answers,
					// the run ends and any queued steers or follow-ups start the next run at `final`.
					while (true) {
						const result: TurnResult = hasFirstResult
							? ((hasFirstResult = false), firstResult)
							: yield* runTurn(promotion, snapshot, continuing, resent, input.interruptReason);
						resent = undefined;
						// A reply cut off at the output limit gets its tool calls back as errors to re-issue.
						const truncated = result?.reason === "length" && result.toolCalls;
						const toolUse = result?.reason === "toolUse" || truncated;
						const completed: Hooks.Completed | undefined =
							result === undefined
								? undefined
								: {
										messageId: result.messageId,
										reason: result.reason,
										snapshot,
										pending: yield* peekPending(input.threadId),
									};
						const decision = completed === undefined ? undefined : yield* hooks.finishTurn(completed);
						// Queued steers and follow-ups start the next run.
						if (decision === "end") return "drained" as const;
						if (truncated) {
							const truncations = yield* trailingTruncations(input.threadId);
							if (truncations >= TRUNCATION_LIMIT) return truncationFailure(truncations);
						}

						// A forced continuation after a finished reply sends nothing: the leaf guard in
						// `runTurnAttempt` ends the turn unless something was appended after it.
						continuing = toolUse || decision === "continue";
						if (!continuing) return "drained" as const;
						if (snapshot.maxTurns !== undefined) {
							const turns = yield* currentTurns(input.threadId);
							if (turns >= snapshot.maxTurns) return turnLimitFailure(snapshot.maxTurns);
						}
						// Only tool results open a `postTools` boundary (steers only). A hook continuation after a
						// non-tool reply runs without touching the inbox, so queued steers and follow-ups stay in
						// admission order for the next run's `final` boundary.
						promotion = toolUse ? "postTools" : undefined;

						const next = holdServers(start, yield* state.snapshot(input.threadId));
						snapshot = completed === undefined ? next : yield* hooks.prepareNextTurn(completed, next);
					}
				});
				return yield* drain;
			});

			const abandon = Effect.fn("Loop.abandon")(function* (input: {
				readonly threadId: ThreadSchema.ID;
				readonly message: string;
			}) {
				const thread = yield* threads.get(input.threadId);
				if (Option.isNone(thread)) return "drained" as const;
				yield* healDraft(input.threadId, Option.isSome(thread.value.attempt) ? input.message : undefined);
				return failed("crashloop", input.message);
			});

			return Runner.Service.of({ run, abandon });
		}),
	);
