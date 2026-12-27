import { Clock, Duration, Effect, Exit, Layer, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { constants as osConstants } from "node:os";
import * as HostPty from "../pty/host.ts";
import * as Process from "../utils/process.ts";
import { type ExecChunk, type ExecResult, Shell, ShellError, type ShellOptions } from "./shell.ts";

/**
 * A {@link Shell} backed by real host processes.
 *
 * This is the execution half of the default local sandbox: just-bash is an
 * in-process emulator over the VFS and cannot run an external binary, so any
 * sandbox that must invoke real programs (`git`, package managers) needs this
 * instead.
 *
 * `execArgv` spawns the vector directly — no shell, so nothing in an argument
 * can be interpreted as syntax. `exec` keeps the single-string contract by
 * going through `sh -c`.
 */

export interface Options {
	/** Environment entries merged over the inherited environment. */
	readonly env?: Record<string, string>;
	/** Shell used to interpret the string form of `exec`. */
	readonly shell?: string;
	/** Grace between SIGTERM and SIGKILL when a command is interrupted (default 1s). */
	readonly forceKillAfter?: Duration.Input;
}

const DEFAULT_SHELL = "sh";
const DEFAULT_FORCE_KILL_AFTER: Duration.Input = Duration.seconds(1);

const signalExitCode = (error: unknown): number | undefined => {
	// `@effect/platform-node`'s `handle.exitCode` fails when Node's `exit` event
	// reports `(null, signal)` rather than a numeric code. Map to the POSIX shell
	// convention (128 + signal) so signal termination is never mistaken for an infra crash.
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current !== undefined && current !== null && !seen.has(current)) {
		seen.add(current);
		const message =
			current instanceof Error
				? current.message
				: typeof current === "object" && "message" in current && typeof current.message === "string"
					? current.message
					: undefined;
		if (message !== undefined) {
			const match = /Process interrupted due to receipt of signal: '([^']+)'/.exec(message);
			if (match !== null) {
				const signal = match[1] as NodeJS.Signals;
				const code = osConstants.signals[signal];
				return code !== undefined ? 128 + code : 1;
			}
		}
		if (typeof current === "object" && "cause" in current) current = current.cause;
		else if (typeof current === "object" && "reason" in current) current = current.reason;
		else break;
	}
	return undefined;
};

export const layer = (options: Options = {}): Layer.Layer<Shell, never, ChildProcessSpawner.ChildProcessSpawner> =>
	Layer.effect(
		Shell,
		Effect.gen(function* () {
			// Captured once so each call resolves to `R = never`.
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

			// No base directory is read here. The shell and the filesystem must
			// agree on what a relative path means, and they do — because both take
			// it from the same mount rather than each deriving one. Reading
			// `vfs.cwd()` was the same reasoning applied one layer too low: it made
			// the pairing true for one mount and unrepresentable for two.
			const forceKillAfter = options.forceKillAfter ?? DEFAULT_FORCE_KILL_AFTER;

			// Registered after the spawn, the finalizer runs before the spawner's own
			// release, and only when the command was cut short (interrupt or
			// timeout). A command that completes keeps its background jobs.
			const spawn = Effect.fnUntraced(function* (file: string, args: ReadonlyArray<string>, opts?: ShellOptions) {
				const spawned = yield* spawner.spawn(
					ChildProcess.make(file, [...args], {
						cwd: opts?.cwd,
						env: { ...options.env, ...opts?.env },
						extendEnv: true,
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					}),
				);
				// The process runs once spawn() returns: its run time and deadline count
				// from here, not from after the setup below and not the work of spawn() itself.
				const startedAt = yield* Clock.monotonicTimeNanos;
				opts?.onSpawn?.(startedAt);
				const exitCode = spawned.exitCode.pipe(
					Effect.map(Number),
					Effect.catch((cause) => {
						const code = signalExitCode(cause);
						return code !== undefined ? Effect.succeed(code) : Effect.fail(cause);
					}),
				);
				if (opts?.onExit !== undefined) {
					const onExit = opts.onExit;
					yield* exitCode.pipe(
						Effect.tap((code) =>
							Clock.monotonicTimeNanos.pipe(
								Effect.tap((now) =>
									Effect.sync(() => onExit({ exitCode: code, afterMs: Number(now - startedAt) / 1_000_000 })),
								),
							),
						),
						Effect.ignore,
						Effect.forkScoped,
					);
				}
				let openPipes = 2;
				const track = <A, E>(stream: Stream.Stream<A, E>) =>
					stream.pipe(Stream.ensuring(Effect.sync(() => openPipes--)));
				const output = { stdout: track(spawned.stdout), stderr: track(spawned.stderr) };
				yield* Effect.addFinalizer((exit) =>
					Exit.isSuccess(exit)
						? Effect.void
						: Effect.suspend(() => Process.terminate(spawned, { forceKillAfter, pipesOpen: openPipes > 0 })),
				);
				return { exitCode, ...output };
			});

			const run = (label: string, file: string, args: ReadonlyArray<string>, opts?: ShellOptions) =>
				Effect.scoped(
					Effect.gen(function* () {
						const handle = yield* spawn(file, args, opts);
						// stdout and stderr are drained concurrently with the exit wait:
						// a process that fills a pipe buffer would otherwise deadlock.
						return yield* Effect.all(
							{
								exitCode: handle.exitCode,
								stdout: handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
								stderr: handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
							},
							{ concurrency: "unbounded" },
						);
					}),
				).pipe(
					Effect.map((result): ExecResult => result),
					Effect.mapError((cause) => new ShellError({ command: label, cause })),
				);

			const exec = Effect.fn("HostShell.exec")((command: string, opts?: ShellOptions) =>
				run(command, options.shell ?? DEFAULT_SHELL, ["-c", command], opts),
			);

			// The vector is handed to the OS as-is; it never passes through a parser.
			const execArgv = Effect.fn("HostShell.execArgv")((argv: ReadonlyArray<string>, opts?: ShellOptions) =>
				argv.length === 0
					? Effect.fail(new ShellError({ command: "", cause: new Error("execArgv requires a program") }))
					: run(argv.join(" "), argv[0]!, argv.slice(1), opts),
			);

			// The process group dies with the consuming scope, so a consumer that
			// stops early (a deadline) keeps whatever output it already took.
			const stream = (command: string, opts?: ShellOptions): Stream.Stream<ExecChunk, ShellError> =>
				Stream.unwrap(
					Effect.map(spawn(options.shell ?? DEFAULT_SHELL, ["-c", command], opts), (handle) =>
						Stream.concat(
							Stream.merge(
								handle.stdout.pipe(Stream.map((bytes): ExecChunk => ({ _tag: "stdout", bytes }))),
								handle.stderr.pipe(Stream.map((bytes): ExecChunk => ({ _tag: "stderr", bytes }))),
							),
							Stream.fromEffect(
								Effect.map(handle.exitCode, (exitCode): ExecChunk => ({ _tag: "exit", exitCode })),
							),
						),
					),
				).pipe(Stream.mapError((cause) => new ShellError({ command, cause })));

			return Shell.of({ exec, execArgv, stream, pty: HostPty.pty });
		}),
	);
