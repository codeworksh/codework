/* @effect-diagnostics nodeBuiltinImport:off -- local host PTY resolves OS shell and environment. */
import type { ISandboxPty, PtyExit, PtyHandle, PtyOpenOptions } from "@codeworksh/plugin/sandbox/pty";
import { ShellError } from "@codeworksh/plugin/sandbox/shell";
import { type Cause, Deferred, Effect, Queue, Stream } from "effect";
import { statSync } from "node:fs";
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
const KILL_GRACE_MS = 500;
const OUTPUT_HIGH_WATER_BYTES = 1024 * 1024;
const OUTPUT_LOW_WATER_BYTES = 256 * 1024;

/**
 * Env vars inherited from the host app/dev/multiplexer launcher that would misdirect or
 * pollute interactive child shells unless explicitly passed by the caller.
 */
const ENV_BLOCKLIST = new Set([
	"PORT",
	"ELECTRON_RENDERER_PORT",
	"ELECTRON_RUN_AS_NODE",
	"TMUX",
	"TMUX_PANE",
	"STY",
	"WINDOW",
	"ZELLIJ",
	"ZELLIJ_SESSION_NAME",
	"ZELLIJ_PANE_ID",
	"APPIMAGE",
	"APPDIR",
	"ARGV0",
	"OWD",
]);

const ENV_BLOCKED_PREFIXES = ["VITE_", "CODEWORK_"] as const;
const APPIMAGE_PATH_KEYS = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"] as const;

export const defaultShell = (override?: string): string =>
	override?.trim() ||
	process.env.CODEWORK_TERMINAL_SHELL?.trim() ||
	process.env.SHELL?.trim() ||
	(process.platform === "win32" ? process.env.COMSPEC || "powershell.exe" : "/bin/sh");

export const shellArgsFor = (
	shellPath: string,
	platform: NodeJS.Platform = process.platform,
): ReadonlyArray<string> => {
	if (platform === "win32") return [];
	const name = basename(shellPath).toLowerCase();
	if (name === "zsh") {
		return platform === "darwin" ? ["-l", "-o", "nopromptsp"] : ["-o", "nopromptsp"];
	}
	return LOGIN_SHELLS.has(name) ? ["-l"] : [];
};

const shouldStripEnvKey = (key: string): boolean => {
	if (ENV_BLOCKLIST.has(key)) return true;
	for (const prefix of ENV_BLOCKED_PREFIXES) {
		if (key.startsWith(prefix)) return true;
	}
	return false;
};

const stripAppDirPrefix = (value: string, appDir: string, sep: string): string =>
	value
		.split(sep)
		.filter((entry) => entry.length > 0 && entry !== appDir && !entry.startsWith(`${appDir}/`))
		.join(sep);

/**
 * Builds the sanitized environment for a local interactive PTY shell:
 * strips app/dev/multiplexer/AppImage launcher vars, ensures a UTF-8 locale when launched
 * under launchd/systemd, disables fish 4.1+ blocking DA1 startup queries, and applies explicit overrides.
 */
export const buildTerminalEnv = (
	baseEnv: Record<string, string | undefined>,
	overrides?: Record<string, string>,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> => {
	const out: Record<string, string> = {};
	const appDir = baseEnv.APPDIR;
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined || shouldStripEnvKey(key)) continue;
		out[key] = value;
	}

	if (appDir && appDir.length > 0) {
		const sep = platform === "win32" ? ";" : ":";
		for (const key of APPIMAGE_PATH_KEYS) {
			const current = out[key];
			if (current === undefined) continue;
			const cleaned = stripAppDirPrefix(current, appDir, sep);
			if (cleaned.length > 0) out[key] = cleaned;
			else delete out[key];
		}
	}

	// Override launcher identity (e.g. Apple_Terminal / iTerm.app) with CodeWork.
	out.TERM = "xterm-256color";
	out.COLORTERM = "truecolor";
	out.TERM_PROGRAM = "CodeWork";
	delete out.TERM_PROGRAM_VERSION;

	// launchd / systemd services often start with no locale, causing shells to fall back to ASCII C locale.
	if (!out.LC_ALL && !out.LC_CTYPE && !out.LANG) {
		if (platform === "darwin") {
			out.LC_CTYPE = "en_US.UTF-8";
		} else if (platform !== "win32") {
			out.LANG = "C.UTF-8";
		}
	}

	// fish 4.1+ can stall startup waiting on a DA1 reply before any client is attached.
	const fishFeatures = out.fish_features;
	if (
		fishFeatures === undefined ||
		(!fishFeatures.includes("query-term") && !fishFeatures.includes("no-query-term"))
	) {
		out.fish_features = fishFeatures ? `${fishFeatures},no-query-term` : "no-query-term";
	}

	if (overrides !== undefined) {
		for (const [key, value] of Object.entries(overrides)) {
			out[key] = value;
		}
	}
	return out;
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

const signalTree = (proc: ZigPtyInstance, signal: NodeJS.Signals): void => {
	if (process.platform !== "win32" && proc.pid > 0) {
		try {
			process.kill(-proc.pid, signal);
		} catch {
			// Process group already exited.
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// Already exited.
	}
};

const closeSafe = (proc: ZigPtyInstance): void => {
	try {
		proc.close();
	} catch {
		// Already closed.
	}
};

const open: ISandboxPty["open"] = Effect.fn("HostPty.open")(function* (options: PtyOpenOptions) {
	const mod = yield* loadZigPty();
	if (mod === undefined) {
		return yield* new ShellError({
			command: "pty.open",
			cause: new Error("Local PTY backend (zigpty) is unavailable on this host"),
		});
	}

	if (options.cwd !== undefined) {
		yield* Effect.try({
			try: () => {
				if (!statSync(options.cwd!).isDirectory()) {
					throw new Error(`Working directory is not a directory: ${options.cwd}`);
				}
			},
			catch: (cause) => new ShellError({ command: "pty.open", cause }),
		});
	}

	const queue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
	const exited = yield* Deferred.make<PtyExit>();
	const shell = defaultShell(options.shell);
	const args = shellArgsFor(shell);
	const cols = Math.max(2, Math.floor(options.cols));
	const rows = Math.max(1, Math.floor(options.rows));
	const env = buildTerminalEnv(process.env, options.env);
	let hasExited = false;
	let queuedBytes = 0;
	let backpressurePaused = false;
	let manualPaused = false;

	const syncPauseState = (proc: ZigPtyInstance) => {
		const shouldPause = backpressurePaused || manualPaused;
		try {
			if (shouldPause) proc.pause();
			else proc.resume();
		} catch {
			// Ignore if exited.
		}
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
					queuedBytes += bytes.byteLength;
					Queue.offerUnsafe(queue, bytes);
					if (!backpressurePaused && queuedBytes >= OUTPUT_HIGH_WATER_BYTES) {
						backpressurePaused = true;
						syncPauseState(proc);
					}
				});
				proc.onExit(({ exitCode, signal }) => {
					hasExited = true;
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
			Effect.gen(function* () {
				// Never signal an already-exited PID (prevents killing an unrelated process group after PID reuse).
				if (!hasExited) {
					// Interactive shells ignore SIGTERM but forward SIGHUP to jobs; send both then escalate to SIGKILL.
					if (process.platform !== "win32") signalTree(proc, "SIGHUP");
					signalTree(proc, "SIGTERM");
					const exitedInTime = yield* Deferred.await(exited).pipe(
						Effect.as(true),
						Effect.timeoutOrElse({
							duration: `${KILL_GRACE_MS} millis`,
							orElse: () => Effect.succeed(false),
						}),
					);
					if (!exitedInTime && !hasExited) {
						signalTree(proc, "SIGKILL");
					}
				}
				closeSafe(proc);
				Deferred.doneUnsafe(exited, Effect.succeed({ exitCode: 129, signal: 1 }));
			}).pipe(Effect.ensuring(Queue.end(queue))),
	);

	const shellBase = basename(shell).replace(/^-/, "").toLowerCase();
	const idleShellNames = new Set([shellBase, "sh", "bash", "zsh", "fish", "dash", "ash", "ksh"]);

	const handle: PtyHandle = {
		output: Stream.fromQueue(queue).pipe(
			Stream.tap((bytes) =>
				Effect.sync(() => {
					queuedBytes = Math.max(0, queuedBytes - bytes.byteLength);
					if (backpressurePaused && queuedBytes <= OUTPUT_LOW_WATER_BYTES) {
						backpressurePaused = false;
						syncPauseState(instance);
					}
				}),
			),
		),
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
				manualPaused = true;
				syncPauseState(instance);
			}),
		resume: () =>
			Effect.sync(() => {
				manualPaused = false;
				syncPauseState(instance);
			}),
		foregroundProcess: () =>
			Effect.sync(() => {
				try {
					const raw = instance.process?.trim() ?? "";
					if (raw.length === 0) return { busy: false };
					const name = basename(raw).replace(/^-/, "").toLowerCase();
					const busy = name.length > 0 && !idleShellNames.has(name);
					return busy ? { busy: true, name } : { busy: false, name };
				} catch {
					return { busy: false };
				}
			}),
		kill: (signal) =>
			Effect.sync(() => {
				if (hasExited) return;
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
