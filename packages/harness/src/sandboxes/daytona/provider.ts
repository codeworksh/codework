/* oxlint-disable effecttsgo/async-function -- Daytona's SDK boundary is Promise-based. */
import type { ISandboxPty, PtyExit, PtyHandle } from "@codeworksh/plugin/sandbox/pty";
import { type Cause, Context, DateTime, Deferred, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { Buffer } from "node:buffer";
import { posix } from "../../util/posix.ts";
import { sanitizeError } from "../../sandbox/errors.ts";
import { SandboxFileSystem } from "../../sandbox/fs/filesystem.ts";
import { SandboxInstance } from "../../sandbox/instance.ts";
import { SandboxIO } from "../../sandbox/io.ts";
import { SandboxResource } from "../../sandbox/resource.ts";
import {
	type ExecChunk,
	type ExecResult,
	type ISandboxExe,
	type ShellOptions,
	quoteArgv,
	resolveCwd,
	Shell,
	ShellError,
} from "../../sandbox/shell/shell.ts";
import * as RemoteFileSystem from "./fs.ts";

type Daytona = import("@daytona/sdk").Daytona;
type DaytonaV2Client = import("@daytona/sdk").DaytonaV2Client;
type FileInfo = import("@daytona/sdk/v2").FileInfo;
type ImageBuilder = import("@daytona/sdk/v2").ImageBuilder;
type LifecyclePolicyOptions = import("@daytona/sdk/v2").LifecyclePolicyOptions;
type ProcessCommand = import("@daytona/sdk/v2").ProcessCommand;
type ProcessHandle = import("@daytona/sdk/v2").ProcessHandle;
type ProcessStartOptions = import("@daytona/sdk/v2").ProcessStartOptions;
type RemoteSandbox = import("@daytona/sdk/v2").Sandbox;
type Resources = import("@daytona/sdk/v2").Resources;
type WaitResult = import("@daytona/sdk/v2").WaitResult;

/** Fallback when Daytona cannot report a snapshot/image-specific work directory. */
export const DEFAULT_CWD = "/root";
/** Where oversized tool output is written inside the sandbox. */
export const SPILL_PATH = "/tmp";
/** Default wall-clock lifetime (seconds) for persistent sandboxes; avoids Daytona v2's 300s default pause mid-session. */
const DEFAULT_TIMEOUT_SECONDS = 3600;

/**
 * The mount cwd for a Daytona namespace.
 *
 * An absolute override replaces the namespace default outright, so the
 * `getWorkDir()` round-trip is skipped: it would discover a value we then throw
 * away. Otherwise the sandbox's own work directory is the default, and
 * {@link DEFAULT_CWD} covers a snapshot or image that reports none.
 *
 * Taken as a thunk rather than read off the sandbox so all three branches are
 * testable without provisioning one — this decides where every Daytona mount
 * roots, and §8.1 makes a wrong answer here resolve silently rather than fail.
 */
export const mountCwd = async (
	cwd: string | undefined,
	getWorkDir: () => Promise<string | undefined>,
): Promise<string> => {
	const defaultCwd = posix.isAbsolute(cwd ?? "") ? DEFAULT_CWD : ((await getWorkDir()) ?? DEFAULT_CWD);
	return SandboxIO.resolveMountCwd(defaultCwd, cwd);
};

/** Discover the sandbox's default working directory via `pwd`. */
export const discoverWorkDir = async (sandbox: RemoteSandbox): Promise<string | undefined> => {
	if (sandbox.state !== "started") return undefined;
	const result = await sandbox.process.run({ argv: ["pwd"] });
	if (result.exitCode !== 0) return undefined;
	const dir = result.stdout.trim();
	return dir.length > 0 ? dir : undefined;
};

export class DaytonaError extends Schema.TaggedError<DaytonaError>()("DaytonaError", {
	sanitized: SandboxInstance.PersistedError,
}) {}

export interface Options {
	/** API key. Falls back to the `DAYTONA_API_KEY` env var when omitted. */
	readonly apiKey?: string | undefined;
	/** OIDC JWT exchanged for a project-scoped token. Falls back to `DAYTONA_JWT_TOKEN`. */
	readonly jwtToken?: string | undefined;
	/** Project id required with `jwtToken`. Falls back to `DAYTONA_PROJECT_ID`. */
	readonly projectId?: string | undefined;
	/** Region selector for newly created sandboxes. */
	readonly region?: string | undefined;
	/** Reuse an existing sandbox by id instead of creating one. */
	readonly sandboxId?: string | undefined;
	/** Durable instance identity for this namespace. Supplied by the Controller. */
	readonly instanceId?: SandboxInstance.ID | undefined;
	/** Snapshot name or `snap_…` id to create the sandbox from. */
	readonly snapshot?: string | undefined;
	/** Registered image name / `img_…` id, or declarative `ImageBuilder`. */
	readonly image?: string | ImageBuilder | undefined;
	/** Environment variables baked into the sandbox. */
	readonly envVars?: Record<string, string> | undefined;
	/** Resource allocation (cpu / memoryMib / diskMib). */
	readonly resources?: Resources | undefined;
	/** OS user to run as inside the sandbox. */
	readonly user?: string | undefined;
	/**
	 * Mount working directory. Relative values resolve against the sandbox's
	 * default working directory, with `/root` as the provider fallback.
	 */
	readonly cwd?: string | undefined;
	/** Preserve disk across stop/start and memory across pause/resume. Defaults to `true`. */
	readonly persistent?: boolean | undefined;
	/** Idle minutes before the sandbox auto-stops. 0 disables idle auto-stop. */
	readonly autoStopInterval?: number | undefined;
	/** Explicit v2 lifecycle policy; overrides `autoStopInterval` when both set idle expiry. */
	readonly lifecyclePolicy?: LifecyclePolicyOptions | undefined;
	/** Per-command timeout in seconds. 0 or omitted means no timeout. */
	readonly execTimeout?: number | undefined;
}

interface RemoteState {
	readonly client: Daytona;
	readonly sandbox: RemoteSandbox;
	readonly cwd: string;
}

class Remote extends Context.Service<Remote, RemoteState>()("@codeworksh/harness/sandboxes/daytona/provider/Remote") {}

const assertCommandSucceeded = (command: string, result: { exitCode: number; stdout: string; stderr: string }) => {
	if (result.exitCode !== 0) {
		throw new Error(result.stderr || result.stdout || `command failed (${result.exitCode}): ${command}`);
	}
};

const dateFrom = (value: string | undefined) => {
	if (value === undefined) return undefined;
	return Option.getOrUndefined(DateTime.make(value).pipe(Option.map(DateTime.toDateUtc)));
};

const lifecyclePolicyFrom = (
	autoStopInterval: number | undefined,
	explicit: LifecyclePolicyOptions | undefined,
	defaultTimeoutSeconds: number | undefined,
): LifecyclePolicyOptions | undefined => {
	const base: LifecyclePolicyOptions = {
		...(defaultTimeoutSeconds === undefined ? {} : { timeoutSeconds: defaultTimeoutSeconds }),
		...(autoStopInterval === undefined
			? {}
			: autoStopInterval <= 0
				? { idleExpirySeconds: -1 }
				: { idleExpirySeconds: Math.max(60, Math.round(autoStopInterval * 60)), onIdleTimeout: "stop" as const }),
	};
	const merged = explicit === undefined ? base : { ...base, ...explicit };
	return Object.keys(merged).length === 0 ? undefined : merged;
};

export const createSandbox = async (
	daytona: DaytonaV2Client,
	options: Options & { readonly labels?: Record<string, string> | undefined },
): Promise<RemoteSandbox> => {
	const persistent = options.persistent ?? true;
	const lifecyclePolicy = lifecyclePolicyFrom(
		options.autoStopInterval,
		options.lifecyclePolicy,
		persistent ? DEFAULT_TIMEOUT_SECONDS : undefined,
	);
	const base = {
		...(options.region === undefined ? {} : { region: options.region }),
		...(options.labels === undefined ? {} : { labels: options.labels }),
		...(lifecyclePolicy === undefined ? {} : { lifecyclePolicy }),
	};
	let sandbox: RemoteSandbox;
	if (options.snapshot !== undefined) {
		sandbox = await daytona.createFromSnapshot(options.snapshot, base);
	} else {
		const createOptions = {
			...base,
			persistent,
			...(options.envVars === undefined ? {} : { env: options.envVars }),
			...(options.resources === undefined ? {} : { resources: options.resources }),
			...(options.user === undefined ? {} : { user: options.user }),
		};
		if (typeof options.image === "string") {
			sandbox = await daytona.create(options.image, createOptions);
		} else if (options.image !== undefined) {
			sandbox = await daytona.createFromBuild(options.image, createOptions);
		} else {
			sandbox = await daytona.create(createOptions);
		}
	}
	if (sandbox.state !== "started") {
		await sandbox.wait();
	}
	return sandbox;
};

const remote = (options: Options) =>
	Layer.effect(
		Remote,
		Effect.acquireRelease(
			Effect.tryPromise({
				try: async (): Promise<RemoteState> => {
					const { Daytona } = await import("@daytona/sdk");
					const client = new Daytona({
						...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
						...(options.jwtToken === undefined ? {} : { jwtToken: options.jwtToken }),
						...(options.projectId === undefined ? {} : { projectId: options.projectId }),
					});
					try {
						const sandbox = options.sandboxId
							? await client.v2.get(options.sandboxId)
							: await createSandbox(client.v2, options);
						const cwd = await mountCwd(options.cwd, () => discoverWorkDir(sandbox));
						return { client, sandbox, cwd };
					} catch (cause) {
						await client.close().catch(() => {});
						throw cause;
					}
				},
				catch: (cause) => new DaytonaError({ sanitized: sanitizeError(cause) }),
			}),
			({ client }) => Effect.promise(() => client.close().catch(() => {})),
		),
	);

const isSymlinkMode = (mode: string | undefined): boolean =>
	mode !== undefined && (mode.startsWith("l") || mode.startsWith("L"));

const isSpecialMode = (mode: string | undefined): boolean => mode !== undefined && /^[DpSscb?]/.test(mode);

const readdirWithFileTypesScript = [
	'[ -e "$1" ] || exit 2',
	'[ -d "$1" ] || exit 3',
	'root="$1"; [ "$root" = "/" ] || root="$root/"',
	'find "$root" -mindepth 1 -maxdepth 1 -printf "%y\\t%f\\0"',
].join("\n");

const findTypeToKind = (flag: string): SandboxFileSystem.DirEntryKind =>
	flag === "d" ? "directory" : flag === "l" ? "symlink" : flag === "f" ? "file" : "other";

const statsFrom = (info: FileInfo): RemoteFileSystem.FileStat => {
	const symlink = info.mode === undefined ? undefined : isSymlinkMode(info.mode);
	const mtime = dateFrom(info.modifiedAt ?? info.modTime);

	// omit size/mtime/isSymbolicLink the toolbox did not report — never fabricate
	return {
		isFile: !info.isDir && symlink !== true && !isSpecialMode(info.mode),
		isDirectory: info.isDir,
		...(symlink === undefined ? {} : { isSymbolicLink: symlink }),
		...(info.size === undefined ? {} : { size: info.size }),
		...(mtime === undefined ? {} : { mtime }),
	};
};

type RemoteFilesystemProvider = Pick<
	RemoteFileSystem.Interface,
	| "readFile"
	| "readFileBuffer"
	| "readBytes"
	| "writeFile"
	| "stat"
	| "lstat"
	| "readdir"
	| "readdirWithFileTypes"
	| "exists"
	| "mkdir"
	| "rm"
	| "realpath"
	| "scanLines"
>;

const enoent = (operation: string, path: string) =>
	Object.assign(new Error(`ENOENT: no such file or directory, ${operation} '${path}'`), { code: "ENOENT" });

/** The toolbox rejects a missing path with `FileNotFoundError`; the filesystem contract expects `ENOENT`. */
const missing =
	(operation: string, path: string) =>
	async (cause: unknown): Promise<never> => {
		const { FileNotFoundError } = await import("@daytona/sdk/v2");
		throw cause instanceof FileNotFoundError ? Object.assign(enoent(operation, path), { cause }) : cause;
	};

const exitCodeFrom = (result: WaitResult): number => {
	if (result.exitCode !== undefined) return result.exitCode;
	if (result.reason === "signaled") return 137;
	return result.reason === "exited" ? 0 : 1;
};

const startOptionsFrom = (
	options: Options,
	opts?: ShellOptions,
): Pick<ProcessStartOptions, "cwd" | "env" | "executionTimeoutSeconds"> => {
	const cwd = resolveCwd(options.cwd, opts?.cwd);
	return {
		...(cwd === undefined ? {} : { cwd }),
		...(opts?.env === undefined ? {} : { env: opts.env }),
		...(options.execTimeout === undefined || options.execTimeout <= 0
			? {}
			: { executionTimeoutSeconds: options.execTimeout }),
	};
};

const providerFrom = (sandbox: RemoteSandbox, options: Options) => {
	const run = async (argv: ReadonlyArray<string>) => {
		const result = await sandbox.process.run({ argv }, startOptionsFrom(options));
		return { exitCode: exitCodeFrom(result), stdout: result.stdout, stderr: result.stderr };
	};
	// lstat semantics: true when the directory entry itself exists (including dangling symlinks).
	const entryExists = async (path: string): Promise<boolean> => {
		try {
			await sandbox.fs.stat(path);
			return true;
		} catch (cause) {
			const { FileNotFoundError } = await import("@daytona/sdk/v2");
			if (cause instanceof FileNotFoundError) return false;
			throw cause;
		}
	};
	const filesystem: RemoteFilesystemProvider = {
		// Decode raw bytes rather than `readText` so invalid UTF-8 sequences turn
		// into replacement characters (matching `node:fs`) instead of throwing.
		readFile: async (path: string) =>
			Buffer.from(await sandbox.fs.readBytes(path).catch(missing("open", path))).toString("utf8"),
		readFileBuffer: (path: string) => sandbox.fs.readBytes(path).catch(missing("open", path)),
		writeFile: SandboxFileSystem.writeFileStagedViaShell({
			stage: (path, data) => sandbox.fs.writeBytes(path, data).catch(missing("open", path)),
			run,
			cleanup: (path) => sandbox.fs.remove(path),
		}),
		// Daytona v2's `fs.stat` does not follow symlinks (it behaves like `lstat`).
		// Follow symlinks explicitly via `realpath` so `stat` matches POSIX semantics
		// while keeping non-symlink calls at a single round trip.
		stat: async (path: string) => {
			const info = await sandbox.fs.stat(path).catch(missing("stat", path));
			if (!isSymlinkMode(info.mode)) return statsFrom(info);
			const target = await filesystem.realpath(path);
			return statsFrom(await sandbox.fs.stat(target).catch(missing("stat", path)));
		},
		lstat: async (path: string) => statsFrom(await sandbox.fs.stat(path).catch(missing("lstat", path))),
		readdir: async (path: string) =>
			(await sandbox.fs.list(path).catch(missing("scandir", path))).items.map((entry) => entry.name),
		// GNU `find -printf "%y\t%f\0"` reports each entry's own type (without
		// following symlinks) in one round trip.
		readdirWithFileTypes: async (path: string) => {
			const result = await run(["sh", "-c", readdirWithFileTypesScript, "_", path]);
			if (result.exitCode === 2) throw enoent("scandir", path);
			if (result.exitCode === 3) {
				throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${path}'`), { code: "ENOTDIR" });
			}
			if (result.exitCode !== 0) {
				throw new Error(
					`readdirWithFileTypes failed (${result.exitCode}): ${result.stderr || result.stdout.trim()}`,
				);
			}
			const out: Array<SandboxFileSystem.DirEntry> = [];
			for (const record of result.stdout.split("\0")) {
				if (record === "") continue;
				const tab = record.indexOf("\t");
				if (tab === -1) continue;
				out.push({ name: record.slice(tab + 1), kind: findTypeToKind(record.slice(0, tab)) });
			}
			return out;
		},
		// Only a genuine 404 means "absent". Auth, rate-limit, and transport
		// failures propagate: a caller that deletes records on absence must not
		// be told a path is gone because the API was briefly unreachable.
		// Follow symlinks via `stat` so dangling symlinks report `false` (matching
		// local VFS and Vercel) while non-symlink calls stay a single round trip.
		exists: async (path: string) => {
			try {
				await filesystem.stat(path);
				return true;
			} catch (cause) {
				if (SandboxFileSystem.isNotFoundError(cause)) return false;
				throw cause;
			}
		},
		// `fs.mkdir` creates missing parents; plain `mkdir` fails on a missing parent.
		mkdir: async (path: string, mkdirOptions?: { recursive?: boolean }) => {
			const argv = mkdirOptions?.recursive ? ["mkdir", "-p", path] : ["mkdir", path];
			const result = await run(argv);
			assertCommandSucceeded(quoteArgv(argv), result);
		},
		rm: async (path: string, rmOptions?: { recursive?: boolean; force?: boolean }) => {
			if (rmOptions?.force && !(await entryExists(path))) return;
			try {
				await sandbox.fs.remove(
					path,
					rmOptions?.recursive === undefined ? undefined : { recursive: rmOptions.recursive },
				);
			} catch (cause) {
				if (await entryExists(path)) throw cause;
				if (rmOptions?.force) return;
				throw Object.assign(enoent("rm", path), { cause });
			}
		},
		realpath: async (path: string) => {
			for (const script of SandboxFileSystem.realpathScripts) {
				const result = await run(["sh", "-c", script, "_", path]);
				if (result.exitCode === 0) return result.stdout.trimEnd();
			}
			throw enoent("realpath", path);
		},
		scanLines: SandboxFileSystem.Scan.viaShell(run),
		readBytes: SandboxFileSystem.readBytesViaShell(run),
	};

	return filesystem;
};

interface AcquiredProcess {
	readonly handle: ProcessHandle;
	finished: boolean;
}

// Acquire a detached process and register `kill({ signal: "KILL" })` as a scope
// finalizer, so interrupting or timing out the consuming fiber terminates the
// remote process instead of abandoning it server-side.
const acquireProcess = (
	sandbox: RemoteSandbox,
	commandLabel: string,
	command: ProcessCommand,
	startOpts: ProcessStartOptions,
) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: async (): Promise<AcquiredProcess> => ({
				handle: await sandbox.process.start(command, startOpts),
				finished: false,
			}),
			catch: (cause) => new ShellError({ command: commandLabel, cause }),
		}),
		(state) =>
			state.finished ? Effect.void : Effect.promise(() => state.handle.kill({ signal: "KILL" }).catch(() => {})),
	);

const collectLogs = async (
	handle: ProcessHandle,
	signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> => {
	const stdout: Array<Buffer> = [];
	const stderr: Array<Buffer> = [];
	let cursor: string | undefined;
	while (true) {
		const page = await handle.logs({
			encoding: "base64",
			...(cursor === undefined ? {} : { cursor }),
			...(signal === undefined ? {} : { signal }),
		});
		for (const frame of page.items) {
			const chunk = Buffer.from(frame.data, "base64");
			if (frame.channel === "stderr") stderr.push(chunk);
			else if (frame.channel === "stdout") stdout.push(chunk);
		}
		if (page.eof || page.nextCursor === "" || page.nextCursor === cursor) break;
		cursor = page.nextCursor;
	}
	return {
		stdout: Buffer.concat(stdout).toString("utf8"),
		stderr: Buffer.concat(stderr).toString("utf8"),
	};
};

const runCommand = (
	sandbox: RemoteSandbox,
	options: Options,
	commandLabel: string,
	command: ProcessCommand,
	opts?: ShellOptions,
) =>
	acquireProcess(sandbox, commandLabel, command, startOptionsFrom(options, opts)).pipe(
		Effect.flatMap((state) =>
			Effect.tryPromise({
				try: async (signal): Promise<ExecResult> => {
					const result = await state.handle.wait({ signal });
					state.finished = true;
					const { stdout, stderr } = await collectLogs(state.handle, signal);
					return { stdout, stderr, exitCode: exitCodeFrom(result) };
				},
				catch: (cause) => new ShellError({ command: commandLabel, cause }),
			}),
		),
		Effect.scoped,
	);

const exec =
	(sandbox: RemoteSandbox, options: Options): ISandboxExe["exec"] =>
	(command, opts) =>
		runCommand(sandbox, options, command, command, opts);

// Daytona v2 supports shell-free `{ argv }` execution directly.
const execArgv =
	(sandbox: RemoteSandbox, options: Options): ISandboxExe["execArgv"] =>
	(argv, opts) =>
		runCommand(sandbox, options, quoteArgv(argv), { argv }, opts);

const MAX_STREAM_RESUMES = 3;

const closableStream = (state: AcquiredProcess, abort: AbortController): AsyncIterable<ExecChunk> => {
	const gen = (async function* (): AsyncGenerator<ExecChunk> {
		let cursor: string | undefined;
		let finalResult: WaitResult | undefined;
		let resumes = 0;
		try {
			while (true) {
				try {
					for await (const event of state.handle.streamLogs({
						encoding: "base64",
						signal: abort.signal,
						...(cursor === undefined ? {} : { cursor }),
					})) {
						cursor = event.cursor;
						if (event.type === "log") {
							const bytes = new Uint8Array(Buffer.from(event.frame.data, "base64"));
							if (bytes.byteLength === 0) continue;
							if (event.frame.channel === "stderr") {
								yield { _tag: "stderr", bytes };
							} else if (event.frame.channel === "stdout") {
								yield { _tag: "stdout", bytes };
							}
						} else if (event.type === "state") {
							finalResult = event.result;
						}
					}
					break;
				} catch (cause) {
					if (abort.signal.aborted) throw cause;
					const { ConnectionError } = await import("@daytona/sdk/v2");
					if (cause instanceof ConnectionError && resumes < MAX_STREAM_RESUMES) {
						resumes += 1;
						continue;
					}
					throw cause;
				}
			}
			const result = finalResult ?? (await state.handle.wait({ signal: abort.signal }));
			state.finished = true;
			yield { _tag: "exit", exitCode: exitCodeFrom(result) };
		} finally {
			abort.abort();
		}
	})();

	return {
		[Symbol.asyncIterator]: () => ({
			next: () => gen.next(),
			return: async () => {
				abort.abort();
				await gen.return(undefined).catch(() => {});
				return { done: true, value: undefined };
			},
		}),
	};
};

// Streaming output via `ProcessHandle.streamLogs` (base64 frames preserving raw
// bytes and separate stdout/stderr channels), followed by the exit code. The
// kill finalizer fires when the consuming scope closes (interrupt / timeout).
const stream =
	(sandbox: RemoteSandbox, options: Options): NonNullable<ISandboxExe["stream"]> =>
	(command, opts) =>
		Stream.unwrap(
			acquireProcess(sandbox, command, command, startOptionsFrom(options, opts)).pipe(
				Effect.map((state) => {
					const abort = new AbortController();
					return Stream.fromAsyncIterable(
						closableStream(state, abort),
						(cause) => new ShellError({ command, cause }),
					).pipe(Stream.ensuring(Effect.sync(() => abort.abort())));
				}),
			),
		);

const DAYTONA_PTY_QUEUE_CAPACITY = 64;

const ptyOf = (sandbox: RemoteSandbox, options: Options): ISandboxPty => ({
	open: Effect.fn("DaytonaPty.open")(function* (opts) {
		const queue = yield* Queue.bounded<Uint8Array, Cause.Done>(DAYTONA_PTY_QUEUE_CAPACITY);
		const exited = yield* Deferred.make<PtyExit>();
		const cwd = resolveCwd(options.cwd, opts.cwd);
		const cols = Math.max(2, Math.floor(opts.cols));
		const rows = Math.max(1, Math.floor(opts.rows));

		let hasExited = false;
		let closing: Deferred.Deferred<void> | undefined;
		const closePty = (h: ProcessHandle, conn: { readonly close: () => void }) =>
			Effect.suspend(() => {
				if (closing !== undefined) return Deferred.await(closing);
				const done = Deferred.makeUnsafe<void>();
				closing = done;
				return Effect.gen(function* () {
					// Close the terminal stream before killing so any blocked reader over
					// `connection.readable` unblocks immediately.
					yield* Effect.try(() => {
						conn.close();
					}).pipe(Effect.ignore);
					// Interactive shells ignore SIGTERM; stop with SIGKILL, bounded so dead networks cannot hang teardown.
					if (!hasExited) {
						yield* Effect.tryPromise(() => h.kill({ signal: "KILL" })).pipe(
							Effect.timeoutOption("3 seconds"),
							Effect.ignore,
						);
					}
				}).pipe(Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(done, Effect.void))));
			});

		const { handle, connection } = yield* Effect.acquireRelease(
			Effect.tryPromise({
				try: () =>
					sandbox.pty.attach(undefined, {
						terminal: { cols, rows },
						...(cwd === undefined ? {} : { cwd }),
						env: {
							TERM: "xterm-256color",
							COLORTERM: "truecolor",
							TERM_PROGRAM: "CodeWork",
							...opts.env,
						},
					}),
				catch: (cause) => new ShellError({ command: "daytona.pty.open", cause }),
			}),
			({ handle: h, connection: conn }) =>
				closePty(h, conn).pipe(
					Effect.andThen(
						Effect.tryPromise(() => h.delete()).pipe(Effect.timeoutOption("3 seconds"), Effect.ignore),
					),
					Effect.ensuring(
						Effect.sync(() => {
							Deferred.doneUnsafe(exited, Effect.succeed({ exitCode: 137 }));
						}),
					),
					Effect.ensuring(Queue.end(queue)),
				),
		);

		yield* Stream.fromAsyncIterable(connection.readable, (cause) => cause).pipe(
			Stream.runForEach((bytes) => (bytes.byteLength === 0 ? Effect.void : Queue.offer(queue, bytes.slice()))),
			Effect.catchCause(() => Effect.void),
			Effect.ensuring(Queue.end(queue)),
			Effect.forkScoped,
		);

		// Scopes close LIFO: close the connection and SIGKILL the remote PTY
		// before interrupting the reader fiber above, because `for await` over
		// `connection.readable` cannot finish until the connection closes.
		yield* Effect.addFinalizer(() => closePty(handle, connection));

		yield* Effect.tryPromise({
			try: (signal) => handle.wait({ signal }),
			catch: () => undefined,
		}).pipe(
			Effect.match({
				onFailure: () => ({ exitCode: 1 }),
				onSuccess: (res) => {
					hasExited = true;
					return { exitCode: exitCodeFrom(res) };
				},
			}),
			Effect.flatMap((result) =>
				Effect.sync(() => {
					Deferred.doneUnsafe(exited, Effect.succeed(result));
				}),
			),
			Effect.forkScoped,
		);

		const ptyHandle: PtyHandle = {
			output: Stream.fromQueue(queue),
			exit: Deferred.await(exited),
			write: (data) =>
				Effect.try({
					try: () => {
						connection.write(data);
					},
					catch: (cause) => new ShellError({ command: "daytona.pty.write", cause }),
				}),
			resize: (nextCols, nextRows) =>
				Effect.tryPromise({
					try: () => handle.resize(Math.max(2, Math.floor(nextCols)), Math.max(1, Math.floor(nextRows))),
					catch: (cause) => new ShellError({ command: "daytona.pty.resize", cause }),
				}),
			kill: () => closePty(handle, connection),
		};
		return ptyHandle;
	}),
});

const filesystemLayer = (options: Options) =>
	Layer.effect(
		SandboxFileSystem.Service,
		Effect.map(Remote, ({ sandbox, cwd }) => {
			const mounted = { ...options, cwd };
			return SandboxFileSystem.fromProvider(RemoteFileSystem.make(providerFrom(sandbox, mounted), { cwd }));
		}),
	);

const shellLayer = (options: Options) =>
	Layer.effect(
		Shell,
		Effect.map(Remote, ({ sandbox, cwd }) => {
			const mounted = { ...options, cwd };
			return Shell.of({
				exec: exec(sandbox, mounted),
				execArgv: execArgv(sandbox, mounted),
				stream: stream(sandbox, mounted),
				pty: ptyOf(sandbox, mounted),
			});
		}),
	);

/**
 * Cwd-neutral IO attachment for a lifecycle driver.
 *
 * Mount wrappers supply an absolute cwd to every public operation. Internal
 * filesystem helper commands already receive absolute paths, so the transport
 * itself keeps no mutable working-directory state and owns no resource
 * finalizer.
 */
export const transport = (
	sandbox: RemoteSandbox,
	options: Pick<Options, "execTimeout"> = {},
): Layer.Layer<SandboxFileSystem.Service | Shell> =>
	Layer.merge(
		Layer.succeed(
			SandboxFileSystem.Service,
			SandboxFileSystem.fromProvider(RemoteFileSystem.make(providerFrom(sandbox, options))),
		),
		Layer.succeed(
			Shell,
			Shell.of({
				exec: exec(sandbox, options),
				execArgv: execArgv(sandbox, options),
				stream: stream(sandbox, options),
				pty: ptyOf(sandbox, options),
			}),
		),
	);

// Daytona's locator is the sandbox id. See `SandboxResource` for why this is a
// shared tag rather than a Daytona-specific one.
const resourceLayer = Layer.effect(
	SandboxResource.Service,
	Effect.map(Remote, ({ sandbox }) => ({ providerResourceId: sandbox.id })),
);

// Identity is per remote sandbox, not per provider: two sandboxes both rooted at
// the same directory must not share persisted directory records.
//
// The id is minted here only when the caller names none. A durable id is the
// control plane's to mint and record — deriving one from the provider's own
// locator is what §6.1 forbids — so a caller that needs the namespace to survive
// a restart passes `instanceId` rather than relying on this.
const identityLayer = (options: Options) =>
	Layer.effect(
		SandboxIO.Current,
		Effect.map(Remote, ({ cwd }) =>
			SandboxIO.remote({
				driver: "daytona",
				id: options.instanceId ?? SandboxInstance.ID.create(),
				defaultCwd: cwd,
				spillPath: SPILL_PATH,
			}),
		),
	);

/**
 * A Daytona sandbox provides the runtime filesystem service directly plus
 * the sandbox's native remote shell. It intentionally does not provide VFS:
 * remote filesystems have no synchronous filesystem surface.
 */
export const services = (
	options: Options = {},
): Layer.Layer<SandboxIO.Provides | SandboxResource.Service, DaytonaError> =>
	Layer.mergeAll(
		SandboxIO.withMutation(Layer.mergeAll(filesystemLayer(options), shellLayer(options), identityLayer(options))),
		resourceLayer,
	).pipe(Layer.provide(remote(options)));
