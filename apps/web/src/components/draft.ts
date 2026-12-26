import { fromText, toText, type Token, type TokenInputValue } from "@codeworksh/ui";

const isToken = (segment: string | Token): segment is Token => typeof segment !== "string";

export function isDraftEmpty(draft: string): boolean {
	if (draft.trim() === "") return true;
	const value = fromText(draft);
	return value.every((segment) => typeof segment === "string" && segment.trim() === "");
}

/** Formats a file or directory path for the plain-text prompt sent to the agent (`@path` or `@"path with spaces"`). */
function formatFileMention(rawPath: string, kind: "file" | "directory"): string {
	const cleaned = rawPath.replace(/\/+$/, "");
	const withSlash = kind === "directory" && cleaned !== "" ? `${cleaned}/` : rawPath;
	if (/[\s"]/.test(withSlash)) {
		return `@"${withSlash.replace(/([\\"])/g, "\\$1")}"`;
	}
	return `@${withSlash}`;
}

/** Final path segment for chip labels, stripping any trailing slash on directories. */
export function fileMentionLabel(path: string): string {
	const cleaned = path.replace(/\/+$/, "");
	if (cleaned === "") return "/";
	const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
	return idx < 0 ? cleaned : cleaned.slice(idx + 1);
}

/**
 * Extracts plain prompt text (`$name` for skills, `@path` for files/directories, inline labels for
 * other tokens), unique attached skill names, unique inline terminal context IDs (in order of
 * appearance), and whether the draft carries any non-terminal content (prose or non-terminal tokens).
 */
export function extractPrompt(draft: string): {
	readonly text: string;
	readonly skills: ReadonlyArray<string>;
	readonly terminalContextIds: ReadonlyArray<string>;
	readonly hasNonTerminalContent: boolean;
} {
	const value = fromText(draft);
	let text = "";
	const skills: string[] = [];
	const seenSkills = new Set<string>();
	const terminalContextIds: string[] = [];
	const seenTerminals = new Set<string>();
	let hasNonTerminalContent = false;
	for (const segment of value) {
		if (isToken(segment)) {
			if (segment.type === "skill") {
				hasNonTerminalContent = true;
				text += `$${segment.value}`;
				if (!seenSkills.has(segment.value)) {
					seenSkills.add(segment.value);
					skills.push(segment.value);
				}
			} else if (segment.type === "file" || segment.type === "directory") {
				hasNonTerminalContent = true;
				text += formatFileMention(segment.value, segment.type);
			} else if (segment.type === "terminal") {
				text += segment.label;
				if (!seenTerminals.has(segment.value)) {
					seenTerminals.add(segment.value);
					terminalContextIds.push(segment.value);
				}
			} else {
				hasNonTerminalContent = true;
				text += segment.label;
			}
		} else {
			if (segment.trim().length > 0) hasNonTerminalContent = true;
			text += segment;
		}
	}
	return { text: text.trim(), skills, terminalContextIds, hasNonTerminalContent };
}

type SkillSegment =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "skill"; readonly name: string };

export type FileMentionSegment =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "file"; readonly path: string; readonly entryKind: "file" | "directory" };

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const WELL_KNOWN_EXTENSIONLESS_FILES = new Set([
	"Makefile",
	"Dockerfile",
	"Containerfile",
	"LICENSE",
	"LICENCE",
	"README",
	"CHANGELOG",
	"NOTICE",
	"AUTHORS",
	"CODEOWNERS",
	"Gemfile",
	"Rakefile",
	"Procfile",
	"Justfile",
	"Brewfile",
	"Vagrantfile",
	"Caddyfile",
	"Jenkinsfile",
	"WORKSPACE",
	"BUILD",
]);

const FILE_MENTION_PATTERN = /(^|[\s([{'"`])@(?:"((?:\\.|[^"\\])+)"|([^\s@"`']+))/gu;
const TRAILING_PUNCTUATION = new Set([".", ",", "!", "?", ";", ":", "…"]);
const DECORATOR_CALL = /^[\p{ID_Start}_$][\p{ID_Continue}.$]*\(/u;

function stripTrailingPunctuation(raw: string): string {
	let end = raw.length;
	let extraCloseParens = 0;
	let extraCloseBrackets = 0;
	for (const char of raw) {
		if (char === ")") extraCloseParens += 1;
		else if (char === "(") extraCloseParens -= 1;
		else if (char === "]") extraCloseBrackets += 1;
		else if (char === "[") extraCloseBrackets -= 1;
	}
	while (end > 0) {
		const char = raw[end - 1]!;
		if (char === ")" && extraCloseParens > 0) {
			extraCloseParens -= 1;
		} else if (char === "]" && extraCloseBrackets > 0) {
			extraCloseBrackets -= 1;
		} else if (!TRAILING_PUNCTUATION.has(char)) {
			break;
		}
		end -= 1;
	}
	return raw.slice(0, end);
}

/**
 * Conservative check so sent-message rendering turns real `@path` mentions into file chips without
 * colliding with scoped npm packages (`@codeworksh/ui`), handles (`@alice`), or decorators (`@memo()`).
 */
function looksLikeFilePath(raw: string): boolean {
	if (raw === "" || DECORATOR_CALL.test(raw)) return false;
	if (raw.endsWith("/")) return raw.length > 1;
	if (raw.startsWith("./") || raw.startsWith("../") || raw.startsWith("/") || raw.startsWith("~/")) {
		return raw.length > 1;
	}
	const base = fileMentionLabel(raw);
	if (base === "" || base === "." || base === "..") return false;
	// Dotfiles (e.g. `.gitignore`, `.env.local`) or filenames with an extension (e.g. `foo.ts`, `README.md`).
	if (/^\.[A-Za-z0-9._-]+$/.test(base)) return true;
	if (/\.[A-Za-z0-9]{1,12}$/.test(base)) return true;
	if (WELL_KNOWN_EXTENSIONLESS_FILES.has(base)) return true;
	return false;
}

/**
 * Splits `text` on `@path` and `@"path with spaces"` file/directory mentions, leaving emails,
 * scoped npm packages, handles, and decorators untouched as plain text.
 */
export function splitFileMentions(text: string): ReadonlyArray<FileMentionSegment> {
	if (!text.includes("@")) return text === "" ? [] : [{ kind: "text", value: text }];
	const segments: FileMentionSegment[] = [];
	let cursor = 0;
	for (const match of text.matchAll(FILE_MENTION_PATTERN)) {
		const index = match.index ?? 0;
		const prefix = match[1] ?? "";
		const quoted = match[2];
		const raw = match[3];
		let path: string;
		let tokenEnd: number;
		if (quoted !== undefined) {
			path = quoted.replace(/\\(["\\])/g, "$1");
			if (path === "") continue;
			tokenEnd = index + match[0].length;
		} else if (raw !== undefined) {
			path = stripTrailingPunctuation(raw);
			if (!looksLikeFilePath(path)) continue;
			const trimmed = raw.length - path.length;
			tokenEnd = index + match[0].length - trimmed;
		} else {
			continue;
		}
		const tokenStart = index + prefix.length;
		if (tokenStart > cursor) segments.push({ kind: "text", value: text.slice(cursor, tokenStart) });
		const isDir = path.endsWith("/") && path.length > 1;
		segments.push({
			kind: "file",
			path: isDir ? path.slice(0, -1) : path,
			entryKind: isDir ? "directory" : "file",
		});
		cursor = tokenEnd;
	}
	if (cursor < text.length) segments.push({ kind: "text", value: text.slice(cursor) });
	return segments;
}

/**
 * Splits `text` on exact `$name` references belonging to `skillNames` (at word boundaries),
 * leaving literal shell variables like `$PATH` as plain text. Also returns attached skills that
 * did not appear inline in `text` (e.g. from CLI `--skill`).
 */
export function splitSkillMentions(
	text: string,
	skillNames: ReadonlyArray<string>,
): { readonly segments: ReadonlyArray<SkillSegment>; readonly unmatched: ReadonlyArray<string> } {
	if (skillNames.length === 0) return { segments: text === "" ? [] : [{ kind: "text", value: text }], unmatched: [] };
	const unique = Array.from(new Set(skillNames));
	// Longest names first so `$foo-bar` matches before `$foo`.
	const sorted = [...unique].sort((a, b) => b.length - a.length);
	const pattern = new RegExp(
		`(^|[^\\p{L}\\p{N}_-])\\$(${sorted.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}_-])`,
		"gu",
	);
	const segments: SkillSegment[] = [];
	const matched = new Set<string>();
	let cursor = 0;
	for (const match of text.matchAll(pattern)) {
		const index = match.index ?? 0;
		const prefix = match[1] ?? "";
		const name = match[2]!;
		const tokenStart = index + prefix.length;
		if (tokenStart > cursor) segments.push({ kind: "text", value: text.slice(cursor, tokenStart) });
		segments.push({ kind: "skill", name });
		matched.add(name);
		cursor = index + match[0].length;
	}
	if (cursor < text.length) segments.push({ kind: "text", value: text.slice(cursor) });
	const unmatched = unique.filter((name) => !matched.has(name));
	return { segments, unmatched };
}

/** Converts a plain prompt and its attached skill names back into a `TokenInput` codec draft. */
export function draftFromPrompt(text: string, skills: ReadonlyArray<string> | undefined): string {
	const skillSegments =
		skills === undefined || skills.length === 0
			? [{ kind: "text" as const, value: text }]
			: splitSkillMentions(text, skills).segments;
	const value: TokenInputValue = [];
	for (const segment of skillSegments) {
		if (segment.kind === "skill") {
			value.push({ type: "skill", value: segment.name, label: segment.name });
			continue;
		}
		for (const fileSeg of splitFileMentions(segment.value)) {
			if (fileSeg.kind === "text") {
				value.push(fileSeg.value);
			} else {
				value.push({
					type: fileSeg.entryKind,
					value: fileSeg.path,
					label: fileMentionLabel(fileSeg.path),
				});
			}
		}
	}
	return toText(value);
}
