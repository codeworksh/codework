import type { FilesReadOutput } from "@codeworksh/contract";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useMountedSession, useViewMeta, type ViewRenderProps } from "@codeworksh/widget/view";
import type { FileContents } from "@pierre/diffs";
import { File as PierreFile, useVirtualizer, VirtualizerContext, WorkerPoolContext } from "@pierre/diffs/react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { AlertCircle, FileWarning, FolderTree, PanelRight, Power, RefreshCw, X } from "lucide-react";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { observeIntersection, observeResize } from "../../lib/observers";
import {
	getPlainPierrePool,
	PIERRE_LARGE,
	PIERRE_METRICS,
	PIERRE_PLAIN_OPTIONS,
	PIERRE_UNSAFE_CSS,
	PIERRE_VIRTUAL,
	pierreCacheKey,
	PierrePool,
} from "../../lib/pierre";
import { resolvedThemeAtom, SKIN_CODE_THEMES, skinAtom } from "../../theme";
import { spaceAtom, statusAtom } from "../changes/data";
import { threadKey } from "../session/schema";
import { filesRef } from "./address";
import { createFilesClient, filesFocusSearchAtom, filesTargetAtom, formatBytes } from "./data";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import { FileExplorerPane } from "./FileExplorerPane";
import {
	basenamePosix,
	commitRootJump,
	type FilesNavState,
	type NavCommand,
	normalizePosix,
	selectFileInNav,
	targetPathForCommand,
} from "./navigation";
import { useDirectoryEntries } from "./useDirectoryEntries";

const WIDE_THRESHOLD = 480;

/** Remembers last navigation state per space so moving Files RP ↔ BP keeps the active file & root. */
const rememberedNav = new Map<string, FilesNavState>();

export function Files({ address }: ViewRenderProps) {
	const mounted = useMountedSession();
	const target = useAtomValue(
		filesTargetAtom(
			mounted === undefined
				? ""
				: threadKey({
						sessionId: mounted.sessionId,
						...(mounted.threadId === undefined ? {} : { threadId: mounted.threadId }),
					}),
		),
	);
	const parsed = filesRef(address);
	const machineId = parsed?.machineId ?? target?.machineId;
	const spaceId = parsed?.spaceId ?? target?.spaceId;

	if (machineId === undefined || spaceId === undefined) {
		return <EmptyMessage>Waiting for Session Space…</EmptyMessage>;
	}

	return (
		<FilesBrowser
			key={`${machineId}/${spaceId}`}
			machineId={machineId}
			spaceId={spaceId}
			initialDirectory={target?.directory}
			initialDeepLink={parsed?.path}
		/>
	);
}

type OpenFileState =
	| { readonly status: "idle" }
	| { readonly status: "loading"; readonly path: string; readonly previous?: FilesReadOutput | undefined }
	| { readonly status: "ready"; readonly path: string; readonly data: FilesReadOutput }
	| {
			readonly status: "error";
			readonly path: string;
			readonly code?: string | undefined;
			readonly message: string;
			readonly previous?: FilesReadOutput | undefined;
	  };

function FilesBrowser({
	machineId,
	spaceId,
	initialDirectory,
	initialDeepLink,
}: {
	readonly machineId: string;
	readonly spaceId: string;
	readonly initialDirectory: string | undefined;
	readonly initialDeepLink: string | undefined;
}) {
	const registry = useContext(RegistryContext);
	const spaceKey = `${machineId}/${spaceId}`;
	const where = Option.getOrNull(AsyncResult.value(useAtomValue(spaceAtom(spaceKey))));
	const status = Option.getOrUndefined(AsyncResult.value(useAtomValue(statusAtom(spaceKey)))) ?? undefined;
	const focusSignal = useAtomValue(filesFocusSearchAtom);

	const spaceRoot = normalizePosix(where?.location ?? initialDirectory ?? "/");
	const sessionCwd = normalizePosix(initialDirectory ?? where?.location ?? "/");
	const isRemote = where?.env !== null && where?.env !== undefined;

	const client = useMemo(() => createFilesClient(registry, machineId, spaceId), [registry, machineId, spaceId]);

	const [nav, setNav] = useState<FilesNavState>(() => {
		if (initialDeepLink === undefined) {
			const saved = rememberedNav.get(spaceKey);
			if (saved !== undefined) return saved;
		}
		return {
			sessionCwd,
			spaceRoot,
			rootPath: sessionCwd,
			previousRoot: null,
			selectedFile: initialDeepLink !== undefined ? normalizePosix(initialDeepLink) : null,
			folderTrail: sessionCwd,
		};
	});

	useEffect(() => {
		rememberedNav.set(spaceKey, nav);
	}, [spaceKey, nav]);

	// Sync spaceRoot / sessionCwd once spaceAtom resolves on cold open without clobbering user jumps.
	const initializedSpaceRef = useRef(false);
	useEffect(() => {
		if (initializedSpaceRef.current) return;
		if (where?.location === undefined && initialDirectory === undefined) return;
		initializedSpaceRef.current = true;
		setNav((prev) => {
			if (prev.rootPath !== "/" && prev.rootPath !== prev.sessionCwd) {
				return { ...prev, sessionCwd, spaceRoot };
			}
			return {
				...prev,
				sessionCwd,
				spaceRoot,
				rootPath: sessionCwd,
				folderTrail: prev.selectedFile !== null ? prev.folderTrail : sessionCwd,
			};
		});
	}, [where?.location, initialDirectory, sessionCwd, spaceRoot]);

	const { snapshot, load, refreshLoaded, markWoken, loadAncestorsOf, persistedExpanded, saveExpanded } =
		useDirectoryEntries({
			machineId,
			spaceId,
			rootPath: nav.rootPath,
			client,
		});

	const [openFile, setOpenFile] = useState<OpenFileState>({ status: "idle" });
	const [waking, setWaking] = useState(false);
	const [wakeError, setWakeError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(true);

	const containerRef = useRef<HTMLDivElement>(null);
	const viewerScrollerRef = useRef<HTMLDivElement>(null);
	const [wide, setWide] = useState(true);
	const [visible, setVisible] = useState(true);

	useEffect(() => {
		const el = containerRef.current;
		if (el === null) return;
		setWide(el.clientWidth >= WIDE_THRESHOLD);
		const stopResize = observeResize(el, (entry) => {
			setWide(entry.contentRect.width >= WIDE_THRESHOLD);
		});
		const stopVis = observeIntersection(el, (entry) => {
			setVisible(entry.isIntersecting);
		});
		return () => {
			stopResize();
			stopVis();
		};
	}, []);

	// Update pane title with active filename or current folder name.
	useViewMeta({
		title: nav.selectedFile !== null ? basenamePosix(nav.selectedFile) : basenamePosix(nav.rootPath),
	});

	const readEpochRef = useRef(0);

	const loadFile = useCallback(
		async (absPath: string) => {
			const epoch = ++readEpochRef.current;
			setOpenFile((prev) => ({
				status: "loading",
				path: absPath,
				previous: prev.status === "ready" ? prev.data : prev.status === "loading" ? prev.previous : undefined,
			}));
			const outcome = await client.read(absPath, { encoding: "auto" });
			if (readEpochRef.current !== epoch) return;
			if (outcome.ok) {
				setOpenFile({ status: "ready", path: outcome.data.path, data: outcome.data });
				return;
			}
			// Clicking a symlink that resolves to a directory jumps into it cleanly.
			if (outcome.code === "is_directory") {
				setOpenFile({ status: "idle" });
				setNav((prev) => ({
					...commitRootJump(prev, absPath),
					selectedFile: null,
				}));
				return;
			}
			if (outcome.reason === "detached") {
				// Preserve last rendered file if any; directory store also tracks detached banner.
				setOpenFile((prev) =>
					prev.status === "loading" && prev.previous !== undefined
						? { status: "ready", path: prev.previous.path, data: prev.previous }
						: { status: "error", path: absPath, code: "detached", message: "Sandbox is stopped or detached." },
				);
				return;
			}
			setOpenFile({
				status: "error",
				path: absPath,
				code: outcome.code,
				message: outcome.code === "not_found" ? "File not found (or broken symlink)." : outcome.message,
			});
		},
		[client],
	);

	// Load initial deep-linked or remembered selected file on mount.
	const initialSelectedRef = useRef(nav.selectedFile);
	useEffect(() => {
		const targetFile = initialDeepLink !== undefined ? normalizePosix(initialDeepLink) : initialSelectedRef.current;
		if (targetFile !== null) {
			void loadAncestorsOf(targetFile);
			void loadFile(targetFile);
		}
	}, [initialDeepLink, loadAncestorsOf, loadFile]);

	const handleSelectFile = useCallback(
		(absPath: string) => {
			const norm = normalizePosix(absPath);
			setNav((prev) => selectFileInNav(prev, norm));
			if (!wide) setDrawerOpen(false);
			void loadFile(norm);
		},
		[wide, loadFile],
	);

	const handleJumpRoot = useCallback(
		async (rawTarget: string) => {
			// Resolve `~` or `..` via daemon so nav state always stores canonical absolute path.
			if (rawTarget === "~" || rawTarget.startsWith("~/")) {
				const outcome = await client.list(rawTarget);
				if (outcome.ok) {
					setNav((prev) => commitRootJump(prev, outcome.data.path));
					return;
				}
			}
			setNav((prev) => commitRootJump(prev, rawTarget));
		},
		[client],
	);

	const handleNavCommand = useCallback(
		(command: NavCommand) => {
			const target = targetPathForCommand(nav, command);
			void handleJumpRoot(target);
		},
		[nav, handleJumpRoot],
	);

	const handleResetCwd = useCallback(() => {
		setNav((prev) => commitRootJump(prev, prev.sessionCwd));
	}, []);

	const handleRefresh = async () => {
		setRefreshing(true);
		try {
			await refreshLoaded();
			if (nav.selectedFile !== null) {
				await loadFile(nav.selectedFile);
			}
		} finally {
			setRefreshing(false);
		}
	};

	const handleWake = useCallback(async () => {
		if (waking) return;
		setWaking(true);
		setWakeError(null);
		const outcome = await client.wake();
		setWaking(false);
		if (!outcome.ok) {
			setWakeError(outcome.message);
			return;
		}
		markWoken();
		await refreshLoaded();
		if (nav.selectedFile !== null) {
			await loadFile(nav.selectedFile);
		}
	}, [waking, client, markWoken, refreshLoaded, nav.selectedFile, loadFile]);

	// Auto-refetch ONLY when visible AND live: on git status observedAt advance or thread run completion (never on window focus).
	const observedAt = status?.observedAt;
	const running = where?.threads.some((t) => t.runState !== "idle") === true;
	const prevObservedRef = useRef<number | undefined>(observedAt);
	const prevRunningRef = useRef(running);

	useEffect(() => {
		const observedMoved =
			observedAt !== undefined && prevObservedRef.current !== undefined && observedAt !== prevObservedRef.current;
		const turnFinished = prevRunningRef.current && !running;
		prevObservedRef.current = observedAt;
		prevRunningRef.current = running;

		if ((!observedMoved && !turnFinished) || !visible || snapshot.detached) return;
		const timer = setTimeout(() => {
			void refreshLoaded();
			if (nav.selectedFile !== null) void loadFile(nav.selectedFile);
		}, 200);
		return () => clearTimeout(timer);
	}, [observedAt, running, visible, snapshot.detached, refreshLoaded, nav.selectedFile, loadFile]);

	const hasSelectedFile = nav.selectedFile !== null;
	const paneMode: "full" | "side" | "overlay" = !hasSelectedFile ? "full" : wide ? "side" : "overlay";
	const showTree = paneMode === "full" || drawerOpen;

	return (
		<div ref={containerRef} className="relative flex h-full min-h-0 flex-col bg-frame outline-none">
			<header className="flex h-9 shrink-0 items-center gap-1.5 border-b border-edge px-2">
				<FileBreadcrumbs
					sessionCwd={nav.sessionCwd}
					rootPath={nav.rootPath}
					folderTrail={nav.folderTrail}
					selectedFile={nav.selectedFile}
					client={client}
					onJumpRoot={(p) => void handleJumpRoot(p)}
					onResetCwd={handleResetCwd}
					onSelectFile={handleSelectFile}
				/>
				<div className="ml-auto flex shrink-0 items-center gap-1">
					{snapshot.detached && isRemote ? (
						<button
							type="button"
							disabled={waking}
							onClick={() => void handleWake()}
							className="inline-flex h-6 items-center gap-1 rounded-md bg-ink px-2 text-2xs font-medium text-frame transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
						>
							<Power className="size-3" aria-hidden />
							<span>{waking ? "Waking…" : "Wake"}</span>
						</button>
					) : (
						<button
							type="button"
							disabled={refreshing}
							onClick={() => void handleRefresh()}
							aria-label="Refresh files"
							title="Refresh files"
							className="grid size-7 place-items-center rounded-md text-ink-muted outline-none hover:bg-ink/8 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
						>
							<RefreshCw className="size-3.5" aria-hidden />
						</button>
					)}
					{hasSelectedFile && (
						<button
							type="button"
							onClick={() => setDrawerOpen((open) => !open)}
							aria-label={drawerOpen ? "Hide file tree" : "Show file tree"}
							aria-pressed={drawerOpen}
							title={drawerOpen ? "Hide file tree" : "Show file tree"}
							className="grid size-7 place-items-center rounded-md text-ink-muted outline-none hover:bg-ink/8 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-ink/8 aria-pressed:text-ink"
						>
							<PanelRight className="size-3.5" aria-hidden />
						</button>
					)}
				</div>
			</header>

			{(snapshot.detached || wakeError !== null) && (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 border-b border-edge bg-warning/8 px-3 py-1 text-2xs text-warning"
				>
					<AlertCircle className="size-3 shrink-0" aria-hidden />
					<span className="min-w-0 truncate">
						{wakeError ?? "Sandbox is detached — showing last loaded view."}
					</span>
					{isRemote && (
						<button
							type="button"
							disabled={waking}
							onClick={() => void handleWake()}
							className="ml-auto shrink-0 font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
						>
							{waking ? "Waking…" : "Wake Sandbox"}
						</button>
					)}
				</div>
			)}

			<div className="relative flex min-h-0 flex-1 overflow-hidden">
				{hasSelectedFile && (
					<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
						<div className="flex h-7 shrink-0 items-center gap-2 border-b border-edge bg-frame-top px-2.5 text-2xs text-ink-muted">
							<span title={nav.selectedFile ?? undefined} className="min-w-0 truncate font-mono text-ink">
								{basenamePosix(nav.selectedFile ?? "")}
							</span>
							{openFile.status === "ready" && (
								<>
									<span className="shrink-0 tabular-nums">{formatBytes(openFile.data.size)}</span>
									{openFile.data.truncated && (
										<span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-warning">
											Truncated to {formatBytes(openFile.data.content.length)}
										</span>
									)}
								</>
							)}
							<button
								type="button"
								onClick={() => {
									setNav((prev) => selectFileInNav(prev, null));
									setOpenFile({ status: "idle" });
								}}
								aria-label="Close file viewer"
								title="Close file"
								className="ml-auto grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-ink/8 hover:text-ink"
							>
								<X className="size-3" aria-hidden />
							</button>
						</div>

						<PierrePool scroller={viewerScrollerRef}>
							<div
								ref={viewerScrollerRef}
								className="relative min-h-0 flex-1 overflow-auto [scrollbar-color:var(--cw-scrollbar)_transparent]"
							>
								<FileViewerBody
									state={openFile}
									isRemote={isRemote}
									waking={waking}
									onWake={() => void handleWake()}
								/>
							</div>
						</PierrePool>
					</div>
				)}

				{showTree && (
					<FileExplorerPane
						rootPath={nav.rootPath}
						spaceRoot={nav.spaceRoot}
						selectedFile={nav.selectedFile}
						snapshot={snapshot}
						status={status}
						client={client}
						persistedExpanded={persistedExpanded}
						onLoadDir={load}
						onSaveExpanded={saveExpanded}
						onSelectFile={handleSelectFile}
						onNavCommand={handleNavCommand}
						focusSignal={focusSignal}
						mode={paneMode}
						onCloseOverlay={() => setDrawerOpen(false)}
					/>
				)}
			</div>
		</div>
	);
}

const FileViewerBody = memo(function FileViewerBody({
	state,
	isRemote,
	waking,
	onWake,
}: {
	readonly state: OpenFileState;
	readonly isRemote: boolean;
	readonly waking: boolean;
	readonly onWake: () => void;
}) {
	if (state.status === "idle") {
		return <EmptyMessage>Select a file to view</EmptyMessage>;
	}
	if (state.status === "loading" && state.previous === undefined) {
		return <EmptyMessage>Loading file…</EmptyMessage>;
	}
	if (state.status === "error") {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs">
				<FileWarning className="size-5 text-ink-muted" aria-hidden />
				<p className="font-medium text-ink">{state.message}</p>
				{state.code === "detached" && isRemote && (
					<button
						type="button"
						disabled={waking}
						onClick={onWake}
						className="mt-1 inline-flex h-7 items-center gap-1.5 rounded-md bg-ink px-3 text-xs font-medium text-frame hover:opacity-90 disabled:opacity-50"
					>
						<Power className="size-3.5" aria-hidden />
						<span>{waking ? "Waking…" : "Wake Sandbox"}</span>
					</button>
				)}
			</div>
		);
	}
	const data = state.status === "ready" ? state.data : state.previous!;
	if (data.binary) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center text-xs">
				<FolderTree className="size-5 text-ink-muted" aria-hidden />
				<p className="font-medium text-ink">Binary file cannot be displayed as text</p>
				<p className="text-ink-muted">
					{data.mime}
					{data.size !== undefined ? ` · ${formatBytes(data.size)}` : ""}
				</p>
			</div>
		);
	}
	return <RenderedTextFile path={data.path} content={data.content} />;
});

const RenderedTextFile = memo(function RenderedTextFile({
	path,
	content,
}: {
	readonly path: string;
	readonly content: string;
}) {
	const theme = useAtomValue(resolvedThemeAtom);
	const skin = useAtomValue(skinAtom);
	const codeThemes = SKIN_CODE_THEMES[skin];
	const virtualizer = useVirtualizer();

	const large = content.length > PIERRE_LARGE;
	const lineCount = useMemo(() => {
		let lines = 1;
		for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) lines += 1;
		return lines;
	}, [content]);
	const virtual = lineCount > PIERRE_VIRTUAL;

	const file = useMemo<FileContents>(
		() => ({
			name: basenamePosix(path),
			contents: content,
			cacheKey: pierreCacheKey(`files:${path}`, content),
		}),
		[path, content],
	);

	const options = useMemo(
		() =>
			({
				theme: codeThemes,
				themeType: theme,
				overflow: "scroll",
				disableFileHeader: true,
				unsafeCSS: PIERRE_UNSAFE_CSS,
				...(large ? PIERRE_PLAIN_OPTIONS : {}),
			}) as const,
		[codeThemes, theme, large],
	);

	const rendered = <PierreFile key={String(virtual)} file={file} options={options} metrics={PIERRE_METRICS} />;

	return (
		<VirtualizerContext.Provider value={virtual ? virtualizer : undefined}>
			{large ? (
				<WorkerPoolContext.Provider value={getPlainPierrePool()}>{rendered}</WorkerPoolContext.Provider>
			) : (
				rendered
			)}
		</VirtualizerContext.Provider>
	);
});

function EmptyMessage({ children }: { readonly children: string }) {
	return (
		<div className="flex h-full min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-ink-muted">
			{children}
		</div>
	);
}
