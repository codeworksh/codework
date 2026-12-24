import type { FilesReadOutput } from "@codeworksh/contract";
import { AlertCircle, BookOpen, ChevronLeft, ChevronRight, FileText, Presentation, Table2 } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../../lib/utils";
import { formatBytes } from "../data";
import { toolButton } from "../FileTabs";
import { base64ToBytes, officeSubkindOf, previewChoiceButton } from "../previewKind";

interface DocBlock {
	readonly kind: "heading" | "paragraph" | "table";
	readonly text?: string;
	readonly rows?: ReadonlyArray<ReadonlyArray<string>>;
}

interface SheetData {
	readonly name: string;
	readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

interface SlideData {
	readonly number: number;
	readonly lines: ReadonlyArray<string>;
}

interface ChapterData {
	readonly title: string;
	readonly blocks: ReadonlyArray<DocBlock>;
}

type ParsedOffice =
	| { readonly kind: "document"; readonly blocks: ReadonlyArray<DocBlock> }
	| { readonly kind: "workbook"; readonly sheets: ReadonlyArray<SheetData> }
	| { readonly kind: "presentation"; readonly slides: ReadonlyArray<SlideData> }
	| { readonly kind: "book"; readonly title: string; readonly chapters: ReadonlyArray<ChapterData> };

const decoder = new TextDecoder("utf-8");

function readXml(files: Record<string, Uint8Array>, path: string): Document | null {
	const bytes = files[path];
	if (bytes === undefined) return null;
	return new DOMParser().parseFromString(decoder.decode(bytes), "application/xml");
}

function textOf(el: Element): string {
	return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function colRefToIndex(ref: string): number {
	const letters = /^([A-Z]+)/i.exec(ref)?.[1]?.toUpperCase() ?? "";
	let idx = 0;
	for (let i = 0; i < letters.length; i++) idx = idx * 26 + (letters.charCodeAt(i) - 64);
	return Math.max(0, idx - 1);
}

function parseDocx(files: Record<string, Uint8Array>): ParsedOffice {
	const doc = readXml(files, "word/document.xml");
	if (doc === null) throw new Error("Missing word/document.xml");
	const body = doc.getElementsByTagNameNS("*", "body")[0];
	const blocks: DocBlock[] = [];
	if (body !== undefined) {
		for (const child of Array.from(body.children)) {
			const local = child.localName;
			if (local === "p") {
				const txt = textOf(child);
				if (txt === "") continue;
				const pStyle = child.getElementsByTagNameNS("*", "pStyle")[0]?.getAttribute("w:val") ?? "";
				blocks.push({ kind: /heading|title/i.test(pStyle) ? "heading" : "paragraph", text: txt });
			} else if (local === "tbl") {
				const rows = Array.from(child.getElementsByTagNameNS("*", "tr")).map((tr) =>
					Array.from(tr.getElementsByTagNameNS("*", "tc")).map((tc) => textOf(tc)),
				);
				if (rows.length > 0) blocks.push({ kind: "table", rows });
			}
		}
	}
	return { kind: "document", blocks };
}

function parseOdt(files: Record<string, Uint8Array>): ParsedOffice {
	const doc = readXml(files, "content.xml");
	if (doc === null) throw new Error("Missing content.xml");
	const body = doc.getElementsByTagNameNS("*", "text")[0];
	const blocks: DocBlock[] = [];
	if (body !== undefined) {
		for (const child of Array.from(body.children)) {
			const local = child.localName;
			if (local === "h" || local === "p") {
				const txt = textOf(child);
				if (txt !== "") blocks.push({ kind: local === "h" ? "heading" : "paragraph", text: txt });
			} else if (local === "table") {
				const rows = Array.from(child.getElementsByTagNameNS("*", "table-row")).map((tr) =>
					Array.from(tr.getElementsByTagNameNS("*", "table-cell")).map((tc) => textOf(tc)),
				);
				if (rows.length > 0) blocks.push({ kind: "table", rows });
			}
		}
	}
	return { kind: "document", blocks };
}

function parseXlsx(files: Record<string, Uint8Array>): ParsedOffice {
	const sharedDoc = readXml(files, "xl/sharedStrings.xml");
	const shared = sharedDoc ? Array.from(sharedDoc.getElementsByTagNameNS("*", "si")).map((si) => textOf(si)) : [];
	const wbDoc = readXml(files, "xl/workbook.xml");
	const relsDoc = readXml(files, "xl/_rels/workbook.xml.rels");
	const relMap = new Map<string, string>();
	if (relsDoc !== null) {
		for (const rel of Array.from(relsDoc.getElementsByTagNameNS("*", "Relationship"))) {
			const id = rel.getAttribute("Id");
			const target = rel.getAttribute("Target");
			if (id !== null && target !== null) relMap.set(id, target.replace(/^\/+/, ""));
		}
	}

	const sheetNodes = wbDoc ? Array.from(wbDoc.getElementsByTagNameNS("*", "sheet")) : [];
	const sheets: SheetData[] = [];

	sheetNodes.forEach((node, idx) => {
		const name = node.getAttribute("name") ?? `Sheet ${idx + 1}`;
		const rId =
			node.getAttribute("r:id") ??
			node.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
		const target = (rId !== null ? relMap.get(rId) : undefined) ?? `worksheets/sheet${idx + 1}.xml`;
		const xmlPath = target.startsWith("xl/") ? target : `xl/${target}`;
		const sheetDoc = readXml(files, xmlPath);
		if (sheetDoc === null) return;
		const rows: string[][] = [];
		for (const rowEl of Array.from(sheetDoc.getElementsByTagNameNS("*", "row")).slice(0, 1000)) {
			const cells: string[] = [];
			for (const cEl of Array.from(rowEl.getElementsByTagNameNS("*", "c"))) {
				const ref = cEl.getAttribute("r") ?? "";
				const colIdx = ref !== "" ? colRefToIndex(ref) : cells.length;
				if (colIdx >= 50) continue;
				const type = cEl.getAttribute("t");
				const v = cEl.getElementsByTagNameNS("*", "v")[0]?.textContent ?? "";
				const value =
					type === "s" ? (shared[Number.parseInt(v, 10)] ?? "") : type === "inlineStr" ? textOf(cEl) : v;
				while (cells.length <= colIdx) cells.push("");
				cells[colIdx] = value;
			}
			rows.push(cells);
		}
		const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
		for (const r of rows) while (r.length < maxCols) r.push("");
		sheets.push({ name, rows });
	});

	return { kind: "workbook", sheets };
}

function parseOds(files: Record<string, Uint8Array>): ParsedOffice {
	const doc = readXml(files, "content.xml");
	if (doc === null) throw new Error("Missing content.xml");
	const tables = Array.from(doc.getElementsByTagNameNS("*", "table"));
	const sheets: SheetData[] = tables.map((tbl, idx) => {
		const name = tbl.getAttribute("table:name") ?? `Sheet ${idx + 1}`;
		const rows: string[][] = [];
		for (const tr of Array.from(tbl.getElementsByTagNameNS("*", "table-row")).slice(0, 1000)) {
			const cells: string[] = [];
			for (const tc of Array.from(tr.getElementsByTagNameNS("*", "table-cell"))) {
				const repeat = Math.min(
					20,
					Number.parseInt(tc.getAttribute("table:number-columns-repeated") ?? "1", 10) || 1,
				);
				const val = textOf(tc);
				for (let k = 0; k < repeat && cells.length < 50; k++) cells.push(val);
			}
			if (cells.some((c) => c !== "")) rows.push(cells);
		}
		const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
		for (const r of rows) while (r.length < maxCols) r.push("");
		return { name, rows };
	});
	return { kind: "workbook", sheets };
}

function parsePptx(files: Record<string, Uint8Array>): ParsedOffice {
	const slidePaths = Object.keys(files)
		.filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
		.sort((a, b) => {
			const na = Number.parseInt(/slide(\d+)\.xml/i.exec(a)?.[1] ?? "0", 10);
			const nb = Number.parseInt(/slide(\d+)\.xml/i.exec(b)?.[1] ?? "0", 10);
			return na - nb;
		});
	const slides: SlideData[] = slidePaths.map((p, idx) => {
		const doc = readXml(files, p);
		const lines = doc
			? Array.from(doc.getElementsByTagNameNS("*", "p"))
					.map((el) => textOf(el))
					.filter((line) => line !== "")
			: [];
		return { number: idx + 1, lines };
	});
	return { kind: "presentation", slides };
}

function parseOdp(files: Record<string, Uint8Array>): ParsedOffice {
	const doc = readXml(files, "content.xml");
	if (doc === null) throw new Error("Missing content.xml");
	const pages = Array.from(doc.getElementsByTagNameNS("*", "page"));
	const slides: SlideData[] = pages.map((page, idx) => ({
		number: idx + 1,
		lines: Array.from(page.getElementsByTagNameNS("*", "p"))
			.map((el) => textOf(el))
			.filter((line) => line !== ""),
	}));
	return { kind: "presentation", slides };
}

function parseEpub(files: Record<string, Uint8Array>): ParsedOffice {
	const container = readXml(files, "META-INF/container.xml");
	const rootfile = container?.getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path");
	if (!rootfile) throw new Error("Missing EPUB container rootfile.");
	const opf = readXml(files, rootfile);
	if (opf === null) throw new Error("Missing EPUB OPF package.");
	const baseDir = rootfile.includes("/") ? rootfile.slice(0, rootfile.lastIndexOf("/") + 1) : "";
	const title = opf.getElementsByTagNameNS("*", "title")[0]?.textContent?.trim() || "EPUB";

	const manifest = new Map<string, string>();
	for (const item of Array.from(opf.getElementsByTagNameNS("*", "item"))) {
		const id = item.getAttribute("id");
		const href = item.getAttribute("href");
		if (id && href) manifest.set(id, `${baseDir}${href}`);
	}

	const spineRefs = Array.from(opf.getElementsByTagNameNS("*", "itemref"))
		.map((ref) => ref.getAttribute("idref"))
		.filter((id): id is string => id !== null);

	const chapters: ChapterData[] = [];
	for (const [idx, idref] of spineRefs.entries()) {
		const path = manifest.get(idref);
		if (!path || files[path] === undefined) continue;
		const htmlDoc = new DOMParser().parseFromString(decoder.decode(files[path]!), "text/html");
		const heading = htmlDoc.querySelector("h1, h2, h3, title")?.textContent?.trim() || `Chapter ${idx + 1}`;
		const blocks: DocBlock[] = [];
		for (const el of Array.from(htmlDoc.body.querySelectorAll("h1, h2, h3, h4, p, li, blockquote"))) {
			const txt = textOf(el);
			if (txt === "") continue;
			blocks.push({
				kind: /^H[1-4]$/.test(el.tagName) ? "heading" : "paragraph",
				text: el.tagName === "LI" ? `• ${txt}` : txt,
			});
		}
		if (blocks.length > 0) chapters.push({ title: heading, blocks });
	}

	return { kind: "book", title, chapters };
}

export function OfficePreview({ data }: { readonly data: FilesReadOutput }) {
	const [parsed, setParsed] = useState<ParsedOffice | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [sheetIdx, setSheetIdx] = useState(0);
	const [chapterIdx, setChapterIdx] = useState(0);

	const subkind = officeSubkindOf(data.path);

	useEffect(() => {
		let cancelled = false;
		setParsed(null);
		setError(null);
		setSheetIdx(0);
		setChapterIdx(0);

		void import("fflate").then(({ unzipSync }) => {
			if (cancelled) return;
			try {
				const files = unzipSync(base64ToBytes(data.content));
				switch (subkind) {
					case "docx":
						setParsed(parseDocx(files));
						break;
					case "odt":
						setParsed(parseOdt(files));
						break;
					case "xlsx":
						setParsed(parseXlsx(files));
						break;
					case "ods":
						setParsed(parseOds(files));
						break;
					case "pptx":
						setParsed(parsePptx(files));
						break;
					case "odp":
						setParsed(parseOdp(files));
						break;
					case "epub":
						setParsed(parseEpub(files));
						break;
					default:
						setError("Unsupported document format.");
				}
			} catch (err) {
				setError(err instanceof Error ? err.message : "Could not read document.");
			}
		});

		return () => {
			cancelled = true;
		};
	}, [data.content, subkind]);

	if (error !== null) {
		return (
			<div
				role="status"
				className="flex h-full flex-col items-center justify-center gap-2 p-6 text-xs text-destructive"
			>
				<AlertCircle className="size-5" aria-hidden />
				<p className="max-w-md text-center">{error}</p>
			</div>
		);
	}

	if (parsed === null) {
		return (
			<div className="flex h-full items-center justify-center p-6 text-xs text-ink-muted">Reading document…</div>
		);
	}

	if (parsed.kind === "workbook") {
		const activeSheet = parsed.sheets[sheetIdx];
		return (
			<div className="flex h-full min-h-0 flex-col">
				<div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-edge/60 px-2 text-xs text-ink-muted tabular-nums select-none [scrollbar-width:none]">
					<Table2 className="me-1 size-3.5 shrink-0" aria-hidden />
					{parsed.sheets.map((sheet, idx) => (
						<button
							key={sheet.name}
							type="button"
							aria-pressed={idx === sheetIdx}
							className={previewChoiceButton}
							onClick={() => setSheetIdx(idx)}
						>
							<span className={cn("rounded-sm px-1.5 py-1", idx === sheetIdx && "bg-selection")}>
								{sheet.name}
							</span>
						</button>
					))}
					<span className="ms-auto shrink-0 px-1.5 whitespace-nowrap">{formatBytes(data.size)}</span>
				</div>
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-color:var(--cw-scrollbar)_transparent]">
					{activeSheet === undefined || activeSheet.rows.length === 0 ? (
						<p className="p-6 text-xs text-ink-muted">Sheet is empty.</p>
					) : (
						<table className="min-w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
							<tbody>
								{activeSheet.rows.map((row, rIdx) => (
									<tr
										key={rIdx}
										className={cn(
											rIdx === 0 ? "bg-frame-top font-medium text-ink" : "even:bg-ink/[0.025] text-ink",
										)}
									>
										<td className="w-10 border-r border-b border-edge/40 px-2 py-1 text-right font-mono text-[11px] text-ink-muted">
											{rIdx + 1}
										</td>
										{row.map((val, cIdx) => (
											<td
												key={cIdx}
												className="max-w-72 min-w-20 border-r border-b border-edge/40 px-2.5 py-1 align-top break-words whitespace-pre-wrap"
											>
												{val}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					)}
				</div>
			</div>
		);
	}

	if (parsed.kind === "presentation") {
		return (
			<div className="flex h-full min-h-0 flex-col">
				<div className="flex h-10 shrink-0 items-center justify-between border-b border-edge/60 px-3 text-xs text-ink-muted tabular-nums select-none">
					<span className="inline-flex items-center gap-1.5">
						<Presentation className="size-3.5" aria-hidden />
						{parsed.slides.length} {parsed.slides.length === 1 ? "slide" : "slides"}
					</span>
					<span>{formatBytes(data.size)}</span>
				</div>
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain p-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="mx-auto max-w-3xl space-y-4">
						{parsed.slides.map((slide) => (
							<section key={slide.number} className="rounded-lg border border-edge bg-frame-top p-5">
								<div className="mb-2 font-mono text-[11px] text-ink-muted tabular-nums">
									Slide {slide.number}
								</div>
								{slide.lines.length === 0 ? (
									<p className="text-xs text-ink-muted">No text content on this slide.</p>
								) : (
									<div className="space-y-2 text-sm text-ink">
										{slide.lines.map((line, i) => (
											<p key={i} className={i === 0 ? "text-base font-semibold" : "text-ink-secondary"}>
												{line}
											</p>
										))}
									</div>
								)}
							</section>
						))}
					</div>
				</div>
			</div>
		);
	}

	if (parsed.kind === "book") {
		const chapter = parsed.chapters[chapterIdx];
		return (
			<div className="flex h-full min-h-0 flex-col">
				<div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-edge/60 px-2 text-xs text-ink-muted tabular-nums select-none">
					<BookOpen className="size-3.5 shrink-0" aria-hidden />
					{parsed.chapters.length > 0 ? (
						<select
							aria-label="Book chapter"
							value={chapterIdx}
							onChange={(e) => setChapterIdx(Number(e.target.value))}
							className="h-7 min-w-0 max-w-60 truncate rounded-md border border-edge bg-frame-top px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							{parsed.chapters.map((ch, idx) => (
								<option key={idx} value={idx}>
									{ch.title}
								</option>
							))}
						</select>
					) : (
						<span className="truncate">{parsed.title}</span>
					)}
					<div className="ms-auto flex shrink-0 items-center">
						<button
							type="button"
							className={toolButton}
							aria-label="Previous chapter"
							disabled={chapterIdx <= 0}
							onClick={() => setChapterIdx((i) => Math.max(0, i - 1))}
						>
							<ChevronLeft className="size-4" aria-hidden />
						</button>
						<button
							type="button"
							className={toolButton}
							aria-label="Next chapter"
							disabled={chapterIdx >= parsed.chapters.length - 1}
							onClick={() => setChapterIdx((i) => Math.min(parsed.chapters.length - 1, i + 1))}
						>
							<ChevronRight className="size-4" aria-hidden />
						</button>
					</div>
				</div>
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="mx-auto max-w-2xl space-y-3 text-sm leading-relaxed text-ink">
						{chapter?.blocks.map((block, idx) =>
							block.kind === "heading" ? (
								<h2 key={idx} className="pt-2 text-base font-semibold text-ink">
									{block.text}
								</h2>
							) : (
								<p key={idx} className="text-ink-secondary">
									{block.text}
								</p>
							),
						)}
					</div>
				</div>
			</div>
		);
	}

	// Document (.docx / .odt)
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between border-b border-edge/60 px-3 text-xs text-ink-muted tabular-nums select-none">
				<span className="inline-flex items-center gap-1.5">
					<FileText className="size-3.5" aria-hidden />
					{(subkind ?? "doc").toUpperCase()} document
				</span>
				<span>{formatBytes(data.size)}</span>
			</div>
			<div className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
				<div className="mx-auto max-w-3xl space-y-3 text-sm leading-relaxed text-ink">
					{parsed.blocks.length === 0 ? (
						<p className="text-xs text-ink-muted">No readable text in document.</p>
					) : (
						parsed.blocks.map((block, idx) =>
							block.kind === "heading" ? (
								<h2 key={idx} className="pt-2 text-base font-semibold text-ink">
									{block.text}
								</h2>
							) : block.kind === "table" && block.rows !== undefined ? (
								<div key={idx} className="overflow-x-auto rounded-md border border-edge/60">
									<table className="w-full border-separate border-spacing-0 text-left text-xs">
										<tbody>
											{block.rows.map((row, rIdx) => (
												<tr key={rIdx} className="even:bg-ink/[0.025]">
													{row.map((cell, cIdx) => (
														<td
															key={cIdx}
															className="border-r border-b border-edge/40 px-2.5 py-1.5 align-top"
														>
															{cell}
														</td>
													))}
												</tr>
											))}
										</tbody>
									</table>
								</div>
							) : (
								<p key={idx} className="whitespace-pre-wrap text-ink-secondary">
									{block.text}
								</p>
							),
						)
					)}
				</div>
			</div>
		</div>
	);
}
