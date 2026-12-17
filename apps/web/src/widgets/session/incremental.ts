import type { Root, RootContent } from "mdast";
import type { Parser as UnifiedParser, Plugin } from "unified";

type Parser = UnifiedParser<Root>;

interface ParsedPrefix {
	readonly source: string;
	readonly offset: number;
	readonly line: number;
	readonly children: RootContent[];
}

const hasDefinitions = (node: Root | RootContent): boolean =>
	node.type === "definition" ||
	node.type === "footnoteDefinition" ||
	("children" in node && node.children.some((child) => hasDefinitions(child)));

function shiftPositions(node: Root | RootContent, offset: number, lines: number): void {
	if (node.position) {
		for (const point of [node.position.start, node.position.end]) {
			if (point.offset !== undefined) point.offset += offset;
			point.line += lines;
		}
	}
	if ("children" in node) for (const child of node.children) shiftPositions(child, offset, lines);
}

/**
 * Shallow-enough mdast clone for cached prefix nodes (much faster than `structuredClone` per frame).
 */
function cloneMdastNode<T extends RootContent>(node: T): T {
	const copy: Record<string, unknown> = { ...node };
	if ("position" in node && node.position !== undefined) {
		copy.position = {
			start: { ...node.position.start },
			end: { ...node.position.end },
		};
	}
	if ("children" in node && Array.isArray(node.children)) {
		copy.children = node.children.map((child) => cloneMdastNode(child as RootContent));
	}
	return copy as T;
}

/**
 * Parses a streaming document without re-parsing its finished, code-heavy start on every delta. A
 * closed top-level code fence followed by a blank line ends what can change, so everything up to it
 * is parsed once and reused. Definitions apply document-wide, so a document with any is parsed whole.
 */
function incrementalParser(parse: Parser): Parser {
	let cached: ParsedPrefix | undefined;

	return (source, file) => {
		if (source.includes("\r") || source.includes("\uFEFF")) return parse(source, file);

		const prefix = cached !== undefined && source.startsWith(cached.source) ? cached : undefined;
		let root: Root;
		if (prefix !== undefined) {
			root = parse(source.slice(prefix.offset), file);
			if (hasDefinitions(root)) return parse(source, file);
			shiftPositions(root, prefix.offset, prefix.line - 1);
			if (root.position) root.position.start = { line: 1, column: 1, offset: 0 };
			root.children.unshift(...prefix.children.map(cloneMdastNode));
		} else {
			root = parse(source, file);
			if (hasDefinitions(root)) return root;
		}

		for (let index = root.children.length - 1; index >= 0; index--) {
			const node = root.children[index];
			if (node?.type !== "code") continue;
			const start = node.position?.start.offset;
			const end = node.position?.end.offset;
			if (start === undefined || end === undefined) continue;
			if (prefix !== undefined && end < prefix.offset) break;
			const value = source.slice(start, end);
			const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(value)?.[1];
			if (opening === undefined) continue;
			const lastLine = value.slice(value.lastIndexOf("\n") + 1);
			const closing = new RegExp(`^ {0,3}${opening[0]}{${opening.length},}[ \\t]*$`);
			const separator = /^\n[ \t]*\n/.exec(source.slice(end))?.[0];
			if (!closing.test(lastLine) || separator === undefined) continue;
			const offset = end + separator.length;
			cached = {
				source: source.slice(0, offset),
				offset,
				line: (node.position?.end.line ?? 0) + 2,
				children: root.children.slice(0, index + 1).map(cloneMdastNode),
			};
			break;
		}
		return root;
	};
}

/** One per streaming message: its cache belongs to that message's text as it grows. */
export function incrementalMarkdown(): Plugin<[], Root> {
	let parser: Parser | undefined;
	return function () {
		const original = this.parser;
		if (original === undefined) return;
		parser ??= incrementalParser((source, file) => original(source, file) as Root);
		const parseDocument = parser;
		let documentParsed = false;
		this.parser = (source, file) => {
			if (documentParsed) return original(source, file);
			documentParsed = true;
			return parseDocument(source, file);
		};
	};
}

// Definitions, footnotes, raw HTML, container directives and display math can tie blocks together.
const documentWide = /^ {0,3}(?:\[[^\]\n]+\]:|<[A-Za-z!?/]|:::|\$\$)|\[\^/m;
const fenceOpener = /^ {0,3}(`{3,}|~{3,})/;
// After a blank line these still continue the previous block: a list item or indented content.
const continuation = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;

interface StreamBlockCheckpoint {
	readonly source: string;
	/** Sealed completed blocks (everything before the last block). */
	readonly sealed: readonly string[];
	/** Byte offset in `source` where the last (mutable) block starts. */
	readonly tailStart: number;
	/** Complete list `[...sealed, tail]` ready for rendering. */
	readonly blocks: readonly string[];
}

/**
 * Incremental O(tail) block splitter for streaming markdown.
 * When `text` appends to `prev.source`, only the tail starting at `prev.tailStart` is scanned,
 * preserving exact block string references for every sealed block.
 */
function splitMarkdownBlocksIncremental(
	text: string,
	prev: StreamBlockCheckpoint | null,
): StreamBlockCheckpoint | null {
	const canResume = prev !== null && text.length >= prev.source.length && text.startsWith(prev.source);
	if (canResume) {
		if (text.length === prev.source.length) return prev;
		// Check only the newly appended slice (plus line start) for CR and document-wide syntax.
		if (text.indexOf("\r", prev.source.length) !== -1) return null;
		const checkFrom = Math.max(0, prev.source.lastIndexOf("\n") + 1);
		if (documentWide.test(text.slice(checkFrom))) return null;
	} else if (text.includes("\r") || documentWide.test(text)) {
		return null;
	}

	const sealed: string[] = canResume ? [...prev.sealed] : [];
	let blockStart = canResume ? prev.tailStart : 0;
	let pos = blockStart;
	let fence: string | null = null;
	let afterBlankLine = false;

	const len = text.length;
	while (pos <= len) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? len : nl;
		const line = text.slice(pos, lineEnd);

		const opener = fenceOpener.exec(line)?.[1];
		if (fence !== null) {
			if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) {
				fence = null;
			}
		} else if (line.trim() === "") {
			afterBlankLine = true;
		} else {
			if (afterBlankLine && pos > blockStart && !continuation.test(line)) {
				sealed.push(text.slice(blockStart, pos));
				blockStart = pos;
			}
			afterBlankLine = false;
			fence = opener ?? null;
		}

		if (nl === -1) break;
		pos = nl + 1;
	}

	const tail = text.slice(blockStart);
	const blocks = [...sealed, tail];
	return { source: text, sealed, tailStart: blockStart, blocks };
}

// Cross-remount prefix checkpoint cache so switching tabs or scrolling back resumes at the last sealed block.
const MAX_CACHED_STREAMS = 8;
const MAX_CACHED_PREFIX_CHARS = 512_000;
const sharedCheckpoints: StreamBlockCheckpoint[] = [];

function findSharedCheckpoint(text: string): StreamBlockCheckpoint | null {
	for (let i = sharedCheckpoints.length - 1; i >= 0; i--) {
		const cp = sharedCheckpoints[i]!;
		if (text.length >= cp.source.length && text.startsWith(cp.source)) return cp;
	}
	return null;
}

function saveSharedCheckpoint(cp: StreamBlockCheckpoint): void {
	if (cp.sealed.length === 0 || cp.source.length > MAX_CACHED_PREFIX_CHARS) return;
	for (let i = sharedCheckpoints.length - 1; i >= 0; i--) {
		if (cp.source.startsWith(sharedCheckpoints[i]!.source)) {
			sharedCheckpoints.splice(i, 1);
			break;
		}
	}
	sharedCheckpoints.push(cp);
	if (sharedCheckpoints.length > MAX_CACHED_STREAMS) sharedCheckpoints.shift();
}

/** Stateful O(tail) block splitter for one streaming Markdown instance (React-Compiler friendly). */
export function createBlockSplitter(): (text: string) => readonly string[] | null {
	let checkpoint: StreamBlockCheckpoint | null = null;
	return (text: string) => {
		const seed = checkpoint !== null && text.startsWith(checkpoint.source) ? checkpoint : findSharedCheckpoint(text);
		checkpoint = splitMarkdownBlocksIncremental(text, seed);
		if (checkpoint !== null) saveSharedCheckpoint(checkpoint);
		return checkpoint?.blocks ?? null;
	};
}
