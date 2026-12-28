/* @effect-diagnostics nodeBuiltinImport:off -- sync process.once("exit") hook kills Windows process trees via taskkill. */
import { spawnSync } from "node:child_process";
import {
	deserializeMessage,
	type JSONRPCMessage,
	serializeMessage,
	type Transport,
} from "@modelcontextprotocol/client";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Option, Queue, Schema, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { StdioError } from "./error.ts";

/** How long a server gets to exit on its own after stdin closes, before it is terminated. */
const CLOSE_GRACE = Duration.seconds(2);
/** Escalate SIGTERM to SIGKILL after this long. */
const FORCE_KILL_AFTER = Duration.seconds(2);
const KILL_BOUND = Duration.seconds(4);
const OUTGOING_CAPACITY = 64;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
// An unexpected exit is reported with its exit code and the end of stderr, which usually names the cause.
const EXIT_WAIT = Duration.seconds(1);
const STDERR_TAIL = 2_000;
const USE_PROCESS_GROUPS = process.platform !== "win32";

/**
 * Running servers, terminated if the host exits without closing them: process group ids on POSIX,
 * server pids on Windows.
 */
const live = new Set<number>();
let exitHook = false;

const killLiveServers = () => {
	if (live.size === 0) return;
	if (!USE_PROCESS_GROUPS) {
		const pidArgs = [...live].flatMap((pid) => ["/PID", String(pid)]);
		spawnSync("taskkill", ["/F", "/T", ...pidArgs], { stdio: "ignore", timeout: 2_000, windowsHide: true });
		return;
	}
	for (const group of live) {
		try {
			process.kill(-group, "SIGTERM");
		} catch {
			// the group is already gone
		}
	}
};

const track = (pid: number) => {
	if (!exitHook) {
		exitHook = true;
		process.once("exit", killLiveServers);
	}
	live.add(pid);
	return () => {
		live.delete(pid);
	};
};

const groupAlive = (pid: number): boolean => {
	if (!USE_PROCESS_GROUPS) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
};

const signalGroup = (pid: number, signal: NodeJS.Signals) =>
	Effect.sync(() => {
		if (!USE_PROCESS_GROUPS) return;
		try {
			process.kill(-pid, signal);
		} catch {
			// the group is already gone
		}
	});

/**
 * Linear-time newline-delimited JSON-RPC framer. Keeps bytes of an incomplete line as a chunk list
 * and searches only newly arrived bytes for `\n`, joining once when a line completes.
 */
class LineFramer {
	private readonly maxBytes: number;
	private chunks: Buffer[] = [];
	private pendingBytes = 0;

	constructor(maxBytes: number) {
		this.maxBytes = maxBytes;
	}

	push(chunk: Uint8Array): string[] {
		const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const lines: string[] = [];
		let start = 0;
		while (start < data.length) {
			const newline = data.indexOf(0x0a, start);
			if (newline < 0) {
				const tail = data.subarray(start);
				this.pendingBytes += tail.length;
				if (this.pendingBytes > this.maxBytes) {
					this.clear();
					throw new StdioError({ message: "mcp stdio frame exceeded 16 MiB" });
				}
				// Copy the slice so a caller reusing the underlying buffer cannot overwrite queued bytes.
				this.chunks.push(Buffer.from(tail));
				return lines;
			}
			let line = data.subarray(start, newline);
			const total = this.pendingBytes + line.length;
			if (total > this.maxBytes) {
				this.clear();
				throw new StdioError({ message: "mcp stdio frame exceeded 16 MiB" });
			}
			if (this.chunks.length > 0) {
				this.chunks.push(line);
				line = Buffer.concat(this.chunks, total);
				this.chunks = [];
				this.pendingBytes = 0;
			}
			start = newline + 1;
			if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
			if (line.length > 0) lines.push(line.toString("utf8"));
		}
		return lines;
	}

	clear(): void {
		this.chunks = [];
		this.pendingBytes = 0;
	}
}

export interface Options {
	/** Server name; only used to attribute logs. */
	readonly server: string;
	readonly command: string;
	readonly args: ReadonlyArray<string>;
	readonly cwd: string;
	/** Environment declared by the server config, merged over the host's. */
	readonly env: Record<string, string>;
}

/**
 * MCP stdio transport for a server process on the host.
 *
 * The process is acquired in the calling scope: closing the scope kills it and its process group,
 * whether or not the transport was closed.
 */
export const make = Effect.fn("McpStdio.make")(function* (options: Options) {
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
	const scope = yield* Effect.scope;
	const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
	// Outgoing frames are queued rather than written to `handle.stdin` directly: the sink closes the
	// stream it is run with, and stdin must stay open across the whole connection.
	const outgoing = yield* Queue.bounded<string, Cause.Done>(OUTGOING_CAPACITY);
	const framer = new LineFramer(MAX_FRAME_BYTES);
	const stdoutClosed = yield* Deferred.make<void>();
	const state: {
		phase: "ready" | "starting" | "open" | "closed";
		handle?: ChildProcessSpawner.ChildProcessHandle | undefined;
		stdoutOpen: boolean;
		stderrOpen: boolean;
	} = { phase: "ready", stdoutOpen: false, stderrOpen: false };
	let stdoutFiber: Fiber.Fiber<void, never> | undefined;
	let stderrFiber: Fiber.Fiber<void, never> | undefined;
	let startup: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	let untrack = () => {};
	let outputStarted = false;
	// Set when reading stdout failed (an oversized frame), which then explains the close instead of an exit.
	let broken = false;
	let stderr = "";

	const stop = Effect.fnUntraced(function* (handle: ChildProcessSpawner.ChildProcessHandle) {
		const pid = Number(handle.pid);
		yield* Effect.gen(function* () {
			if (state.stdoutOpen) {
				const running = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false));
				// Give a running leader or a child behind an exited launcher wrapper time to exit on stdin EOF.
				yield* (running ? handle.exitCode : Deferred.await(stdoutClosed)).pipe(
					Effect.timeoutOption(CLOSE_GRACE),
					Effect.ignore,
				);
			}
			const running = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false));
			if (running || groupAlive(pid) || state.stdoutOpen || state.stderrOpen) {
				// Signals the process group (-pgid on POSIX, taskkill /T on Windows) even when a launcher
				// wrapper already exited ahead of its children, escalating SIGTERM to SIGKILL.
				yield* handle
					.kill({ killSignal: "SIGTERM", forceKillAfter: FORCE_KILL_AFTER })
					.pipe(Effect.timeoutOption(KILL_BOUND), Effect.ignore);
				if (groupAlive(pid)) yield* signalGroup(pid, "SIGKILL");
			}
			// At the close deadline, stop waiting on pipes held open by an unreachable helper (another
			// process group on POSIX, or a child of an already-exited wrapper on Windows).
			if (state.stderrOpen && stderrFiber !== undefined) yield* Fiber.interrupt(stderrFiber);
			if (state.stdoutOpen && stdoutFiber !== undefined) yield* Fiber.interrupt(stdoutFiber);
		}).pipe(Effect.ensuring(Effect.sync(() => untrack())));
	});

	const close = () =>
		(closing ??= runPromise(
			Effect.gen(function* () {
				state.phase = "closed";
				Queue.endUnsafe(outgoing);
				if (startup) yield* Effect.promise(() => startup!.catch(() => undefined));
				const handle = state.handle;
				if (!handle) {
					// Closed before output was read (spawn failed, or closed while starting): nothing else reports it.
					if (!outputStarted) transport.onclose?.();
					return;
				}
				state.handle = undefined;
				yield* stop(handle);
			}).pipe(Effect.ensuring(Queue.shutdown(outgoing)), Effect.ensuring(Effect.sync(() => framer.clear()))),
		));

	const transport: Transport = {
		start: () => {
			if (state.phase !== "ready")
				return Promise.reject(new StdioError({ message: "stdio transport already started" }));
			state.phase = "starting";
			startup = runPromise(
				Effect.gen(function* () {
					const handle = yield* spawner
						.spawn(
							ChildProcess.make(options.command, [...options.args], {
								cwd: options.cwd,
								env: options.env,
								extendEnv: true,
								stdin: { stream: Stream.encodeText(Stream.fromQueue(outgoing)), endOnDone: true },
								stdout: "pipe",
								stderr: "pipe",
								forceKillAfter: FORCE_KILL_AFTER,
							}),
						)
						.pipe(
							Effect.mapError((error) => {
								if (error.reason._tag !== "NotFound") return error;
								// The spawner checks the working directory before it spawns, with the same tag.
								return error.reason.method === "spawn"
									? new StdioError({ message: `command not found: ${options.command}` })
									: new StdioError({ message: `working directory not found: ${options.cwd}` });
							}),
						);
					state.handle = handle;
					state.stdoutOpen = true;
					state.stderrOpen = true;
					untrack = track(Number(handle.pid));
					yield* Effect.addFinalizer(() => Effect.sync(() => untrack()));
					if (!USE_PROCESS_GROUPS) {
						// On Windows taskkill /T cannot reach children through an exited pid, which may be reused.
						yield* Effect.forkScoped(
							handle.exitCode.pipe(Effect.ignore, Effect.andThen(Effect.sync(() => untrack()))),
						);
					}
					if (state.phase === "closed") {
						state.handle = undefined;
						return yield* stop(handle);
					}
					state.phase = "open";
					yield* startOutput(handle);
				}).pipe(Scope.provide(scope)),
			);
			return startup;
		},
		send: (message: JSONRPCMessage) =>
			state.phase !== "open"
				? Promise.reject(new StdioError({ message: "not connected" }))
				: runPromise(
						Queue.offer(outgoing, serializeMessage(message)).pipe(
							Effect.flatMap((offered) =>
								offered ? Effect.void : Effect.fail(new StdioError({ message: "not connected" })),
							),
						),
					),
		close,
	};

	const deliver = Effect.fnUntraced(function* (chunk: Uint8Array) {
		const lines = yield* Effect.try({
			try: () => framer.push(chunk),
			catch: (cause) =>
				Schema.is(StdioError)(cause) ? cause : new StdioError({ message: "mcp stdio frame exceeded 16 MiB" }),
		});
		for (const line of lines) {
			const message = yield* Effect.try({
				try: () => deserializeMessage(line),
				catch: (cause) =>
					cause instanceof SyntaxError
						? undefined
						: new StdioError({ message: cause instanceof Error ? cause.message : String(cause) }),
			}).pipe(
				Effect.catch((error) =>
					Effect.sync(() => {
						// Non-JSON stdout noise (like a banner) is skipped; valid JSON failing the schema is reported.
						if (error !== undefined) transport.onerror?.(error);
						return undefined;
					}),
				),
			);
			if (message !== undefined) transport.onmessage?.(message);
		}
	});

	const startOutput = Effect.fnUntraced(function* (handle: ChildProcessSpawner.ChildProcessHandle) {
		outputStarted = true;
		// Drain stderr into the debug log so chatty servers cannot stall on a full pipe.
		const drain = yield* Effect.forkScoped(
			handle.stderr.pipe(
				Stream.decodeText(),
				Stream.tap((output) => Effect.sync(() => (stderr = (stderr + output).slice(-STDERR_TAIL)))),
				Stream.runForEach((output) =>
					output.trim() === ""
						? Effect.void
						: Effect.logDebug("mcp server stderr", { server: options.server, output }),
				),
				Effect.ignore,
				// A descendant holding only stderr keeps the group alive, and the group id ours.
				Effect.ensuring(
					Effect.sync(() => {
						state.stderrOpen = false;
					}),
				),
			),
		);
		stderrFiber = drain;

		stdoutFiber = yield* Effect.forkScoped(
			Stream.runForEach(handle.stdout, deliver).pipe(
				Effect.tapCause((cause) =>
					Effect.sync(() => {
						if (Cause.hasInterruptsOnly(cause)) return;
						broken = true;
						const error = Cause.squash(cause);
						transport.onerror?.(error instanceof Error ? error : new StdioError({ message: String(error) }));
					}),
				),
				Effect.ignore,
				// stdout ending means the server is gone (or close() interrupted the pipe reader at its deadline).
				Effect.ensuring(
					Effect.gen(function* () {
						state.stdoutOpen = false;
						Deferred.doneUnsafe(stdoutClosed, Exit.void);
						if (state.phase !== "closed") {
							if (!broken) {
								// stdout can end before the final stderr output has been read. A grandchild holding
								// stderr open must not cost the exit code, so each wait is bounded separately.
								yield* Fiber.await(drain).pipe(Effect.timeoutOption(EXIT_WAIT), Effect.ignore);
								const code = yield* handle.exitCode.pipe(
									Effect.timeoutOption(EXIT_WAIT),
									Effect.orElseSucceed(() => Option.none()),
								);
								const exited = Option.match(code, {
									onNone: () => "mcp server process exited",
									onSome: (code) => `mcp server process exited with code ${code}`,
								});
								const output = stderr.trim();
								transport.onerror?.(new StdioError({ message: output ? `${exited}: ${output}` : exited }));
							}
							yield* Effect.promise(close);
						}
						transport.onclose?.();
					}),
				),
			),
		);
	});

	return { transport, stderr: () => stderr };
});
