import type { FilesReadOutput } from "@codeworksh/contract";
import { type ReactNode, useMemo, useState } from "react";

import { cn } from "../../../lib/utils";
import { Markdown } from "../../session/markdown";
import { formatBytes } from "../data";
import { previewChoiceButton } from "../previewKind";

interface NotebookOutput {
	readonly output_type?: string;
	readonly text?: string | ReadonlyArray<string>;
	readonly data?: Readonly<Record<string, string | ReadonlyArray<string>>>;
	readonly ename?: string;
	readonly evalue?: string;
	readonly traceback?: ReadonlyArray<string>;
}

interface NotebookCell {
	readonly cell_type?: string;
	readonly execution_count?: number | null;
	readonly source?: string | ReadonlyArray<string>;
	readonly outputs?: ReadonlyArray<NotebookOutput>;
}

interface NotebookDoc {
	readonly cells?: ReadonlyArray<NotebookCell>;
	readonly metadata?: {
		readonly kernelspec?: { readonly display_name?: string; readonly language?: string };
		readonly language_info?: { readonly name?: string };
	};
}

const joinLines = (value: string | ReadonlyArray<string> | undefined): string =>
	typeof value === "string" ? value : value === undefined ? "" : value.join("");

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const stripAnsi = (value: string): string => value.replace(ANSI_ESCAPE, "");

export function NotebookPreview({
	data,
	renderSource,
}: {
	readonly data: FilesReadOutput;
	readonly renderSource: (content: string) => ReactNode;
}) {
	const [source, setSource] = useState(false);
	const parsed = useMemo<
		{ readonly ok: true; readonly doc: NotebookDoc } | { readonly ok: false; readonly error: string }
	>(() => {
		if (source) return { ok: true, doc: {} };
		try {
			const doc = JSON.parse(data.content) as NotebookDoc;
			if (!Array.isArray(doc.cells)) return { ok: false, error: "Invalid notebook: missing cells array." };
			return { ok: true, doc };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : "Could not parse notebook JSON." };
		}
	}, [data.content, source]);

	const cells = parsed.ok ? (parsed.doc.cells ?? []) : [];
	const kernel = parsed.ok
		? (parsed.doc.metadata?.kernelspec?.display_name ?? parsed.doc.metadata?.language_info?.name ?? "Notebook")
		: "Notebook";
	const lang = parsed.ok
		? (parsed.doc.metadata?.language_info?.name ?? parsed.doc.metadata?.kernelspec?.language ?? "python")
		: "python";

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-edge/60 px-1.5 text-xs text-ink-muted tabular-nums select-none">
				<div role="group" aria-label="Notebook view" className="flex shrink-0 items-center">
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
				<span className="truncate px-1.5 whitespace-nowrap">
					{kernel} · {cells.length} {cells.length === 1 ? "cell" : "cells"} ·{" "}
					{formatBytes(data.size ?? data.content.length)}
				</span>
			</div>
			{source ? (
				renderSource(data.content)
			) : !parsed.ok ? (
				<div className="flex flex-1 items-center justify-center p-6 text-xs text-destructive">{parsed.error}</div>
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain px-5 py-4 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="mx-auto max-w-4xl space-y-4">
						{cells.map((cell, idx) => {
							const text = joinLines(cell.source);
							if (cell.cell_type === "markdown") {
								return (
									<div key={idx} className="px-1 text-sm text-ink">
										<Markdown text={text} />
									</div>
								);
							}
							if (cell.cell_type === "code") {
								return (
									<div key={idx} className="overflow-hidden rounded-lg border border-edge/70 bg-frame-top">
										<div className="flex items-center justify-between border-b border-edge/60 px-3 py-1 font-mono text-[11px] text-ink-muted tabular-nums">
											<span>In [{cell.execution_count ?? " "}]:</span>
											<span>{lang}</span>
										</div>
										<div className="max-h-96 overflow-auto bg-frame">
											<pre className="p-3 font-mono text-xs leading-5 text-ink">
												<code>{text}</code>
											</pre>
										</div>
										{cell.outputs && cell.outputs.length > 0 && (
											<div className="space-y-2 border-t border-edge/60 bg-frame/70 px-3 py-2 text-xs">
												{cell.outputs.map((out, oIdx) => (
													<CellOutput key={oIdx} output={out} />
												))}
											</div>
										)}
									</div>
								);
							}
							return (
								<pre
									key={idx}
									className="overflow-auto rounded-lg border border-edge/60 p-3 font-mono text-xs text-ink-secondary"
								>
									{text}
								</pre>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);
}

function CellOutput({ output }: { readonly output: NotebookOutput }) {
	if (output.output_type === "stream") {
		return (
			<pre className="overflow-auto font-mono text-xs leading-5 whitespace-pre-wrap text-ink-secondary">
				{stripAnsi(joinLines(output.text))}
			</pre>
		);
	}
	if (output.output_type === "error") {
		const tb = output.traceback
			? stripAnsi(output.traceback.join("\n"))
			: `${output.ename ?? "Error"}: ${output.evalue ?? ""}`;
		return (
			<pre className="overflow-auto rounded bg-destructive/10 p-2 font-mono text-xs leading-5 whitespace-pre-wrap text-destructive">
				{tb}
			</pre>
		);
	}
	const bundle = output.data;
	if (!bundle) return null;
	const png = joinLines(bundle["image/png"]).replace(/\s+/g, "");
	if (png) {
		return <img src={`data:image/png;base64,${png}`} alt="Notebook output" className="max-h-96 max-w-full rounded" />;
	}
	const jpeg = joinLines(bundle["image/jpeg"]).replace(/\s+/g, "");
	if (jpeg) {
		return (
			<img src={`data:image/jpeg;base64,${jpeg}`} alt="Notebook output" className="max-h-96 max-w-full rounded" />
		);
	}
	const svg = joinLines(bundle["image/svg+xml"]);
	if (svg) {
		return (
			<img
				src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
				alt="Notebook SVG output"
				className="max-h-96 max-w-full rounded"
			/>
		);
	}
	const plain = joinLines(bundle["text/plain"]);
	if (plain) {
		return (
			<pre className="overflow-auto font-mono text-xs leading-5 whitespace-pre-wrap text-ink">
				{stripAnsi(plain)}
			</pre>
		);
	}
	return null;
}
