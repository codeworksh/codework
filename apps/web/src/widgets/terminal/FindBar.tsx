import type { VtSearchResult } from "@codeworksh/vt";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

export function FindBar({
	query,
	result,
	onQueryChange,
	onNext,
	onPrev,
	onClose,
}: {
	readonly query: string;
	readonly result: VtSearchResult;
	readonly onQueryChange: (next: string) => void;
	readonly onNext: () => void;
	readonly onPrev: () => void;
	readonly onClose: () => void;
}) {
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, []);

	const countLabel =
		query.length === 0
			? ""
			: result.total === 0
				? "No matches"
				: `${(result.selectedIndex ?? 0) + 1} / ${result.total}`;

	return (
		<div
			data-testid="terminal-find-bar"
			className="absolute top-2 right-3 z-20 flex items-center gap-1 rounded-md border border-edge bg-[var(--cw-desktop)] px-2 py-1 text-xs shadow-md"
			onMouseDown={(e) => e.stopPropagation()}
		>
			<input
				ref={inputRef}
				type="text"
				value={query}
				placeholder="Find in terminal…"
				aria-label="Find in terminal"
				className="w-40 bg-transparent text-xs text-ink outline-none placeholder:text-ink-muted"
				onChange={(e) => onQueryChange(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Escape") {
						e.preventDefault();
						onClose();
					} else if (e.key === "Enter") {
						e.preventDefault();
						if (e.shiftKey) onPrev();
						else onNext();
					}
				}}
			/>
			{countLabel.length > 0 && <span className="shrink-0 tabular-nums text-2xs text-ink-muted">{countLabel}</span>}
			<button
				type="button"
				aria-label="Previous match"
				disabled={result.total === 0}
				className="grid size-5 place-items-center rounded text-ink-muted hover:bg-selection-subtle hover:text-ink disabled:opacity-40"
				onClick={onPrev}
			>
				<ChevronUp className="size-3.5" aria-hidden />
			</button>
			<button
				type="button"
				aria-label="Next match"
				disabled={result.total === 0}
				className="grid size-5 place-items-center rounded text-ink-muted hover:bg-selection-subtle hover:text-ink disabled:opacity-40"
				onClick={onNext}
			>
				<ChevronDown className="size-3.5" aria-hidden />
			</button>
			<button
				type="button"
				aria-label="Close find bar"
				className="grid size-5 place-items-center rounded text-ink-muted hover:bg-selection-subtle hover:text-ink"
				onClick={onClose}
			>
				<X className="size-3.5" aria-hidden />
			</button>
		</div>
	);
}
