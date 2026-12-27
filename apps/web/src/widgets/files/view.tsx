import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useMountedSession, useViewMeta, type ViewRenderProps } from "@codeworksh/widget/view";
import type { FileContents } from "@pierre/diffs";
import { File as PierreFile, useVirtualizer, VirtualizerContext, WorkerPoolContext } from "@pierre/diffs/react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { AlertCircle, FileWarning, PanelRight, Power, RefreshCw } from "lucide-react";
import {
	lazy,
	memo,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { CopyPathButton } from "../../components/worktree";
import { observeIntersection, observeResize } from "../../lib/observers";
import { pressable } from "../toolbar";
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
import { createFilesClient, filesFocusSearchAtom, filesOpenPathAtom, filesTargetAtom, formatBytes } from "./data";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import { FileExplorerPane } from "./FileExplorerPane";
import { FileTabs, toolButton } from "./FileTabs";
import { ImagePreview } from "./ImagePreview";
import {
	basenamePosix,
	closeFile,
	commitRootJump,
	type FilesNavState,
	normalizePosix,
	parentPosix,
	selectFileInNav,
	targetPathForCommand,
} from "./navigation";
import { classifyPreview } from "./previewKind";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useOpenFile } from "./useOpenFile";

const MarkdownPreview = lazy(() => import("./previews/MarkdownPreview").then((m) => ({ default: m.MarkdownPreview })));
const DelimitedPreview = lazy(() =>
	import("./previews/DelimitedPreview").then((m) => ({ default: m.DelimitedPreview })),
);
const HtmlPreview = lazy(() => import("./previews/HtmlPreview").then((m) => ({ default: m.HtmlPreview })));
const MermaidPreview = lazy(() => import("./previews/MermaidPreview").then((m) => ({ default: m.MermaidPreview })));
const NotebookPreview = lazy(() => import("./previews/NotebookPreview").then((m) => ({ default: m.NotebookPreview })));
const RtfPreview = lazy(() => import("./previews/RtfPreview").then((m) => ({ default: m.RtfPreview })));
const AudioPreview = lazy(() => import("./previews/MediaPreview").then((m) => ({ default: m.AudioPreview })));
const VideoPreview = lazy(() => import("./previews/MediaPreview").then((m) => ({ default: m.VideoPreview })));
const FontPreview = lazy(() => import("./previews/MediaPreview").then((m) => ({ default: m.FontPreview })));
const PdfPreview = lazy(() => import("./previews/PdfPreview").then((m) => ({ default: m.PdfPreview })));
const ArchivePreview = lazy(() => import("./previews/ArchivePreview").then((m) => ({ default: m.ArchivePreview })));
const SqlitePreview = lazy(() => import("./previews/SqlitePreview").then((m) => ({ default: m.SqlitePreview })));
const OfficePreview = lazy(() => import("./previews/OfficePreview").then((m) => ({ default: m.OfficePreview })));

const WIDE_THRESHOLD = 480;

/** Remember paths, not file contents, when moving Files between panels. */
const rememberedNav = new Map<string, FilesNavState>();
const handledOpenSeqByPane = new Map<string, number>();

export function Files({ address, paneId }: ViewRenderProps) {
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
		return <EmptyMessage>Waiting for session space…</EmptyMessage>;
	}

	return (
		<FilesBrowser
			key={`${machineId}/${spaceId}`}
			paneId={paneId}
			machineId={machineId}
			spaceId={spaceId}
			initialDirectory={target?.directory}
			initialDeepLink={parsed?.path}
		/>
	);
}

function FilesBrowser({
	paneId,
	machineId,
	spaceId,
	initialDirectory,
	initialDeepLink,
}: {
	readonly paneId: string;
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
	const openPathSignal = useAtomValue(filesOpenPathAtom);
	const spaceRoot = normalizePosix(where?.location ?? initialDirectory ?? "/");
	const sessionCwd = normalizePosix(initialDirectory ?? where?.location ?? "/");
	const isRemote = where?.env != null;
	const client = useMemo(() => createFilesClient(registry, machineId, spaceId), [registry, machineId, spaceId]);

	const [nav, setNav] = useState<FilesNavState>(() => {
		const saved = rememberedNav.get(spaceKey) ?? {
			sessionCwd,
			spaceRoot,
			rootPath: sessionCwd,
			previousRoot: null,
			selectedFile: null,
			tabs: [],
			preview: null,
			folderTrail: sessionCwd,
		};
		return initialDeepLink ? selectFileInNav(saved, initialDeepLink) : saved;
	});
	useLayoutEffect(() => {
		rememberedNav.set(spaceKey, nav);
	}, [spaceKey, nav]);

	useEffect(() => {
		if (where?.location === undefined && initialDirectory === undefined) return;
		setNav((prev) => {
			if (prev.sessionCwd === sessionCwd && prev.spaceRoot === spaceRoot) return prev;
			const followCwd = prev.rootPath === prev.sessionCwd;
			return {
				...prev,
				sessionCwd,
				spaceRoot,
				rootPath: followCwd ? sessionCwd : prev.rootPath,
				folderTrail: followCwd && !prev.selectedFile ? sessionCwd : prev.folderTrail,
			};
		});
	}, [where?.location, initialDirectory, sessionCwd, spaceRoot]);

	const { snapshot, load, refreshLoaded, markWoken, loadAncestorsOf, persistedExpanded, saveExpanded } =
		useDirectoryEntries({ machineId, spaceId, rootPath: nav.rootPath, client });

	const [waking, setWaking] = useState(false);
	const [wakeError, setWakeError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(true);
	const [overlayOpen, setOverlayOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const treeToggle = useRef<HTMLButtonElement>(null);
	const [wide, setWide] = useState(true);
	const [visible, setVisible] = useState(true);

	useLayoutEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		setWide(el.clientWidth >= WIDE_THRESHOLD);
		const stopResize = observeResize(el, (entry) => setWide(entry.contentRect.width >= WIDE_THRESHOLD));
		const stopVis = observeIntersection(el, (entry) => setVisible(entry.isIntersecting));
		return () => {
			stopResize();
			stopVis();
		};
	}, []);

	const active = nav.selectedFile;
	const paneMode = active === null ? "full" : wide ? "side" : "overlay";
	const showTree = paneMode === "full" || (wide ? drawerOpen : overlayOpen);
	const setTreeOpen = wide ? setDrawerOpen : setOverlayOpen;
	const currentPath = active && parentPosix(active) === nav.folderTrail ? active : nav.rootPath;
	useViewMeta({ title: basenamePosix(currentPath) });

	useEffect(() => {
		if (openPathSignal === null || openPathSignal.spaceKey !== spaceKey) return;
		if (openPathSignal.paneId !== undefined && openPathSignal.paneId !== paneId) return;
		if (openPathSignal.seq <= (handledOpenSeqByPane.get(paneId) ?? 0)) return;
		handledOpenSeqByPane.set(paneId, openPathSignal.seq);
		const resolved = normalizePosix(openPathSignal.path);
		if (openPathSignal.kind === "directory") {
			setNav((prev) => commitRootJump(prev, resolved));
			setTreeOpen(true);
			return;
		}
		setNav((prev) => selectFileInNav(prev, resolved));
		void loadAncestorsOf(resolved);
	}, [openPathSignal, paneId, spaceKey, loadAncestorsOf, setTreeOpen]);

	const lastSignal = useRef(focusSignal);
	useLayoutEffect(() => {
		if (focusSignal === lastSignal.current || !visible) return;
		lastSignal.current = focusSignal;
		setTreeOpen(true);
	}, [focusSignal, visible, setTreeOpen]);

	const displacedClick = useRef<{ x: number; y: number } | null>(null);
	const jumpEpoch = useRef(0);
	const select = useCallback(
		(path: string, pin = false) => {
			jumpEpoch.current++;
			setNav((prev) => selectFileInNav(prev, path, pin));
			setOverlayOpen(false);
		},
		[setNav, setOverlayOpen],
	);
	const deepLink = useRef(initialDeepLink);
	useEffect(() => {
		if (initialDeepLink && initialDeepLink !== deepLink.current) select(initialDeepLink);
		deepLink.current = initialDeepLink;
	}, [initialDeepLink, select]);
	useEffect(() => {
		if (active !== null) void loadAncestorsOf(active);
	}, [active, loadAncestorsOf]);

	const jump = async (target: string) => {
		const epoch = ++jumpEpoch.current;
		setTreeOpen(true);
		if (target === "~" || target.startsWith("~/")) {
			const outcome = await client.list(target);
			if (epoch !== jumpEpoch.current) return;
			if (outcome.ok) target = outcome.data.path;
		}
		setNav((prev) => commitRootJump(prev, target));
	};
	const openDirectory = useCallback(
		(path: string) => {
			setNav((prev) => (prev.selectedFile === path ? commitRootJump(closeFile(prev, path), path) : prev));
			setTreeOpen(true);
		},
		[setTreeOpen, setNav],
	);
	const { result, invalidate, loading } = useOpenFile(client, nav.tabs, active, openDirectory);
	const detached = snapshot.detached || (result?.ok === false && result.reason === "detached");

	const refresh = async () => {
		setRefreshing(true);
		invalidate();
		try {
			await refreshLoaded();
		} finally {
			setRefreshing(false);
		}
	};
	const wake = async () => {
		setWaking(true);
		setWakeError(null);
		const outcome = await client.wake();
		setWaking(false);
		if (!outcome.ok) {
			setWakeError(outcome.message);
			return;
		}
		markWoken();
		await refresh();
	};

	// Coalesce git and turn-end signals, without a tab switch cancelling a pending refresh.
	const observedAt = status?.observedAt;
	const running = where?.threads.some((t) => t.runState !== "idle") === true;
	const prevObservedRef = useRef(observedAt);
	const prevRunningRef = useRef(running);
	const refreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const refreshIfVisible = useEffectEvent(() => {
		if (visible && !detached) void refresh();
	});
	useEffect(() => {
		const observedMoved =
			observedAt !== undefined && prevObservedRef.current !== undefined && observedAt !== prevObservedRef.current;
		const turnFinished = prevRunningRef.current && !running;
		prevObservedRef.current = observedAt;
		prevRunningRef.current = running;
		if (!observedMoved && !turnFinished) return;
		clearTimeout(refreshTimer.current);
		refreshTimer.current = setTimeout(() => refreshIfVisible(), 200);
	}, [observedAt, running]);
	useEffect(() => () => clearTimeout(refreshTimer.current), []);

	return (
		<div
			ref={containerRef}
			className="relative flex h-full min-h-0 min-w-0 flex-col bg-frame"
			onClickCapture={(event) => {
				// A first preview moves the full tree or dismisses the overlay under the pointer.
				const first = displacedClick.current;
				displacedClick.current = null;
				if (
					event.detail === 2 &&
					first &&
					active &&
					Math.abs(first.x - event.clientX) < 5 &&
					Math.abs(first.y - event.clientY) < 5
				) {
					event.stopPropagation();
					select(active, true);
				} else if (
					event.detail === 1 &&
					paneMode !== "side" &&
					event.nativeEvent
						.composedPath()
						.some(
							(node) =>
								node instanceof HTMLElement && node.dataset.itemPath && !node.dataset.itemPath.endsWith("/"),
						)
				) {
					displacedClick.current = { x: event.clientX, y: event.clientY };
				}
			}}
		>
			<header className="@container/tools flex shrink-0 items-center pane-divider px-1">
				<FileBreadcrumbs
					sessionCwd={nav.sessionCwd}
					rootPath={nav.rootPath}
					folderTrail={nav.folderTrail}
					selectedFile={currentPath === active ? active : null}
					client={client}
					onJumpRoot={(path) => void jump(path)}
					onResetCwd={() => void jump(nav.sessionCwd)}
					onSelectFile={select}
				/>
				<CopyPathButton
					key={currentPath}
					path={currentPath}
					className={`${toolButton} motion-reduce:transition-none`}
				/>
				{detached && isRemote ? (
					<button
						type="button"
						disabled={waking}
						onClick={() => void wake()}
						className={`${pressable} inline-flex h-7 items-center gap-1 rounded-md bg-ink px-2 text-xs font-medium text-frame hover:opacity-90 disabled:bg-ink-muted pointer-coarse:h-11`}
					>
						<Power className="size-3.5" aria-hidden />
						{waking ? "Waking…" : "Wake"}
					</button>
				) : (
					<button
						type="button"
						disabled={refreshing || loading}
						onClick={() => void refresh()}
						aria-label="Refresh files"
						title="Refresh files"
						className={toolButton}
					>
						<RefreshCw className="size-3.5" aria-hidden />
					</button>
				)}
				{active !== null && (
					<button
						type="button"
						ref={treeToggle}
						onClick={() => setTreeOpen(!showTree)}
						aria-label={showTree ? "Hide file tree" : "Show file tree"}
						aria-pressed={showTree}
						title={showTree ? "Hide file tree" : "Show file tree"}
						className={toolButton}
					>
						<PanelRight className="size-3.5" aria-hidden />
					</button>
				)}
			</header>
			{active !== null && (
				<FileTabs
					tabs={nav.tabs}
					active={active}
					preview={nav.preview}
					onSelect={select}
					onClose={(path) => {
						jumpEpoch.current++;
						setNav((prev) => closeFile(prev, path));
						if (nav.tabs.length === 1) {
							setDrawerOpen(true);
							requestAnimationFrame(() => containerRef.current?.querySelector("input")?.focus());
						}
					}}
				/>
			)}
			{(detached || wakeError) && (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 pane-divider bg-warning/6 px-3 py-1 text-xs text-warning-foreground"
				>
					<AlertCircle className="size-3.5 shrink-0" aria-hidden />
					<span>{wakeError ?? "Sandbox detached. Showing the last loaded view."}</span>
				</div>
			)}
			<div className="relative flex min-h-0 flex-1 overflow-hidden">
				{active !== null && (
					<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" inert={!wide && showTree}>
						<FileViewerBody key={active} result={result} />
					</div>
				)}
				{showTree && (
					<FileExplorerPane
						rootPath={nav.rootPath}
						spaceRoot={nav.spaceRoot}
						sessionCwd={nav.sessionCwd}
						selectedFile={active}
						snapshot={snapshot}
						status={status}
						client={client}
						persistedExpanded={persistedExpanded}
						onLoadDir={load}
						onSaveExpanded={saveExpanded}
						onSelectFile={select}
						onNavCommand={(cmd) => void jump(targetPathForCommand(nav, cmd))}
						focusSignal={focusSignal}
						mode={paneMode}
						onCloseOverlay={() => {
							setOverlayOpen(false);
							treeToggle.current?.focus();
						}}
					/>
				)}
			</div>
		</div>
	);
}

const FileViewerBody = memo(function FileViewerBody({ result }: Pick<ReturnType<typeof useOpenFile>, "result">) {
	if (!result) return <EmptyMessage>Loading file…</EmptyMessage>;
	if (!result.ok)
		return (
			<FileMessage
				message={
					result.code === "not_found" ? "File not found. Check the path or symlink and refresh." : result.message
				}
			/>
		);
	const { data } = result;
	const preview = classifyPreview(data.path, data.mime);
	const versionKey = `${data.mtime}:${data.size}`;

	if (preview.binaryFetch && data.encoding === "base64") {
		if (data.truncated) {
			const label = preview.kind === "image" ? "Image" : "File";
			return <FileMessage message={`${label} exceeds the 4 MiB preview limit.`} detail={formatBytes(data.size)} />;
		}
		switch (preview.kind) {
			case "image":
				return (
					<ImagePreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} lang="xml" />}
					/>
				);
			case "pdf":
				return (
					<Suspense fallback={<EmptyMessage>Loading PDF preview…</EmptyMessage>}>
						<PdfPreview key={versionKey} data={data} />
					</Suspense>
				);
			case "audio":
				return (
					<Suspense fallback={<EmptyMessage>Loading audio preview…</EmptyMessage>}>
						<AudioPreview key={versionKey} data={data} />
					</Suspense>
				);
			case "video":
				return (
					<Suspense fallback={<EmptyMessage>Loading video preview…</EmptyMessage>}>
						<VideoPreview key={versionKey} data={data} />
					</Suspense>
				);
			case "font":
				return (
					<Suspense fallback={<EmptyMessage>Loading font preview…</EmptyMessage>}>
						<FontPreview key={versionKey} data={data} />
					</Suspense>
				);
			case "archive":
				return (
					<Suspense fallback={<EmptyMessage>Loading archive preview…</EmptyMessage>}>
						<ArchivePreview
							key={versionKey}
							data={data}
							renderSource={(path, content) => <TextViewer path={path} content={content} />}
						/>
					</Suspense>
				);
			case "sqlite":
				return (
					<Suspense fallback={<EmptyMessage>Loading database preview…</EmptyMessage>}>
						<SqlitePreview key={versionKey} data={data} />
					</Suspense>
				);
			case "office":
				return (
					<Suspense fallback={<EmptyMessage>Loading document preview…</EmptyMessage>}>
						<OfficePreview key={versionKey} data={data} />
					</Suspense>
				);
		}
	}

	if (data.binary)
		return (
			<FileMessage
				message="No preview for this binary file"
				detail={[data.mime, formatBytes(data.size)].filter(Boolean).join(" · ")}
			/>
		);

	switch (preview.kind) {
		case "markdown":
			return (
				<Suspense fallback={<EmptyMessage>Loading preview…</EmptyMessage>}>
					<MarkdownPreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} />}
					/>
				</Suspense>
			);
		case "delimited":
			return (
				<Suspense fallback={<EmptyMessage>Loading table preview…</EmptyMessage>}>
					<DelimitedPreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} />}
					/>
				</Suspense>
			);
		case "html":
			return (
				<Suspense fallback={<EmptyMessage>Loading HTML preview…</EmptyMessage>}>
					<HtmlPreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} />}
					/>
				</Suspense>
			);
		case "mermaid":
			return (
				<Suspense fallback={<EmptyMessage>Loading diagram…</EmptyMessage>}>
					<MermaidPreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} />}
					/>
				</Suspense>
			);
		case "notebook":
			return (
				<Suspense fallback={<EmptyMessage>Loading notebook…</EmptyMessage>}>
					<NotebookPreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} lang="json" />}
					/>
				</Suspense>
			);
		case "rtf":
			return (
				<Suspense fallback={<EmptyMessage>Loading RTF preview…</EmptyMessage>}>
					<RtfPreview
						key={versionKey}
						data={data}
						renderSource={(content) => <TextViewer path={data.path} content={content} />}
					/>
				</Suspense>
			);
	}

	return (
		<>
			{data.truncated && (
				<div
					role="status"
					className="flex shrink-0 items-center gap-1.5 pane-divider bg-warning/6 px-3 py-1 text-xs text-warning-foreground tabular-nums"
				>
					<AlertCircle className="size-3.5" aria-hidden />
					Preview truncated to {formatBytes(new TextEncoder().encode(data.content).length)}
					{data.size !== undefined && ` of ${formatBytes(data.size)}`}.
				</div>
			)}
			<TextViewer path={data.path} content={data.content} />
		</>
	);
});

function FileMessage({ message, detail }: { message: string; detail?: string }) {
	return (
		<div
			role="status"
			className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center text-xs wrap-anywhere"
		>
			<FileWarning className="size-5 text-ink-muted" aria-hidden />
			<p className="font-medium text-pretty text-ink">{message}</p>
			{detail && <p className="text-ink-muted tabular-nums">{detail}</p>}
		</div>
	);
}

type TextFile = { path: string; content: string; lang?: FileContents["lang"] };

function TextViewer(props: TextFile) {
	const scroller = useRef<HTMLDivElement>(null);
	return (
		<PierrePool scroller={scroller}>
			<div
				ref={scroller}
				role="region"
				aria-label={`${basenamePosix(props.path)} (read-only)`}
				className="relative min-h-0 flex-1 overflow-auto bg-frame [scrollbar-color:var(--cw-scrollbar)_transparent]"
			>
				<RenderedTextFile {...props} />
			</div>
		</PierrePool>
	);
}

const RenderedTextFile = memo(function RenderedTextFile({ path, content, lang }: TextFile) {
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
			...(lang && { lang }),
			cacheKey: pierreCacheKey(`files:${lang ?? "auto"}:${path}`, content),
		}),
		[path, content, lang],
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
		<div
			role="status"
			className="flex h-full min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-ink-muted"
		>
			{children}
		</div>
	);
}
