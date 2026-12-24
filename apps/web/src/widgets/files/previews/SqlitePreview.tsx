import type { FilesReadOutput } from "@codeworksh/contract";
import { AlertCircle, ChevronLeft, ChevronRight, Database } from "lucide-react";
import type { Database as SqlJsDatabase } from "sql.js";
import sqlWasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { useEffect, useMemo, useState } from "react";

import { formatBytes } from "../data";
import { toolButton } from "../FileTabs";
import { base64ToBytes } from "../previewKind";

const PAGE_SIZE = 50;
const MAX_CELL_CHARS = 1024;

interface TableMeta {
	readonly name: string;
	readonly count: number;
}

interface PageResult {
	readonly columns: ReadonlyArray<string>;
	readonly rows: ReadonlyArray<ReadonlyArray<string | { readonly blobBytes: number }>>;
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function SqlitePreview({ data }: { readonly data: FilesReadOutput }) {
	const [db, setDb] = useState<SqlJsDatabase | null>(null);
	const [tables, setTables] = useState<ReadonlyArray<TableMeta>>([]);
	const [activeTable, setActiveTable] = useState("");
	const [page, setPage] = useState(0);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		let opened: SqlJsDatabase | undefined;
		setDb(null);
		setTables([]);
		setActiveTable("");
		setPage(0);
		setError(null);

		void import("sql.js").then(async ({ default: initSqlJs }) => {
			try {
				const SQL = await initSqlJs({ locateFile: () => sqlWasmUrl });
				if (cancelled) return;
				const bytes = base64ToBytes(data.content);
				const database = new SQL.Database(bytes);
				opened = database;

				const res = database.exec(
					"SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
				);
				const names = (res[0]?.values ?? []).map((row) => String(row[0] ?? ""));
				const metas: TableMeta[] = names.map((name) => {
					try {
						const countRes = database.exec(`SELECT COUNT(*) FROM ${quoteIdent(name)}`);
						const count = Number(countRes[0]?.values[0]?.[0] ?? 0);
						return { name, count };
					} catch {
						return { name, count: 0 };
					}
				});

				if (cancelled) {
					database.close();
					return;
				}
				setDb(database);
				setTables(metas);
				if (metas[0] !== undefined) setActiveTable(metas[0].name);
			} catch (err) {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : "Could not open SQLite database.");
				}
			}
		});

		return () => {
			cancelled = true;
			opened?.close();
		};
	}, [data.content]);

	const activeMeta = tables.find((t) => t.name === activeTable);

	const pageData = useMemo<PageResult | null>(() => {
		if (db === null || activeTable === "") return null;
		try {
			const res = db.exec(`SELECT * FROM ${quoteIdent(activeTable)} LIMIT ${PAGE_SIZE} OFFSET ${page * PAGE_SIZE}`);
			const first = res[0];
			if (first === undefined) {
				const pragma = db.exec(`PRAGMA table_info(${quoteIdent(activeTable)})`);
				const cols = (pragma[0]?.values ?? []).map((r) => String(r[1] ?? ""));
				return { columns: cols, rows: [] };
			}
			const columns = first.columns.slice(0, 50);
			const rows = first.values.map((rawRow) =>
				rawRow.slice(0, 50).map((cell) => {
					if (cell === null || cell === undefined) return "NULL";
					if (cell instanceof Uint8Array) return { blobBytes: cell.byteLength };
					const str = String(cell);
					return str.length > MAX_CELL_CHARS ? `${str.slice(0, MAX_CELL_CHARS)}…` : str;
				}),
			);
			return { columns, rows };
		} catch {
			return null;
		}
	}, [db, activeTable, page]);

	const totalRows = activeMeta?.count ?? 0;
	const hasPrev = page > 0;
	const hasNext = (page + 1) * PAGE_SIZE < totalRows;

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center gap-1.5 overflow-hidden border-b border-edge/60 px-2 text-xs text-ink-muted tabular-nums select-none">
				<Database className="size-3.5 shrink-0" aria-hidden />
				{tables.length > 0 ? (
					<select
						aria-label="Database table"
						value={activeTable}
						onChange={(e) => {
							setActiveTable(e.target.value);
							setPage(0);
						}}
						className="h-7 min-w-0 max-w-56 truncate rounded-md border border-edge bg-frame-top px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						{tables.map((t) => (
							<option key={t.name} value={t.name}>
								{t.name} ({t.count.toLocaleString()})
							</option>
						))}
					</select>
				) : (
					<span className="truncate">
						{error !== null ? "SQLite" : db === null ? "Loading SQLite…" : "No tables"}
					</span>
				)}
				{activeMeta !== undefined && (
					<div className="ms-auto flex shrink-0 items-center">
						<span className="hidden px-1.5 whitespace-nowrap @sm:inline">
							{totalRows === 0
								? "0 rows"
								: `${(page * PAGE_SIZE + 1).toLocaleString()}–${Math.min(totalRows, (page + 1) * PAGE_SIZE).toLocaleString()} of ${totalRows.toLocaleString()}`}
						</span>
						<button
							type="button"
							className={toolButton}
							aria-label="Previous rows"
							disabled={!hasPrev}
							onClick={() => setPage((p) => Math.max(0, p - 1))}
						>
							<ChevronLeft className="size-4" aria-hidden />
						</button>
						<button
							type="button"
							className={toolButton}
							aria-label="Next rows"
							disabled={!hasNext}
							onClick={() => setPage((p) => p + 1)}
						>
							<ChevronRight className="size-4" aria-hidden />
						</button>
					</div>
				)}
			</div>

			{error !== null ? (
				<div
					role="status"
					className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-destructive"
				>
					<AlertCircle className="size-5" aria-hidden />
					<p className="max-w-md text-center">{error}</p>
				</div>
			) : db === null ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">
					Loading SQLite database ({formatBytes(data.size)})…
				</div>
			) : pageData === null || tables.length === 0 ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">
					This database has no readable tables.
				</div>
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<table className="min-w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
						<thead className="sticky top-0 z-10 bg-frame-top text-ink">
							<tr>
								{pageData.columns.map((col) => (
									<th
										key={col}
										scope="col"
										className="border-r border-b border-edge/60 px-2.5 py-1.5 font-medium whitespace-nowrap"
									>
										{col}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{pageData.rows.map((row, rIdx) => (
								<tr key={rIdx} className="even:bg-ink/[0.025] hover:bg-selection-subtle">
									{row.map((cell, cIdx) => (
										<td
											key={cIdx}
											className="max-w-80 min-w-24 border-r border-b border-edge/40 px-2.5 py-1 align-top break-words whitespace-pre-wrap text-ink"
										>
											{typeof cell === "string" ? (
												cell === "NULL" ? (
													<span className="text-ink-muted italic">NULL</span>
												) : (
													cell
												)
											) : (
												<span className="font-mono text-[11px] text-ink-muted">
													[blob: {cell.blobBytes.toLocaleString()} bytes]
												</span>
											)}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
					{pageData.rows.length === 0 && <p className="p-6 text-xs text-ink-muted">Table is empty.</p>}
				</div>
			)}
		</div>
	);
}
