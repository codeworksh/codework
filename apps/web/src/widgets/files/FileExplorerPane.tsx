import type { FilesFindOutput, SpaceChanges } from "@codeworksh/contract";
import type { FileTreeRowAttributes, FileTreeVisibleRow } from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import { CornerDownLeft, FoldVertical, Folder, Search, UnfoldVertical, X } from "lucide-react";
import {
	type KeyboardEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import {
	encodeFileMentionDragPayload,
	FILE_MENTION_DRAG_MIME,
	type DraggedFileMention,
} from "@/components/file-mention";
import { cn } from "../../lib/utils";
import { complete, directoryOf, filterFolders, leafOf, pastedPath } from "../../shell/paths";
import { buildGitStatusEntries, type FilesClient } from "./data";
import type { DirectoryStoreSnapshot, FileDirEntry } from "./directory";
import { FileGlyph, toolButton } from "./FileTabs";
import { isPathNavInput, joinPosix, type NavCommand, parseNavCommand, relativeInside } from "./navigation";

const WIDTH_KEY = "codework-files-tree-width";
const DEFAULT_WIDTH = 256;
const MIN_WIDTH = 160;
const MAX_WIDTH = 560;
const MAX_AUTO_EXPAND_DEPTH = 16;

function loadSavedWidth(): number {
	try {
		const raw = Number(localStorage.getItem(WIDTH_KEY));
		if (Number.isFinite(raw) && raw >= MIN_WIDTH && raw <= MAX_WIDTH) return raw;
	} catch {
		// Default width applies.
	}
	return DEFAULT_WIDTH;
}

function saveWidth(width: number): void {
	try {
		localStorage.setItem(WIDTH_KEY, String(Math.round(width)));
	} catch {
		// Ignore storage errors.
	}
}

const TREE_UNSAFE_CSS = `
:host {
	--trees-bg-override: var(--cw-frame);
	--trees-hover-bg-override: var(--cw-selection);
	--trees-bg-muted-override: var(--trees-hover-bg-override);
	--trees-selected-bg-override: var(--cw-selection-strong);
	--trees-selected-fg-override: var(--cw-ink);
	--trees-selected-focused-border-color-override: var(--cw-ring);
	--trees-status-added-override: var(--cw-success-foreground);
	--trees-status-deleted-override: var(--cw-danger-foreground);
	--trees-status-untracked-override: var(--cw-success-foreground);
	--trees-status-modified-override: var(--cw-info-foreground);
	--trees-git-added-color-override: var(--trees-status-added-override);
	--trees-git-deleted-color-override: var(--trees-status-deleted-override);
	--trees-git-untracked-color-override: var(--trees-status-untracked-override);
	--trees-git-modified-color-override: var(--trees-status-modified-override);
	--trees-search-bg-override: var(--cw-search-match-bg);
	--trees-search-fg-override: var(--cw-search-match-fg);
	--trees-fg-override: var(--cw-ink);
	--trees-fg-muted-override: var(--cw-ink-muted);
	--trees-border-color-override: var(--cw-edge);
	--trees-accent-override: var(--cw-ring);
	--trees-font-family-override: var(--font-sans);
	--trees-font-size-override: 12px;
}
@media (forced-colors: active) {
	:host {
		--trees-selected-bg-override: Highlight;
		--trees-selected-fg-override: HighlightText;
		--trees-selected-focused-border-color-override: HighlightText;
	}
}
[data-ignored="true"] {
	opacity: 0.56;
}
[data-symlink="true"] [data-item-label] {
	font-style: italic;
}
`;

export interface FileExplorerPaneProps {
	readonly rootPath: string;
	readonly spaceRoot: string;
	readonly sessionCwd: string;
	readonly selectedFile: string | null;
	readonly snapshot: DirectoryStoreSnapshot;
	readonly status: SpaceChanges | undefined;
	readonly client: FilesClient;
	readonly persistedExpanded: ReadonlyArray<string>;
	readonly onLoadDir: (dirKey: string, options?: { readonly force?: boolean }) => Promise<void>;
	readonly onSaveExpanded: (paths: ReadonlyArray<string>) => void;
	readonly onSelectFile: (absFilePath: string, pin?: boolean) => void;
	readonly onNavCommand: (command: NavCommand) => void;
	readonly focusSignal: number;
	/** Full-width mode when no file is selected yet, or overlay mode when container is narrow. */
	readonly mode: "full" | "side" | "overlay";
	readonly onCloseOverlay?: () => void;
}

export function FileExplorerPane({
	rootPath,
	spaceRoot,
	sessionCwd,
	selectedFile,
	snapshot,
	status,
	client,
	persistedExpanded,
	onLoadDir,
	onSaveExpanded,
	onSelectFile,
	onNavCommand,
	focusSignal,
	mode,
	onCloseOverlay,
}: FileExplorerPaneProps) {
	const [width, setWidth] = useState(loadSavedWidth);
	const [query, setQuery] = useState("");
	const [findResults, setFindResults] = useState<FilesFindOutput | null>(null);
	const [findLoading, setFindLoading] = useState(false);
	const [findError, setFindError] = useState<string | null>(null);
	const [activeMatchIdx, setActiveMatchIdx] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);

	// Focus search input when Mod+P (`files.quick-open`) fires.
	const lastSignalRef = useRef(mode === "overlay" ? -1 : focusSignal);
	useEffect(() => {
		if (focusSignal !== lastSignalRef.current) {
			lastSignalRef.current = focusSignal;
			inputRef.current?.focus();
			inputRef.current?.select();
		}
	}, [focusSignal]);

	const trimmedQuery = query.trim();
	const pathMode = trimmedQuery !== "" && isPathNavInput(trimmedQuery);
	const searchMode = trimmedQuery !== "" && !pathMode;

	// Build fast lookup maps for entry kind & ignored flag from current snapshot.
	const entryIndex = useMemo(() => {
		const map = new Map<string, FileDirEntry>();
		for (const [dirKey, entries] of snapshot.directories.entries()) {
			for (const entry of entries) {
				const rel = dirKey === "" ? entry.name : `${dirKey}/${entry.name}`;
				map.set(rel, entry);
			}
		}
		return map;
	}, [snapshot.directories]);

	const entryIndexRef = useRef(entryIndex);
	const rootPathRef = useRef(rootPath);
	const spaceRootRef = useRef(spaceRoot);
	const sessionCwdRef = useRef(sessionCwd);
	const onLoadDirRef = useRef(onLoadDir);
	const onSaveExpandedRef = useRef(onSaveExpanded);
	const onSelectFileRef = useRef(onSelectFile);
	useLayoutEffect(() => {
		entryIndexRef.current = entryIndex;
		rootPathRef.current = rootPath;
		spaceRootRef.current = spaceRoot;
		sessionCwdRef.current = sessionCwd;
		onLoadDirRef.current = onLoadDir;
		onSaveExpandedRef.current = onSaveExpanded;
		onSelectFileRef.current = onSelectFile;
	});

	// Track tree selection & active drag state so dragging a row to the composer never opens a preview tab.
	const dragStateRef = useRef<{
		selection: ReadonlyArray<string>;
		dragged: ReadonlyArray<string>;
	}>({ selection: [], dragged: [] });

	const mentionPathFor = useCallback((absPath: string): string => {
		const fromCwd = relativeInside(sessionCwdRef.current, absPath);
		if (fromCwd !== null && fromCwd !== "") return fromCwd;
		const fromSpace = relativeInside(spaceRootRef.current, absPath);
		if (fromSpace !== null && fromSpace !== "") return fromSpace;
		return absPath;
	}, []);

	// Single-child auto-expand tracker (capped at depth 16 to guard against symlink loops).
	const autoExpandDepthRef = useRef(new Map<string, number>());
	const syncingSelectionRef = useRef(false);
	const selectedFileRef = useRef(selectedFile);
	useLayoutEffect(() => {
		selectedFileRef.current = selectedFile;
	});

	const getRowAttributes = useCallback((row: FileTreeVisibleRow): FileTreeRowAttributes | undefined => {
		const key = row.path.endsWith("/") ? row.path.slice(0, -1) : row.path;
		const meta = entryIndexRef.current.get(key);
		if (meta === undefined) return undefined;
		if (!meta.ignored && meta.kind !== "symlink") return undefined;
		return {
			...(meta.ignored ? { "data-ignored": "true" } : {}),
			...(meta.kind === "symlink" ? { "data-symlink": "true" } : {}),
		};
	}, []);

	const { model } = useFileTree({
		paths: [],
		dragAndDrop: { canDrop: () => false },
		flattenEmptyDirectories: false,
		initialExpansion: "closed",
		stickyFolders: false,
		density: "compact",
		itemHeight: 26,
		unsafeCSS: TREE_UNSAFE_CSS,
		getRowAttributes,
		onExpandedChange: (rawPath, expanded) => {
			const dirKey = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
			const nextExpanded = model.getExpandedPaths().map((p) => (p.endsWith("/") ? p.slice(0, -1) : p));
			onSaveExpandedRef.current(nextExpanded);
			if (expanded) {
				autoExpandDepthRef.current.set(dirKey, 0);
				void onLoadDirRef.current(dirKey);
			} else {
				autoExpandDepthRef.current.delete(dirKey);
			}
		},
		onSelectionChange: (selectedPaths) => {
			dragStateRef.current.selection = selectedPaths;
			if (syncingSelectionRef.current || dragStateRef.current.dragged.length > 0) return;
			const picked = selectedPaths[selectedPaths.length - 1];
			if (picked === undefined) return;
			const clean = picked.endsWith("/") ? picked.slice(0, -1) : picked;
			const meta = entryIndexRef.current.get(clean);
			if (!meta || meta.kind === "directory") return;
			const abs = joinPosix(rootPathRef.current, clean);
			if (abs === selectedFileRef.current) return;
			onSelectFileRef.current(abs);
		},
	});

	// Sync DirectoryStoreSnapshot into @pierre/trees model shallow-first using native replaceChildren.
	const syncedRootRef = useRef<string | null>(null);
	const restoredExpandedRef = useRef(false);

	useEffect(() => {
		if (syncedRootRef.current !== snapshot.rootPath) {
			syncedRootRef.current = snapshot.rootPath;
			restoredExpandedRef.current = false;
			autoExpandDepthRef.current.clear();
			model.resetPaths([]);
		}

		const keys = Array.from(snapshot.directories.keys()).sort((a, b) => {
			const da = a === "" ? 0 : a.split("/").length;
			const db = b === "" ? 0 : b.split("/").length;
			return da - db || a.localeCompare(b);
		});

		for (const dirKey of keys) {
			const entries = snapshot.directories.get(dirKey);
			if (entries === undefined) continue;
			const paths: string[] = [];
			const unloadedDirectories: string[] = [];
			for (const entry of entries) {
				const childRel = dirKey === "" ? entry.name : `${dirKey}/${entry.name}`;
				if (entry.kind === "directory") {
					const dirPath = `${childRel}/`;
					paths.push(dirPath);
					if (!snapshot.directories.has(childRel)) {
						unloadedDirectories.push(dirPath);
					}
				} else {
					paths.push(childRel);
				}
			}
			try {
				model.replaceChildren(dirKey === "" ? null : `${dirKey}/`, {
					paths,
					unloadedDirectories,
				});
			} catch {
				// Ignore transient parent-not-yet-registered race during root transitions.
			}

			// Auto-expand single-child non-ignored directory chains up to depth 16.
			const autoDepth = autoExpandDepthRef.current.get(dirKey);
			if (autoDepth !== undefined && autoDepth < MAX_AUTO_EXPAND_DEPTH && entries.length === 1) {
				const only = entries[0]!;
				if (only.kind === "directory" && !only.ignored) {
					const nextKey = dirKey === "" ? only.name : `${dirKey}/${only.name}`;
					autoExpandDepthRef.current.delete(dirKey);
					autoExpandDepthRef.current.set(nextKey, autoDepth + 1);
					const item = model.getItem(`${nextKey}/`);
					if (item !== null && item.isDirectory() && "isExpanded" in item && !item.isExpanded()) {
						item.expand();
					}
					void onLoadDirRef.current(nextKey);
				} else {
					autoExpandDepthRef.current.delete(dirKey);
				}
			} else if (autoDepth !== undefined) {
				autoExpandDepthRef.current.delete(dirKey);
			}
		}

		// Restore persisted expanded paths once root & initial folders arrive.
		if (!restoredExpandedRef.current && snapshot.directories.has("") && persistedExpanded.length > 0) {
			const readyPaths = persistedExpanded.filter((rel) => snapshot.directories.has(rel)).map((rel) => `${rel}/`);
			if (readyPaths.length > 0) {
				model.setExpandedPaths(readyPaths);
			}
			if (persistedExpanded.every((rel) => snapshot.directories.has(rel) || snapshot.errors.has(rel))) {
				restoredExpandedRef.current = true;
			}
		}
	}, [model, snapshot, persistedExpanded]);

	// Keep tree selection synced with `selectedFile` without re-triggering onSelectionChange.
	const revealed = useRef<string | null>(null);
	useEffect(() => {
		if (rootPath !== snapshot.rootPath) return;
		const rel = selectedFile && relativeInside(rootPath, selectedFile);
		if (rel && revealed.current === rel) return;
		const item = rel ? model.getItem(rel) : null;
		revealed.current = item ? rel : null;
		if (item?.isSelected()) return;
		syncingSelectionRef.current = true;
		try {
			for (const path of model.getSelectedPaths()) model.getItem(path)?.deselect();
			if (!item || !rel) return;
			setQuery("");
			const parts = rel.split("/");
			for (let i = 1; i < parts.length; i++) {
				const folder = model.getItem(`${parts.slice(0, i).join("/")}/`);
				if (folder && "expand" in folder && !folder.isExpanded()) folder.expand();
			}
			item.select();
			model.scrollToPath(rel, { focus: false });
		} finally {
			syncingSelectionRef.current = false;
		}
	}, [model, rootPath, selectedFile, snapshot.rootPath, snapshot.version]);

	// Sync git status badges onto @pierre/trees.
	useEffect(() => {
		const entries = buildGitStatusEntries(status, spaceRoot, rootPath, snapshot.directories);
		model.setGitStatus(entries.length === 0 ? undefined : [...entries]);
	}, [model, status, spaceRoot, rootPath, snapshot.directories]);

	// Debounced fuzzy search via `files.find` when typing a non-path query.
	useEffect(() => {
		if (!searchMode) {
			setFindResults(null);
			setFindError(null);
			setFindLoading(false);
			setActiveMatchIdx(0);
			return;
		}
		let cancelled = false;
		setFindLoading(true);
		setFindError(null);
		const timer = setTimeout(() => {
			const under = relativeInside(spaceRoot, rootPath) ?? undefined;
			void client
				.find(trimmedQuery, {
					...(under === undefined || under === "" ? {} : { under }),
					limit: 100,
				})
				.then((outcome) => {
					if (cancelled) return;
					setFindLoading(false);
					if (outcome.ok) {
						setFindResults(outcome.data);
						setActiveMatchIdx(0);
					} else {
						setFindError(outcome.message);
					}
				});
		}, 120);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [searchMode, trimmedQuery, spaceRoot, rootPath, client]);

	// Expand All loaded non-ignored folders / Collapse All.
	const expandAll = useCallback(() => {
		const toExpand: string[] = [];
		for (const [dirKey, entries] of snapshot.directories.entries()) {
			for (const entry of entries) {
				if (entry.kind === "directory" && !entry.ignored) {
					const rel = dirKey === "" ? entry.name : `${dirKey}/${entry.name}`;
					toExpand.push(`${rel}/`);
					void onLoadDir(rel);
				}
			}
		}
		if (toExpand.length > 0) {
			model.setExpandedPaths(toExpand);
			onSaveExpanded(toExpand.map((p) => p.slice(0, -1)));
		}
	}, [snapshot.directories, model, onLoadDir, onSaveExpanded]);

	const collapseAll = useCallback(() => {
		model.setExpandedPaths([]);
		onSaveExpanded([]);
	}, [model, onSaveExpanded]);

	// Handle Tab completion (reusing shell/paths.ts) + Enter jump/open in the unified input.
	const onInputKeyDown = useCallback(
		(event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") {
				if (query !== "") {
					event.preventDefault();
					setQuery("");
				} else if (mode === "overlay" && onCloseOverlay !== undefined) {
					event.preventDefault();
					onCloseOverlay();
				}
				return;
			}

			if (searchMode && findResults !== null && findResults.matches.length > 0) {
				if (event.key === "ArrowDown") {
					event.preventDefault();
					setActiveMatchIdx((idx) => (idx + 1) % findResults.matches.length);
					return;
				}
				if (event.key === "ArrowUp") {
					event.preventDefault();
					setActiveMatchIdx((idx) => (idx - 1 + findResults.matches.length) % findResults.matches.length);
					return;
				}
				if (event.key === "Enter") {
					event.preventDefault();
					const match = findResults.matches[activeMatchIdx];
					if (match !== undefined) {
						const abs = joinPosix(spaceRoot, match.path);
						setQuery("");
						if (match.kind === "directory") onNavCommand({ kind: "jump", path: abs });
						else onSelectFile(abs);
					}
					return;
				}
			}

			if (event.key === "Tab" && !event.shiftKey && pathMode) {
				event.preventDefault();
				const dirPart = directoryOf(trimmedQuery);
				const leaf = leafOf(trimmedQuery);
				const listTarget = dirPart.startsWith("~") ? dirPart : joinPosix(rootPath, dirPart);
				void client.list(listTarget).then((outcome) => {
					if (!outcome.ok || inputRef.current?.value !== query) return;
					const folders = outcome.data.entries
						.filter((e) => e.kind === "directory")
						.map((e) => ({ name: e.name, path: joinPosix(outcome.data.path, e.name) }));
					const { visible } = filterFolders(folders, leaf);
					const done = complete(visible, leaf);
					if (done !== null) {
						setQuery(`${dirPart}${done.name}${done.done ? "/" : ""}`);
					}
				});
				return;
			}

			if (event.key === "Enter") {
				const cmd = parseNavCommand(query, rootPath);
				if (cmd !== null) {
					event.preventDefault();
					setQuery("");
					onNavCommand(cmd);
				}
			}
		},
		[
			query,
			mode,
			onCloseOverlay,
			searchMode,
			findResults,
			activeMatchIdx,
			spaceRoot,
			onNavCommand,
			onSelectFile,
			pathMode,
			trimmedQuery,
			rootPath,
			client,
		],
	);

	// Resizable handle (pointer drag + keyboard ArrowLeft/ArrowRight/Home/End).
	const onResizePointerDown = useCallback(
		(event: PointerEvent<HTMLDivElement>) => {
			event.preventDefault();
			const startX = event.clientX;
			const startWidth = width;
			const onMove = (moveEvent: globalThis.PointerEvent) => {
				// Drawer sits on the right side of the viewer, so dragging left widens it.
				const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + (startX - moveEvent.clientX)));
				setWidth(next);
			};
			const onUp = (upEvent: globalThis.PointerEvent) => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				const finalWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + (startX - upEvent.clientX)));
				saveWidth(finalWidth);
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
		},
		[width],
	);

	const onResizeKeyDown = useCallback(
		(event: KeyboardEvent<HTMLDivElement>) => {
			let next: number | null = null;
			if (event.key === "ArrowLeft") next = Math.min(MAX_WIDTH, width + 16);
			else if (event.key === "ArrowRight") next = Math.max(MIN_WIDTH, width - 16);
			else if (event.key === "Home") next = MIN_WIDTH;
			else if (event.key === "End") next = MAX_WIDTH;
			if (next !== null) {
				event.preventDefault();
				setWidth(next);
				saveWidth(next);
			}
		},
		[width],
	);

	const rootEntries = snapshot.directories.get("");
	const rootError = snapshot.errors.get("");
	const rootLoading = snapshot.loading.has("");
	const rootTruncated = snapshot.truncated.has("");

	const containerStyle =
		mode === "side"
			? { width: `${width}px`, maxWidth: "calc(100% - 256px)" }
			: mode === "overlay"
				? { width: `${Math.min(width, 320)}px`, maxWidth: "100%" }
				: undefined;

	return (
		<aside
			aria-label="File explorer"
			onKeyDown={(event) => {
				if (mode === "overlay" && event.key === "Escape" && !event.defaultPrevented) onCloseOverlay?.();
			}}
			style={containerStyle}
			className={
				mode === "full"
					? "flex min-h-0 flex-1 flex-col bg-frame"
					: mode === "overlay"
						? "absolute inset-y-0 right-0 z-20 flex min-h-0 flex-col bg-frame shadow-floating"
						: "relative flex min-h-0 shrink-0 flex-col border-l-(length:--cw-hairline) border-edge bg-frame"
			}
		>
			{mode === "side" && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize file explorer"
					aria-valuemin={MIN_WIDTH}
					aria-valuemax={MAX_WIDTH}
					aria-valuenow={Math.round(width)}
					tabIndex={0}
					onPointerDown={onResizePointerDown}
					onKeyDown={onResizeKeyDown}
					className="absolute inset-y-0 -left-1 z-10 w-2 touch-none cursor-col-resize outline-none after:absolute after:inset-y-0 after:left-1 after:w-px after:bg-transparent hover:after:bg-ring/50 focus-visible:after:bg-ring"
				/>
			)}

			<div className="@container/tools flex min-h-10 shrink-0 items-center pane-divider ps-2 pe-1 pointer-coarse:min-h-11 pointer-coarse:flex-wrap">
				<div className="relative flex min-w-0 flex-1 items-center">
					<Search className="pointer-events-none absolute left-1.5 size-3 text-ink-muted" aria-hidden />
					<input
						ref={inputRef}
						type="text"
						value={query}
						onChange={(event) => setQuery(pastedPath(query, event.target.value))}
						onKeyDown={onInputKeyDown}
						placeholder="Search files or / ~ .. -"
						aria-label="Filter files or jump to path"
						spellCheck={false}
						autoComplete="off"
						className="h-7 w-full min-w-0 touch-manipulation rounded-md bg-selection-subtle ps-6 pe-2 text-xs text-ellipsis text-ink placeholder:text-ink-muted hover:bg-selection focus-visible:outline-1 focus-visible:outline-ink-muted not-placeholder-shown:pe-8 pointer-coarse:h-11 pointer-coarse:text-base"
					/>
					{query !== "" && (
						<button
							type="button"
							onClick={() => {
								setQuery("");
								inputRef.current?.focus();
							}}
							aria-label="Clear search"
							className={cn(toolButton, "absolute end-0 my-0")}
						>
							<X className="size-3" aria-hidden />
						</button>
					)}
				</div>
				{!searchMode && !pathMode && (
					<>
						<button
							type="button"
							onClick={expandAll}
							aria-label="Expand loaded folders"
							title="Expand loaded folders"
							className={toolButton}
						>
							<UnfoldVertical className="size-3.5" aria-hidden />
						</button>
						<button
							type="button"
							onClick={collapseAll}
							aria-label="Collapse all folders"
							title="Collapse all folders"
							className={toolButton}
						>
							<FoldVertical className="size-3.5" aria-hidden />
						</button>
					</>
				)}
				{mode === "overlay" && onCloseOverlay !== undefined && (
					<button type="button" onClick={onCloseOverlay} aria-label="Close file tree" className={toolButton}>
						<X className="size-3.5" aria-hidden />
					</button>
				)}
			</div>

			{pathMode && (
				<div className="flex shrink-0 items-center justify-between gap-2 pane-divider bg-selection-subtle px-2.5 py-1 text-2xs text-ink-secondary">
					<span className="truncate">
						{trimmedQuery === "-"
							? "Jump to previous folder (cd -)"
							: trimmedQuery === "."
								? "Reset to session cwd"
								: `Jump to ${trimmedQuery}`}
					</span>
					<span className="inline-flex shrink-0 items-center gap-0.5 text-ink-muted">
						<CornerDownLeft className="size-2.5" aria-hidden /> Enter
					</span>
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-auto">
				{searchMode ? (
					<div className="p-1">
						{findLoading && findResults === null && (
							<p className="px-2 py-2 text-xs text-ink-muted">Searching…</p>
						)}
						{findError !== null && <p className="px-2 py-2 text-xs text-destructive">{findError}</p>}
						{findResults !== null && findResults.matches.length === 0 && !findLoading && (
							<p className="px-2 py-2 text-xs text-ink-muted">No matching files</p>
						)}
						{findResults?.matches.map((match, idx) => {
							const abs = joinPosix(spaceRoot, match.path);
							const active = idx === activeMatchIdx;
							return (
								<button
									key={`${match.kind}:${match.path}`}
									type="button"
									draggable
									onDragStart={(event) => {
										const mention: DraggedFileMention = {
											path: mentionPathFor(abs),
											kind: match.kind,
										};
										event.dataTransfer.setData(
											FILE_MENTION_DRAG_MIME,
											encodeFileMentionDragPayload([mention]),
										);
										event.dataTransfer.effectAllowed = "copyMove";
									}}
									onClick={() => {
										setQuery("");
										if (match.kind === "directory") onNavCommand({ kind: "jump", path: abs });
										else onSelectFile(abs);
									}}
									className={`flex h-7 w-full min-w-0 touch-manipulation items-center gap-2 rounded-md px-2 text-start text-xs outline-none pointer-coarse:h-11 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
										active ? "bg-selection-strong text-ink" : "text-ink hover:bg-selection"
									}`}
								>
									{match.kind === "directory" ? (
										<Folder className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
									) : (
										<FileGlyph path={abs} />
									)}
									<span title={match.path} className="truncate font-mono text-xs">
										{match.path}
									</span>
								</button>
							);
						})}
						{findResults?.partial && (
							<p className="px-2 py-1 text-2xs text-ink-muted">Index capped — refine query to narrow results.</p>
						)}
					</div>
				) : rootError !== undefined && rootEntries === undefined ? (
					<p className="p-3 text-xs text-destructive">{rootError}</p>
				) : rootLoading && rootEntries === undefined ? (
					<p className="p-3 text-xs text-ink-muted">Loading folder…</p>
				) : rootEntries !== undefined && rootEntries.length === 0 ? (
					<p className="p-3 text-xs text-ink-muted">Empty directory</p>
				) : (
					<FileTree
						model={model}
						className="block h-full w-full"
						onDragStartCapture={(event) => {
							const row = event.nativeEvent
								.composedPath()
								.find(
									(node): node is HTMLElement =>
										node instanceof HTMLElement && node.hasAttribute("data-item-path"),
								);
							const itemPath = row?.getAttribute("data-item-path");
							if (!itemPath) return;
							const currentSelection = dragStateRef.current.selection;
							const dragged = currentSelection.includes(itemPath) ? currentSelection : [itemPath];
							const mentions: DraggedFileMention[] = [];
							for (const treePath of dragged) {
								const isDirPath = treePath.endsWith("/");
								const clean = isDirPath ? treePath.slice(0, -1) : treePath;
								if (clean === "") continue;
								const meta = entryIndexRef.current.get(clean);
								const kind = isDirPath || meta?.kind === "directory" ? "directory" : "file";
								mentions.push({ path: mentionPathFor(joinPosix(rootPathRef.current, clean)), kind });
							}
							if (mentions.length === 0) return;
							dragStateRef.current.dragged = dragged;
							event.dataTransfer.setData(FILE_MENTION_DRAG_MIME, encodeFileMentionDragPayload(mentions));
							event.dataTransfer.effectAllowed = "copyMove";
						}}
						onDragEnd={() => {
							const dragged = dragStateRef.current.dragged;
							if (dragged.length === 0) return;
							dragStateRef.current.dragged = [];
							const currentSelected = selectedFileRef.current
								? relativeInside(rootPathRef.current, selectedFileRef.current)
								: null;
							for (const treePath of dragged) {
								if (treePath !== currentSelected) model.getItem(treePath)?.deselect();
							}
						}}
						onClickCapture={(event) => {
							// Pierre doesn't emit a selection change for a second click on the selected row.
							if (
								dragStateRef.current.dragged.length > 0 ||
								event.button !== 0 ||
								event.ctrlKey ||
								event.metaKey ||
								event.shiftKey ||
								event.altKey
							) {
								return;
							}
							const row = event.nativeEvent
								.composedPath()
								.find(
									(node): node is HTMLElement =>
										node instanceof HTMLElement && node.hasAttribute("data-item-path"),
								);
							const path = row?.dataset.itemPath;
							if (!path || path.endsWith("/") || entryIndex.get(path)?.kind === "directory") return;
							if (event.detail < 2 && !model.getItem(path)?.isSelected()) return;
							onSelectFile(joinPosix(rootPath, path), event.detail >= 2);
						}}
					/>
				)}
			</div>

			{rootTruncated && !searchMode && (
				<div className="shrink-0 border-t border-edge px-2.5 py-1 text-2xs text-ink-muted">
					Showing first 5,000 entries
				</div>
			)}
		</aside>
	);
}
