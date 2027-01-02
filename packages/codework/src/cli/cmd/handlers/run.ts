import { EventList, type EventSchema, Harness, Sandbox, Session } from "@codeworksh/harness/effect";
import { Effect, Exit, Fiber, Layer, Logger, Option, Queue, Ref, Schema, Stream } from "effect";
import * as ConnectorService from "../../../connector/service.ts";
import * as Runtime from "../../../framework/runtime.ts";
import * as Client from "../../../server/client.ts";
import * as Service from "../../service.ts";
import { InvalidInputError, renderError } from "../../error.ts";
import { harnessOptions } from "../../harness.ts";
import {
	addUsage,
	emptyUsage,
	header,
	terminalColumns,
	usage,
	type UsageSummary,
	writeError,
	writeOut,
} from "../../output.ts";
import { sessionId, threadFlag } from "../../ids.ts";
import { Cmd } from "../cmd.ts";

interface RenderState {
	readonly usage: UsageSummary;
	readonly textSeen: boolean;
	readonly textEndsWithNewline: boolean;
	readonly reason?: EventList.LLMEnded["data"]["reason"];
}

const initialRenderState: RenderState = {
	usage: emptyUsage,
	textSeen: false,
	textEndsWithNewline: false,
};

const isTextDelta = Schema.is(EventList.LLMTextDelta);
const isLLMEnded = Schema.is(EventList.LLMEnded);
const isTurnEnded = Schema.is(EventList.TurnEnded);

const render = (state: Ref.Ref<RenderState>, ended?: Queue.Queue<string>) =>
	Effect.fn("CLI.render")(function* (event: EventSchema.Payload) {
		if (isTextDelta(event)) {
			yield* writeOut(event.data.delta);
			if (event.data.delta.length > 0) {
				yield* Ref.update(state, (current) => ({
					...current,
					textSeen: true,
					textEndsWithNewline: event.data.delta.endsWith("\n"),
				}));
			}
			return;
		}
		if (isLLMEnded(event)) {
			yield* Ref.update(state, (current) => ({
				...current,
				usage: addUsage(current.usage, event.data.message),
				reason: event.data.reason,
			}));
			return;
		}
		if (ended !== undefined && isTurnEnded(event)) {
			yield* Queue.offer(ended, event.data.messageId);
		}
	});

const finish = Effect.fn("CLI.finish")(function* (
	state: Ref.Ref<RenderState>,
	columns: number,
	runFailed?: { readonly reason: string; readonly message: string },
) {
	const rendered = yield* Ref.get(state);
	if (rendered.textSeen && !rendered.textEndsWithNewline) yield* writeOut("\n");
	yield* writeError(usage(rendered.usage, columns));
	if (runFailed !== undefined) {
		return yield* new Client.ExecutionError({ type: `run.${runFailed.reason}`, message: runFailed.message });
	}
	if (rendered.reason === "length") {
		yield* writeError("Response was truncated: the model reached its output token limit.\n");
		yield* Effect.sync(() => {
			process.exitCode = 1;
		});
	}
});

const awaitMessage = Effect.fn("CLI.awaitMessage")(function* (ended: Queue.Queue<string>, messageId: string) {
	while ((yield* Queue.take(ended)) !== messageId) {
		// Earlier turns in the same drain are expected when a tool call continues.
	}
});

const selectSandbox = Effect.fn("CLI.selectSandbox")(function* (input: Sandbox.Selection) {
	const selection = yield* Sandbox.resolve(input);
	if (selection.created && selection.info !== undefined) {
		const id = selection.info.id;
		yield* Effect.addFinalizer(() => Effect.ignore(Sandbox.stop(id)));
	}
	return selection.info;
});

export default Runtime.handler(
	Cmd.commands.run,
	Effect.fn("CLI.run")(function* ({
		prompt,
		session,
		thread,
		cwd,
		sandboxDriver,
		sandboxProviderId,
		sandboxId,
		provider,
		model,
		thinking,
		maxTurns,
		skill,
		branch,
		base,
		worktree,
		worktreeName,
		startFromRemote,
		attachExisting,
		server,
	}) {
		const shared = yield* Cmd.spec;
		const hasWorktreeFlags =
			worktree ||
			Option.isSome(branch) ||
			Option.isSome(base) ||
			Option.isSome(worktreeName) ||
			startFromRemote ||
			attachExisting;
		if (
			Option.isSome(session) &&
			(Option.isSome(cwd) ||
				Option.isSome(sandboxDriver) ||
				Option.isSome(sandboxProviderId) ||
				Option.isSome(sandboxId) ||
				hasWorktreeFlags)
		) {
			return yield* new InvalidInputError({
				message:
					"--cwd, --branch, --base, --worktree, --sandbox-driver, --sandbox-id, and --sandbox-provider-id can only be used when creating a new session",
			});
		}
		if (!worktree && (Option.isSome(worktreeName) || startFromRemote || attachExisting)) {
			return yield* new InvalidInputError({
				message: "--worktree-name, --start-from-remote, and --attach-existing require --worktree",
			});
		}
		if (Option.isSome(base) && !worktree && Option.isNone(branch)) {
			return yield* new InvalidInputError({
				message: "--base requires either --branch or --worktree",
			});
		}
		const worktreeSpec = worktree
			? {
					...(Option.isNone(base) ? {} : { baseRef: base.value }),
					...(Option.isNone(branch) ? {} : { branch: branch.value }),
					...(Option.isNone(worktreeName) ? {} : { name: worktreeName.value }),
					...(startFromRemote ? { startFromRemote: true } : {}),
					...(attachExisting ? { attachExisting: true } : {}),
				}
			: undefined;
		const branchOptions =
			!worktree && Option.isSome(branch)
				? {
						branch: branch.value,
						...(Option.isNone(base) ? {} : { baseRef: base.value }),
					}
				: {};
		if (Option.isSome(thread) && Option.isNone(session)) {
			return yield* new InvalidInputError({ message: "--thread continues a thread of --session" });
		}
		const threadId = yield* threadFlag(thread);
		const id = Option.isSome(session) ? yield* sessionId(session.value) : undefined;
		if (Option.isSome(provider) !== Option.isSome(model)) {
			return yield* new InvalidInputError({ message: "--provider and --model must be provided together" });
		}
		if (Option.isSome(sandboxProviderId) && Option.isNone(sandboxDriver)) {
			return yield* new InvalidInputError({
				message: "--sandbox-provider-id requires a remote --sandbox-driver",
			});
		}
		// --home stays: it names the home whose token reaches the server.
		if (Option.isSome(server) && [shared.database, shared.userConfigDir].some(Option.isSome)) {
			return yield* new InvalidInputError({
				message: "--database and --user-config-dir belong on codework serve when using --server",
			});
		}

		if (Option.isSome(sandboxId) && (Option.isSome(sandboxDriver) || Option.isSome(sandboxProviderId))) {
			return yield* new InvalidInputError({
				message: "--sandbox-id cannot be combined with --sandbox-driver or --sandbox-provider-id",
			});
		}
		const selection: Sandbox.Selection = Option.isSome(sandboxId)
			? { id: Sandbox.SandboxInstance.ID.make(sandboxId.value) }
			: {
					driver: Option.getOrElse(sandboxDriver, () => "local"),
					...(Option.isNone(sandboxProviderId) ? {} : { providerResourceId: sandboxProviderId.value }),
				};

		// The session's host directory, with no flag to set it: a person running a command is always
		// somewhere, and that somewhere is what they mean by "this project". `--cwd` is a different
		// thing entirely -- where the work runs inside the session's space, which may be a sandbox
		// on another machine.
		const hostDir = Session.AbsolutePath.make(process.cwd());

		const runtime = {
			...(Option.isNone(provider) || Option.isNone(model)
				? {}
				: { model: { provider: provider.value, id: model.value } }),
			...(Option.isNone(thinking) ? {} : { thinkingLevel: thinking.value }),
			...(Option.isNone(maxTurns) ? {} : { maxTurns: maxTurns.value }),
		};
		const remote = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const info =
				id !== undefined
					? yield* rpc["thread.configure"]({
							sessionId: id,
							...(threadId === undefined ? {} : { threadId }),
							runtime,
						})
					: yield* rpc["session.create"]({
							runtime,
							...(Option.isNone(cwd) ? {} : { directory: cwd.value }),
							hostDir,
							sandbox: selection,
							...branchOptions,
							...(worktreeSpec === undefined ? {} : { worktree: worktreeSpec }),
						});
			const state = yield* Ref.make(initialRenderState);
			const columns = terminalColumns();
			yield* writeError(
				header({
					sessionId: info.session.id,
					sandbox: info.session.sandbox?.driver ?? "local",
					directory: info.placement?.directory ?? info.session.directory,
					columns,
				}),
			);
			if (info.session.sandbox !== undefined) yield* writeError(`sandbox-id: ${info.session.sandbox.id}\n`);
			yield* Client.run(
				rpc,
				{
					sessionId: info.session.id,
					threadId: info.id,
					text: prompt,
					...(skill.length === 0 ? {} : { skills: skill }),
				},
				render(state),
			).pipe(
				Effect.onInterrupt(() =>
					rpc["thread.interrupt"]({ sessionId: info.session.id, threadId: info.id }).pipe(
						Effect.timeout("5 seconds"),
						Effect.ignore,
					),
				),
			);
			yield* finish(state, columns);
		});
		const program = Effect.gen(function* () {
			let handle: Session.ThreadHandle;
			if (id !== undefined) {
				handle = yield* Session.attach({
					sessionId: id,
					...(threadId === undefined ? {} : { threadId }),
					...runtime,
				});
			} else {
				const selected = yield* selectSandbox(selection);
				const created = yield* Session.create({
					...runtime,
					...(selected === undefined ? {} : { sandbox: selected }),
					...(Option.isNone(cwd) ? {} : { directory: cwd.value }),
					hostDir,
					...branchOptions,
					...(worktreeSpec === undefined ? {} : { worktree: worktreeSpec }),
				});
				handle = created.main;
			}
			const ended = yield* Queue.unbounded<string>();
			const renderState = yield* Ref.make(initialRenderState);
			const printer = yield* handle
				.events()
				.pipe(Stream.runForEach(render(renderState, ended)), Effect.forkScoped({ startImmediately: true }));

			const info = yield* handle.info;
			const columns = terminalColumns();
			yield* writeError(
				header({
					sessionId: handle.sessionId,
					sandbox: info.session.sandbox?.driver ?? "local",
					directory: info.placement?.directory ?? info.session.directory,
					columns,
				}),
			);
			// The local command joins execution to retain typed error details. Ctrl+C is the user stopping
			// the run, as on the remote path: named so, the next server start does not resume it.
			const execution = yield* handle
				.prompt({ text: prompt, delivery: "followUp", ...(skill.length === 0 ? {} : { skills: skill }) })
				.pipe(
					Effect.andThen(handle.resume()),
					Effect.onInterrupt(() => handle.interrupt().pipe(Effect.timeout("5 seconds"), Effect.ignore)),
					Effect.exit,
				);
			yield* handle.wait();
			if (Exit.isFailure(execution)) return yield* Effect.failCause(execution.cause);
			const leaf = (yield* handle.history()).at(-1);
			if (leaf !== undefined) yield* awaitMessage(ended, leaf.entry.id);
			yield* Fiber.interrupt(printer);
			const endError = (yield* handle.info).lastRun?.error;
			const runFailed = endError?._tag === "runFailed" ? endError : undefined;
			yield* finish(renderState, columns, runFailed);
		});

		// Scope inside the provided layer, so the run's finalizers (stopping a created sandbox) close
		// while the harness and its database are still open.
		const execute = Effect.gen(function* () {
			if (Option.isSome(server)) return yield* remote.pipe(Service.connect(server.value));
			// Stdout carries only the response; harness logs go with the rest of the diagnostics.
			const opts = harnessOptions(shared);
			const connectorLayer = ConnectorService.layer(opts.home === undefined ? {} : { home: opts.home });
			return yield* program.pipe(
				Effect.scoped,
				Effect.provide(Harness.layer(opts).pipe(Layer.provide(connectorLayer))),
				Effect.provideService(Logger.LogToStderr, true),
			);
		});
		return yield* execute.pipe(
			Effect.catch((error) =>
				writeError(renderError(error)).pipe(
					Effect.andThen(
						Effect.sync(() => {
							process.exitCode = 1;
						}),
					),
				),
			),
		);
	}),
);
