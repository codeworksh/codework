import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef } from "react";

import { observeResize } from "../../lib/observers";
import { cn } from "../../lib/utils";
import { basenamePosix, parentPosix } from "./navigation";

const { resolveIcon } = createFileTreeIconResolver();
let sprite: Document | undefined;

// Use the tree's bundled artwork, not file contents. Clone just the chosen glyph to avoid global sprite IDs.
export const FileGlyph = memo(function FileGlyph({ path }: { path: string }) {
	const icon = resolveIcon("file-tree-icon-file", path);
	return (
		<svg
			aria-hidden
			viewBox="0 0 16 16"
			className={cn(
				"pointer-events-none size-3.5 shrink-0 fill-current text-ink-muted",
				["typescript", "react", "css"].includes(icon.token ?? "") && "text-info-foreground",
				["javascript", "json", "svg"].includes(icon.token ?? "") && "text-warning-foreground",
				icon.token === "markdown" && "text-success-foreground",
				icon.token === "image" && "text-destructive-foreground",
			)}
			ref={(node) => {
				if (!node) return;
				sprite ??= new DOMParser().parseFromString(getBuiltInSpriteSheet("complete"), "text/html");
				const symbol = sprite.getElementById(icon.name);
				if (symbol) node.replaceChildren(...Array.from(symbol.children, (child) => child.cloneNode(true)));
			}}
		/>
	);
});

export const toolButton =
	"relative m-1.5 inline-flex size-7 shrink-0 touch-manipulation cursor-pointer items-center justify-center rounded-md text-ink-muted before:absolute before:-inset-1.5 hover:bg-selection hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ink-secondary aria-pressed:bg-selection aria-pressed:text-ink disabled:cursor-default disabled:bg-transparent disabled:text-ink-muted/40 motion-safe:transition-[scale,background-color,color] motion-safe:duration-150 motion-safe:ease-out motion-safe:enabled:active:scale-[0.96] pointer-coarse:size-8 @max-[264px]/tools:pointer-fine:mx-0.5 @max-[264px]/tools:pointer-fine:before:-inset-x-0.5";

export function FileTabs({
	tabs,
	active,
	preview,
	onSelect,
	onClose,
}: {
	tabs: readonly string[];
	active: string;
	preview: string | null;
	onSelect: (path: string, pin?: boolean) => void;
	onClose: (path: string) => void;
}) {
	const strip = useRef<HTMLDivElement>(null);
	const activeIndex = tabs.indexOf(active);
	const labels = useMemo(() => {
		const counts = new Map<string, number>();
		const names = tabs.map(basenamePosix);
		for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
		return names.map((name, i) => ({
			name,
			parent: counts.get(name) === 1 ? null : basenamePosix(parentPosix(tabs[i]!) ?? "/"),
		}));
	}, [tabs]);

	useLayoutEffect(() => {
		const el = strip.current;
		if (!el) return;
		const reveal = () => el.children[activeIndex]?.scrollIntoView({ inline: "nearest", block: "nearest" });
		reveal();
		return observeResize(el, reveal);
	}, [activeIndex, tabs]);

	const move = (index: number, focus = false) => {
		const path = tabs[index];
		if (!path) return;
		onSelect(path);
		if (focus) strip.current?.children[index]?.querySelector("button")?.focus({ preventScroll: true });
	};
	const close = (path: string) => {
		const index = tabs.indexOf(path);
		const el = strip.current;
		if (el?.children[index]?.contains(document.activeElement)) {
			const next = el.children[index + 1] ?? el.children[index - 1];
			next?.querySelector("button")?.focus({ preventScroll: true });
		}
		onClose(path);
	};

	return (
		<div className="@container/tools flex shrink-0 items-center border-b border-edge/60 ps-2 pe-1 text-xs select-none">
			<div
				ref={strip}
				role="group"
				aria-label="Open files"
				className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
			>
				{tabs.map((path, index) => {
					const { name, parent } = labels[index]!;
					const current = path === active;
					const temporary = path === preview;
					return (
						<div
							key={path}
							className={cn(
								"group relative isolate flex h-10 max-w-full shrink-0 items-center before:pointer-events-none before:absolute before:inset-x-0 before:inset-y-2 pointer-fine:before:end-3.5 pointer-fine:hover:before:end-0 pointer-fine:focus-within:before:end-0 before:-z-10 before:rounded-md pointer-coarse:h-11",
								current
									? "text-ink before:bg-selection-strong"
									: "text-ink-muted hover:text-ink hover:before:bg-selection-subtle",
							)}
							onMouseDown={(event) => {
								if (event.button === 1) event.preventDefault();
							}}
							onAuxClick={(event) => {
								if (event.button === 1) close(path);
							}}
						>
							<button
								type="button"
								aria-pressed={current}
								aria-description={temporary ? "Preview. Double-click or press Enter to pin." : undefined}
								title={temporary ? `${path}\nDouble-click to pin` : path}
								className="flex h-full min-w-0 touch-manipulation cursor-pointer items-center gap-1 rounded-md ps-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary"
								onClick={(event) => onSelect(path, event.detail === 0)}
								onDoubleClick={() => onSelect(path, true)}
								onKeyDown={(event) => {
									if (event.altKey || event.ctrlKey || event.metaKey) return;
									switch (event.key) {
										case "ArrowLeft":
											move(index - 1, true);
											break;
										case "ArrowRight":
											move(index + 1, true);
											break;
										case "Home":
											move(0, true);
											break;
										case "End":
											move(tabs.length - 1, true);
											break;
										case "Delete":
											close(path);
											break;
										default:
											return;
									}
									event.preventDefault();
								}}
							>
								<FileGlyph path={path} />
								<span className={cn("max-w-44 truncate", temporary && "italic")}>{name}</span>
								{parent && <span className="max-w-24 truncate text-ink-muted">{parent}</span>}
							</button>
							<button
								type="button"
								aria-label={`Close ${name}${parent ? ` in ${parent}` : ""}`}
								title="Close file"
								className="grid h-full w-6 shrink-0 touch-manipulation cursor-pointer place-items-center rounded-md text-ink-muted group-focus-within:opacity-100 group-hover:opacity-100 hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary pointer-coarse:w-11 pointer-fine:opacity-0"
								onClick={() => close(path)}
							>
								<X className="size-3.5" aria-hidden />
							</button>
						</div>
					);
				})}
			</div>
			<button
				type="button"
				className={toolButton}
				title="Previous file"
				aria-label="Previous file"
				disabled={activeIndex <= 0}
				onClick={() => move(activeIndex - 1)}
			>
				<ChevronLeft className="size-4" aria-hidden />
			</button>
			<button
				type="button"
				className={toolButton}
				title="Next file"
				aria-label="Next file"
				disabled={activeIndex >= tabs.length - 1}
				onClick={() => move(activeIndex + 1)}
			>
				<ChevronRight className="size-4" aria-hidden />
			</button>
		</div>
	);
}
