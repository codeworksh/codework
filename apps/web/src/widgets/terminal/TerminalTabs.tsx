import type { TerminalID, TerminalInfo } from "@codeworksh/contract";
import { Eraser, Plus, RotateCw, Terminal as TerminalIcon, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { observeResize } from "../../lib/observers";
import { cn } from "../../lib/utils";
import { toolButton } from "../files/FileTabs";

const labelFor = (info: TerminalInfo, index: number): string => {
	const title = info.title?.trim();
	if (title !== undefined && title.length > 0) return title;
	const parts = info.shell.split(/[/\\]/);
	const base = parts[parts.length - 1]?.trim();
	return base && base.length > 0 ? base : `shell ${index + 1}`;
};

export function TerminalTabs({
	terminals,
	activeId,
	busy,
	onSelect,
	onNew,
	onClose,
	onClear,
	onRestart,
}: {
	readonly terminals: ReadonlyArray<TerminalInfo>;
	readonly activeId: TerminalID | null;
	readonly busy: boolean;
	readonly onSelect: (id: TerminalID) => void;
	readonly onNew: () => void;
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
		<div className="@container/tools flex h-9 shrink-0 items-center border-b border-edge/60 bg-[var(--cw-desktop)] ps-2 pe-1 text-xs select-none">
			<div
				ref={strip}
				role="tablist"
				aria-label="Open terminals"
				className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
			>
				{terminals.map((term, index) => {
					const current = term.id === activeId;
					const label = labelFor(term, index);
					const exited = term.status === "exited";
					return (
						<div
							key={term.id}
							className={cn(
								"group relative isolate flex h-9 max-w-full shrink-0 items-center before:pointer-events-none before:absolute before:inset-x-0 before:inset-y-1.5 pointer-fine:before:end-3.5 pointer-fine:hover:before:end-0 pointer-fine:focus-within:before:end-0 before:-z-10 before:rounded-md",
								current
									? "text-ink before:bg-selection-strong"
									: "text-ink-muted hover:text-ink hover:before:bg-selection-subtle",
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
								title={`${label} — ${term.cwd}`}
								className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary"
								onClick={() => onSelect(term.id)}
							>
								<TerminalIcon
									className={cn("size-3.5 shrink-0", exited ? "text-warning-foreground" : "text-ink-muted")}
									aria-hidden
								/>
								<span className="max-w-40 truncate font-medium">{label}</span>
								{exited && <span className="text-2xs text-ink-muted">(exited)</span>}
							</button>
							<button
								type="button"
								aria-label={`Kill ${label}`}
								title="Kill terminal"
								className="grid h-full w-6 shrink-0 cursor-pointer place-items-center rounded-md text-ink-muted group-focus-within:opacity-100 group-hover:opacity-100 hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary pointer-fine:opacity-0"
								onClick={() => onClose(term.id)}
							>
								<X className="size-3.5" aria-hidden />
							</button>
						</div>
					);
				})}
				<button
					type="button"
					aria-label="New terminal"
					title="New terminal"
					disabled={busy}
					className={toolButton}
					onClick={onNew}
				>
					<Plus className="size-3.5" aria-hidden />
				</button>
			</div>
			<div className="flex shrink-0 items-center">
				<button
					type="button"
					aria-label="Clear terminal"
					title="Clear terminal"
					disabled={activeId === null || busy}
					className={toolButton}
					onClick={onClear}
				>
					<Eraser className="size-3.5" aria-hidden />
				</button>
				<button
					type="button"
					aria-label="Restart terminal"
					title="Restart terminal"
					disabled={activeId === null || busy}
					className={toolButton}
					onClick={onRestart}
				>
					<RotateCw className="size-3.5" aria-hidden />
				</button>
			</div>
		</div>
	);
}
