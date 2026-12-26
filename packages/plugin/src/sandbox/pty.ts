import type { Effect, Scope, Stream } from "effect";
import { resolveCwd, type ShellError } from "./shell.ts";

export interface PtyOpenOptions {
	readonly cwd?: string | undefined;
	readonly env?: Readonly<Record<string, string>> | undefined;
	readonly cols: number;
	readonly rows: number;
	readonly shell?: string | undefined;
}

export interface PtyExit {
	readonly exitCode: number;
	readonly signal?: number | undefined;
}

export interface PtyHandle {
	/** Raw terminal output bytes from the PTY; ends cleanly on exit or scope close. */
	readonly output: Stream.Stream<Uint8Array, ShellError>;
	/** Resolves once when the underlying PTY process exits. */
	readonly exit: Effect.Effect<PtyExit>;
	readonly write: (data: Uint8Array) => Effect.Effect<void, ShellError>;
	readonly resize: (cols: number, rows: number) => Effect.Effect<void, ShellError>;
	/** Optional kernel-level flow control for flood backpressure. */
	readonly pause?: () => Effect.Effect<void>;
	readonly resume?: () => Effect.Effect<void>;
	/** Optional live foreground process probe (whether a non-shell command is running in the PTY). */
	readonly foregroundProcess?: () => Effect.Effect<{ readonly busy: boolean; readonly name?: string | undefined }>;
	/** Best-effort termination; closing the owning Scope also guarantees termination. */
	readonly kill: (signal?: string) => Effect.Effect<void>;
}

/** Optional interactive PTY capability attached to a sandbox's {@link ISandboxExe}. */
export interface ISandboxPty {
	readonly open: (options: PtyOpenOptions) => Effect.Effect<PtyHandle, ShellError, Scope.Scope>;
}

export const withCwd = (pty: ISandboxPty, cwd: string): ISandboxPty => ({
	open: (options) => {
		const resolved = resolveCwd(cwd, options.cwd);
		return pty.open({
			...options,
			...(resolved === undefined ? {} : { cwd: resolved }),
		});
	},
});
