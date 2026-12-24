import type { FilesReadOutput } from "@codeworksh/contract";
import { AlertCircle, Film, Music, Type } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";

import { formatBytes } from "../data";
import { basenamePosix } from "../navigation";
import { base64ToBytes, extOf } from "../previewKind";

function useBlobUrl(base64: string, mime: string): string {
	const url = useMemo(() => {
		const bytes = base64ToBytes(base64);
		return URL.createObjectURL(new Blob([bytes], { type: mime }));
	}, [base64, mime]);

	useEffect(() => () => URL.revokeObjectURL(url), [url]);
	return url;
}

function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "";
	const total = Math.floor(seconds);
	const mins = Math.floor(total / 60);
	const secs = total % 60;
	return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function AudioPreview({ data }: { readonly data: FilesReadOutput }) {
	const url = useBlobUrl(data.content, data.mime);
	const [duration, setDuration] = useState<number | null>(null);
	const [failed, setFailed] = useState(false);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-edge/60 px-3 text-xs text-ink-muted tabular-nums select-none">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate">
					<Music className="size-3.5 shrink-0" aria-hidden />
					<span className="truncate text-ink">{basenamePosix(data.path)}</span>
				</span>
				<span className="shrink-0 whitespace-nowrap">
					{duration !== null ? `${formatDuration(duration)} · ` : ""}
					{data.mime} · {formatBytes(data.size)}
				</span>
			</div>
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
				{failed ? (
					<div role="status" className="flex flex-col items-center gap-1.5 text-center text-xs text-ink-muted">
						<AlertCircle className="size-5" aria-hidden />
						<span>Audio format is not supported by this browser.</span>
					</div>
				) : (
					<audio
						controls
						src={url}
						className="w-full max-w-md"
						onLoadedMetadata={({ currentTarget }) => setDuration(currentTarget.duration)}
						onError={() => setFailed(true)}
					/>
				)}
			</div>
		</div>
	);
}

export function VideoPreview({ data }: { readonly data: FilesReadOutput }) {
	const url = useBlobUrl(data.content, data.mime);
	const [meta, setMeta] = useState<{
		readonly width: number;
		readonly height: number;
		readonly duration: number;
	} | null>(null);
	const [failed, setFailed] = useState(false);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-edge/60 px-3 text-xs text-ink-muted tabular-nums select-none">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate">
					<Film className="size-3.5 shrink-0" aria-hidden />
					<span className="truncate text-ink">{basenamePosix(data.path)}</span>
				</span>
				<span className="shrink-0 whitespace-nowrap">
					{meta !== null ? `${meta.width} × ${meta.height} · ${formatDuration(meta.duration)} · ` : ""}
					{formatBytes(data.size)}
				</span>
			</div>
			<div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/20 p-4">
				{failed ? (
					<div role="status" className="flex flex-col items-center gap-1.5 text-center text-xs text-ink-muted">
						<AlertCircle className="size-5" aria-hidden />
						<span>Video format is not supported by this browser.</span>
					</div>
				) : (
					<video
						controls
						playsInline
						src={url}
						className="max-h-full max-w-full rounded outline-1 outline-edge"
						onLoadedMetadata={({ currentTarget }) =>
							setMeta({
								width: currentTarget.videoWidth,
								height: currentTarget.videoHeight,
								duration: currentTarget.duration,
							})
						}
						onError={() => setFailed(true)}
					/>
				)}
			</div>
		</div>
	);
}

const FONT_SIZES = [12, 16, 20, 28, 40] as const;

export function FontPreview({ data }: { readonly data: FilesReadOutput }) {
	const id = useId().replace(/[^a-zA-Z0-9]/g, "");
	const family = `cw-font-preview-${id}`;
	const [sample, setSample] = useState("The quick brown fox jumps over the lazy dog 0123456789");
	const [ready, setReady] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		let face: FontFace | undefined;
		setReady(false);
		setError(null);
		try {
			const bytes = base64ToBytes(data.content);
			face = new FontFace(family, bytes.buffer);
			void face
				.load()
				.then((loaded) => {
					if (cancelled) return;
					document.fonts.add(loaded);
					setReady(true);
				})
				.catch((err: unknown) => {
					if (!cancelled) setError(err instanceof Error ? err.message : "Could not load font face.");
				});
		} catch (err) {
			setError(err instanceof Error ? err.message : "Invalid font file.");
		}
		return () => {
			cancelled = true;
			if (face !== undefined) document.fonts.delete(face);
		};
	}, [data.content, family]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-edge/60 px-3 text-xs text-ink-muted tabular-nums select-none">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate">
					<Type className="size-3.5 shrink-0" aria-hidden />
					<span className="truncate text-ink">{basenamePosix(data.path)}</span>
				</span>
				<span className="shrink-0 whitespace-nowrap">
					{extOf(data.path).toUpperCase()} · {formatBytes(data.size)}
				</span>
			</div>
			{error !== null ? (
				<div
					role="status"
					className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-xs text-destructive"
				>
					<AlertCircle className="size-5" aria-hidden />
					<span>{error}</span>
				</div>
			) : !ready ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-muted">Loading font…</div>
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain p-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="mx-auto max-w-3xl space-y-5">
						<input
							type="text"
							value={sample}
							onChange={(e) => setSample(e.target.value)}
							aria-label="Font preview text"
							className="h-8 w-full rounded-md border border-edge bg-frame-top px-2.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring"
						/>
						<div className="space-y-4 text-ink" style={{ fontFamily: `"${family}", sans-serif` }}>
							{FONT_SIZES.map((px) => (
								<div key={px} className="border-b border-edge/40 pb-3">
									<div className="mb-1 font-mono text-[10px] text-ink-muted tabular-nums">{px}px</div>
									<p style={{ fontSize: `${px}px`, lineHeight: 1.3 }} className="break-words">
										{sample || "AaBbCcDdEeFfGg"}
									</p>
								</div>
							))}
							<div className="space-y-1 pt-1 text-base leading-relaxed">
								<p>ABCDEFGHIJKLMNOPQRSTUVWXYZ</p>
								<p>abcdefghijklmnopqrstuvwxyz</p>
								<p>0123456789 !@#$%^&amp;*()-_=+[]&#123;&#125;;:&apos;&quot;,.&lt;&gt;/?</p>
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
