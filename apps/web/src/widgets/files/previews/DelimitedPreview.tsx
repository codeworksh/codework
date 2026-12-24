import type { FilesReadOutput } from "@codeworksh/contract";
import { type ReactNode, useMemo, useState } from "react";

import { cn } from "../../../lib/utils";
import { formatBytes } from "../data";
import { extOf, previewChoiceButton } from "../previewKind";

const MAX_ROWS = 5_000;
const MAX_COLS = 100;

interface ParsedTable {
	readonly headers: ReadonlyArray<string>;
	readonly rows: ReadonlyArray<ReadonlyArray<string>>;
	readonly rowTruncated: boolean;
	readonly colTruncated: boolean;
}

/** RFC 4180 delimiter-separated parser supporting quoted fields, escaped quotes, and CRLF/LF. */
function parseDelimited(input: string, delimiter: "," | "\t"): ParsedTable {
	const rawRows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let inQuotes = false;
	let rowTruncated = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (input[i + 1] === '"') {
					cell += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				cell += ch;
			}
			continue;
		}
		if (ch === '"' && cell.length === 0) {
			inQuotes = true;
			continue;
		}
		if (ch === delimiter) {
			row.push(cell);
			cell = "";
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && input[i + 1] === "\n") i++;
			row.push(cell);
			rawRows.push(row);
			row = [];
			cell = "";
			if (rawRows.length > MAX_ROWS) {
				rowTruncated = true;
				break;
			}
			continue;
		}
		cell += ch;
	}
	if (!rowTruncated && (cell.length > 0 || row.length > 0)) {
		row.push(cell);
		rawRows.push(row);
	}

	if (rawRows.length === 0) {
		return { headers: [], rows: [], rowTruncated: false, colTruncated: false };
	}

	let maxWidth = 0;
	for (const r of rawRows) if (r.length > maxWidth) maxWidth = r.length;
	const colTruncated = maxWidth > MAX_COLS;
	const width = Math.min(maxWidth, MAX_COLS);

	const pad = (r: string[]): ReadonlyArray<string> => {
		const sliced = r.slice(0, width);
		while (sliced.length < width) sliced.push("");
		return sliced;
	};

	const headers = pad(rawRows[0]!);
	const rows = rawRows.slice(1).map(pad);
	return { headers, rows, rowTruncated, colTruncated };
}

export function DelimitedPreview({
	data,
	renderSource,
}: {
	readonly data: FilesReadOutput;
	readonly renderSource: (content: string) => ReactNode;
}) {
	const [source, setSource] = useState(false);
	const delimiter = extOf(data.path) === "tsv" || data.mime === "text/tab-separated-values" ? "\t" : ",";
	const parsed = useMemo(
		() => (source ? null : parseDelimited(data.content, delimiter)),
		[data.content, delimiter, source],
	);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-edge/60 px-1.5 text-xs text-ink-muted tabular-nums select-none">
				<div role="group" aria-label="Table view" className="flex shrink-0 items-center">
					{(["Table", "Source"] as const).map((label, idx) => {
						const active = source === (idx === 1);
						return (
							<button
								key={label}
								type="button"
								aria-pressed={active}
								className={previewChoiceButton}
								onClick={() => setSource(idx === 1)}
							>
								<span className={cn("rounded-sm px-1.5 py-1", active && "bg-selection")}>{label}</span>
							</button>
						);
					})}
				</div>
				<span className="truncate px-1.5 whitespace-nowrap">
					{parsed !== null
						? `${parsed.rows.length.toLocaleString()} rows · ${parsed.headers.length} cols`
						: formatBytes(data.size ?? data.content.length)}
				</span>
			</div>
			{source ? (
				renderSource(data.content)
			) : parsed === null || parsed.headers.length === 0 ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">Empty table</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col">
					{(parsed.rowTruncated || parsed.colTruncated || data.truncated) && (
						<div className="shrink-0 border-b border-edge/60 bg-warning/8 px-3 py-1 text-2xs text-warning">
							Showing first {parsed.rows.length.toLocaleString()} rows × {parsed.headers.length} columns.
						</div>
					)}
					<div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-color:var(--cw-scrollbar)_transparent]">
						<table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
							<thead className="sticky top-0 z-10 bg-frame-top text-ink">
								<tr>
									<th
										scope="col"
										className="w-10 border-r border-b border-edge/60 px-2.5 py-1.5 text-right font-mono text-[11px] font-normal text-ink-muted"
									>
										#
									</th>
									{parsed.headers.map((col, colIdx) => (
										<th
											key={colIdx}
											scope="col"
											className="max-w-72 truncate border-r border-b border-edge/60 px-2.5 py-1.5 font-medium whitespace-nowrap"
										>
											{col || `Column ${colIdx + 1}`}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{parsed.rows.map((cells, rowIdx) => (
									<tr key={rowIdx} className="even:bg-ink/[0.025] hover:bg-selection-subtle">
										<td className="border-r border-b border-edge/40 px-2.5 py-1 text-right font-mono text-[11px] text-ink-muted">
											{rowIdx + 1}
										</td>
										{cells.map((val, colIdx) => (
											<td
												key={colIdx}
												className="max-w-80 border-r border-b border-edge/40 px-2.5 py-1 align-top text-ink break-words whitespace-pre-wrap"
											>
												{val}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</div>
			)}
		</div>
	);
}
