/**
 * The builtin files space daemon: live directory listing (with gitignored annotations),
 * bounded text/base64 file reads, stat, and lazy single-flight fuzzy path search.
 *
 * Publishes no events and persists no state. Path resolution uses one SSH-like rule
 * (defaulting to `space.location`, expanding `~` via cached sandbox `$HOME`, allowing
 * `/` and `..` without per-call `realpath` execs); `find` remains space-scoped.
 */
import { Daemon } from "@codeworksh/plugin/plugin";
import { Detached } from "@codeworksh/plugin/plugin/daemon";
import type { SandboxFileSystem } from "@codeworksh/plugin/sandbox/filesystem";
import { Clock, Deferred, Effect, Exit, Schema, type Scope } from "effect";
import fuzzysort from "fuzzysort";
import { Buffer } from "node:buffer";
import os from "node:os";
import * as EventList from "../event/list.ts";
import { posix } from "../util/posix.ts";

const LIST_CAP = 5_000;
const PROBE_BYTES = 8_192;
const MAX_TEXT_BYTES = 1_048_576;
const MAX_BASE64_BYTES = 4_194_304;
const FIND_DEFAULT_LIMIT = 50;
const FIND_MAX_LIMIT = 200;
const INDEX_CAP = 100_000;
const MAX_GIT_STDOUT_BYTES = 16 * 1024 * 1024;
const SWR_TTL_MS = 10_000;

const EntryKind = Schema.Literals(["file", "directory", "symlink", "other"]);
type EntryKind = typeof EntryKind.Type;

const FilesErrorCode = Schema.Literals([
	"not_found",
	"not_a_directory",
	"is_directory",
	"not_a_file",
	"permission_denied",
	"invalid_path",
]);

class FilesDomainError extends Schema.TaggedError<FilesDomainError>()("FilesDomainError", {
	code: FilesErrorCode,
	path: Schema.String,
	message: Schema.String,
}) {}

const ListInput = Schema.Struct({
	path: Schema.optional(Schema.String),
});
const ListEntry = Schema.Struct({
	name: Schema.String,
	kind: EntryKind,
	ignored: Schema.optional(Schema.Literal(true)),
});
export const ListOutput = Schema.Struct({
	path: Schema.String,
	entries: Schema.Array(ListEntry),
	truncated: Schema.Boolean,
});
export type ListOutput = typeof ListOutput.Type;

const ReadInput = Schema.Struct({
	path: Schema.String,
	offset: Schema.optional(Schema.Int),
	maxBytes: Schema.optional(Schema.Int),
	encoding: Schema.optional(Schema.Literals(["auto", "utf8", "base64"])),
});
export const ReadOutput = Schema.Struct({
	path: Schema.String,
	encoding: Schema.Literals(["utf8", "base64"]),
	content: Schema.String,
	size: Schema.optional(Schema.Int),
	mtime: Schema.optional(Schema.Int),
	mime: Schema.String,
	binary: Schema.Boolean,
	truncated: Schema.Boolean,
});
export type ReadOutput = typeof ReadOutput.Type;

const StatInput = Schema.Struct({
	path: Schema.String,
});
export const StatOutput = Schema.Struct({
	path: Schema.String,
	kind: EntryKind,
	size: Schema.optional(Schema.Int),
	mtime: Schema.optional(Schema.Int),
	mime: Schema.optional(Schema.String),
});
export type StatOutput = typeof StatOutput.Type;

const FindInput = Schema.Struct({
	query: Schema.String,
	under: Schema.optional(Schema.String),
	kind: Schema.optional(Schema.Literals(["file", "directory"])),
	limit: Schema.optional(Schema.Int),
});
const FindMatch = Schema.Struct({
	path: Schema.String,
	kind: Schema.Literals(["file", "directory"]),
});
export const FindOutput = Schema.Struct({
	matches: Schema.Array(FindMatch),
	partial: Schema.Boolean,
});
export type FindOutput = typeof FindOutput.Type;

const SEPARATOR = "\u0001";
const TEXT_DECODER = new TextDecoder("utf-8");

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	".ts": "text/typescript; charset=utf-8",
	".tsx": "text/typescript; charset=utf-8",
	".mts": "text/typescript; charset=utf-8",
	".cts": "text/typescript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".jsx": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".jsonc": "application/json; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".mdx": "text/markdown; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".scss": "text/x-scss; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".yaml": "application/yaml; charset=utf-8",
	".yml": "application/yaml; charset=utf-8",
	".toml": "application/toml; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".avif": "image/avif",
	".pdf": "application/pdf",
	".wasm": "application/wasm",
	".zip": "application/zip",
	".gz": "application/gzip",
	".tar": "application/x-tar",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
};

const mimeFor = (path: string, binary: boolean): string => {
	const ext = posix.extname(path).toLowerCase();
	return MIME_BY_EXT[ext] ?? (binary ? "application/octet-stream" : "text/plain; charset=utf-8");
};

/** Drop a split multi-byte UTF-8 sequence (at most 3 bytes) when truncating a byte buffer. */
const stripIncompleteUtf8 = (bytes: Uint8Array): Uint8Array => {
	const len = bytes.length;
	if (len === 0) return bytes;
	let start = len - 1;
	// Walk back past UTF-8 continuation bytes (10xxxxxx), at most 3 bytes.
	while (start >= 0 && len - 1 - start < 3 && (bytes[start]! & 0xc0) === 0x80) {
		start -= 1;
	}
	if (start < 0) return bytes;
	const lead = bytes[start]!;
	const expected = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
	return len - start < expected ? bytes.subarray(0, start) : bytes;
};

const errnoOf = (cause: unknown): string | undefined => {
	if (typeof cause !== "object" || cause === null) return undefined;
	if ("code" in cause && typeof cause.code === "string") return cause.code;
	if ("cause" in cause) return errnoOf(cause.cause);
	return undefined;
};

const mapFsError = (error: SandboxFileSystem.FileSystemError, path: string) => {
	const code = errnoOf(error.cause);
	const message =
		error.cause instanceof Error
			? error.cause.message
			: typeof error.cause === "string"
				? error.cause
				: error.message;
	if (code === "ENOENT") return new FilesDomainError({ code: "not_found", path, message });
	if (code === "ENOTDIR") return new FilesDomainError({ code: "not_a_directory", path, message });
	if (code === "EISDIR") return new FilesDomainError({ code: "is_directory", path, message });
	if (code === "EACCES" || code === "EPERM") return new FilesDomainError({ code: "permission_denied", path, message });
	// Some remote backends report 404/not-a-directory only in the message.
	if (/no such file or directory|not found/i.test(message))
		return new FilesDomainError({ code: "not_found", path, message });
	if (/not a directory/i.test(message)) return new FilesDomainError({ code: "not_a_directory", path, message });
	if (/is a directory/i.test(message)) return new FilesDomainError({ code: "is_directory", path, message });
	if (/permission denied/i.test(message)) return new FilesDomainError({ code: "permission_denied", path, message });
	return error;
};

const statKind = (stats: SandboxFileSystem.FileStat): EntryKind =>
	stats.isSymbolicLink ? "symlink" : stats.isDirectory ? "directory" : stats.isFile ? "file" : "other";

const GIT_IGNORED_SCRIPT = [
	"export GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 LC_ALL=C",
	"git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 2",
	`git -c core.quotepath=false ls-files -z --others --ignored --exclude-standard --directory 2>/dev/null | head -c ${MAX_GIT_STDOUT_BYTES}`,
].join("\n");

const GIT_INDEX_SCRIPT = [
	"export GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 LC_ALL=C",
	"git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 2",
	`git -c core.quotepath=false ls-files -z --cached --others --exclude-standard | head -c ${MAX_GIT_STDOUT_BYTES}`,
	"printf '\\000\\001\\000'",
	`git -c core.quotepath=false ls-files -z --deleted | head -c ${MAX_GIT_STDOUT_BYTES}`,
].join("\n");

const MACOS_TCC_DIRS = ["Library", "Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music"];

const nonGitFindScript = (pruneMacOsHome: boolean) => {
	const pruned = [".git", "node_modules", ...(pruneMacOsHome ? MACOS_TCC_DIRS : [])]
		.map((name) => `-name '${name}'`)
		.join(" -o ");
	return [
		`find . \\( ${pruned} \\) -prune -o -type f -print 2>/dev/null | head -n ${INDEX_CAP + 1}`,
		"printf '\\001\\n'",
		`find . \\( ${pruned} \\) -prune -o -type d -print 2>/dev/null | head -n ${INDEX_CAP + 1}`,
	].join("\n");
};

interface IgnoredSet {
	readonly files: ReadonlySet<string>;
	readonly dirs: ReadonlySet<string>;
	readonly builtAt: number;
}

const EMPTY_IGNORED = (builtAt: number): IgnoredSet => ({ files: new Set(), dirs: new Set(), builtAt });

const parseIgnored = (stdout: string, builtAt: number): IgnoredSet => {
	const files = new Set<string>();
	const dirs = new Set<string>();
	const records = stdout.split("\0");
	const end = stdout.length > 0 && !stdout.endsWith("\0") ? records.length - 1 : records.length;
	for (let i = 0; i < end; i++) {
		const raw = records[i]!;
		if (raw === "") continue;
		if (raw.endsWith("/")) dirs.add(raw.slice(0, -1));
		else files.add(raw);
	}
	return { files, dirs, builtAt };
};

const isGitIgnored = (ignored: IgnoredSet, relPath: string, isDir: boolean): boolean => {
	if (ignored.files.has(relPath)) return true;
	if (isDir && ignored.dirs.has(relPath)) return true;
	let idx = relPath.lastIndexOf("/");
	while (idx > 0) {
		if (ignored.dirs.has(relPath.slice(0, idx))) return true;
		idx = relPath.lastIndexOf("/", idx - 1);
	}
	return false;
};

type PreparedTarget = ReturnType<typeof fuzzysort.prepare>;

interface IndexEntry {
	readonly path: string;
	readonly kind: "file" | "directory";
	readonly depth: number;
	readonly prepared: PreparedTarget;
}

interface FindIndex {
	readonly entries: ReadonlyArray<IndexEntry>;
	readonly partial: boolean;
	readonly builtAt: number;
}

const depthOf = (relPath: string): number => {
	let depth = 0;
	for (let i = 0; i < relPath.length; i++) if (relPath.charCodeAt(i) === 47) depth += 1;
	return depth;
};

const buildEntries = (
	files: ReadonlyArray<string>,
	dirs: ReadonlySet<string>,
	preparedCache: Map<string, PreparedTarget>,
): ReadonlyArray<IndexEntry> => {
	const seenDirs = new Set<string>(dirs);
	for (const file of files) {
		let idx = file.lastIndexOf("/");
		while (idx > 0) {
			const parent = file.slice(0, idx);
			if (seenDirs.has(parent)) break;
			seenDirs.add(parent);
			idx = parent.lastIndexOf("/");
		}
	}
	const prepare = (path: string) => {
		let prepared = preparedCache.get(path);
		if (prepared === undefined) {
			prepared = fuzzysort.prepare(path);
			preparedCache.set(path, prepared);
		}
		return prepared;
	};
	const out: Array<IndexEntry> = [];
	const fileSet = new Set<string>();
	for (const file of files) {
		if (file === "" || fileSet.has(file)) continue;
		fileSet.add(file);
		out.push({ path: file, kind: "file", depth: depthOf(file), prepared: prepare(file) });
	}
	for (const dir of seenDirs) {
		if (dir === "" || fileSet.has(dir)) continue;
		out.push({ path: dir, kind: "directory", depth: depthOf(dir), prepared: prepare(dir) });
	}
	out.sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	// Prune prepared cache entries that no longer exist so deleted files don't leak memory.
	const live = new Set(out.map((e) => e.path));
	for (const key of preparedCache.keys()) if (!live.has(key)) preparedCache.delete(key);
	return out;
};

const parseGitIndex = (stdout: string, preparedCache: Map<string, PreparedTarget>, builtAt: number): FindIndex => {
	const records = stdout.split("\0");
	const split = records.indexOf(SEPARATOR);
	let partial = false;
	let rawFiles = split === -1 ? records : records.slice(0, split);
	if (split > 0 && rawFiles[rawFiles.length - 1] !== "") {
		rawFiles = rawFiles.slice(0, -1);
		partial = true;
	}
	const rawDeleted = split === -1 ? [] : records.slice(split + 1);
	const deletedEnd = rawDeleted.length > 0 && !stdout.endsWith("\0") ? rawDeleted.length - 1 : rawDeleted.length;
	const deleted = new Set<string>();
	for (let i = 0; i < deletedEnd; i++) {
		const p = rawDeleted[i]!;
		if (p !== "") deleted.add(p);
	}
	const files: Array<string> = [];
	const dirs = new Set<string>();
	for (const raw of rawFiles) {
		if (raw === "") continue;
		if (deleted.has(raw)) continue;
		if (files.length + dirs.size >= INDEX_CAP) {
			partial = true;
			break;
		}
		if (raw.endsWith("/")) {
			const clean = raw.slice(0, -1);
			if (clean !== "") dirs.add(clean);
		} else {
			files.push(raw);
		}
	}
	return { entries: buildEntries(files, dirs, preparedCache), partial, builtAt };
};

const parseNonGitFind = (stdout: string, preparedCache: Map<string, PreparedTarget>, builtAt: number): FindIndex => {
	const lines = stdout.split("\n");
	const split = lines.indexOf(SEPARATOR);
	const rawFiles = split === -1 ? lines : lines.slice(0, split);
	const rawDirs = split === -1 ? [] : lines.slice(split + 1);
	const files: Array<string> = [];
	const dirs = new Set<string>();
	let count = 0;
	let partial = false;
	for (const raw of rawFiles) {
		if (raw === "" || raw === ".") continue;
		const rel = raw.startsWith("./") ? raw.slice(2) : raw;
		if (rel === "") continue;
		count += 1;
		if (count > INDEX_CAP) {
			partial = true;
			break;
		}
		files.push(rel);
	}
	for (const raw of rawDirs) {
		if (raw === "" || raw === ".") continue;
		const rel = raw.startsWith("./") ? raw.slice(2) : raw;
		if (rel === "") continue;
		count += 1;
		if (count > INDEX_CAP) {
			partial = true;
			break;
		}
		dirs.add(rel);
	}
	return { entries: buildEntries(files, dirs, preparedCache), partial, builtAt };
};

interface CacheBuildResult<T> {
	readonly value: T;
	/** Leave `dirty = true` when a build fell back on timeout/transient error so the next call retries. */
	readonly keepDirty?: boolean;
}

/**
 * Unified daemon-scoped single-flight SWR cache:
 * - Dormant until first use: `markDirty` is a no-op when `value === undefined && inFlight === undefined`.
 * - Single-flight `inFlight` forked in `daemonScope` so one caller disconnecting never aborts a shared build.
 * - Uninterruptible `onExit` and closed-scope fiber observer guarantee `inFlight` clears and `Deferred` settles.
 * - Snapshot `changeSeq` ensures `TurnEnded` arriving mid-build keeps `dirty = true`.
 */
const makeLazyCache = <T extends { readonly builtAt: number }, E>(options: {
	readonly scope: Scope.Scope;
	readonly attached: Effect.Effect<boolean>;
	readonly spaceId: string;
	readonly onClosed: () => E;
	readonly build: (existing: T | undefined) => Effect.Effect<CacheBuildResult<T>, E>;
}) => {
	let value: T | undefined;
	let inFlight: Deferred.Deferred<T, E> | undefined;
	let changeSeq = 0;
	let dirty = false;

	const startBuild = Effect.suspend(() => {
		if (inFlight !== undefined) return Effect.succeed(inFlight);
		const deferred = Deferred.makeUnsafe<T, E>();
		const startedSeq = changeSeq;
		inFlight = deferred;
		const work = options.build(value).pipe(
			Effect.map((result) => {
				value = result.value;
				dirty = result.keepDirty === true || changeSeq !== startedSeq;
				return result.value;
			}),
			Effect.onExit((exit) =>
				Effect.uninterruptible(
					Effect.sync(() => {
						if (inFlight === deferred) inFlight = undefined;
					}).pipe(Effect.andThen(Deferred.done(deferred, exit))),
				),
			),
		);
		return Effect.forkIn(work, options.scope).pipe(
			Effect.tap((fiber) =>
				Effect.sync(() => {
					// If `options.scope` is already closed, `forkIn` returns an unstarted interrupted fiber.
					fiber.addObserver((exit) => {
						if (Exit.isFailure(exit)) {
							if (inFlight === deferred) inFlight = undefined;
							Deferred.doneUnsafe(deferred, Effect.fail(options.onClosed()));
						}
					});
				}),
			),
			Effect.as(deferred),
		);
	});

	return {
		markDirty: Effect.sync(() => {
			if (value === undefined && inFlight === undefined) return;
			changeSeq += 1;
			dirty = true;
		}),
		getOrBuild: Effect.gen(function* () {
			if (value !== undefined) {
				const now = yield* Clock.currentTimeMillis;
				if ((dirty || now - value.builtAt > SWR_TTL_MS) && inFlight === undefined && (yield* options.attached)) {
					yield* startBuild;
				}
				return value;
			}
			if (inFlight !== undefined) return yield* Deferred.await(inFlight);
			if (!(yield* options.attached)) return yield* new Detached({ spaceId: options.spaceId });
			const deferred = yield* startBuild;
			return yield* Deferred.await(deferred);
		}),
	};
};

export const daemon = Daemon.define({
	id: "files",
	kind: "daemon",
	scope: "space",
	methods: {
		list: { input: ListInput, output: ListOutput },
		read: { input: ReadInput, output: ReadOutput },
		stat: { input: StatInput, output: StatOutput },
		find: { input: FindInput, output: FindOutput },
	},
	start: (ctx) =>
		Effect.gen(function* () {
			const daemonScope = yield* Effect.scope;
			const spaceRoot = posix.resolve(ctx.space.location);
			const spacePrefix = spaceRoot === "/" ? "/" : `${spaceRoot}/`;
			let cachedHome: string | undefined;

			const getHome = Effect.gen(function* () {
				if (cachedHome !== undefined) return cachedHome;
				const home = yield* ctx.io
					.use(
						({ shell }) =>
							shell
								.exec('printf %s "$HOME"')
								.pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : ""))),
						{ budget: "10 seconds" },
					)
					.pipe(
						Effect.catchTags({
							"Daemon.BudgetExceeded": () => Effect.succeed(""),
							ShellError: () => Effect.succeed(""),
						}),
					);
				if (home !== "" && home.startsWith("/")) {
					const normalized = posix.resolve(home);
					cachedHome = normalized;
					return normalized;
				}
				return "/";
			});

			const resolvePath = (raw: string | undefined) =>
				Effect.gen(function* () {
					if (raw === undefined || raw === "") return spaceRoot;
					if (raw.includes("\0")) {
						return yield* new FilesDomainError({
							code: "invalid_path",
							path: raw,
							message: "Path must not contain NUL bytes",
						});
					}
					if (raw === "~") return yield* getHome;
					if (raw.startsWith("~/")) {
						const home = yield* getHome;
						return posix.resolve(posix.join(home, raw.slice(2)));
					}
					if (raw.startsWith("/")) return posix.resolve(raw);
					return posix.resolve(spaceRoot, raw);
				});

			const ignoredCache = makeLazyCache<IgnoredSet, Detached>({
				scope: daemonScope,
				attached: ctx.io.attached,
				spaceId: ctx.space.id,
				onClosed: () => new Detached({ spaceId: ctx.space.id }),
				build: (existing) =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis;
						const fallback: CacheBuildResult<IgnoredSet> = {
							value: existing ?? EMPTY_IGNORED(now),
							keepDirty: true,
						};
						return yield* ctx.io
							.use(
								({ shell }) =>
									shell.exec(GIT_IGNORED_SCRIPT).pipe(
										Effect.map((result): CacheBuildResult<IgnoredSet> => ({
											value: result.exitCode === 0 ? parseIgnored(result.stdout, now) : EMPTY_IGNORED(now),
										})),
									),
								{ budget: "15 seconds" },
							)
							.pipe(
								Effect.catchTags({
									"Daemon.BudgetExceeded": () => Effect.succeed(fallback),
									ShellError: () => Effect.succeed(fallback),
								}),
							);
					}),
			});

			const preparedCache = new Map<string, PreparedTarget>();
			const pruneMacOsHome =
				ctx.space.placement.kind === "local" && process.platform === "darwin" && spaceRoot === os.homedir();

			const findCache = makeLazyCache<FindIndex, Detached>({
				scope: daemonScope,
				attached: ctx.io.attached,
				spaceId: ctx.space.id,
				onClosed: () => new Detached({ spaceId: ctx.space.id }),
				build: (existing) =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis;
						const fallback: CacheBuildResult<FindIndex> = {
							value: existing ?? { entries: [], partial: true, builtAt: now },
							keepDirty: true,
						};
						return yield* ctx.io
							.use(
								({ shell }) =>
									Effect.gen(function* () {
										const git = yield* shell.exec(GIT_INDEX_SCRIPT);
										if (git.exitCode === 0) {
											return { value: parseGitIndex(git.stdout, preparedCache, now) };
										}
										const fallbackRes = yield* shell.exec(nonGitFindScript(pruneMacOsHome));
										return { value: parseNonGitFind(fallbackRes.stdout, preparedCache, now) };
									}),
								{ budget: "20 seconds" },
							)
							.pipe(
								Effect.catchTags({
									"Daemon.BudgetExceeded": () => Effect.succeed(fallback),
									ShellError: () => Effect.succeed(fallback),
								}),
							);
					}),
			});

			yield* ctx.events.on(EventList.TurnEnded, () => Effect.andThen(ignoredCache.markDirty, findCache.markDirty));

			yield* ctx.handle("list", (input) =>
				Effect.gen(function* () {
					const target = yield* resolvePath(input.path);
					const rawEntries = yield* ctx.io
						.use(({ fs }) => fs.readdirWithFileTypes(target), { budget: "20 seconds" })
						.pipe(Effect.catchTag("SandboxFileSystemError", (error) => Effect.fail(mapFsError(error, target))));
					const sorted = [...rawEntries].sort((a, b) => {
						const aDir = a.kind === "directory" ? 0 : 1;
						const bDir = b.kind === "directory" ? 0 : 1;
						if (aDir !== bDir) return aDir - bDir;
						return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
					});
					const truncated = sorted.length > LIST_CAP;
					const limited = truncated ? sorted.slice(0, LIST_CAP) : sorted;

					const inSpace = target === spaceRoot || target.startsWith(spacePrefix);
					const ignored = inSpace
						? yield* ignoredCache.getOrBuild.pipe(Effect.catchTag("Daemon.Detached", () => Effect.void))
						: undefined;
					const dirRel = target === spaceRoot ? "" : target.slice(spacePrefix.length);

					const entries = limited.map((entry) => {
						const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
						const isIgnored =
							inSpace &&
							(entry.name === ".git" ||
								(ignored !== undefined && isGitIgnored(ignored, rel, entry.kind === "directory")));
						return {
							name: entry.name,
							kind: entry.kind,
							...(isIgnored ? { ignored: true as const } : {}),
						};
					});
					return { path: target, entries, truncated } satisfies ListOutput;
				}),
			);

			yield* ctx.handle("stat", (input) =>
				Effect.gen(function* () {
					const target = yield* resolvePath(input.path);
					const stats = yield* ctx.io
						.use(({ fs }) => fs.stat(target), { budget: "20 seconds" })
						.pipe(Effect.catchTag("SandboxFileSystemError", (error) => Effect.fail(mapFsError(error, target))));
					const kind = statKind(stats);
					const size =
						stats.size !== undefined && Number.isFinite(stats.size) ? Math.floor(stats.size) : undefined;
					const mtime =
						stats.mtime !== undefined && !Number.isNaN(stats.mtime.getTime())
							? Math.floor(stats.mtime.getTime())
							: undefined;
					return {
						path: target,
						kind,
						...(size === undefined ? {} : { size }),
						...(mtime === undefined ? {} : { mtime }),
						...(kind === "file" ? { mime: mimeFor(target, false) } : {}),
					} satisfies StatOutput;
				}),
			);

			yield* ctx.handle("read", (input) =>
				Effect.gen(function* () {
					const target = yield* resolvePath(input.path);
					const requestedEncoding = input.encoding ?? "auto";
					const offset = Math.max(0, Math.floor(input.offset ?? 0));
					const hardMax = requestedEncoding === "base64" ? MAX_BASE64_BYTES : MAX_TEXT_BYTES;
					const maxBytes = Math.min(hardMax, Math.max(1, Math.floor(input.maxBytes ?? MAX_TEXT_BYTES)));

					return yield* ctx.io
						.use(
							({ fs }) =>
								Effect.gen(function* () {
									const stats = yield* fs.stat(target);
									if (stats.isDirectory) {
										return yield* new FilesDomainError({
											code: "is_directory",
											path: target,
											message: `Path is a directory: ${target}`,
										});
									}
									if (!stats.isFile) {
										return yield* new FilesDomainError({
											code: "not_a_file",
											path: target,
											message: `Path is not a regular file: ${target}`,
										});
									}
									const size =
										stats.size !== undefined && Number.isFinite(stats.size)
											? Math.floor(stats.size)
											: undefined;
									const mtime =
										stats.mtime !== undefined && !Number.isNaN(stats.mtime.getTime())
											? Math.floor(stats.mtime.getTime())
											: undefined;
									const meta = {
										...(size === undefined ? {} : { size }),
										...(mtime === undefined ? {} : { mtime }),
									};

									if (size !== undefined && offset >= size) {
										return {
											path: target,
											encoding: requestedEncoding === "base64" ? "base64" : "utf8",
											content: "",
											...meta,
											mime: mimeFor(target, requestedEncoding === "base64"),
											binary: false,
											truncated: false,
										} satisfies ReadOutput;
									}

									if (requestedEncoding === "base64") {
										const readLen = size === undefined ? maxBytes + 1 : Math.min(maxBytes, size - offset);
										const raw = yield* fs.readBytes(target, offset, readLen);
										const truncated =
											raw.length > maxBytes || (size !== undefined && offset + raw.length < size);
										const slice = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
										const binary = slice.subarray(0, Math.min(PROBE_BYTES, slice.length)).includes(0);
										return {
											path: target,
											encoding: "base64",
											content: Buffer.from(slice).toString("base64"),
											...meta,
											mime: mimeFor(target, binary),
											binary,
											truncated,
										} satisfies ReadOutput;
									}

									// Single round trip for small files when offset === 0 and size <= PROBE_BYTES.
									let raw: Uint8Array;
									if (offset === 0 && size !== undefined && size <= PROBE_BYTES) {
										const readLen = Math.min(maxBytes, size);
										raw = yield* fs.readBytes(target, 0, readLen);
										if (requestedEncoding === "auto" && raw.includes(0)) {
											return {
												path: target,
												encoding: "base64",
												content: "",
												...meta,
												mime: mimeFor(target, true),
												binary: true,
												truncated: false,
											} satisfies ReadOutput;
										}
									} else {
										const desired = size === undefined ? maxBytes + 1 : Math.min(maxBytes, size - offset);
										const headLen = Math.min(PROBE_BYTES, desired);
										const head = yield* fs.readBytes(target, offset, headLen);
										if (requestedEncoding === "auto" && head.includes(0)) {
											return {
												path: target,
												encoding: "base64",
												content: "",
												...meta,
												mime: mimeFor(target, true),
												binary: true,
												truncated: false,
											} satisfies ReadOutput;
										}
										if (desired > head.length && head.length === headLen) {
											const tail = yield* fs.readBytes(target, offset + head.length, desired - head.length);
											const merged = new Uint8Array(head.length + tail.length);
											merged.set(head, 0);
											merged.set(tail, head.length);
											raw = merged;
										} else {
											raw = head;
										}
									}

									const truncated =
										raw.length > maxBytes || (size !== undefined && offset + raw.length < size);
									const bounded = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
									const safe = truncated ? stripIncompleteUtf8(bounded) : bounded;
									const binary = safe.subarray(0, Math.min(PROBE_BYTES, safe.length)).includes(0);
									return {
										path: target,
										encoding: "utf8",
										content: TEXT_DECODER.decode(safe),
										...meta,
										mime: mimeFor(target, binary),
										binary,
										truncated,
									} satisfies ReadOutput;
								}),
							{ budget: "20 seconds" },
						)
						.pipe(Effect.catchTag("SandboxFileSystemError", (error) => Effect.fail(mapFsError(error, target))));
				}),
			);

			yield* ctx.handle("find", (input) =>
				Effect.gen(function* () {
					let underRel = "";
					if (input.under !== undefined && input.under !== "") {
						if (input.under.includes("\0")) {
							return yield* new FilesDomainError({
								code: "invalid_path",
								path: input.under,
								message: "Path must not contain NUL bytes",
							});
						}
						const resolvedUnder = input.under.startsWith("/")
							? posix.resolve(input.under)
							: posix.resolve(spaceRoot, input.under);
						if (resolvedUnder !== spaceRoot && !resolvedUnder.startsWith(spacePrefix)) {
							return yield* new FilesDomainError({
								code: "invalid_path",
								path: input.under,
								message: `Search root must stay inside space: ${input.under}`,
							});
						}
						underRel = resolvedUnder === spaceRoot ? "" : resolvedUnder.slice(spacePrefix.length);
					}

					const limit = Math.min(FIND_MAX_LIMIT, Math.max(1, Math.floor(input.limit ?? FIND_DEFAULT_LIMIT)));
					const index = yield* findCache.getOrBuild;
					const underPrefix = underRel === "" ? "" : `${underRel}/`;
					const query = input.query.trim();

					const candidates: Array<{
						readonly rel: string;
						readonly kind: "file" | "directory";
						readonly depth: number;
						readonly prepared: PreparedTarget;
					}> = [];
					for (const entry of index.entries) {
						if (input.kind !== undefined && entry.kind !== input.kind) continue;
						if (underPrefix === "") {
							candidates.push({
								rel: entry.path,
								kind: entry.kind,
								depth: entry.depth,
								prepared: entry.prepared,
							});
						} else if (entry.path.startsWith(underPrefix)) {
							const rel = entry.path.slice(underPrefix.length);
							if (rel !== "") {
								candidates.push({
									rel,
									kind: entry.kind,
									depth: depthOf(rel),
									prepared: entry.prepared,
								});
							}
						}
					}

					if (query === "") {
						candidates.sort((a, b) => a.depth - b.depth || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
						return {
							matches: candidates.slice(0, limit).map((c) => ({ path: c.rel, kind: c.kind })),
							partial: index.partial,
						} satisfies FindOutput;
					}

					try {
						const results =
							underPrefix === ""
								? fuzzysort.go(query, candidates, { key: "prepared", limit })
								: fuzzysort.go(query, candidates, { key: "rel", limit });
						return {
							matches: results.map((r) => ({ path: r.obj.rel, kind: r.obj.kind })),
							partial: index.partial,
						} satisfies FindOutput;
					} finally {
						fuzzysort.cleanup();
					}
				}),
			);
		}),
});
