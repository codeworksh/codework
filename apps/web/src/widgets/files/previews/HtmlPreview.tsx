import type { FilesReadOutput } from "@codeworksh/contract";
import { type ReactNode, useState } from "react";

import { cn } from "../../../lib/utils";
import { formatBytes } from "../data";
import { basenamePosix } from "../navigation";
import { previewChoiceButton } from "../previewKind";

/** Sandboxed HTML preview (zero script execution, zero origin access) with Preview / Source toggle. */
export function HtmlPreview({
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
				<div role="group" aria-label="HTML view" className="flex shrink-0 items-center">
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
					Sandboxed · {formatBytes(data.size ?? data.content.length)}
				</span>
			</div>
			{source ? (
				renderSource(data.content)
			) : (
				<iframe
					title={basenamePosix(data.path)}
					sandbox=""
					srcDoc={data.content}
					className="min-h-0 w-full flex-1 border-0 bg-white"
				/>
			)}
		</div>
	);
}
