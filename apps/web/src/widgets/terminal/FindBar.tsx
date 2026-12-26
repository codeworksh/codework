import { isMac } from "@codeworksh/widget/view";
import type { VtSearchResult } from "@codeworksh/vt";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

import { pressable } from "../toolbar";

const findButton = `${pressable} grid size-6 shrink-0 place-items-center rounded-sm text-ink-muted enabled:hover:bg-selection enabled:hover:text-ink disabled:cursor-default disabled:opacity-40 pointer-coarse:size-11`;

export function FindBar({
	query,
	result,
	focusToken,
	onQueryChange,
	onNext,
	onPrev,
	onClose,
}: {
	readonly query: string;
	readonly result: VtSearchResult;
	readonly focusToken: number;
	readonly onQueryChange: (next: string) => void;
	readonly onNext: () => void;
	readonly onPrev: () => void;
	readonly onClose: () => void;
}) {
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, [focusToken]);

	const countLabel =
		query.length === 0
			? ""
			: result.total === 0
				? "No matches"
				: result.selectedIndex === null
					? `${result.total} found`
					: `${result.selectedIndex + 1} / ${result.total}`;

	return (
		<div
			data-testid="terminal-find-bar"
			data-escape-scope=""
			className="@container/find absolute top-2 end-3 z-20 flex w-60 max-w-[calc(100%-1.5rem)] flex-wrap items-center rounded-lg bg-popover p-1 text-xs shadow-floating"
			onMouseDown={(e) => e.stopPropagation()}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.preventDefault();
					onClose();
				}
			}}
		>
			<input
				ref={inputRef}
				type="text"
				value={query}
				placeholder="Find…"
				aria-label="Find in terminal"
				className="h-6 min-w-0 flex-1 rounded-sm bg-transparent px-1.5 text-xs text-ink outline-none placeholder:text-ink-muted hover:bg-selection-subtle focus-visible:inset-ring focus-visible:inset-ring-ink-muted @max-[200px]/find:flex-[1_0_100%] pointer-coarse:flex-[1_0_100%] pointer-coarse:h-11 pointer-coarse:text-base"
				onChange={(e) => onQueryChange(e.target.value)}
				onKeyDown={(e) => {
					const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
					if (e.key === "Enter") {
						e.preventDefault();
						if (e.shiftKey) onPrev();
						else onNext();
					} else if (mod && !e.altKey && e.code === "KeyF") {
						e.preventDefault();
						inputRef.current?.select();
					} else if (mod && !e.altKey && e.code === "KeyG") {
						e.preventDefault();
						if (e.shiftKey) onPrev();
						else onNext();
					}
				}}
			/>
			<span
				role="status"
				title={countLabel}
				className="ms-auto h-4 w-20 truncate px-0.5 text-center text-xs tabular-nums text-ink-secondary"
			>
				{countLabel}
			</span>
			<button
				type="button"
				aria-label="Previous match"
				title="Previous match"
				disabled={result.total === 0}
				className={findButton}
				onClick={onPrev}
			>
				<ChevronUp className="size-3.5" aria-hidden />
			</button>
			<button
				type="button"
				aria-label="Next match"
				title="Next match"
				disabled={result.total === 0}
				className={findButton}
				onClick={onNext}
			>
				<ChevronDown className="size-3.5" aria-hidden />
			</button>
			<button
				type="button"
				aria-label="Close find bar"
				title="Close find bar"
				className={findButton}
				onClick={onClose}
			>
				<X className="size-3.5" aria-hidden />
			</button>
		</div>
	);
}
