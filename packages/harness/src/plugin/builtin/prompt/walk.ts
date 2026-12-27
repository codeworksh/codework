import { Effect } from "effect";
import { SandboxFileSystem } from "../../../sandbox/fs/filesystem.ts";
import * as SandboxFs from "../../../sandbox/fs/util.ts";
import { posix } from "../../../util/posix.ts";

export const stripBom = (raw: string): string => (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);

/**
 * Comparison key for a discovered path: normalizes and folds case when `caseInsensitive`
 * (defaults to Windows, read at call time so tests can exercise it).
 */
const pathKey = (path: string, caseInsensitive = process.platform === "win32"): string => {
	const normalized = posix.normalize(path);
	return caseInsensitive ? normalized.toLowerCase() : normalized;
};

/** Realpath-backed comparison key for deduplicating discovered prompt files. */
export const realPathKey = Effect.fnUntraced(function* (
	fs: SandboxFileSystem.Interface,
	path: string,
	caseInsensitive = process.platform === "win32",
) {
	return pathKey(yield* SandboxFs.realpath(fs, path), caseInsensitive);
});

/** `directory` and every ancestor up to the sandbox root, closest first. */
export const ancestors = (directory: string): string[] => {
	const chain: string[] = [];
	for (let current = directory; ; current = posix.dirname(current)) {
		chain.push(current);
		if (posix.dirname(current) === current) return chain;
	}
};

/**
 * Which of `paths` exist as the requested kind (`entry` takes either). Absence stays silent; any other failure
 * (permissions, a remote blip) is logged so a dropped entry is not a mystery, then counts as absent.
 */
export const present = (
	fs: SandboxFileSystem.Interface,
	paths: ReadonlyArray<string>,
	kind: "file" | "directory" | "entry",
	label: string,
) =>
	Effect.forEach(
		paths,
		(path) =>
			fs.exists(path).pipe(
				Effect.filterOrElse(
					(exists) => !exists || kind === "entry",
					() => fs.stat(path).pipe(Effect.map((stat) => (kind === "file" ? stat.isFile : stat.isDirectory))),
				),
				Effect.catch((error) =>
					SandboxFileSystem.isNotFoundError(error.cause)
						? Effect.succeed(false)
						: Effect.logWarning(`could not stat ${label} ${path}`, error.cause).pipe(Effect.as(false)),
				),
			),
		{ concurrency: "unbounded" },
	).pipe(Effect.map((hits) => new Set(paths.filter((_, index) => hits[index]))));
