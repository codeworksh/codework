import type { FilesReadOutput } from "@codeworksh/contract";
import { type ReactNode, useState } from "react";

import { cn } from "../../../lib/utils";
import { Markdown } from "../../session/markdown";
import { formatBytes } from "../data";
import { previewChoiceButton } from "../previewKind";

export function MarkdownPreview({
	data,
	renderSource,
}: {
	readonly data: FilesReadOutput;
	readonly renderSource: (content: string) => ReactNode;
}) {
	const [source, setSource] = useState(false);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-edge/60 px-1.5 text-xs text-ink-muted tabular-nums select-none">
				<div role="group" aria-label="Markdown view" className="flex shrink-0 items-center">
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
					{data.truncated ? `First ${formatBytes(data.content.length)} of ` : ""}
					{formatBytes(data.size ?? data.content.length)}
				</span>
			</div>
			{source ? (
				renderSource(data.content)
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="mx-auto max-w-3xl text-sm text-ink">
						<Markdown text={data.content} />
					</div>
				</div>
			)}
		</div>
	);
}
