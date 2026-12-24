import type { FilesReadOutput } from "@codeworksh/contract";
import { AlertCircle, ChevronLeft, File as FileIcon, Folder } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { formatBytes } from "../data";
import { toolButton } from "../FileTabs";
import { ImagePreview } from "../ImagePreview";
import { basenamePosix } from "../navigation";
import { base64ToBytes, classifyPreview, extOf } from "../previewKind";

interface ArchiveEntry {
	readonly path: string;
	readonly size: number;
	readonly isDir: boolean;
	readonly bytes?: Uint8Array<ArrayBuffer>;
}

/** Minimal POSIX / USTAR tar archive reader (512-byte headers). */
function parseTar(bytes: Uint8Array): ReadonlyArray<ArchiveEntry> {
	const decoder = new TextDecoder("utf-8");
	const entries: ArchiveEntry[] = [];
	let offset = 0;
	while (offset + 512 <= bytes.length) {
		const header = bytes.subarray(offset, offset + 512);
		if (header.every((b) => b === 0)) break;
		const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
		const prefix = decoder.decode(header.subarray(345, 500)).replace(/\0.*$/, "");
		const sizeOctal = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
		const size = sizeOctal === "" ? 0 : Number.parseInt(sizeOctal, 8) || 0;
		const typeFlag = header[156];
		const fullPath = (prefix ? `${prefix}/${name}` : name).replace(/^\.\//, "").replace(/^\/+/, "");
		offset += 512;
		const dataSlice = bytes.subarray(offset, Math.min(bytes.length, offset + size));
		offset += Math.ceil(size / 512) * 512;
		if (fullPath === "" || typeFlag === 120 || typeFlag === 103) continue; // skip PAX headers
		const isDir = typeFlag === 53 || fullPath.endsWith("/");
		const clean = fullPath.replace(/\/+$/, "");
		if (clean === "") continue;
		const copy = new Uint8Array(new ArrayBuffer(dataSlice.length));
		copy.set(dataSlice);
		entries.push({ path: clean, size, isDir, ...(isDir ? {} : { bytes: copy }) });
	}
	return entries;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

interface FolderRow {
	readonly name: string;
	readonly fullPath: string;
	readonly isDir: boolean;
	readonly size: number;
	readonly entry?: ArchiveEntry;
}

function listFolder(entries: ReadonlyArray<ArchiveEntry>, folder: string): ReadonlyArray<FolderRow> {
	const prefix = folder === "" ? "" : `${folder}/`;
	const dirs = new Map<string, FolderRow>();
	const files: FolderRow[] = [];

	for (const entry of entries) {
		if (prefix !== "" && !entry.path.startsWith(prefix)) continue;
		const rest = entry.path.slice(prefix.length);
		if (rest === "") continue;
		const slash = rest.indexOf("/");
		if (slash >= 0) {
			const dirName = rest.slice(0, slash);
			if (!dirs.has(dirName)) {
				dirs.set(dirName, { name: dirName, fullPath: `${prefix}${dirName}`, isDir: true, size: 0 });
			}
		} else if (entry.isDir) {
			if (!dirs.has(rest)) {
				dirs.set(rest, { name: rest, fullPath: entry.path, isDir: true, size: 0 });
			}
		} else {
			files.push({ name: rest, fullPath: entry.path, isDir: false, size: entry.size, entry });
		}
	}

	return [
		...Array.from(dirs.values()).sort((a, b) => a.name.localeCompare(b.name)),
		...files.sort((a, b) => a.name.localeCompare(b.name)),
	];
}

export function ArchivePreview({
	data,
	renderSource,
}: {
	readonly data: FilesReadOutput;
	readonly renderSource: (path: string, content: string) => ReactNode;
}) {
	const [entries, setEntries] = useState<ReadonlyArray<ArchiveEntry> | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [folder, setFolder] = useState("");
	const [selected, setSelected] = useState<ArchiveEntry | null>(null);

	useEffect(() => {
		let cancelled = false;
		setEntries(null);
		setError(null);
		setFolder("");
		setSelected(null);

		void import("fflate").then(({ gunzipSync, unzipSync }) => {
			if (cancelled) return;
			try {
				const raw = base64ToBytes(data.content);
				const ext = extOf(data.path);
				if (ext === "zip" || ext === "jar") {
					const unzipped = unzipSync(raw);
					const list: ArchiveEntry[] = [];
					for (const [rawPath, fileBytes] of Object.entries(unzipped)) {
						const isDir = rawPath.endsWith("/");
						const clean = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
						if (clean === "") continue;
						const copy = new Uint8Array(new ArrayBuffer(fileBytes.length));
						copy.set(fileBytes);
						list.push({ path: clean, size: copy.length, isDir, ...(isDir ? {} : { bytes: copy }) });
					}
					setEntries(list);
					return;
				}
				if (ext === "tar") {
					setEntries(parseTar(raw));
					return;
				}
				if (ext === "tgz" || data.path.toLowerCase().endsWith(".tar.gz")) {
					const inflated = gunzipSync(raw);
					setEntries(parseTar(inflated));
					return;
				}
				if (ext === "gz") {
					const inflated = gunzipSync(raw);
					const innerName = basenamePosix(data.path).replace(/\.gz$/i, "") || "content";
					const copy = new Uint8Array(new ArrayBuffer(inflated.length));
					copy.set(inflated);
					setEntries([{ path: innerName, size: copy.length, isDir: false, bytes: copy }]);
					return;
				}
				setError("Unsupported archive format.");
			} catch (err) {
				setError(err instanceof Error ? err.message : "Could not read archive.");
			}
		});

		return () => {
			cancelled = true;
		};
	}, [data.content, data.path]);

	const rows = useMemo(() => (entries === null ? [] : listFolder(entries, folder)), [entries, folder]);

	const selectedPreview = useMemo(() => {
		if (selected === null || selected.bytes === undefined) return null;
		const desc = classifyPreview(selected.path);
		if (desc.kind === "image") {
			return {
				kind: "image" as const,
				readData: {
					path: selected.path,
					encoding: "base64" as const,
					content: bytesToBase64(selected.bytes),
					size: selected.size,
					mime: desc.mime,
					binary: true,
					truncated: false,
				} satisfies FilesReadOutput,
			};
		}
		const sample = selected.bytes.subarray(0, Math.min(8192, selected.bytes.length));
		if (sample.includes(0)) return { kind: "binary" as const };
		const capped = selected.bytes.subarray(0, Math.min(1_048_576, selected.bytes.length));
		return { kind: "text" as const, text: new TextDecoder("utf-8").decode(capped) };
	}, [selected]);

	const canGoUp = selected !== null || folder !== "";
	const goUp = () => {
		if (selected !== null) {
			setSelected(null);
			return;
		}
		const idx = folder.lastIndexOf("/");
		setFolder(idx < 0 ? "" : folder.slice(0, idx));
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center gap-1 border-b border-edge/60 px-1.5 text-xs text-ink-muted tabular-nums select-none">
				<button
					type="button"
					className={toolButton}
					aria-label={selected !== null ? "Back to archive" : "Parent folder"}
					disabled={!canGoUp}
					onClick={goUp}
				>
					<ChevronLeft className="size-4" aria-hidden />
				</button>
				<span className="min-w-0 flex-1 truncate text-ink">
					{selected !== null ? selected.path : folder || basenamePosix(data.path)}
				</span>
				{entries !== null && (
					<span className="shrink-0 px-1.5 whitespace-nowrap">
						{entries.length} {entries.length === 1 ? "entry" : "entries"} · {formatBytes(data.size)}
					</span>
				)}
			</div>

			{error !== null ? (
				<div
					role="status"
					className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-destructive"
				>
					<AlertCircle className="size-5" aria-hidden />
					<span>{error}</span>
				</div>
			) : entries === null ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">Reading archive…</div>
			) : selected !== null && selectedPreview !== null ? (
				selectedPreview.kind === "image" ? (
					<ImagePreview
						data={selectedPreview.readData}
						renderSource={(text) => renderSource(selected.path, text)}
					/>
				) : selectedPreview.kind === "text" ? (
					<div className="min-h-0 flex-1 overflow-auto">{renderSource(selected.path, selectedPreview.text)}</div>
				) : (
					<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">
						Only UTF-8 text and images can be opened inside an archive ({formatBytes(selected.size)}).
					</div>
				)
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
						<thead className="sticky top-0 z-10 bg-frame-top text-ink-muted">
							<tr>
								<th scope="col" className="border-b border-edge/60 px-3 py-1.5 font-medium">
									Name
								</th>
								<th scope="col" className="w-24 border-b border-edge/60 px-3 py-1.5 text-right font-medium">
									Size
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr key={`${row.isDir ? "d" : "f"}:${row.fullPath}`} className="hover:bg-selection-subtle">
									<td className="border-b border-edge/40">
										<button
											type="button"
											onClick={() => {
												if (row.isDir) setFolder(row.fullPath);
												else if (row.entry !== undefined) setSelected(row.entry);
											}}
											className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
										>
											{row.isDir ? (
												<Folder className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
											) : (
												<FileIcon className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
											)}
											<span className="truncate">{row.name}</span>
										</button>
									</td>
									<td className="border-b border-edge/40 px-3 py-1.5 text-right whitespace-nowrap text-ink-muted">
										{row.isDir ? "—" : formatBytes(row.size)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
					{rows.length === 0 && <p className="p-6 text-xs text-ink-muted">Empty folder.</p>}
				</div>
			)}
		</div>
	);
}
