/* @effect-diagnostics nodeBuiltinImport:off -- local host PTY resolves OS shell and environment. */
import type { ISandboxPty, PtyExit, PtyHandle, PtyOpenOptions } from "@codeworksh/plugin/sandbox/pty";
import { ShellError } from "@codeworksh/plugin/sandbox/shell";
import { type Cause, Deferred, Effect, Queue, Stream } from "effect";
import { basename } from "node:path";
import { load } from "../../util/unpacked.ts";

interface ZigPtyDisposable {
	readonly dispose: () => void;
}

interface ZigPtyInstance {
	readonly pid: number;
	readonly cols: number;
	readonly rows: number;
	readonly process: string;
	readonly onData: (listener: (data: string | Uint8Array) => void) => ZigPtyDisposable;
	readonly onExit: (
		listener: (info: { readonly exitCode: number; readonly signal: number }) => void,
	) => ZigPtyDisposable;
	readonly write: (data: string | Uint8Array) => void;
	readonly resize: (cols: number, rows: number) => void;
	readonly kill: (signal?: string) => void;
	readonly pause: () => void;
	readonly resume: () => void;
	readonly close: () => void;
}

interface ZigPtyModule {
	readonly hasNative?: boolean;
	readonly spawn: (
		file: string | undefined,
		args?: ReadonlyArray<string>,
		options?: {
			readonly cols?: number;
			readonly rows?: number;
			readonly cwd?: string;
			readonly env?: Record<string, string>;
			readonly name?: string;
			readonly encoding?: null;
		},
	) => ZigPtyInstance;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const LOGIN_SHELLS = new Set(["bash", "zsh", "fish", "sh"]);

export const defaultShell = (override?: string): string =>
	override?.trim() ||
	process.env.CODEWORK_TERMINAL_SHELL?.trim() ||
	process.env.SHELL?.trim() ||
	(process.platform === "win32" ? process.env.COMSPEC || "powershell.exe" : "/bin/sh");

const shellArgsFor = (shellPath: string): ReadonlyArray<string> => {
	if (process.platform === "win32") return [];
	const name = basename(shellPath).toLowerCase();
	return LOGIN_SHELLS.has(name) ? ["-l"] : [];
};

let loadedModule: ZigPtyModule | null | undefined;

const loadZigPty = (): Effect.Effect<ZigPtyModule | undefined> =>
	Effect.gen(function* () {
		if (loadedModule !== undefined) return loadedModule ?? undefined;
		const mod = yield* load("zigpty").pipe(
			Effect.map((m) => {
				const candidate = m as ZigPtyModule | undefined;
				// Require real native PTY bindings; never silently fall back to PipePty.
				return candidate && typeof candidate.spawn === "function" && candidate.hasNative === true
					? candidate
					: undefined;
			}),
			Effect.catchCause(() => Effect.succeed(undefined)),
		);
		loadedModule = mod ?? null;
		return mod;
	});

/** Runtime probe: whether `zigpty` native PTY bindings are available on this host. */
export const probe: Effect.Effect<boolean> = loadZigPty().pipe(Effect.map((mod) => mod !== undefined));

const sanitizedBaseEnv = (): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
};

const open: ISandboxPty["open"] = Effect.fn("HostPty.open")(function* (options: PtyOpenOptions) {
	const mod = yield* loadZigPty();
	if (mod === undefined) {
		return yield* new ShellError({
			command: "pty.open",
			cause: new Error("Local PTY backend (zigpty) is unavailable on this host"),
		});
	}

	const queue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
	const exited = yield* Deferred.make<PtyExit>();
	const shell = defaultShell(options.shell);
	const args = shellArgsFor(shell);
	const cols = Math.max(2, Math.floor(options.cols));
	const rows = Math.max(1, Math.floor(options.rows));
	const env: Record<string, string> = {
		...sanitizedBaseEnv(),
		TERM: "xterm-256color",
		COLORTERM: "truecolor",
		TERM_PROGRAM: "CodeWork",
		...options.env,
	};

	const instance = yield* Effect.acquireRelease(
		Effect.try({
			try: () => {
				const proc = mod.spawn(shell, args, {
					cols,
					rows,
					...(options.cwd === undefined ? {} : { cwd: options.cwd }),
					env,
					name: "xterm-256color",
					encoding: null,
				});
				proc.onData((chunk) => {
					const bytes = typeof chunk === "string" ? utf8Encoder.encode(chunk) : Uint8Array.from(chunk);
					if (bytes.byteLength === 0) return;
					Queue.offerUnsafe(queue, bytes);
				});
				proc.onExit(({ exitCode, signal }) => {
					Deferred.doneUnsafe(
						exited,
						Effect.succeed({
							exitCode: Number.isFinite(exitCode) ? exitCode : 0,
							...(signal > 0 ? { signal } : {}),
						}),
					);
					Queue.endUnsafe(queue);
				});
				return proc;
			},
			catch: (cause) => new ShellError({ command: `${shell} (pty)`, cause }),
		}),
		(proc) =>
			Effect.sync(() => {
				if (process.platform !== "win32" && proc.pid > 0) {
					try {
						process.kill(-proc.pid, "SIGHUP");
					} catch {
						// Process group already exited.
					}
				}
				try {
					proc.kill("SIGHUP");
				} catch {
					// Already exited.
				}
				try {
					proc.close();
				} catch {
					// Already closed.
				}
				Deferred.doneUnsafe(exited, Effect.succeed({ exitCode: 129, signal: 1 }));
			}).pipe(Effect.ensuring(Queue.end(queue))),
	);

	const handle: PtyHandle = {
		output: Stream.fromQueue(queue),
		exit: Deferred.await(exited),
		write: (data) =>
			Effect.try({
				try: () => {
					if (data.byteLength === 0) return;
					// Unix zigpty writes raw bytes directly; Windows ConPTY expects a UTF-8 string.
					instance.write(process.platform === "win32" ? utf8Decoder.decode(data) : data);
				},
				catch: (cause) => new ShellError({ command: "pty.write", cause }),
			}),
		resize: (nextCols, nextRows) =>
			Effect.try({
				try: () => {
					instance.resize(Math.max(2, Math.floor(nextCols)), Math.max(1, Math.floor(nextRows)));
				},
				catch: (cause) => new ShellError({ command: "pty.resize", cause }),
			}),
		pause: () =>
			Effect.sync(() => {
				try {
					instance.pause();
				} catch {
					// Ignore if exited.
				}
			}),
		resume: () =>
			Effect.sync(() => {
				try {
					instance.resume();
				} catch {
					// Ignore if exited.
				}
			}),
		kill: (signal) =>
			Effect.sync(() => {
				try {
					instance.kill(signal ?? "SIGHUP");
				} catch {
					// Ignore if exited.
				}
			}),
	};

	return handle;
});

export const pty: ISandboxPty = { open };
