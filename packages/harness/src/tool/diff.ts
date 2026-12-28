import * as Diff from "diff";

/**
 * Exact-text replacement and diff rendering for the edit tool. Matching tries
 * the exact text first, then a fuzzy form that forgives what models commonly get
 * wrong (trailing whitespace, smart quotes, Unicode dashes and spaces) while
 * writing back the file's own bytes for every line no edit touched.
 */

export interface Edit {
	readonly oldText: string;
	readonly newText: string;
}

export const normalizeToLF = (text: string): string => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to `originalContent` itself.
 * Text outside the replaced ranges keeps its bytes, including its line endings. Line breaks in
 * the new text get the line ending of the line where the replaced range starts. The result,
 * normalized to LF, equals the replacements applied to the normalized content.
 */
export const applyReplacementsToOriginal = (
	originalContent: string,
	replacements: ReadonlyArray<TextReplacement>,
): string => {
	// Only CRLF changes length when normalizing: the LF of the n-th CRLF (at original offset p) is at
	// p - n in the normalized text. Adding the number of CRLFs before a normalized offset gives the
	// original offset, and a range that covers that LF covers the whole CRLF.
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};

	const parts: Array<string> = [];
	let endsWithCr = false;
	const push = (part: string): void => {
		if (part.length === 0) return;
		// A CR before a seam and an LF after it would merge into one CRLF line break, for example a kept
		// lone CR followed by inserted text that starts with LF, or both sides of a deleted range. Adding
		// an LF turns the CR into a CRLF of its own, so the written file has the line breaks the diff shows.
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = getLineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
};

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that of the line before
 * for an unterminated last line. A lone CR only counts in files without any LF (classic Mac
 * line endings); elsewhere it is more likely a control character inside a line.
 */
const getLineEndingAt = (content: string, offset: number): "\r\n" | "\n" | "\r" => {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
};

/** Strip a UTF-8 BOM if present; the BOM is written back after editing. */
export const stripBom = (content: string): { bom: string; text: string } =>
	content.startsWith("﻿") ? { bom: "﻿", text: content.slice(1) } : { bom: "", text: content };

/**
 * The form both sides are compared in when the exact text is not found:
 * NFKC, no trailing whitespace per line, ASCII quotes, dashes and spaces.
 */
const normalizeForFuzzyMatch = (text: string): string =>
	text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[‘’‚‛]/g, "'")
		.replace(/[“”„‟]/g, '"')
		.replace(/[‐‑‒–—―−]/g, "-")
		.replace(/[  -   　]/g, " ");

const splitLinesWithEndings = (content: string): Array<string> => content.match(/[^\n]*\n|[^\n]+/g) ?? [];

interface LineSpan {
	readonly start: number;
	readonly end: number;
}

/** Replacement of `matchLength` characters at `matchIndex` with `newText`. */
export interface TextReplacement {
	readonly matchIndex: number;
	readonly matchLength: number;
	readonly newText: string;
}

interface MatchedEdit extends TextReplacement {
	readonly editIndex: number;
}

const getLineSpans = (content: string): Array<LineSpan> => {
	let offset = 0;
	return splitLinesWithEndings(content).map((line) => {
		const span = { start: offset, end: offset + line.length };
		offset = span.end;
		return span;
	});
};

const getReplacementLineRange = (lines: ReadonlyArray<LineSpan>, replacement: TextReplacement) => {
	const replacementStart = replacement.matchIndex;
	const replacementEnd = replacement.matchIndex + replacement.matchLength;
	const startLine = lines.findIndex((line) => replacementStart >= line.start && replacementStart < line.end);
	if (startLine === -1) throw new Error("Replacement range is outside the base content.");
	let endLine = startLine;
	while (endLine < lines.length && lines[endLine]!.end < replacementEnd) endLine++;
	if (endLine >= lines.length) throw new Error("Replacement range is outside the base content.");
	return { startLine, endLine: endLine + 1 };
};

const applyReplacements = (content: string, replacements: ReadonlyArray<TextReplacement>, offset = 0): string => {
	let result = content;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const replacement = replacements[i]!;
		const matchIndex = replacement.matchIndex - offset;
		result =
			result.substring(0, matchIndex) + replacement.newText + result.substring(matchIndex + replacement.matchLength);
	}
	return result;
};

/**
 * Turn replacements matched against `baseContent` (a normalized view of
 * `originalContent`) into replacements of `originalContent` that keep
 * unchanged line blocks from the original. Each replacement is widened to the
 * lines it touches and rewritten from the normalized base; all other lines keep
 * their original text. The replacement ranges drive this, so duplicate
 * normalized lines cannot be aligned to the wrong occurrence.
 */
const widenReplacementsToLines = (
	originalContent: string,
	baseContent: string,
	replacements: ReadonlyArray<TextReplacement>,
): Array<TextReplacement> => {
	const originalLines = getLineSpans(originalContent);
	const baseLines = getLineSpans(baseContent);
	if (originalLines.length !== baseLines.length) {
		throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	}

	const groups: Array<{ startLine: number; endLine: number; replacements: Array<TextReplacement> }> = [];
	for (const replacement of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
		const range = getReplacementLineRange(baseLines, replacement);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.replacements.push(replacement);
			continue;
		}
		groups.push({ ...range, replacements: [replacement] });
	}

	return groups.map((group) => {
		const groupStartOffset = baseLines[group.startLine]!.start;
		const groupEndOffset = baseLines[group.endLine - 1]!.end;
		const originalStart = originalLines[group.startLine]!.start;
		return {
			matchIndex: originalStart,
			matchLength: originalLines[group.endLine - 1]!.end - originalStart,
			newText: applyReplacements(
				baseContent.slice(groupStartOffset, groupEndOffset),
				group.replacements,
				groupStartOffset,
			),
		};
	});
};

export interface FuzzyMatchResult {
	readonly found: boolean;
	/** Where the match starts, in `contentForReplacement`. */
	readonly index: number;
	readonly matchLength: number;
	readonly usedFuzzyMatch: boolean;
	/** The original content for an exact match; its fuzzy-normalized form for a fuzzy one. */
	readonly contentForReplacement: string;
}

/** Find `oldText`, exactly first, then in fuzzy-normalized space. */
const fuzzyFindText = (content: string, oldText: string): FuzzyMatchResult => {
	const exactIndex = content.indexOf(oldText);
	if (exactIndex !== -1) {
		return {
			found: true,
			index: exactIndex,
			matchLength: oldText.length,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}
	const fuzzyContent = normalizeForFuzzyMatch(content);
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);
	if (fuzzyIndex === -1) {
		return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false, contentForReplacement: content };
	}
	return {
		found: true,
		index: fuzzyIndex,
		matchLength: fuzzyOldText.length,
		usedFuzzyMatch: true,
		contentForReplacement: fuzzyContent,
	};
};

const countOccurrences = (content: string, oldText: string): number =>
	normalizeForFuzzyMatch(content).split(normalizeForFuzzyMatch(oldText)).length - 1;

const notFound = (path: string, editIndex: number, totalEdits: number) =>
	totalEdits === 1
		? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
		: `Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`;

const duplicate = (path: string, editIndex: number, totalEdits: number, occurrences: number) =>
	totalEdits === 1
		? `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
		: `Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`;

const emptyOldText = (path: string, editIndex: number, totalEdits: number) =>
	totalEdits === 1
		? `oldText must not be empty in ${path}.`
		: `edits[${editIndex}].oldText must not be empty in ${path}.`;

const noChange = (path: string, totalEdits: number) =>
	totalEdits === 1
		? `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
		: `No changes made to ${path}. The replacements produced identical content.`;

export interface AppliedEditsResult {
	readonly baseContent: string;
	readonly newContent: string;
	/** Sorted replacements of `baseContent` that turn it into `newContent`. */
	readonly replacements: ReadonlyArray<TextReplacement>;
}

/**
 * Apply exact-text replacements to LF-normalized content. Every edit is matched
 * against the same original, then applied last to first so offsets stay valid.
 * If any edit needs fuzzy matching, all run in fuzzy space and only the touched
 * lines are written from it. Throws, with the message the model reads, when an
 * edit is empty, missing, ambiguous, overlapping, or changes nothing.
 */
export const applyEditsToNormalizedContent = (
	normalizedContent: string,
	edits: ReadonlyArray<Edit>,
	path: string,
): AppliedEditsResult => {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));
	normalizedEdits.forEach((edit, i) => {
		if (edit.oldText.length === 0) throw new Error(emptyOldText(path, i, normalizedEdits.length));
	});

	const usedFuzzyMatch = normalizedEdits.some((edit) => fuzzyFindText(normalizedContent, edit.oldText).usedFuzzyMatch);
	const replacementBaseContent = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;

	const matchedEdits: Array<MatchedEdit> = normalizedEdits.map((edit, i) => {
		const match = fuzzyFindText(replacementBaseContent, edit.oldText);
		if (!match.found) throw new Error(notFound(path, i, normalizedEdits.length));
		const occurrences = countOccurrences(replacementBaseContent, edit.oldText);
		if (occurrences > 1) throw new Error(duplicate(path, i, normalizedEdits.length, occurrences));
		return { editIndex: i, matchIndex: match.index, matchLength: match.matchLength, newText: edit.newText };
	});

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < matchedEdits.length; i++) {
		const previous = matchedEdits[i - 1]!;
		const current = matchedEdits[i]!;
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}

	const replacements: ReadonlyArray<TextReplacement> = usedFuzzyMatch
		? widenReplacementsToLines(normalizedContent, replacementBaseContent, matchedEdits)
		: matchedEdits;
	const newContent = applyReplacements(normalizedContent, replacements);
	if (normalizedContent === newContent) throw new Error(noChange(path, normalizedEdits.length));
	return { baseContent: normalizedContent, newContent, replacements };
};

/** A standard unified patch. */
export const generateUnifiedPatch = (path: string, oldContent: string, newContent: string, contextLines = 4): string =>
	Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
	});

/** Number of lines as `text.split("\n").length` counts them, without building the array. */
const countLines = (text: string): number => countLineFeeds(text, 0, text.length) + 1;

const countLineFeeds = (text: string, start: number, end: number): number => {
	let count = 0;
	for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
		count++;
	}
	return count;
};

/** Format jsdiff line parts as display diff lines, numbering from the given 1-based old and new lines. */
const formatDisplayDiff = (
	parts: ReadonlyArray<Diff.ChangeObject<string>>,
	oldStartLine: number,
	newStartLine: number,
	lineNumWidth: number,
	contextLines: number,
): { output: Array<string>; firstChangedLine: number | undefined } => {
	const output: Array<string> = [];
	const numbered = (prefix: string, lineNum: number, line: string) =>
		`${prefix}${String(lineNum).padStart(lineNumWidth, " ")} ${line}`;
	const ellipsis = ` ${"".padStart(lineNumWidth, " ")} ...`;

	let oldLineNum = oldStartLine;
	let newLineNum = newStartLine;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;

	parts.forEach((part, i) => {
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();

		if (part.added || part.removed) {
			firstChangedLine ??= newLineNum;
			for (const line of raw) {
				if (part.added) output.push(numbered("+", newLineNum++, line));
				else output.push(numbered("-", oldLineNum++, line));
			}
			lastWasChange = true;
			return;
		}

		const context = (lines: ReadonlyArray<string>) => {
			for (const line of lines) {
				output.push(numbered(" ", oldLineNum, line));
				oldLineNum++;
				newLineNum++;
			}
		};
		const skip = (count: number) => {
			output.push(ellipsis);
			oldLineNum += count;
			newLineNum += count;
		};
		const next = parts[i + 1];
		const hasTrailingChange = next !== undefined && (next.added || next.removed);

		if (lastWasChange && hasTrailingChange) {
			if (raw.length <= contextLines * 2) context(raw);
			else {
				context(raw.slice(0, contextLines));
				skip(raw.length - contextLines * 2);
				context(raw.slice(raw.length - contextLines));
			}
		} else if (lastWasChange) {
			context(raw.slice(0, contextLines));
			if (raw.length > contextLines) skip(raw.length - contextLines);
		} else if (hasTrailingChange) {
			const skipped = Math.max(0, raw.length - contextLines);
			if (skipped > 0) skip(skipped);
			context(raw.slice(skipped));
		} else {
			oldLineNum += raw.length;
			newLineNum += raw.length;
		}
		lastWasChange = false;
	});

	return { output, firstChangedLine };
};

/**
 * A display diff with line numbers and `contextLines` of context around each
 * change, plus the first changed line in the new file.
 */
export const generateDiffString = (
	oldContent: string,
	newContent: string,
	contextLines = 4,
): { diff: string; firstChangedLine: number | undefined } => {
	const lineNumWidth = String(Math.max(countLines(oldContent), countLines(newContent))).length;
	const { output, firstChangedLine } = formatDisplayDiff(
		Diff.diffLines(oldContent, newContent),
		1,
		1,
		lineNumWidth,
		contextLines,
	);
	return { diff: output.join("\n"), firstChangedLine };
};

/** Display diff and unified patch of an edit, as returned in the edit tool's details. */
export interface EditDiff {
	readonly diff: string;
	readonly patch: string;
	readonly firstChangedLine: number | undefined;
}

/**
 * Unchanged lines diffed on each side of a replacement. Well above the 4 context lines shown, so jsdiff
 * aligns a change within its window as it would over the whole file.
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/** Matching ranges of the old and new contents around one or more replacements: offsets and 0-based first lines. */
interface DiffWindow {
	oldStart: number;
	oldEnd: number;
	oldLine: number;
	newStart: number;
	newEnd: number;
	newLine: number;
}

/** Start of the line that contains `offset`. */
const lineStartBefore = (text: string, offset: number): number =>
	// lastIndexOf treats a negative position as 0 and would find a line feed at offset 0.
	offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;

/** Whole-line windows with margin around the replacements, which are sorted and disjoint; overlapping windows merge. */
const getDiffWindows = (baseContent: string, replacements: ReadonlyArray<TextReplacement>): Array<DiffWindow> => {
	const windows: Array<DiffWindow> = [];
	// Offset and line deltas of the replacements before the current one, and a line-counting cursor.
	let offsetDelta = 0;
	let lineDelta = 0;
	let cursorOffset = 0;
	let cursorLine = 0;
	for (const replacement of replacements) {
		const matchEnd = replacement.matchIndex + replacement.matchLength;
		let start = lineStartBefore(baseContent, replacement.matchIndex);
		for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i++) {
			start = lineStartBefore(baseContent, start - 1);
		}
		let end = matchEnd;
		for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i++) {
			const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
			end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
		}
		const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
		const replacementLineDelta =
			countLineFeeds(replacement.newText, 0, replacement.newText.length) -
			countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
		const previous = windows.at(-1);
		if (previous && start <= previous.oldEnd) {
			previous.oldEnd = Math.max(previous.oldEnd, end);
			previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
		} else {
			cursorLine += countLineFeeds(baseContent, cursorOffset, start);
			cursorOffset = start;
			windows.push({
				oldStart: start,
				oldEnd: end,
				oldLine: cursorLine,
				newStart: start + offsetDelta,
				newEnd: end + offsetDelta + replacementOffsetDelta,
				newLine: cursorLine + lineDelta,
			});
		}
		offsetDelta += replacementOffsetDelta;
		lineDelta += replacementLineDelta;
	}
	return windows;
};

/**
 * Diff an edit only around its replacements, so time and memory follow the size of the change instead of
 * the file. The result matches generateDiffString and generateUnifiedPatch over the whole contents, except
 * that jsdiff may align runs of repeated lines differently within a window.
 */
export const generateEditDiff = (
	path: string,
	baseContent: string,
	newContent: string,
	replacements: ReadonlyArray<TextReplacement>,
	contextLines = 4,
): EditDiff => {
	const lineNumWidth = String(Math.max(countLines(baseContent), countLines(newContent))).length;
	const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
	const output: Array<string> = [];
	const hunks: Array<Diff.StructuredPatchHunk> = [];
	let firstChangedLine: number | undefined;
	for (const window of getDiffWindows(baseContent, replacements)) {
		const oldText = baseContent.slice(window.oldStart, window.oldEnd);
		const newText = newContent.slice(window.newStart, window.newEnd);
		const shown = formatDisplayDiff(
			Diff.diffLines(oldText, newText),
			window.oldLine + 1,
			window.newLine + 1,
			lineNumWidth,
			contextLines,
		);
		firstChangedLine ??= shown.firstChangedLine;
		// Both windows around a run of unchanged lines mark it as skipped; the whole-file diff shows one marker.
		if (output.at(-1) === skipMarker && shown.output[0] === skipMarker) shown.output.shift();
		// A loop, not push(...lines): spreading a replacement of many lines overflows the call stack.
		for (const line of shown.output) output.push(line);
		const patch = Diff.structuredPatch(path, path, oldText, newText, undefined, undefined, { context: contextLines });
		for (const hunk of patch.hunks) {
			hunks.push({ ...hunk, oldStart: hunk.oldStart + window.oldLine, newStart: hunk.newStart + window.newLine });
		}
	}
	const patch = Diff.formatPatch(
		{ oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
		Diff.FILE_HEADERS_ONLY,
	);
	return { diff: output.join("\n"), patch, firstChangedLine };
};
