import type { VtRow } from "@codeworksh/vt";
import type { CellRange } from "./renderer";

export interface TerminalLinkHit {
	readonly kind: "url" | "path";
	readonly target: string;
	readonly line?: number | undefined;
	readonly column?: number | undefined;
	readonly range: CellRange;
}

const LINK_PATTERN =
	/(https?:\/\/[^\s"'<>()[\]]+|(?:\/|\.{1,2}\/|[A-Za-z0-9_@.-]+\/)[A-Za-z0-9_@./-]+\.[A-Za-z0-9]{1,12}(?::(\d+)(?::(\d+))?)?)/g;

const trimTrailingPunctuation = (raw: string): string => raw.replace(/[.,;:!?)]+$/, "");

/** Finds a URL or file path (with optional `:line:col`) at `(col, row)`, joining soft-wrapped lines. */
export function findTerminalLinkAt(
	rows: ReadonlyArray<VtRow>,
	col: number,
	row: number,
	osc8Uri?: string | null,
): TerminalLinkHit | null {
	if (osc8Uri !== null && osc8Uri !== undefined && osc8Uri.length > 0) {
		const isUrl = /^https?:\/\//i.test(osc8Uri);
		return {
			kind: isUrl ? "url" : "path",
			target: osc8Uri,
			range: { start: { col, row }, end: { col, row } },
		};
	}

	const current = rows[row];
	if (current === undefined || current.cells.length === 0) return null;

	// Join soft-wrapped logical line around `row`.
	let startRow = row;
	while (startRow > 0 && rows[startRow - 1]?.wrapsToNext) startRow -= 1;
	let endRow = row;
	while (endRow < rows.length - 1 && rows[endRow]?.wrapsToNext) endRow += 1;

	const segments: Array<{ readonly rowIdx: number; readonly startOffset: number; readonly text: string }> = [];
	let joined = "";
	let cursorOffset = -1;
	for (let r = startRow; r <= endRow; r++) {
		const vr = rows[r]!;
		const rowText = vr.cells.map((c) => (c.text.length > 0 ? c.text : " ")).join("");
		const startOffset = joined.length;
		if (r === row) {
			let local = 0;
			for (let c = 0; c < Math.min(col, vr.cells.length); c++) {
				local += vr.cells[c]!.text.length > 0 ? vr.cells[c]!.text.length : 1;
			}
			cursorOffset = startOffset + local;
		}
		segments.push({ rowIdx: r, startOffset, text: rowText });
		joined += rowText;
	}

	if (cursorOffset < 0) return null;

	const posForOffset = (offset: number): { readonly col: number; readonly row: number } => {
		for (let i = segments.length - 1; i >= 0; i--) {
			const seg = segments[i]!;
			if (offset >= seg.startOffset) {
				return { row: seg.rowIdx, col: Math.max(0, offset - seg.startOffset) };
			}
		}
		return { row, col };
	};

	LINK_PATTERN.lastIndex = 0;
	for (const match of joined.matchAll(LINK_PATTERN)) {
		const idx = match.index;
		const cleaned = trimTrailingPunctuation(match[0]);
		if (cleaned.length === 0) continue;
		const endIdx = idx + cleaned.length - 1;
		if (cursorOffset < idx || cursorOffset > endIdx) continue;

		const isUrl = /^https?:\/\//i.test(cleaned);
		if (isUrl) {
			return {
				kind: "url",
				target: cleaned,
				range: { start: posForOffset(idx), end: posForOffset(endIdx) },
			};
		}
		const lineMatch = /:(\d+)(?::(\d+))?$/.exec(cleaned);
		const filePath = lineMatch ? cleaned.slice(0, lineMatch.index) : cleaned;
		return {
			kind: "path",
			target: filePath,
			...(lineMatch?.[1] === undefined ? {} : { line: Number(lineMatch[1]) }),
			...(lineMatch?.[2] === undefined ? {} : { column: Number(lineMatch[2]) }),
			range: { start: posForOffset(idx), end: posForOffset(endIdx) },
		};
	}

	return null;
}
