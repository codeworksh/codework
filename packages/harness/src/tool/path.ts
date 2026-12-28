import { Effect } from "effect";
import { fileURLToPath } from "node:url";
import type { SandboxFileSystem } from "../sandbox/fs/filesystem.ts";
import { posix } from "../util/posix.ts";

/**
 * How file tools turn a model's path into the entry they act on.
 *
 * Writes take the path as written (keeping leading `@` and Unicode spaces, decoding
 * `file://` URLs). Tools that require an existing entry try the path as written first,
 * then macOS screenshot/accent/apostrophe spellings, then the path with Unicode spaces
 * collapsed to ASCII spaces and its variants. Relative paths stay relative when no
 * `cwd` is given: the mount resolves them.
 */

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
const FORMS = 10;

/**
 * The path as written: keeps leading `@` and Unicode spaces intact, and decodes a
 * valid `file://` URL to its POSIX path.
 */
export const normalize = (path: string): string => {
	if (!path.startsWith("file://")) return path;
	try {
		return fileURLToPath(path);
	} catch {
		return path;
	}
};

/** One spelling of a path a tool was given, and where it places on the sandbox filesystem. */
export interface Candidate {
	/** The spelling, relative or absolute as given (the path as written, or a fallback variant). */
	readonly spelling: string;
	/** The filesystem path (decoded if `spelling` was a `file://` URL, resolved against `cwd` if given). */
	readonly path: string;
}

const variants = (filePath: string): ReadonlyArray<string> => {
	const decomposed = filePath.normalize("NFD");
	return [
		filePath,
		filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
		decomposed,
		filePath.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
};

/**
 * `path`'s variants, then those of `path` with its Unicode spaces as plain ASCII spaces:
 * always {@link FORMS} entries in order (repeats included), so a file URL's segments
 * vary together form by form. Callers deduplicate by placed path.
 */
const forms = (filePath: string): ReadonlyArray<string> => [
	...variants(filePath),
	...variants(filePath.replace(UNICODE_SPACES, " ")),
];

/**
 * Changed spellings of a `file://` URL: vary each decoded path segment and percent-encode
 * it back so `%`, `\`, `?`, `#`, and tabs round-trip without altering the host or drive.
 */
const urlForms = (href: string): ReadonlyArray<string> => {
	let url: URL;
	let names: ReadonlyArray<ReadonlyArray<string>>;
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
	} catch {
		return [];
	}
	const changed = new Set<string>();
	for (let form = 1; form < FORMS; form++) {
		if (names.every((name) => name[form] === name[0])) continue;
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ":")).join("/");
		changed.add(varied.href);
	}
	return [...changed];
};

const spellings = (filePath: string): ReadonlyArray<string> =>
	filePath.startsWith("file://") ? [filePath, ...urlForms(filePath)] : forms(filePath);

const place = (spelling: string, cwd?: string): string => {
	const decoded = normalize(spelling);
	return cwd === undefined ? decoded : posix.resolve(cwd, decoded);
};

/**
 * Candidate places for a path that must name an existing entry, in the order tried:
 * the path as written first, then its macOS variants, then the space-normalized path
 * and its variants. Only the given spelling is varied, never `cwd`.
 */
export const candidates = (filePath: string, cwd?: string): ReadonlyArray<Candidate> => {
	const seen = new Map<string, Candidate>();
	for (const spelling of spellings(filePath)) {
		const placed = place(spelling, cwd);
		if (!seen.has(placed)) seen.set(placed, { spelling, path: placed });
	}
	return [...seen.values()];
};

/**
 * Whether a filesystem failure means the path names nothing (`ENOENT`).
 * `ENOTDIR` is not absence: a file where a directory was expected is an entry,
 * so lookup stops on that spelling instead of falling back to another name.
 */
export const isAbsence = (cause: unknown): boolean =>
	typeof cause === "object" && cause !== null && "code" in cause && (cause as { code?: unknown }).code === "ENOENT";

export type Lookup =
	| { readonly kind: "unchecked"; readonly candidate: Candidate }
	| { readonly kind: "found"; readonly candidate: Candidate }
	| { readonly kind: "missing"; readonly candidate: Candidate; readonly error: SandboxFileSystem.FileSystemError }
	| { readonly kind: "failed"; readonly candidate: Candidate; readonly error: SandboxFileSystem.FileSystemError };

/**
 * Look up an existing entry among {@link candidates} using `lstat` (falling back to
 * `stat` when a backend does not implement `lstat`). A path with only one candidate
 * is returned `unchecked` without extra filesystem probes; only `ENOENT` advances to
 * the next candidate. Interruptible between probes.
 */
export const lookup = Effect.fnUntraced(function* (
	fs: SandboxFileSystem.Interface,
	filePath: string,
	cwd?: string,
): Effect.fn.Return<Lookup> {
	const list = candidates(filePath, cwd);
	const written = list[0]!;
	if (list.length === 1) return { kind: "unchecked" as const, candidate: written };
	const probe = fs.lstat ?? fs.stat;
	let absence: SandboxFileSystem.FileSystemError | undefined;
	for (const candidate of list) {
		const checked = yield* Effect.result(probe(candidate.path));
		if (checked._tag === "Success") return { kind: "found" as const, candidate };
		if (!isAbsence(checked.failure.cause)) return { kind: "failed" as const, candidate, error: checked.failure };
		absence ??= checked.failure;
	}
	return { kind: "missing" as const, candidate: written, error: absence! };
});

/** Human-readable error when checking `candidate` failed for a reason other than absence. */
export const lookupFailureMessage = (candidate: Candidate, error: SandboxFileSystem.FileSystemError): string => {
	const reason =
		error.cause instanceof Error
			? error.cause.message
			: typeof error.cause === "string"
				? error.cause
				: error.message;
	return `Could not check ${candidate.path}: ${reason}`;
};
