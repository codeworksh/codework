import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef } from "react";

import { observeResize } from "../../lib/observers";
import { cn } from "../../lib/utils";
import { tabBar, tabButton, tabClose, tabGroup, toolButton } from "../toolbar";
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

export { toolButton } from "../toolbar";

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
		<div className={tabBar}>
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
								tabGroup,
								current
									? "text-ink before:bg-selection-strong"
									: "text-ink-muted hover:text-ink hover:before:bg-selection",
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
								className={tabButton}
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
								className={tabClose}
								onClick={() => close(path)}
							>
								<X className="size-5 p-0.5" aria-hidden />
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
