import type { FilesReadOutput } from "@codeworksh/contract";
import { AlertCircle, Minus, Plus } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { observeIntersection, observeResize } from "../../../lib/observers";
import { cn } from "../../../lib/utils";
import { formatBytes } from "../data";
import { toolButton } from "../FileTabs";
import { base64ToBytes, previewChoiceButton } from "../previewKind";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const MAX_PAGES = 200;

export function PdfPreview({ data }: { readonly data: FilesReadOutput }) {
	const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
	const [numPages, setNumPages] = useState(0);
	const [zoom, setZoom] = useState<number | null>(null);
	const [viewportWidth, setViewportWidth] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const scrollerRef = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		const el = scrollerRef.current;
		if (el === null) return;
		setViewportWidth(Math.floor(el.clientWidth));
		return observeResize(el, ({ contentRect }) => setViewportWidth(Math.floor(contentRect.width)));
	}, []);

	useEffect(() => {
		let cancelled = false;
		let loadingTask: { destroy: () => Promise<void> } | undefined;
		setDoc(null);
		setNumPages(0);
		setError(null);

		void import("pdfjs-dist").then(async (pdfjs) => {
			if (pdfjs.GlobalWorkerOptions.workerSrc !== pdfWorkerUrl) {
				pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
			}
			try {
				const bytes = base64ToBytes(data.content);
				const task = pdfjs.getDocument({ data: bytes });
				loadingTask = task;
				const pdf = await task.promise;
				if (cancelled) {
					void task.destroy();
					return;
				}
				setDoc(pdf);
				setNumPages(Math.min(pdf.numPages, MAX_PAGES));
			} catch (err) {
				if (!cancelled) {
					const msg = err instanceof Error ? err.message : "Could not open PDF document.";
					setError(/password/i.test(msg) ? "Password-protected PDFs cannot be previewed." : msg);
				}
			}
		});

		return () => {
			cancelled = true;
			if (loadingTask !== undefined) void loadingTask.destroy();
		};
	}, [data.content]);

	const displayScale = zoom ?? 1;
	const targetWidth = Math.max(200, Math.floor((viewportWidth > 0 ? viewportWidth - 32 : 600) * displayScale));

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-1 overflow-hidden border-b border-edge/60 px-2 text-xs text-ink-muted tabular-nums select-none">
				<span className="min-w-0 truncate whitespace-nowrap">
					{doc !== null
						? `${doc.numPages} ${doc.numPages === 1 ? "page" : "pages"} · ${formatBytes(data.size)}`
						: error !== null
							? "PDF"
							: "Loading PDF…"}
				</span>
				{doc !== null && (
					<div role="group" aria-label="PDF zoom" className="ms-auto flex shrink-0 items-center">
						<button
							type="button"
							className={toolButton}
							aria-label="Zoom out"
							disabled={displayScale <= MIN_ZOOM}
							onClick={() => setZoom(Math.max(MIN_ZOOM, Number((displayScale / 1.25).toFixed(2))))}
						>
							<Minus className="size-3.5" aria-hidden />
						</button>
						<button
							type="button"
							className={cn(previewChoiceButton, "w-11")}
							aria-pressed={zoom === 1}
							onClick={() => setZoom(1)}
						>
							{Math.round(displayScale * 100)}%
						</button>
						<button
							type="button"
							className={toolButton}
							aria-label="Zoom in"
							disabled={displayScale >= MAX_ZOOM}
							onClick={() => setZoom(Math.min(MAX_ZOOM, Number((displayScale * 1.25).toFixed(2))))}
						>
							<Plus className="size-3.5" aria-hidden />
						</button>
						<button
							type="button"
							className={cn(previewChoiceButton, "min-w-9")}
							aria-pressed={zoom === null}
							onClick={() => setZoom(null)}
						>
							Fit
						</button>
					</div>
				)}
			</div>

			<div
				ref={scrollerRef}
				className="min-h-0 flex-1 overflow-auto overscroll-contain bg-ink/[0.03] p-4 [scrollbar-color:var(--cw-scrollbar)_transparent]"
			>
				{error !== null ? (
					<div
						role="status"
						className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-destructive"
					>
						<AlertCircle className="size-5" aria-hidden />
						<p className="max-w-md">{error}</p>
					</div>
				) : doc === null ? (
					<div className="flex h-full items-center justify-center text-xs text-ink-muted">Loading PDF…</div>
				) : (
					<div className="mx-auto flex w-max min-w-full flex-col items-center gap-4">
						{Array.from({ length: numPages }, (_, idx) => (
							<PdfPageCanvas key={idx + 1} pdf={doc} pageNumber={idx + 1} targetWidth={targetWidth} />
						))}
						{doc.numPages > MAX_PAGES && (
							<p className="py-2 text-xs text-ink-muted">
								Showing first {MAX_PAGES} of {doc.numPages} pages.
							</p>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

function PdfPageCanvas({
	pdf,
	pageNumber,
	targetWidth,
}: {
	readonly pdf: PDFDocumentProxy;
	readonly pageNumber: number;
	readonly targetWidth: number;
}) {
	const holderRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [visible, setVisible] = useState(pageNumber <= 3);
	const [aspect, setAspect] = useState(1.294);

	useEffect(() => {
		const el = holderRef.current;
		if (el === null) return;
		return observeIntersection(el, (entry) => {
			if (entry.isIntersecting) setVisible(true);
		});
	}, []);

	useEffect(() => {
		if (!visible) return;
		let cancelled = false;
		let renderTask: { cancel: () => void; promise: Promise<void> } | undefined;

		void pdf.getPage(pageNumber).then(async (page) => {
			if (cancelled) {
				page.cleanup();
				return;
			}
			const baseViewport = page.getViewport({ scale: 1 });
			setAspect(baseViewport.height / baseViewport.width);
			const scale = targetWidth / baseViewport.width;
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			const viewport = page.getViewport({ scale: scale * dpr });
			const canvas = canvasRef.current;
			if (canvas === null) {
				page.cleanup();
				return;
			}
			canvas.width = Math.max(1, Math.floor(viewport.width));
			canvas.height = Math.max(1, Math.floor(viewport.height));
			canvas.style.width = `${Math.floor(targetWidth)}px`;
			canvas.style.height = `${Math.floor(targetWidth * (baseViewport.height / baseViewport.width))}px`;
			const ctx = canvas.getContext("2d");
			if (ctx === null) {
				page.cleanup();
				return;
			}
			renderTask = page.render({ canvas, canvasContext: ctx, viewport });
			try {
				await renderTask.promise;
			} catch {
				// Ignore cancellation when resizing or switching tabs.
			} finally {
				page.cleanup();
			}
		});

		return () => {
			cancelled = true;
			renderTask?.cancel();
		};
	}, [pdf, pageNumber, targetWidth, visible]);

	return (
		<div
			ref={holderRef}
			style={{ width: `${targetWidth}px`, minHeight: `${Math.round(targetWidth * aspect)}px` }}
			className="relative overflow-hidden rounded-sm bg-white shadow-sm ring-1 ring-black/10"
		>
			<canvas ref={canvasRef} className="block" />
		</div>
	);
}
