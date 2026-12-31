import { Effect } from "effect";
import type * as Git from "../git/git.ts";
import type { SandboxFileSystem } from "../sandbox/fs/filesystem.ts";
import * as SandboxFs from "../sandbox/fs/util.ts";
import { posix as path } from "../util/posix.ts";

/** Caps keep a broad `.worktreeinclude` rule (like `node_modules/`) from exhausting disk or time. */
const MAX_INCLUDE_FILES = 500;
const MAX_INCLUDE_BYTES = 100 * 1024 * 1024;

interface CompiledRule {
	readonly negated: boolean;
	readonly dirOnly: boolean;
	readonly match: (relPath: string) => boolean;
}

const escapeRegex = (value: string) => value.replace(/[.+^${}()|[\]\\]/g, "\\$&");

const globToRegExp = (pattern: string): RegExp => {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else {
			out += escapeRegex(ch);
		}
	}
	return new RegExp(`^${out}$`);
};

/** Parse `.gitignore`-style patterns (supporting `#` comments, `!` negations, leading `/`, trailing `/`, `*`, `**`). */
const parseIncludePatterns = (lines: ReadonlyArray<string>): ReadonlyArray<CompiledRule> => {
	const rules: Array<CompiledRule> = [];
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		let pattern = trimmed;
		let negated = false;
		if (pattern.startsWith("!")) {
			negated = true;
			pattern = pattern.slice(1);
		} else if (pattern.startsWith("\\#") || pattern.startsWith("\\!")) {
			pattern = pattern.slice(1);
		}
		if (pattern === "") continue;
		const dirOnly = pattern.endsWith("/");
		if (dirOnly) pattern = pattern.replace(/\/+$/, "");
		const anchored = pattern.startsWith("/");
		if (anchored) pattern = pattern.replace(/^\/+/, "");
		if (pattern === "") continue;

		const hasSlash = pattern.includes("/");
		const exact = globToRegExp(pattern);
		const prefix = globToRegExp(`${pattern}/**`);
		const anywhereFile = globToRegExp(`**/${pattern}`);
		const anywherePrefix = globToRegExp(`**/${pattern}/**`);

		const match = (relPath: string): boolean => {
			if (anchored || hasSlash) {
				if (dirOnly) return prefix.test(relPath);
				return exact.test(relPath) || prefix.test(relPath);
			}
			if (dirOnly) return prefix.test(relPath) || anywherePrefix.test(relPath);
			return (
				exact.test(relPath) || anywhereFile.test(relPath) || prefix.test(relPath) || anywherePrefix.test(relPath)
			);
		};
		rules.push({ negated, dirOnly, match });
	}
	return rules;
};

/** Last matching rule wins, matching `.gitignore` / `.worktreeinclude` semantics. */
const matchesInclude = (relPath: string, rules: ReadonlyArray<CompiledRule>): boolean => {
	let matched = false;
	for (const rule of rules) {
		if (rule.match(relPath)) matched = !rule.negated;
	}
	return matched;
};

const isSafeRelativePath = (relPath: string): boolean => {
	if (relPath === "" || path.isAbsolute(relPath)) return false;
	const segments = relPath.split("/");
	if (segments[0] === ".git") return false;
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === "..") return false;
	}
	return true;
};

export interface CopyIncludedResult {
	readonly copied: number;
	readonly skipped: number;
	readonly bytes: number;
	readonly truncated: boolean;
}

/**
 * Copy gitignored files matched by `.worktreeinclude` (at repo root, taking precedence) or
 * `settings.worktree.include` from `from` to `to`. Skips escaping symlinks, `.git`, and enforces
 * file-count and total-byte caps.
 */
export const copyIncludedFiles = Effect.fn("Worktree.copyIncludedFiles")(function* (
	fs: SandboxFileSystem.Interface,
	git: Git.Interface,
	input: {
		readonly from: string;
		readonly to: string;
		readonly include: ReadonlyArray<string>;
	},
) {
	const includeFile = yield* SandboxFs.readFileSafe(fs, path.join(input.from, ".worktreeinclude"));
	const patterns = includeFile !== undefined ? includeFile.replace(/\r\n/g, "\n").split("\n") : input.include;
	const rules = parseIncludePatterns(patterns);
	if (rules.length === 0) {
		return { copied: 0, skipped: 0, bytes: 0, truncated: false } satisfies CopyIncludedResult;
	}

	const listed = yield* git
		.exec(input.from, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
			env: { GIT_OPTIONAL_LOCKS: "0" },
		})
		.pipe(Effect.orElseSucceed(() => ({ exitCode: 1, text: "", stderr: "" })));
	if (listed.exitCode !== 0 || listed.text === "") {
		return { copied: 0, skipped: 0, bytes: 0, truncated: false } satisfies CopyIncludedResult;
	}

	const fromReal = yield* SandboxFs.realpath(fs, input.from);
	const fromPrefix = fromReal.endsWith("/") ? fromReal : `${fromReal}/`;
	const toReal = yield* SandboxFs.realpath(fs, input.to);
	const toPrefix = toReal.endsWith("/") ? toReal : `${toReal}/`;
	const candidates = listed.text
		.split("\0")
		.filter((rel) => rel !== "" && isSafeRelativePath(rel) && matchesInclude(rel, rules));

	const isSafeDestination = Effect.fnUntraced(function* (rel: string) {
		const segments = rel.split("/");
		let current = toReal;
		let deepestExisting = toReal;
		for (let i = 0; i < segments.length; i++) {
			current = path.join(current, segments[i]!);
			const isLeaf = i === segments.length - 1;
			if (fs.lstat !== undefined) {
				const lstat = yield* fs.lstat(current).pipe(Effect.orElseSucceed(() => undefined));
				if (lstat !== undefined) {
					if (lstat.isSymbolicLink) return false;
					if (!isLeaf && !lstat.isDirectory) return false;
					if (isLeaf && !lstat.isFile) return false;
					deepestExisting = current;
				}
			} else if (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false))) {
				deepestExisting = current;
			}
		}
		const resolved = yield* fs.realpath(deepestExisting).pipe(Effect.orElseSucceed(() => undefined));
		if (resolved === undefined) return false;
		return resolved === toReal || resolved.startsWith(toPrefix);
	});

	let copied = 0;
	let skipped = 0;
	let totalBytes = 0;
	let truncated = false;

	for (const rel of candidates) {
		if (copied >= MAX_INCLUDE_FILES || totalBytes >= MAX_INCLUDE_BYTES) {
			truncated = true;
			skipped += 1;
			continue;
		}
		const src = path.join(input.from, rel);
		const lstat =
			fs.lstat === undefined ? undefined : yield* fs.lstat(src).pipe(Effect.orElseSucceed(() => undefined));
		if (lstat?.isSymbolicLink) {
			const resolved = yield* fs.realpath(src).pipe(Effect.orElseSucceed(() => undefined));
			if (resolved === undefined || !resolved.startsWith(fromPrefix)) {
				skipped += 1;
				continue;
			}
		}
		const stat = yield* fs.stat(src).pipe(Effect.orElseSucceed(() => undefined));
		if (stat === undefined || !stat.isFile) {
			skipped += 1;
			continue;
		}
		// Fail closed: reject files whose resolved target cannot be verified inside the source repo.
		const resolved = yield* fs.realpath(src).pipe(Effect.orElseSucceed(() => undefined));
		if (resolved === undefined || !resolved.startsWith(fromPrefix)) {
			skipped += 1;
			continue;
		}
		// Refuse writing through any tracked or dangling destination symlink inside the new worktree.
		if (!(yield* isSafeDestination(rel))) {
			skipped += 1;
			continue;
		}
		if (stat.size !== undefined && totalBytes + stat.size > MAX_INCLUDE_BYTES) {
			truncated = true;
			skipped += 1;
			continue;
		}
		const bytes = yield* fs.readFileBuffer(src).pipe(Effect.orElseSucceed(() => undefined));
		if (bytes === undefined) {
			skipped += 1;
			continue;
		}
		if (totalBytes + bytes.byteLength > MAX_INCLUDE_BYTES) {
			truncated = true;
			skipped += 1;
			continue;
		}
		const written = yield* fs.writeFile(path.join(toReal, rel), bytes).pipe(
			Effect.as(true),
			Effect.orElseSucceed(() => false),
		);
		if (!written) {
			skipped += 1;
			continue;
		}
		copied += 1;
		totalBytes += bytes.byteLength;
	}

	return { copied, skipped, bytes: totalBytes, truncated } satisfies CopyIncludedResult;
});

/**
 * Idempotently add `<relativePath>/` to `<store>/info/exclude` when `worktree.directory` is
 * explicitly pointed inside a git repository, without touching tracked `.gitignore`.
 */
export const ensureGitExclude = Effect.fn("Worktree.ensureGitExclude")(function* (
	fs: SandboxFileSystem.Interface,
	store: string,
	relativePath: string,
) {
	const normalized = relativePath.replace(/^\/+|\/+$/g, "");
	if (normalized === "" || normalized === "." || normalized.startsWith("..")) return;
	const entry = `/${normalized}/`;
	const excludeFile = path.join(store, "info", "exclude");
	const existing = (yield* SandboxFs.readFileSafe(fs, excludeFile)) ?? "";
	const lines = existing
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.trim());
	if (lines.includes(entry) || lines.includes(`${normalized}/`) || lines.includes(normalized)) return;
	const prefix = existing === "" ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
	yield* fs.writeFile(excludeFile, `${prefix}${entry}\n`).pipe(Effect.ignore);
});
