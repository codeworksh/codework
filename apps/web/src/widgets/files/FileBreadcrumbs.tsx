import { Menu, MenuContent, MenuItem, MenuTrigger } from "@codeworksh/ui";
import { ArrowLeft, ChevronRight, CornerUpLeft, Folder, Link2 } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { observeIntersection, observeResize } from "../../lib/observers";
import { pressable } from "../toolbar";
import { FileGlyph } from "./FileTabs";
import type { FilesClient } from "./data";
import type { FileDirEntry } from "./directory";
import { basenamePosix, breadcrumbSegments, joinPosix, normalizePosix, parentPosix } from "./navigation";

const MAX_DROPDOWN_ENTRIES = 500;
const dropdownItem = `${pressable} flex h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-start text-xs data-highlighted:bg-selection data-highlighted:text-ink pointer-coarse:h-11`;

export interface FileBreadcrumbsProps {
	readonly sessionCwd: string;
	readonly rootPath: string;
	readonly folderTrail: string;
	readonly selectedFile: string | null;
	readonly client: FilesClient;
	readonly onJumpRoot: (targetPath: string) => void;
	readonly onResetCwd: () => void;
	readonly onSelectFile: (absFilePath: string) => void;
}

/**
 * Interactive path breadcrumbs with sibling directory dropdowns, `ArrowLeft` parent navigation,
 * retained dimmed downstream trail when stepping up, and a visible `Back to cwd` pill whenever
 * the user has browsed away from `sessionCwd`.
 */
export function FileBreadcrumbs({
	sessionCwd,
	rootPath,
	folderTrail,
	selectedFile,
	client,
	onJumpRoot,
	onResetCwd,
	onSelectFile,
}: FileBreadcrumbsProps) {
	const normRoot = normalizePosix(rootPath);
	const normCwd = normalizePosix(sessionCwd);
	const outsideCwd = normRoot !== normCwd;
	const parent = parentPosix(normRoot);
	const segments = useMemo(() => breadcrumbSegments(normRoot, folderTrail), [normRoot, folderTrail]);
	const fileName = selectedFile !== null ? basenamePosix(selectedFile) : null;
	const fileParent = selectedFile !== null ? parentPosix(selectedFile) : null;
	const navRef = useRef<HTMLElement>(null);
	const previousRoot = useRef(normRoot);

	useLayoutEffect(() => {
		const el = navRef.current;
		if (!el) return;
		const showRoot = !selectedFile || (outsideCwd && previousRoot.current !== normRoot);
		previousRoot.current = normRoot;
		const reveal = () => {
			if (showRoot) {
				el.querySelector('[aria-current="location"]')?.scrollIntoView({ block: "nearest", inline: "end" });
			} else {
				el.scrollLeft = el.scrollWidth;
			}
		};
		reveal();
		const resize = observeResize(el, reveal);
		const crumbs = Array.from(el.querySelectorAll("[data-crumb]"), (crumb) =>
			observeIntersection(
				crumb,
				({ boundingClientRect, rootBounds }) => {
					crumb.toggleAttribute(
						"data-clipped",
						rootBounds !== null && boundingClientRect.left < rootBounds.left - 14,
					);
				},
				{ root: el, threshold: [0, 0.99] },
			),
		);
		return () => {
			resize();
			for (const unsubscribe of crumbs) unsubscribe();
		};
	}, [normRoot, folderTrail, selectedFile, outsideCwd]);

	const onBarKeyDown = useCallback(
		(event: KeyboardEvent<HTMLElement>) => {
			// Keys inside a crumb's dropdown menu belong to the menu.
			if (
				event.defaultPrevented ||
				!(event.target instanceof Element) ||
				event.target.closest('[role="menu"]') !== null
			)
				return;
			if (event.key === "ArrowLeft" && !event.metaKey && !event.ctrlKey && !event.altKey && parent !== null) {
				const target = event.target;
				if (target instanceof HTMLElement && target.closest("input, textarea") !== null) return;
				event.preventDefault();
				onJumpRoot(parent);
			}
		},
		[parent, onJumpRoot],
	);

	return (
		<>
			{outsideCwd && (
				<button
					type="button"
					onClick={onResetCwd}
					aria-label="Back to cwd"
					title={`Return to ${normCwd}`}
					className={`${pressable} me-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-selection px-2 text-xs font-medium text-ink hover:bg-selection-strong pointer-coarse:h-11`}
				>
					<CornerUpLeft className="size-3 shrink-0" aria-hidden />
					<span className="@max-[340px]/tools:sr-only">Back to cwd</span>
				</button>
			)}
			<nav
				ref={navRef}
				aria-label="Current path"
				onKeyDown={onBarKeyDown}
				className="@container flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-xs select-none [scrollbar-width:none]"
			>
				{parent !== null && (
					<button
						type="button"
						onClick={() => onJumpRoot(parent)}
						aria-label="Parent directory"
						title={`Go up to ${parent}`}
						className={`${pressable} grid size-7 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-selection hover:text-ink pointer-coarse:size-11`}
					>
						<ArrowLeft className="size-3.5" aria-hidden />
					</button>
				)}
				<div className="flex shrink-0 items-center gap-0.5">
					{segments.map((seg, index) => (
						<div key={seg.path} data-crumb="" className="group/crumb flex shrink-0 items-center gap-0.5">
							{index > 0 && <ChevronRight className="size-3 shrink-0 text-ink-muted/60" aria-hidden />}
							<BreadcrumbDropdown
								label={seg.label}
								dirPath={seg.path}
								isCurrentRoot={seg.path === normRoot}
								trailing={seg.trailing}
								client={client}
								onJumpRoot={onJumpRoot}
								onSelectFile={onSelectFile}
							/>
						</div>
					))}
					{fileName !== null && fileParent !== null && (
						<div className="flex shrink-0 items-center gap-0.5">
							<ChevronRight className="size-3 shrink-0 text-ink-muted/60" aria-hidden />
							<span
								title={selectedFile ?? undefined}
								className="max-w-[min(12rem,100cqw)] truncate rounded-md px-1.5 py-0.5 font-medium text-ink"
							>
								{fileName}
							</span>
						</div>
					)}
				</div>
			</nav>
		</>
	);
}

function BreadcrumbDropdown({
	label,
	dirPath,
	isCurrentRoot,
	trailing,
	client,
	onJumpRoot,
	onSelectFile,
}: {
	readonly label: string;
	readonly dirPath: string;
	readonly isCurrentRoot: boolean;
	readonly trailing: boolean;
	readonly client: FilesClient;
	readonly onJumpRoot: (targetPath: string) => void;
	readonly onSelectFile: (absFilePath: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [loading, setLoading] = useState(false);
	const [entries, setEntries] = useState<ReadonlyArray<FileDirEntry> | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setLoading(true);
		setError(null);
		void client.list(dirPath).then((outcome) => {
			if (cancelled) return;
			setLoading(false);
			if (outcome.ok) {
				setEntries(outcome.data.entries);
			} else {
				setError(outcome.message);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [open, dirPath, client]);

	return (
		<Menu open={open} onOpenChange={setOpen}>
			<MenuTrigger
				title={dirPath}
				aria-current={isCurrentRoot ? "location" : undefined}
				className={`${pressable} relative h-7 min-w-0 max-w-[min(9rem,100cqw)] rounded-md px-1.5 text-start text-xs hover:bg-selection data-open:bg-selection pointer-coarse:h-11 ${
					trailing
						? "text-ink-muted hover:text-ink"
						: isCurrentRoot
							? "text-ink"
							: "text-ink-secondary hover:text-ink"
				}`}
			>
				<span className="min-w-0 truncate group-data-clipped/crumb:opacity-0">{label}</span>
				<span
					aria-hidden
					className="pointer-events-none absolute end-1.5 hidden text-ink-muted group-data-clipped/crumb:block"
				>
					…
				</span>
			</MenuTrigger>
			<MenuContent
				align="start"
				aria-label={dirPath}
				className="max-h-[min(18rem,var(--available-height))] w-64 overflow-y-auto overscroll-contain [scrollbar-color:var(--cw-scrollbar)_transparent] border-0 bg-popover p-1 shadow-floating backdrop-blur-none"
				onMouseDown={(event) => event.stopPropagation()}
			>
				<MenuItem
					onSelect={() => onJumpRoot(dirPath)}
					title={dirPath}
					className={`${dropdownItem} pane-divider font-medium text-ink`}
				>
					<Folder className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
					<span className="truncate">Open {dirPath}</span>
				</MenuItem>
				{loading && entries === null && (
					<p role="status" className="px-2 py-2 text-xs text-ink-muted">
						Loading…
					</p>
				)}
				{error !== null && (
					<p role="alert" className="px-2 py-2 text-xs text-destructive-foreground">
						{error}
					</p>
				)}
				{entries !== null && entries.length === 0 && (
					<p className="px-2 py-2 text-xs text-ink-muted">Empty directory</p>
				)}
				{entries?.slice(0, MAX_DROPDOWN_ENTRIES).map((entry) => {
					const childPath = joinPosix(dirPath, entry.name);
					const isDir = entry.kind === "directory";
					return (
						<MenuItem
							key={entry.name}
							label={entry.name}
							onSelect={() => {
								if (isDir) onJumpRoot(childPath);
								else onSelectFile(childPath);
							}}
							title={childPath}
							className={`${dropdownItem} ${entry.ignored ? "text-ink-muted/70" : "text-ink"}`}
						>
							{isDir ? (
								<Folder className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							) : entry.kind === "symlink" ? (
								<Link2 className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							) : (
								<FileGlyph path={childPath} />
							)}
							<span className="truncate">{entry.name}</span>
						</MenuItem>
					);
				})}
				{entries !== null && entries.length > MAX_DROPDOWN_ENTRIES && (
					<MenuItem onSelect={() => onJumpRoot(dirPath)} className={`${dropdownItem} text-ink-muted`}>
						<span className="truncate tabular-nums">
							{entries.length - MAX_DROPDOWN_ENTRIES} more: open folder to see all
						</span>
					</MenuItem>
				)}
			</MenuContent>
		</Menu>
	);
}
