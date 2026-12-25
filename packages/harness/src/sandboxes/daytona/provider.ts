/* oxlint-disable effecttsgo/async-function -- Daytona's SDK boundary is Promise-based. */
import type { ISandboxPty, PtyExit, PtyHandle } from "@codeworksh/plugin/sandbox/pty";
import { type Cause, Context, DateTime, Deferred, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { Buffer } from "node:buffer";
import { uuidv7 } from "uuidv7";
import { posix } from "../../util/posix.ts";
import { sanitizeError } from "../../sandbox/errors.ts";
import { SandboxFileSystem } from "../../sandbox/fs/filesystem.ts";
import { SandboxInstance } from "../../sandbox/instance.ts";
import { SandboxIO } from "../../sandbox/io.ts";
import { SandboxResource } from "../../sandbox/resource.ts";
import { type ISandboxExe, quote, quoteArgv, resolveCwd, Shell, ShellError } from "../../sandbox/shell/shell.ts";
import * as RemoteFileSystem from "./fs.ts";

type CodeLanguage = import("@daytona/sdk").CodeLanguage;
type Daytona = import("@daytona/sdk").Daytona;
type FileInfo = import("@daytona/sdk").FileInfo;
type Image = import("@daytona/sdk").Image;
type RemoteSandbox = import("@daytona/sdk").Sandbox;
type Resources = import("@daytona/sdk").Resources;

/** Fallback when Daytona cannot report a snapshot/image-specific work directory. */
export const DEFAULT_CWD = "/home/daytona";
/** Where oversized tool output is written inside the sandbox. */
export const SPILL_PATH = "/tmp";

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

export class DaytonaError extends Schema.TaggedError<DaytonaError>()("DaytonaError", {
	sanitized: SandboxInstance.PersistedError,
}) {}

export interface Options {
	/** API key. Falls back to the `DAYTONA_API_KEY` env var when omitted. */
	readonly apiKey?: string | undefined;
	/** API URL. Falls back to `DAYTONA_API_URL` / the SDK default. */
	readonly apiUrl?: string | undefined;
	/** Target region. Falls back to `DAYTONA_TARGET` / the SDK default. */
	readonly target?: string | undefined;
	/** Reuse an existing sandbox by id or name instead of creating one. */
	readonly sandboxId?: string | undefined;
	/** Durable instance identity for this namespace. Supplied by the Controller. */
	readonly instanceId?: SandboxInstance.ID | undefined;
	/** Snapshot to create the sandbox from. */
	readonly snapshot?: string | undefined;
	/** Image (registry reference or declarative `Image`) to create the sandbox from. */
	readonly image?: string | Image | undefined;
	/** Runtime used for code execution. Defaults to `"typescript"`. */
	readonly language?: CodeLanguage | string | undefined;
	/** Environment variables baked into the sandbox. */
	readonly envVars?: Record<string, string> | undefined;
	/** Resource allocation (cpu / memory / disk). */
	readonly resources?: Resources | undefined;
	/** OS user to run as inside the sandbox. */
	readonly user?: string | undefined;
	/**
	 * Mount working directory. Relative values resolve against `getWorkDir()`;
	 * omitted values use it, with `/home/daytona` as the provider fallback.
	 */
	readonly cwd?: string | undefined;
	/** Idle minutes before the sandbox auto-stops. */
	readonly autoStopInterval?: number | undefined;
	/** Per-command timeout in seconds. 0 means no timeout. */
	readonly execTimeout?: number | undefined;
}

interface RemoteState {
	readonly sandbox: RemoteSandbox;
	readonly cwd: string;
}

class Remote extends Context.Service<Remote, RemoteState>()("@codeworksh/harness/sandboxes/daytona/provider/Remote") {}

const assertCommandSucceeded = (command: string, result: { exitCode: number; result?: string }) => {
	if (result.exitCode !== 0) throw new Error(result.result || `command failed (${result.exitCode}): ${command}`);
};

const dateFrom = (value: string | undefined) => {
	if (value === undefined) return undefined;
	return Option.getOrUndefined(DateTime.make(value).pipe(Option.map(DateTime.toDateUtc)));
};

const createSandbox = (daytona: Daytona, options: Options) => {
	const base = {
		language: options.language ?? "typescript",
		...(options.envVars === undefined ? {} : { envVars: options.envVars }),
		...(options.user === undefined ? {} : { user: options.user }),
		...(options.autoStopInterval === undefined ? {} : { autoStopInterval: options.autoStopInterval }),
		autoDeleteInterval: -1,
	};
	return options.image !== undefined
		? daytona.create({
				...base,
				image: options.image,
				...(options.resources === undefined ? {} : { resources: options.resources }),
			})
		: daytona.create({ ...base, ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }) });
};

const remote = (options: Options) =>
	Layer.effect(
		Remote,
		Effect.tryPromise({
			try: async (): Promise<RemoteState> => {
				const { Daytona } = await import("@daytona/sdk");
				const daytona = new Daytona({
					...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
					...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
					...(options.target === undefined ? {} : { target: options.target }),
				});
				const sandbox = options.sandboxId
					? await daytona.get(options.sandboxId)
					: await createSandbox(daytona, options);
				return {
					sandbox,
					cwd: await mountCwd(options.cwd, () => sandbox.getWorkDir()),
				};
			},
			catch: (cause) => new DaytonaError({ sanitized: sanitizeError(cause) }),
		}),
	);

const isSymlinkMode = (mode: string | undefined): boolean =>
	mode !== undefined && (mode.startsWith("l") || mode.startsWith("L"));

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
		isFile: !info.isDir && symlink !== true,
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

/** The toolbox rejects a missing path with its own 404; the filesystem contract expects `ENOENT`. */
const missing =
	(operation: string, path: string) =>
	async (cause: unknown): Promise<never> => {
		const { DaytonaFileNotFoundError } = await import("@daytona/sdk");
		throw cause instanceof DaytonaFileNotFoundError ? Object.assign(enoent(operation, path), { cause }) : cause;
	};

const providerFrom = (sandbox: RemoteSandbox, options: Options) => {
	const run = async (argv: ReadonlyArray<string>) => {
		const result = await sandbox.process.executeCommand(quoteArgv(argv), options.cwd, undefined, options.execTimeout);
		return { exitCode: result.exitCode, stdout: result.result ?? "" };
	};
	const filesystem: RemoteFilesystemProvider = {
		readFile: async (path: string) =>
			(await sandbox.fs.downloadFile(path).catch(missing("open", path))).toString("utf8"),
		readFileBuffer: async (path: string) =>
			new Uint8Array(await sandbox.fs.downloadFile(path).catch(missing("open", path))),
		writeFile: (path: string, content: string | Uint8Array) =>
			sandbox.fs.uploadFile(typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content), path),
		stat: async (path: string) => statsFrom(await sandbox.fs.getFileDetails(path).catch(missing("stat", path))),
		// The toolbox file-details endpoint follows symlinks. Detect the entry
		// with the sandbox shell first so lstat never reports target metadata as
		// if it described the link itself.
		lstat: async (path: string) => {
			const command = `test -L ${quote(path)}`;
			const result = await sandbox.process.executeCommand(command, options.cwd, undefined, options.execTimeout);
			if (result.exitCode === 0) {
				return { isFile: false, isDirectory: false, isSymbolicLink: true };
			}
			if (result.exitCode === 1)
				return statsFrom(await sandbox.fs.getFileDetails(path).catch(missing("lstat", path)));
			assertCommandSucceeded(command, result);
			throw new Error(`unreachable lstat result for ${path}`);
		},
		readdir: async (path: string) =>
			(await sandbox.fs.listFiles(path).catch(missing("scandir", path))).map((entry) => entry.name),
		// Daytona's toolbox `listFiles` follows symlinks and omits symlink mode flags;
		// GNU `find -printf "%y\t%f\0"` reports each entry's own type in one round trip.
		readdirWithFileTypes: async (path: string) => {
			const result = await run(["sh", "-c", readdirWithFileTypesScript, "_", path]);
			if (result.exitCode === 2) throw enoent("scandir", path);
			if (result.exitCode === 3) {
				throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${path}'`), { code: "ENOTDIR" });
			}
			if (result.exitCode !== 0) {
				throw new Error(`readdirWithFileTypes failed (${result.exitCode}): ${result.stdout.trim()}`);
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
		exists: async (path: string) => {
			try {
				await sandbox.fs.getFileDetails(path);
				return true;
			} catch (cause) {
				const { DaytonaNotFoundError } = await import("@daytona/sdk");
				if (cause instanceof DaytonaNotFoundError) return false;
				throw cause;
			}
		},
		// `createFolder` is `mkdir -p`; plain `mkdir` fails on a missing parent.
		mkdir: async (path: string, mkdirOptions?: { recursive?: boolean }) => {
			const command = mkdirOptions?.recursive ? `mkdir -p ${quote(path)}` : `mkdir ${quote(path)}`;
			const result = await sandbox.process.executeCommand(command, options.cwd, undefined, options.execTimeout);
			assertCommandSucceeded(command, result);
		},
		rm: async (path: string, rmOptions?: { recursive?: boolean; force?: boolean }) => {
			if (rmOptions?.force && !(await filesystem.exists(path))) return;
			try {
				await sandbox.fs.deleteFile(path, rmOptions?.recursive);
			} catch (cause) {
				if (await filesystem.exists(path)) throw cause;
				if (rmOptions?.force) return;
				throw Object.assign(enoent("rm", path), { cause });
			}
		},
		realpath: async (path: string) => {
			for (const script of SandboxFileSystem.realpathScripts) {
				const command = quoteArgv(["sh", "-c", script, "_", path]);
				const result = await sandbox.process.executeCommand(command, options.cwd, undefined, options.execTimeout);
				if (result.exitCode === 0) return (result.result ?? "").trimEnd();
			}
			throw enoent("realpath", path);
		},
		scanLines: SandboxFileSystem.Scan.viaShell(run),
		readBytes: SandboxFileSystem.readBytesViaShell(run),
	};

	return filesystem;
};

// Daytona's execute API folds stderr into `result` and reports a single exit
// code, so the shell surfaces the combined output as stdout and leaves stderr
// empty rather than inventing a split.
const runCommand = (
	sandbox: RemoteSandbox,
	options: Options,
	command: string,
	opts?: { env?: Record<string, string>; cwd?: string },
) =>
	Effect.tryPromise({
		try: () =>
			sandbox.process.executeCommand(command, resolveCwd(options.cwd, opts?.cwd), opts?.env, options.execTimeout),
		catch: (cause) => new ShellError({ command, cause }),
	}).pipe(Effect.map((response) => ({ stdout: response.result ?? "", stderr: "", exitCode: response.exitCode })));

const exec =
	(sandbox: RemoteSandbox, options: Options): ISandboxExe["exec"] =>
	(command, opts) =>
		runCommand(sandbox, options, command, opts);

// `executeCommand` takes a single string, so the vector is quoted here rather
// than spawned; the per-call cwd rides the toolbox's own cwd argument instead
// of a `cd` prefix.
const execArgv =
	(sandbox: RemoteSandbox, options: Options): ISandboxExe["execArgv"] =>
	(argv, opts) =>
		runCommand(sandbox, options, quoteArgv(argv), opts);

const ptyOf = (sandbox: RemoteSandbox, options: Options): ISandboxPty => ({
	open: Effect.fn("DaytonaPty.open")(function* (opts) {
		const queue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
		const exited = yield* Deferred.make<PtyExit>();
		const id = `cw_pty_${uuidv7()}`;
		const cwd = resolveCwd(options.cwd, opts.cwd);
		const cols = Math.max(2, Math.floor(opts.cols));
		const rows = Math.max(1, Math.floor(opts.rows));
		const handle = yield* Effect.acquireRelease(
			Effect.tryPromise({
				try: async () => {
					const h = await sandbox.process.createPty({
						id,
						cols,
						rows,
						...(cwd === undefined ? {} : { cwd }),
						envs: {
							TERM: "xterm-256color",
							COLORTERM: "truecolor",
							TERM_PROGRAM: "CodeWork",
							...opts.env,
						},
						onData: (bytes) => {
							if (bytes.byteLength === 0) return;
							Queue.offerUnsafe(queue, bytes.slice());
						},
					});
					await h.waitForConnection();
					return h;
				},
				catch: (cause) => new ShellError({ command: "daytona.pty.open", cause }),
			}),
			(h) =>
				Effect.promise(async () => {
					await h.kill().catch(() => {});
					await h.disconnect().catch(() => {});
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							Deferred.doneUnsafe(exited, Effect.succeed({ exitCode: h.exitCode ?? 137 }));
						}),
					),
					Effect.ensuring(Queue.end(queue)),
				),
		);

		yield* Effect.promise(async () => {
			try {
				const res = await handle.wait();
				Deferred.doneUnsafe(exited, Effect.succeed({ exitCode: res.exitCode ?? 0 }));
			} catch {
				Deferred.doneUnsafe(exited, Effect.succeed({ exitCode: handle.exitCode ?? 1 }));
			}
		}).pipe(Effect.ensuring(Queue.end(queue)), Effect.forkScoped);

		const ptyHandle: PtyHandle = {
			output: Stream.fromQueue(queue),
			exit: Deferred.await(exited),
			write: (data) =>
				Effect.tryPromise({
					try: () => handle.sendInput(data),
					catch: (cause) => new ShellError({ command: "daytona.pty.write", cause }),
				}),
			resize: (nextCols, nextRows) =>
				Effect.tryPromise({
					try: async () => {
						await handle.resize(Math.max(2, Math.floor(nextCols)), Math.max(1, Math.floor(nextRows)));
					},
					catch: (cause) => new ShellError({ command: "daytona.pty.resize", cause }),
				}),
			kill: () => Effect.promise(() => handle.kill().catch(() => {})),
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
