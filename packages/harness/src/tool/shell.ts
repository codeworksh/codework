import { Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect";
import { Shell, type ShellExited } from "../sandbox/shell/shell.ts";

/**
 * `ToolShell` — the tool-owned, cancellable command-execution capability the bash tool depends on.
 *
 * It deliberately does **not** reuse `sandbox/Shell` directly: `sandbox/Shell`
 * models no timeout, and `ToolShell` makes it part of the contract. Every
 * backend reaches it through {@link fromSandboxShell}; the process dies
 * mid-flight where the backend can kill it (host, Vercel) and the call returns
 * at the deadline either way.
 */

const ShellExitedSchema = Schema.Struct({
	exitCode: Schema.Finite,
	afterMs: Schema.Finite,
});

/** Infra/spawn failure — not model-actionable; handlers should treat it as a defect. */
class ToolShellError extends Schema.TaggedError<ToolShellError>()("ToolShellError", {
	command: Schema.String,
	cause: Schema.optional(Schema.Defect()),
}) {}

/** The command exceeded its deadline. Distinct so handlers can map it to a domain timeout. */
export class ToolShellTimeout extends Schema.TaggedError<ToolShellTimeout>()("ToolShellTimeout", {
	command: Schema.String,
	timeoutMillis: Schema.Finite,
	/** Set when the command's own process exited before the deadline while background jobs kept its pipes open. */
	exited: Schema.optional(ShellExitedSchema),
}) {}

export interface ToolShellResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export interface ToolShellExecOptions {
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly timeout?: Duration.Input;
	readonly onSpawn?: (startedAtNanos: bigint) => void;
	readonly onExit?: (exited: ShellExited) => void;
	/** Runs on timeout before the backing shell fiber is interrupted (e.g. to inspect/kill the process group first). */
	readonly beforeInterrupt?: Effect.Effect<void>;
}

const clampExited = (exited: ShellExited | undefined, timeoutMillis: number): ShellExited | undefined =>
	exited === undefined ? undefined : { ...exited, afterMs: Math.min(timeoutMillis, Math.max(0, exited.afterMs)) };

const widenExecError = <A>(
	effect: Effect.Effect<A, ToolShellError>,
): Effect.Effect<A, ToolShellError | ToolShellTimeout> =>
	effect.pipe(Effect.mapError((error): ToolShellError | ToolShellTimeout => error));

const pollDeferred = <A>(deferred: Deferred.Deferred<A>): Effect.Effect<A | void> =>
	Deferred.poll(deferred).pipe(
		Effect.flatMap(
			Option.match({
				onNone: () => Effect.void,
				onSome: (value) => value,
			}),
		),
	);

/**
 * A streamed shell event: interleaved output chunks, terminated by a single
 * `Exit` carrying the exit code. (A stream has no separate "final value", so the
 * exit rides as the last element.)
 */
export type ToolShellEvent =
	| { readonly _tag: "Output"; readonly channel: "stdout" | "stderr"; readonly bytes: Uint8Array }
	| { readonly _tag: "Exit"; readonly exitCode: number };

export interface IToolShell {
	/**
	 * Run a command to completion. Cancellable by contract: fiber interruption
	 * returns control, and `timeout` bounds the command. Whether the underlying
	 * process dies mid-flight depends on the adapter.
	 */
	readonly exec: (
		command: string,
		options?: ToolShellExecOptions,
	) => Effect.Effect<ToolShellResult, ToolShellError | ToolShellTimeout>;
	/**
	 * Optional streaming output (variant B): combined stdout/stderr chunks then a
	 * terminal `Exit`. Absent → the tool falls back to {@link exec}. The process
	 * is killed when the consuming scope closes (interrupt / timeout), so the
	 * *consumer* owns the deadline and keeps whatever output it accumulated.
	 */
	readonly stream?: (command: string, options?: ToolShellExecOptions) => Stream.Stream<ToolShellEvent, ToolShellError>;
}

export class ToolShell extends Context.Service<ToolShell, IToolShell>()("@codeworksh/harness/tool/shell/ToolShell") {}

/**
 * Bridge the existing `sandbox/Shell` into a `ToolShell`. Used for just-bash
 * (in-process) and remote providers.
 *
 * `cwd` and `env` both pass through to the backing `sandbox/Shell`, which
 * resolves a relative `cwd` against its mount. The buffered `exec`
 * timeout is enforced here and anchored to `onSpawn` when the backend reports
 * it (falling back to call start otherwise). When the backend exposes
 * `stream` (e.g. Vercel `Command.logs`), it is bridged to {@link IToolShell.stream}
 * so the bash tool streams over it too.
 */
export const fromSandboxShell: Layer.Layer<ToolShell, never, Shell> = Layer.effect(
	ToolShell,
	Effect.gen(function* () {
		const shell = yield* Shell;

		const exec: IToolShell["exec"] = (command, options) => {
			if (options?.timeout === undefined) {
				return widenExecError(
					shell
						.exec(command, {
							...(options?.env ? { env: options.env } : {}),
							...(options?.cwd ? { cwd: options.cwd } : {}),
							...(options?.onSpawn ? { onSpawn: options.onSpawn } : {}),
							...(options?.onExit ? { onExit: options.onExit } : {}),
						})
						.pipe(Effect.mapError((cause) => new ToolShellError({ command, cause }))),
				);
			}

			const timeout = options.timeout;
			const timeoutMillis = Duration.toMillis(timeout);
			return Effect.gen(function* () {
				const spawned = yield* Deferred.make<bigint>();
				const exited = yield* Deferred.make<ShellExited>();
				const fiber = yield* Effect.forkChild(
					shell
						.exec(command, {
							...(options.env ? { env: options.env } : {}),
							...(options.cwd ? { cwd: options.cwd } : {}),
							onSpawn: (startedAt) => {
								options.onSpawn?.(startedAt);
								Deferred.doneUnsafe(spawned, Exit.succeed(startedAt));
							},
							onExit: (info) => {
								Deferred.doneUnsafe(exited, Exit.succeed(info));
								options.onExit?.(info);
							},
						})
						.pipe(Effect.mapError((cause) => new ToolShellError({ command, cause }))),
				);

				// Anchor the deadline to `spawn()` when the backend reports it, so post-spawn
				// setup is not dropped from elapsed time and a process that exited before the
				// deadline never reports a run time longer than the timeout.
				const waitDeadline = Effect.gen(function* () {
					const startedAt = yield* Deferred.await(spawned).pipe(Effect.timeoutOption(timeout));
					if (Option.isNone(startedAt)) return;
					const now = yield* Clock.monotonicTimeNanos;
					const elapsedMillis = Number(now - startedAt.value) / 1_000_000;
					const remaining = Math.max(0, timeoutMillis - elapsedMillis);
					if (remaining > 0) yield* Effect.sleep(Duration.millis(remaining));
				});

				const outcome = yield* Effect.raceFirst(
					Fiber.await(fiber).pipe(Effect.map((exit) => ({ _tag: "Done" as const, exit }))),
					waitDeadline.pipe(Effect.as({ _tag: "Timeout" as const })),
				);

				if (outcome._tag === "Done") {
					return yield* outcome.exit;
				}
				const exitedBeforeDeadline = clampExited((yield* pollDeferred(exited)) || undefined, timeoutMillis);
				if (options.beforeInterrupt !== undefined) {
					yield* options.beforeInterrupt.pipe(Effect.ignore);
				}
				yield* Fiber.interrupt(fiber);
				return yield* new ToolShellTimeout({
					command,
					timeoutMillis,
					...(exitedBeforeDeadline === undefined ? {} : { exited: exitedBeforeDeadline }),
				});
			});
		};

		// Bridge the backend's optional streaming (e.g. Vercel `Command.logs`) into
		// `ToolShell.stream`: stdout/stderr chunks fold into `Output`, `exit` into
		// `Exit`. The deadline for the streaming path is the consumer's (the bash tool).
		const sandboxStream = shell.stream;
		const stream: IToolShell["stream"] = sandboxStream
			? (command, options) =>
					sandboxStream(command, {
						...(options?.env ? { env: options.env } : {}),
						...(options?.cwd ? { cwd: options.cwd } : {}),
						...(options?.onSpawn ? { onSpawn: options.onSpawn } : {}),
						...(options?.onExit ? { onExit: options.onExit } : {}),
					}).pipe(
						Stream.map((chunk): ToolShellEvent =>
							chunk._tag === "exit"
								? { _tag: "Exit", exitCode: chunk.exitCode }
								: { _tag: "Output", channel: chunk._tag, bytes: chunk.bytes },
						),
						Stream.mapError((cause) => new ToolShellError({ command, cause })),
					)
			: undefined;

		return ToolShell.of(stream ? { exec, stream } : { exec });
	}),
);
