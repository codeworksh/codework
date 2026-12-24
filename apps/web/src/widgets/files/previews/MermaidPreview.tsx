import type { FilesReadOutput } from "@codeworksh/contract";
import { useAtomValue } from "@effect/atom-react";
import { AlertCircle, Minus, Plus } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";

import { cn } from "../../../lib/utils";
import { resolvedThemeAtom } from "../../../theme";
import { toolButton } from "../FileTabs";
import { previewChoiceButton } from "../previewKind";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

export function MermaidPreview({
	data,
	renderSource,
}: {
	readonly data: FilesReadOutput;
	readonly renderSource: (content: string) => ReactNode;
}) {
	const theme = useAtomValue(resolvedThemeAtom);
	const renderId = useId().replace(/[^a-zA-Z0-9]/g, "");
	const [source, setSource] = useState(false);
	const [zoom, setZoom] = useState<number>(1);
	const [svgUrl, setSvgUrl] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (source) return;
		let cancelled = false;
		let createdUrl: string | undefined;
		setError(null);
		void import("mermaid").then(async ({ default: mermaid }) => {
			try {
				mermaid.initialize({
					startOnLoad: false,
					securityLevel: "strict",
					theme: theme === "dark" ? "dark" : "default",
				});
				const { svg } = await mermaid.render(`cw_mmd_${renderId}_${Date.now()}`, data.content);
				if (cancelled) return;
				const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
				createdUrl = URL.createObjectURL(blob);
				setSvgUrl(createdUrl);
			} catch (err) {
				if (!cancelled) {
					setSvgUrl(null);
					setError(err instanceof Error ? err.message : "Could not render Mermaid diagram.");
				}
			}
		});
		return () => {
			cancelled = true;
			if (createdUrl !== undefined) URL.revokeObjectURL(createdUrl);
		};
	}, [data.content, source, theme, renderId]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-1 overflow-hidden border-b border-edge/60 px-1.5 text-xs text-ink-muted tabular-nums select-none">
				<div role="group" aria-label="Mermaid view" className="flex shrink-0 items-center">
					{(["Preview", "Source"] as const).map((label, idx) => {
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
				{!source && error === null && (
					<div role="group" aria-label="Diagram zoom" className="ms-auto flex shrink-0 items-center">
						<button
							type="button"
							className={toolButton}
							aria-label="Zoom out"
							disabled={zoom <= MIN_ZOOM}
							onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Number((z / 1.25).toFixed(2))))}
						>
							<Minus className="size-3.5" aria-hidden />
						</button>
						<button
							type="button"
							className={cn(previewChoiceButton, "w-11")}
							onClick={() => setZoom(1)}
							aria-label="Reset zoom"
						>
							{Math.round(zoom * 100)}%
						</button>
						<button
							type="button"
							className={toolButton}
							aria-label="Zoom in"
							disabled={zoom >= MAX_ZOOM}
							onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Number((z * 1.25).toFixed(2))))}
						>
							<Plus className="size-3.5" aria-hidden />
						</button>
					</div>
				)}
			</div>
			{source ? (
				renderSource(data.content)
			) : error !== null ? (
				<div
					role="status"
					className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-destructive"
				>
					<AlertCircle className="size-5" aria-hidden />
					<p className="max-w-md break-words">{error}</p>
				</div>
			) : svgUrl === null ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">Rendering diagram…</div>
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain p-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="flex size-max min-h-full min-w-full items-center justify-center">
						<img
							src={svgUrl}
							alt="Mermaid diagram"
							draggable={false}
							style={{ transform: `scale(${zoom})`, transformOrigin: "center" }}
							className="block max-w-none select-none"
						/>
					</div>
				</div>
			)}
		</div>
	);
}
