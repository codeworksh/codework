import type { TerminalID, TerminalInfo } from "@codeworksh/contract";
import {
	Eraser,
	Plus,
	RotateCw,
	Search,
	SquareSplitHorizontal,
	SquareSplitVertical,
	Terminal as TerminalIcon,
	X,
} from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { observeResize } from "../../lib/observers";
import { cn } from "../../lib/utils";
import { tabBar, tabButton, tabClose, tabGroup, toolButton } from "../toolbar";
import { terminalDisplayLabel, terminalSource } from "./context";

const action = `${toolButton} @max-[540px]/tools:pointer-fine:mx-0.5 @max-[540px]/tools:pointer-fine:before:-inset-x-0.5`;

export function TerminalTabs({
	terminals,
	activeId,
	splitIds,
	busy,
	canSplit,
	onSelect,
	onNew,
	onSplitHorizontal,
	onSplitVertical,
	onFind,
	onClose,
	onClear,
	onRestart,
}: {
	readonly terminals: ReadonlyArray<TerminalInfo>;
	readonly activeId: TerminalID | null;
	readonly splitIds: ReadonlyArray<TerminalID>;
	readonly busy: boolean;
	readonly canSplit: boolean;
	readonly onSelect: (id: TerminalID) => void;
	readonly onNew: () => void;
	readonly onSplitHorizontal: () => void;
	readonly onSplitVertical: () => void;
	readonly onFind: () => void;
	readonly onClose: (id: TerminalID) => void;
	readonly onClear: () => void;
	readonly onRestart: () => void;
}) {
	const strip = useRef<HTMLDivElement>(null);
	const activeIndex = terminals.findIndex((t) => t.id === activeId);

	useLayoutEffect(() => {
		const el = strip.current;
		if (!el || activeIndex < 0) return;
		const reveal = () => el.children[activeIndex]?.scrollIntoView({ inline: "nearest", block: "nearest" });
		reveal();
		return observeResize(el, reveal);
	}, [activeIndex, terminals]);

	return (
		<div className={cn(tabBar, "flex-wrap bg-frame")}>
			<div
				ref={strip}
				role="tablist"
				aria-label="Open terminals"
				className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] @max-[340px]/tools:basis-full"
			>
				{terminals.map((term, index) => {
					const current = term.id === activeId;
					const inSplit = splitIds.length > 1 && splitIds.includes(term.id);
					const source = terminalSource(term);
					const label = terminalDisplayLabel(source);
					const suffix = terminals.length > 1 ? ` ${index + 1}` : "";
					const exited = term.status === "exited";
					const runningCmd = !exited && term.busy === true;
					return (
						<div
							key={term.id}
							className={cn(
								tabGroup,
								current
									? "text-ink before:bg-selection-strong"
									: inSplit
										? "text-ink before:bg-selection-subtle hover:before:bg-selection"
										: "text-ink-muted hover:text-ink hover:before:bg-selection",
							)}
							onMouseDown={(event) => {
								if (event.button === 1) event.preventDefault();
							}}
							onAuxClick={(event) => {
								if (event.button === 1) onClose(term.id);
							}}
						>
							<button
								type="button"
								role="tab"
								aria-selected={current}
								title={source.tooltip}
								className={tabButton}
								onClick={() => onSelect(term.id)}
							>
								<span className="relative flex shrink-0 items-center">
									<TerminalIcon
										className={cn("size-3.5 shrink-0", exited ? "text-warning-foreground" : "text-ink-muted")}
										aria-hidden
									/>
									{runningCmd && (
										<span
											aria-label="Command running"
											className="pointer-events-none absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-success ring-1 ring-frame"
										/>
									)}
								</span>
								<span className="max-w-44 truncate">{label}</span>
								{suffix && <span className="shrink-0 font-normal text-ink-muted">{suffix}</span>}
								{exited && <span className="shrink-0 text-2xs font-normal text-ink-muted">(exited)</span>}
							</button>
							<button
								type="button"
								aria-label={`${exited ? "Close" : "Kill"} ${label}${suffix}`}
								title={exited ? "Close terminal" : "Kill terminal"}
								className={tabClose}
								onClick={() => onClose(term.id)}
							>
								<X className="size-5 p-0.5" aria-hidden />
							</button>
						</div>
					);
				})}
			</div>
			<div className="ms-auto flex max-w-full items-center overflow-x-auto [scrollbar-width:none]">
				<button
					type="button"
					aria-label="New terminal"
					title="New terminal"
					disabled={busy}
					className={action}
					onClick={onNew}
				>
					<Plus className="size-3.5" aria-hidden />
				</button>
				<button
					type="button"
					aria-label="Split terminal right"
					title="Split terminal right"
					disabled={!canSplit || busy}
					className={action}
					onClick={onSplitHorizontal}
				>
					<SquareSplitHorizontal className="size-3.5" aria-hidden />
				</button>
				<button
					type="button"
					aria-label="Split terminal down"
					title="Split terminal down"
					disabled={!canSplit || busy}
					className={action}
					onClick={onSplitVertical}
				>
					<SquareSplitVertical className="size-3.5" aria-hidden />
				</button>
				<span aria-hidden className="mx-1 h-4 w-px bg-edge" />
				<button
					type="button"
					aria-label="Find in terminal"
					title="Find in terminal (⌘F)"
					disabled={activeId === null || busy}
					className={action}
					onClick={onFind}
				>
					<Search className="size-3.5" aria-hidden />
				</button>
				<button
					type="button"
					aria-label="Clear terminal"
					title="Clear terminal"
					disabled={activeId === null || busy}
					className={action}
					onClick={onClear}
				>
					<Eraser className="size-3.5" aria-hidden />
				</button>
				<button
					type="button"
					aria-label="Restart terminal"
					title="Restart terminal"
					disabled={activeId === null || busy}
					className={action}
					onClick={onRestart}
				>
					<RotateCw className="size-3.5" aria-hidden />
				</button>
			</div>
		</div>
	);
}
