import type { FilesReadOutput } from "@codeworksh/contract";
import { CodeXml, ImageIcon, ImageOff, Minus, Plus } from "lucide-react";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";

import { observeResize } from "../../lib/observers";
import { cn } from "../../lib/utils";
import { formatBytes } from "./data";
import { toolButton } from "./FileTabs";
import { basenamePosix } from "./navigation";

const minZoom = 0.05;
const maxZoom = 8;
const views = [
	{ label: "Preview", icon: ImageIcon, source: false },
	{ label: "Source", icon: CodeXml, source: true },
];
const choice =
	"inline-flex h-10 shrink-0 touch-manipulation cursor-pointer items-center justify-center rounded-md px-0.5 font-medium text-ink-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary aria-pressed:text-ink pointer-coarse:h-11 pointer-coarse:min-w-11";

export function ImagePreview({
	data,
	renderSource,
}: {
	data: FilesReadOutput;
	renderSource: (content: string) => ReactNode;
}) {
	const svg = data.mime === "image/svg+xml";
	const [source, setSource] = useState(false);
	const [zoom, setZoom] = useState<number | null>(null);
	const [natural, setNatural] = useState({ width: 0, height: 0 });
	const [failed, setFailed] = useState(false);
	const [viewport, setViewport] = useState({ width: 0, height: 0 });
	const ref = useRef<HTMLDivElement>(null);
	const src = useMemo(() => `data:${data.mime};base64,${data.content}`, [data.mime, data.content]);
	const text = useMemo(() => {
		if (!source) return "";
		const raw = atob(data.content);
		const bytes = new Uint8Array(raw.length);
		for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
		return new TextDecoder().decode(bytes);
	}, [source, data.content]);

	useLayoutEffect(() => {
		const node = ref.current;
		if (!node) return;
		return observeResize(node, ({ contentRect }) =>
			setViewport({ width: Math.floor(contentRect.width), height: Math.floor(contentRect.height) }),
		);
	}, [source, failed]);

	const ready = natural.width > 0 && natural.height > 0 && viewport.width > 0;
	const fit = ready
		? Math.min(
				1,
				Math.max(1, viewport.width - 32) / natural.width,
				Math.max(1, viewport.height - 32) / natural.height,
			)
		: 0;
	const scale = zoom ?? fit;
	const size = formatBytes(data.size ?? Math.floor(data.content.replace(/=+$/, "").length * 0.75));
	const dimensions = natural.width ? `${natural.width} × ${natural.height}` : "Loading image…";
	const metadata = source || failed ? size : `${dimensions} · ${size}`;

	return (
		<div className="@container/tools flex h-full min-h-0 flex-col">
			<div className="flex min-h-10 shrink-0 items-center justify-between gap-1 overflow-x-auto border-b border-edge/60 px-1.5 text-xs whitespace-nowrap text-ink-muted tabular-nums select-none @max-[264px]:gap-0 @max-[264px]:px-1 [scrollbar-width:none]">
				{svg && (
					<div role="group" aria-label="SVG view" className="flex shrink-0 items-center">
						{views.map(({ label, icon: Icon, source: showSource }) => (
							<button
								key={label}
								type="button"
								title={label}
								aria-label={label}
								aria-pressed={source === showSource}
								className={cn(choice, "group @max-[320px]:w-8")}
								onClick={() => setSource(showSource)}
							>
								<span className="rounded-sm px-1.5 py-1 group-aria-pressed:bg-selection">
									<Icon aria-hidden className="size-3.5 @min-[320px]:hidden" />
									<span className="@max-[320px]:hidden">{label}</span>
								</span>
							</button>
						))}
					</div>
				)}
				<span title={metadata} className={cn("truncate px-1", svg && !source && !failed && "@max-[432px]:sr-only")}>
					{source || failed ? (
						size
					) : (
						<>
							{dimensions}
							<span className="@max-[336px]:hidden"> · {size}</span>
						</>
					)}
				</span>
				{!source && !failed && (
					<div role="group" aria-label="Image zoom" className="ms-auto flex shrink-0 items-center">
						<button
							type="button"
							className={toolButton}
							aria-label="Zoom out"
							title="Zoom out"
							disabled={!ready || scale <= minZoom}
							onClick={() => setZoom(Math.max(minZoom, scale / 1.25))}
						>
							<Minus className="size-3.5" aria-hidden />
						</button>
						<button
							type="button"
							title="Actual size (100%)"
							aria-label="Actual size (100%)"
							aria-pressed={zoom === 1}
							disabled={!ready}
							className={cn(choice, "w-11 @max-[264px]:w-9")}
							onClick={() => setZoom(1)}
						>
							{ready ? `${Math.round(scale * 100)}%` : "—"}
						</button>
						<button
							type="button"
							className={toolButton}
							aria-label="Zoom in"
							title="Zoom in"
							disabled={!ready || scale >= maxZoom}
							onClick={() => setZoom(Math.min(maxZoom, scale * 1.25))}
						>
							<Plus className="size-3.5" aria-hidden />
						</button>
						<button
							type="button"
							className={cn(choice, "w-10 @max-[264px]:w-7")}
							title="Fit image"
							aria-pressed={zoom === null}
							onClick={() => setZoom(null)}
						>
							Fit
						</button>
					</div>
				)}
			</div>
			{source ? (
				renderSource(text)
			) : failed ? (
				<div
					role="status"
					className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-ink-muted"
				>
					<ImageOff className="size-5" aria-hidden />
					<span>
						Can’t display this image.{" "}
						{svg ? "Check the SVG source." : "Check the file format or refresh to retry."}
					</span>
				</div>
			) : (
				<div
					ref={ref}
					className="min-h-0 flex-1 overflow-auto overscroll-contain [--tile:color-mix(in_oklch,var(--cw-ink)_4%,transparent)] bg-[conic-gradient(from_90deg,var(--tile)_25%,transparent_0_50%,var(--tile)_0_75%,transparent_0)] bg-size-[20px_20px]"
				>
					<div className="flex size-max min-h-full min-w-full items-center justify-center p-4">
						<img
							src={src}
							alt={basenamePosix(data.path)}
							title={metadata}
							draggable={false}
							className="block max-w-none shrink-0 outline-1 -outline-offset-1 outline-black/10 select-none dark:outline-white/10"
							style={{ width: natural.width * scale, height: natural.height * scale }}
							onError={() => setFailed(true)}
							onLoad={({ currentTarget }) =>
								setNatural({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })
							}
						/>
					</div>
				</div>
			)}
		</div>
	);
}
