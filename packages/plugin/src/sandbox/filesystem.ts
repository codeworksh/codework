import { Context, Effect, Schema } from "effect";
import { posix } from "../posix.ts";
import { type LineScan, type LineScanOptions, type ShellRun, validate as validateScan } from "./scan.ts";

export type { LineScan, LineScanOptions } from "./scan.ts";
/** The shared line-scan rules: `LineScanner` for byte streams, `script` for shell-only backends. */
export * as Scan from "./scan.ts";

/**
 * The runtime filesystem contract, independent of any backend.
 *
 * Two surfaces, deliberately:
 * - {@link Provider} is what a backend implements — plain promises that reject,
 *   matching every SDK we wrap.
 * - {@link Interface} is what the harness consumes — Effect with a typed error
 *   channel and tracing spans. {@link fromProvider} bridges the two exactly
 *   once, so no consumer ever writes `Effect.tryPromise` against a filesystem.
 *
 * Implementations:
 * - Local:
 * implement it over a VFS (`./local`);
 * local filesystem use OS primitives; hence have broader filesytem capabilities.
 *
 * - Remote:
 * implement it over a provider (`./remote`).
 * remote filesytems depends on the interface provided by the remote provider; hence can have limited filesytem capabilities.
 *
 * `isFile`/`isDirectory` are required booleans; size, mtime, and isSymbolicLink are omitted when the
 * backend cannot report them — never fabricated.
 *
 * **Paths are POSIX, and the harness is Unix-only (for now!).** Every path uses `/`
 * separators on both the host and inside a sandbox — Windows is not supported,
 * so no translation layer exists. Consumers must use the shared Effect POSIX
 * path implementation, never the platform default, or a host running the harness would
 * impose its own flavour on a remote sandbox's paths. Relative paths resolve
 * against the backend's configured `cwd`.
 */

export class OperationUnsupportedError extends Schema.TaggedError<OperationUnsupportedError>()(
	"OperationUnsupportedError",
	{
		operation: Schema.String,
		message: Schema.String,
	},
) {}

/** A backend operation failed. `cause` carries the provider's own rejection. */
export class FileSystemError extends Schema.TaggedError<FileSystemError>()("SandboxFileSystemError", {
	method: Schema.String,
	path: Schema.String,
	cause: Schema.optional(Schema.Defect()),
}) {}

export type DirEntryKind = "file" | "directory" | "symlink" | "other";

export interface DirEntry {
	readonly name: string;
	readonly kind: DirEntryKind;
}

export interface FileStat {
	readonly isFile: boolean;
	readonly isDirectory: boolean;
	readonly isSymbolicLink?: boolean;
	readonly size?: number;
	readonly mtime?: Date;
}

export interface RmOptions {
	readonly recursive?: boolean;
	readonly force?: boolean;
}

/** Whether a provider failure means the path itself is definitively absent. */
export const isNotFoundError = (cause: unknown) => {
	const code = (cause as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Shell forms of `realpath` for backends that only expose a process API. Run as
 * `sh -c <script> _ <path>`, trying each in turn. `realpath -e` (coreutils)
 * resolves every component, a symlinked file included, and fails on a missing
 * path. Where it is absent, `pwd -P` is the portable primitive: directories
 * resolve directly, anything else resolves its parent and keeps the final name
 * as given — so a symlinked *file* stays unresolved there.
 */
export const realpathScripts = [
	'realpath -e -- "$1"',
	'cd -- "$1" && pwd -P',
	'cd -- "$(dirname -- "$1")" && printf \'%s/%s\' "$(pwd -P)" "$(basename -- "$1")"',
] as const;

/**
 * Shell form of `readBytes` for backends that only expose a process API. Run as
 * `sh -c <script> _ <path> <offset + 1> <length>`; prints the bytes as base64,
 * so binary content survives a transport that decodes stdout as text. Exits 2
 * when the path does not exist, 3 when it cannot be opened.
 */
export const readBytesScript = [
	'[ -e "$1" ] || exit 2',
	// A pipeline exits with its last command's status, and `head` closing early is
	// normal, so `tail` cannot report a file it cannot open; opening it first does.
	'{ : < "$1"; } 2>/dev/null || exit 3',
	'tail -c +"$2" -- "$1" | head -c "$3" | base64',
].join("\n");

/**
 * `Provider.readBytes` for a backend that runs an argument vector and collects
 * its output. A missing path rejects with `ENOENT`, the shape `isNotFoundError` recognises.
 */
export const readBytesViaShell =
	(run: (argv: ReadonlyArray<string>) => Promise<ShellRun>) =>
	// oxlint-disable-next-line effecttsgo/async-function -- the Provider contract is Promise-based
	async (path: string, offset: number, length: number): Promise<Uint8Array> => {
		const result = await run(["sh", "-c", readBytesScript, "_", path, String(offset + 1), String(length)]);
		if (result.exitCode === 2)
			throw Object.assign(new Error(`ENOENT: no such file or directory, readBytes '${path}'`), { code: "ENOENT" });
		if (result.exitCode === 3) throw new Error(`readBytes: cannot open '${path}'`);
		if (result.exitCode !== 0)
			throw new Error(`readBytes failed (exit ${result.exitCode}): ${(result.stderr ?? result.stdout).trim()}`);
		return new Uint8Array(Buffer.from(result.stdout.replace(/\s/g, ""), "base64"));
	};

const randomToken = (): string => {
	const bytes = new Uint8Array(12);
	crypto.getRandomValues(bytes);
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
};

/** Unique sibling path in `targetPath`'s parent directory for staged atomic writes. */
export const stagingPath = (targetPath: string): string =>
	posix.join(posix.dirname(targetPath), `.codework.${randomToken()}.tmp`);

/**
 * Shell script that atomically commits a staged sibling temp file onto its target.
 * Run as `sh -c <script> _ <tmpPath> <targetPath>`. Follows an existing symlink so
 * the link itself is preserved, preserves an existing regular file's mode, refuses
 * directories (`21`) and unwritable targets (`13`), and removes `tmpPath` on error.
 */
export const commitStagedFileScript = [
	'tmp="$1"',
	'dst="$2"',
	'if [ -L "$dst" ]; then',
	'  resolved=$(readlink -f -- "$dst") || { status=$?; rm -f -- "$tmp" 2>/dev/null || true; exit "$status"; }',
	'  [ -n "$resolved" ] || { rm -f -- "$tmp" 2>/dev/null || true; exit 1; }',
	'  dst="$resolved"',
	"fi",
	'if [ -d "$dst" ]; then',
	'  rm -f -- "$tmp" 2>/dev/null || true',
	"  exit 21",
	"fi",
	'if [ -e "$dst" ] && [ ! -w "$dst" ]; then',
	'  rm -f -- "$tmp" 2>/dev/null || true',
	"  exit 13",
	"fi",
	'if [ -e "$dst" ] && [ ! -f "$dst" ]; then',
	'  cat -- "$tmp" > "$dst" || { status=$?; rm -f -- "$tmp" 2>/dev/null || true; exit "$status"; }',
	'  rm -f -- "$tmp" 2>/dev/null || true',
	"  exit 0",
	"fi",
	'if [ -e "$dst" ]; then',
	'  chmod --reference="$dst" -- "$tmp" 2>/dev/null || { mode=$(stat -c %a -- "$dst" 2>/dev/null || stat -f %Lp -- "$dst" 2>/dev/null) && [ -n "$mode" ] && chmod "$mode" -- "$tmp" 2>/dev/null; } || true',
	"fi",
	'mv -f -- "$tmp" "$dst" || { status=$?; rm -f -- "$tmp" 2>/dev/null || true; exit "$status"; }',
].join("\n");

/**
 * `Provider.writeFile` for remote backends: stages the full payload to a unique
 * sibling file, then atomically renames it into place through the sandbox shell
 * so aborts or mid-flight disconnects never truncate an existing target file.
 */
export const writeFileStagedViaShell =
	(ops: {
		readonly stage: (path: string, content: Buffer) => Promise<void>;
		readonly run: (argv: ReadonlyArray<string>) => Promise<ShellRun>;
		readonly cleanup: (path: string) => Promise<void>;
	}) =>
	// oxlint-disable-next-line effecttsgo/async-function -- the Provider contract is Promise-based
	async (path: string, content: string | Uint8Array): Promise<void> => {
		const data =
			typeof content === "string"
				? Buffer.from(content, "utf8")
				: Buffer.isBuffer(content)
					? content
					: Buffer.from(content.buffer, content.byteOffset, content.byteLength);
		const tmp = stagingPath(path);
		let needsCleanup = true;
		try {
			await ops.stage(tmp, data);
			const result = await ops.run(["sh", "-c", commitStagedFileScript, "_", tmp, path]);
			if (result.exitCode === 0) {
				needsCleanup = false;
				return;
			}
			if (result.exitCode === 13) {
				needsCleanup = false;
				throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
			}
			if (result.exitCode === 21) {
				needsCleanup = false;
				throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${path}'`), {
					code: "EISDIR",
				});
			}
			throw new Error(
				`writeFile commit failed (exit ${result.exitCode}): ${(result.stderr ?? result.stdout).trim()}`,
			);
		} catch (cause) {
			if (needsCleanup) await ops.cleanup(tmp).catch(() => {});
			throw cause;
		}
	};

/**
 * The backend-facing contract. Backends author plain promises and let them
 * reject; {@link fromProvider} turns rejections into typed failures.
 */
export interface Provider {
	readonly readFile: (path: string) => Promise<string>;
	readonly readFileBuffer: (path: string) => Promise<Uint8Array>;
	/** Up to `length` bytes from `offset`; fewer at the end of the file. */
	readonly readBytes: (path: string, offset: number, length: number) => Promise<Uint8Array>;
	/**
	 * Write the file. Parents may be missing — do not create them here;
	 * {@link fromProvider} owns that guarantee for every backend.
	 */
	readonly writeFile: (path: string, content: string | Uint8Array) => Promise<void>;
	readonly stat: (path: string) => Promise<FileStat>;
	readonly readdir: (path: string) => Promise<string[]>;
	/** Optional: list entries with their own type (never follows symlinks). */
	readonly readdirWithFileTypes?: (path: string) => Promise<ReadonlyArray<DirEntry>>;
	readonly exists: (path: string) => Promise<boolean>;
	readonly mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
	readonly rm: (path: string, options?: RmOptions) => Promise<void>;
	/** Canonical absolute path with symlinks resolved; rejects when the path does not exist. */
	readonly realpath: (path: string) => Promise<string>;
	/**
	 * A window of the file's lines, by the rules in `Scan`. Bounded: never
	 * returns, or holds, more than the window. A remote backend runs the scan
	 * inside the sandbox (`Scan.script`) so only the window crosses the network.
	 */
	readonly scanLines: (path: string, options: LineScanOptions) => Promise<LineScan>;
	/**
	 * Metadata for the directory entry itself rather than a symlink's target.
	 * Optional: a backend whose `stat` has mixed symlink semantics implements it
	 * so symlink identity is asked for explicitly, never inferred.
	 */
	readonly lstat?: (path: string) => Promise<FileStat>;
}

/**
 * The consumer-facing contract. `exists` distinguishes "absent" from "could not
 * tell": a backend failure is a typed failure, not `false`, so a caller acting
 * on absence never acts on a network blip. Use `SandboxFs.existsOrFalse` where
 * a best-effort answer really is wanted.
 */
export interface Interface {
	readonly readFile: (path: string) => Effect.Effect<string, FileSystemError>;
	readonly readFileBuffer: (path: string) => Effect.Effect<Uint8Array, FileSystemError>;
	/** Up to `length` bytes from `offset`; fewer at the end of the file. */
	readonly readBytes: (path: string, offset: number, length: number) => Effect.Effect<Uint8Array, FileSystemError>;
	/** Creates missing parent directories, on every backend. */
	readonly writeFile: (path: string, content: string | Uint8Array) => Effect.Effect<void, FileSystemError>;
	readonly stat: (path: string) => Effect.Effect<FileStat, FileSystemError>;
	readonly readdir: (path: string) => Effect.Effect<string[], FileSystemError>;
	/** List directory entries with their own type (never follows symlinks). */
	readonly readdirWithFileTypes: (path: string) => Effect.Effect<ReadonlyArray<DirEntry>, FileSystemError>;
	readonly exists: (path: string) => Effect.Effect<boolean, FileSystemError>;
	readonly mkdir: (path: string, options?: { recursive?: boolean }) => Effect.Effect<void, FileSystemError>;
	readonly rm: (path: string, options?: RmOptions) => Effect.Effect<void, FileSystemError | OperationUnsupportedError>;
	/** Canonical absolute path with symlinks resolved; fails when the path does not exist. */
	readonly realpath: (path: string) => Effect.Effect<string, FileSystemError>;
	/** A bounded window of the file's lines; see `Scan`. Invalid options are a defect. */
	readonly scanLines: (path: string, options: LineScanOptions) => Effect.Effect<LineScan, FileSystemError>;
	// `lstat` is present only when the backend supports it; check before calling.
	readonly lstat?: (path: string) => Effect.Effect<FileStat, FileSystemError>;
}

/** The runtime filesystem service — the live {@link Interface} for the active sandbox. */
export class Service extends Context.Service<Service, Interface>()("@codeworksh/plugin/sandbox/filesystem/Service") {}

/**
 * Reject `rm` options a provider does not implement, before any mutation. Only
 * `recursive` and `force` are part of the contract; anything else is refused
 * loudly rather than silently ignored.
 */
export const validateRmOptions = (
	options: RmOptions | undefined,
	operation = "rm",
): Effect.Effect<void, OperationUnsupportedError> =>
	Effect.suspend(() => {
		for (const option of Object.keys((options ?? {}) as Record<string, unknown>)) {
			if (option === "recursive" || option === "force") continue;
			return Effect.fail(new OperationUnsupportedError({ operation, message: `Unsupported rm option: ${option}` }));
		}
		return Effect.void;
	});

/**
 * Lift a {@link Provider} into the runtime {@link Interface}: one place that
 * converts rejections into {@link FileSystemError}, validates `rm` options,
 * creates missing parents on write, and names a tracing span per operation.
 */
export const fromProvider = (provider: Provider): Interface => {
	const attempt = <A>(method: string, path: string, run: () => Promise<A>) =>
		Effect.tryPromise({ try: run, catch: (cause) => new FileSystemError({ method, path, cause }) });

	// The parent-creation guarantee, installed once for every backend instead of
	// re-implemented per provider: anything that reaches `Interface` reaches it
	// through here, so a backend cannot forget it.
	//
	// Lazy by design — try the write first, so the happy path stays a single call
	// and no remote backend pays a round-trip per write. A failure is usually a
	// missing parent, so create it and retry once. The mkdir's own error is
	// dropped on purpose: when the write failed for some other reason (EACCES,
	// EROFS, a dropped connection), the retry reproduces it, and *that* is the
	// failure the caller must see rather than a misleading mkdir error standing
	// in for it.
	const writeCreatingParents = (path: string, content: string | Uint8Array) => {
		const write = attempt("writeFile", path, () => provider.writeFile(path, content));
		const parent = posix.dirname(path);
		return write.pipe(
			Effect.catch(() =>
				attempt("mkdir", parent, () => provider.mkdir(parent, { recursive: true })).pipe(
					Effect.ignore,
					Effect.andThen(write),
				),
			),
		);
	};

	return {
		readFile: Effect.fn("SandboxFileSystem.readFile")((path: string) =>
			attempt("readFile", path, () => provider.readFile(path)),
		),
		readFileBuffer: Effect.fn("SandboxFileSystem.readFileBuffer")((path: string) =>
			attempt("readFileBuffer", path, () => provider.readFileBuffer(path)),
		),
		readBytes: Effect.fn("SandboxFileSystem.readBytes")((path: string, offset: number, length: number) =>
			attempt("readBytes", path, () => provider.readBytes(path, offset, length)),
		),
		// A started write cannot be called back; interrupting would only abandon it while
		// its bytes still land, after a file's mutation lock has passed to the next writer.
		writeFile: Effect.fn("SandboxFileSystem.writeFile")((path: string, content: string | Uint8Array) =>
			Effect.uninterruptible(writeCreatingParents(path, content)),
		),
		stat: Effect.fn("SandboxFileSystem.stat")((path: string) => attempt("stat", path, () => provider.stat(path))),
		// carried through only when the backend actually implements it
		...(provider.lstat === undefined
			? {}
			: {
					lstat: Effect.fn("SandboxFileSystem.lstat")((path: string) =>
						attempt("lstat", path, () => provider.lstat!(path)),
					),
				}),
		readdir: Effect.fn("SandboxFileSystem.readdir")((path: string) =>
			attempt("readdir", path, () => provider.readdir(path)),
		),
		readdirWithFileTypes: Effect.fn("SandboxFileSystem.readdirWithFileTypes")(function* (path: string) {
			if (provider.readdirWithFileTypes !== undefined) {
				return yield* attempt("readdirWithFileTypes", path, () => provider.readdirWithFileTypes!(path));
			}
			const names = yield* attempt("readdirWithFileTypes", path, () => provider.readdir(path));
			const statEntry = provider.lstat ?? provider.stat;
			const resolved = yield* Effect.forEach(
				names,
				(name) => {
					const entryPath = posix.join(path, name);
					return attempt("readdirWithFileTypes", entryPath, () => statEntry(entryPath)).pipe(
						Effect.map((stats): DirEntry | undefined => ({
							name,
							kind: stats.isSymbolicLink
								? "symlink"
								: stats.isDirectory
									? "directory"
									: stats.isFile
										? "file"
										: "other",
						})),
						Effect.catchIf(
							(error) => isNotFoundError(error.cause),
							() => Effect.void,
						),
					);
				},
				{ concurrency: 16 },
			);
			return resolved.filter((entry): entry is DirEntry => entry !== undefined);
		}),
		// A backend that cannot answer fails; it does not report "absent". A
		// caller acting on absence — deleting a record, say — must not be told
		// the path is gone because a token expired or a request timed out.
		exists: Effect.fn("SandboxFileSystem.exists")((path: string) =>
			attempt("exists", path, () => provider.exists(path)),
		),
		mkdir: Effect.fn("SandboxFileSystem.mkdir")((path: string, options?: { recursive?: boolean }) =>
			attempt("mkdir", path, () => provider.mkdir(path, options)),
		),
		rm: Effect.fn("SandboxFileSystem.rm")((path: string, options?: RmOptions) =>
			validateRmOptions(options).pipe(Effect.andThen(attempt("rm", path, () => provider.rm(path, options)))),
		),
		realpath: Effect.fn("SandboxFileSystem.realpath")((path: string) =>
			attempt("realpath", path, () => provider.realpath(path)),
		),
		scanLines: Effect.fn("SandboxFileSystem.scanLines")((path: string, options: LineScanOptions) =>
			Effect.sync(() => validateScan(options)).pipe(
				Effect.andThen(attempt("scanLines", path, () => provider.scanLines(path, options))),
			),
		),
	};
};

/**
 * Bind a cwd-neutral filesystem to one mount's working directory.
 *
 * The counterpart of `Shell.withCwd`, and the reason relative paths mean the
 * same thing to both: a shared transport stays rooted at the namespace root, so
 * resolution happens here, per mount, rather than inside a VFS whose `chdir` is
 * global state two mounts would fight over.
 */
export const withCwd = (fs: Interface, cwd: string): Interface => {
	const at = (path: string) => posix.resolve(cwd, path);
	return {
		readFile: (path) => fs.readFile(at(path)),
		readFileBuffer: (path) => fs.readFileBuffer(at(path)),
		readBytes: (path, offset, length) => fs.readBytes(at(path), offset, length),
		writeFile: (path, content) => fs.writeFile(at(path), content),
		stat: (path) => fs.stat(at(path)),
		readdir: (path) => fs.readdir(at(path)),
		readdirWithFileTypes: (path) => fs.readdirWithFileTypes(at(path)),
		exists: (path) => fs.exists(at(path)),
		mkdir: (path, options) => fs.mkdir(at(path), options),
		rm: (path, options) => fs.rm(at(path), options),
		realpath: (path) => fs.realpath(at(path)),
		scanLines: (path, options) => fs.scanLines(at(path), options),
		// carried through only when the backend implements it, so a caller can
		// still detect absence by checking the property
		...(fs.lstat === undefined ? {} : { lstat: (path: string) => fs.lstat!(at(path)) }),
	};
};

export * as SandboxFileSystem from "./filesystem.ts";
