import { Popover, PopoverContent, PopoverTrigger } from "@codeworksh/ui";
import { Terminal as TerminalIcon } from "lucide-react";

import { CopyButton } from "../session/message";
import { formatTerminalContextLabel, formatTerminalLineRange, type TerminalContextItem } from "./context";

type TerminalContextPreview = Pick<
	TerminalContextItem,
	"terminalLabel" | "tooltip" | "lineStart" | "lineEnd" | "lineCount" | "text"
>;

/**
 * Borderless inline emerald terminal reference (`>_ Terminal 1 lines 1-2`) with a click-to-open
 * floating preview popover, shared between the Composer editor and sent user message bubbles.
 */
export function TerminalContextPopover({
	item,
	inEditor = false,
	onEscapeClose,
}: {
	readonly item: TerminalContextPreview;
	/** Preserve caret & block editor key bubbling when embedded inside `TokenInput`. */
	readonly inEditor?: boolean;
	readonly onEscapeClose?: (() => void) | undefined;
}) {
	const label = formatTerminalContextLabel(item);
	const rangeLabel = formatTerminalLineRange(item);
	const tooltip = item.tooltip ?? item.terminalLabel;

	return (
		<Popover
			onOpenChange={(open, details) => {
				if (!open && details.reason === "escape-key") onEscapeClose?.();
			}}
		>
			<PopoverTrigger
				type="button"
				title={tooltip}
				aria-label={`Preview terminal output, ${label}`}
				{...(inEditor ? { onMouseDown: (event) => event.preventDefault() } : {})}
				className="group/chip inline-flex max-w-full cursor-pointer items-center gap-[0.2em] rounded-sm align-baseline font-medium leading-[normal] text-success-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<TerminalIcon className="size-[1em] shrink-0 self-center" aria-hidden />
				<span className="block min-w-0 self-baseline truncate underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none group-hover/chip:decoration-current group-data-open/chip:decoration-current">
					{label}
				</span>
			</PopoverTrigger>
			<PopoverContent
				side="top"
				align="start"
				sideOffset={6}
				collisionPadding={8}
				initialFocus="content"
				{...(inEditor ? { finalFocus: "none" as const } : {})}
				aria-label={`Terminal output, ${item.terminalLabel}`}
				onKeyDown={(event) => event.stopPropagation()}
				className="flex max-h-(--available-height) w-max min-w-52 max-w-[min(24rem,var(--available-width))] flex-col gap-0 overflow-hidden border-0 bg-popover p-0 text-left shadow-floating outline-none backdrop-blur-none"
			>
				<div className="flex shrink-0 items-center gap-1.5 pane-divider py-0.5 ps-2.5 pe-0.5 text-2xs">
					<TerminalIcon className="size-3 shrink-0 text-success-foreground" aria-hidden />
					<span title={tooltip} className="min-w-0 truncate font-medium text-ink">
						{item.terminalLabel}
					</span>
					<span className="ms-auto shrink-0 pl-3 text-2xs tabular-nums text-ink-muted">{rangeLabel}</span>
					<CopyButton
						label="Copy terminal excerpt"
						text={item.text}
						className="size-6 rounded-sm pointer-coarse:size-9"
						iconClassName="size-3"
					/>
				</div>
				<pre
					className="min-h-0 max-h-60 overflow-auto overscroll-contain whitespace-pre bg-terminal px-2.5 py-2 font-mono text-2xs leading-snug tabular-nums [scrollbar-color:var(--cw-terminal-scrollbar)_transparent] text-terminal-ink focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring [tab-size:4]"
					tabIndex={0}
				>
					{item.text}
				</pre>
			</PopoverContent>
		</Popover>
	);
}
