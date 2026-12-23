import type { BranchEntry, WorktreeBaseRef, WorktreeDefaultMode } from "@codeworksh/contract";
import {
	Command,
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
	Input,
	MiddleTruncate,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Switch,
} from "@codeworksh/ui";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Predicate } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { Check, ChevronDown, Copy, FolderGit2, GitBranch, GitFork, Plus, RefreshCw, Search } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";
import { SegmentedRadioGroup } from "@/settings/controls";
import { Server } from "../kernel/rpc";
import { codeworkKey } from "../kernel/servers";

const controlSize = "h-8 w-full min-w-0 shrink-0 rounded-md";
const settingSize = "@min-[560px]:w-60";
export const worktreeFieldClass = `${controlSize} touch-manipulation px-2 font-mono text-xs placeholder:text-ink-muted/80 sm:text-xs pointer-coarse:min-h-11 pointer-coarse:text-base sm:pointer-coarse:text-base`;
export const worktreeInputClass = `${worktreeFieldClass} ${settingSize}`;
const pickerClass = `${controlSize} ${settingSize} inline-flex pointer-coarse:h-auto pointer-coarse:[&>button]:min-h-11 [&>button]:touch-manipulation items-stretch gap-0.5 border border-edge bg-selection p-0.5 [&>button]:h-auto [&>button]:flex-1 [&>button]:rounded-sm [&>button]:px-1 [&>button]:whitespace-nowrap [&>button:focus-visible]:ring-1 [&>button:focus-visible]:ring-inset [&>button:focus-visible]:ring-ink/40`;

const inheritOption = (label: string) => ({
	value: "inherit" as const,
	label: (
		<span title={`Inherit (${label})`}>
			Inherit<span className="sr-only"> ({label})</span>
		</span>
	),
});

export function WorktreeBasePicker({
	value,
	inherited,
	onChange,
}: {
	readonly value: WorktreeBaseRef | undefined;
	readonly inherited?: WorktreeBaseRef;
	readonly onChange: (next: WorktreeBaseRef | undefined) => void;
}) {
	return (
		<SegmentedRadioGroup<WorktreeBaseRef | "inherit">
			ariaLabel="Default Base"
			value={value ?? "inherit"}
			onChange={(next) => onChange(next === "inherit" ? undefined : next)}
			options={[
				...(inherited === undefined ? [] : [inheritOption(inherited === "current" ? "Current" : "Default")]),
				{ value: "default", label: inherited === undefined ? "Default Branch" : "Default" },
				{ value: "current", label: inherited === undefined ? "Current Branch" : "Current" },
			]}
			className={pickerClass}
		/>
	);
}

export function WorktreeDefaultModePicker({
	value,
	inherited,
	onChange,
}: {
	readonly value: WorktreeDefaultMode | undefined;
	readonly inherited?: WorktreeDefaultMode;
	readonly onChange: (next: WorktreeDefaultMode | undefined) => void;
}) {
	return (
		<SegmentedRadioGroup<WorktreeDefaultMode | "inherit">
			ariaLabel="Default Mode"
			value={value ?? "inherit"}
			onChange={(next) => onChange(next === "inherit" ? undefined : next)}
			options={[
				...(inherited === undefined ? [] : [inheritOption(inherited === "worktree" ? "Worktree" : "Checkout")]),
				{ value: "local", label: inherited === undefined ? "Current Checkout" : "Checkout" },
				{ value: "worktree", label: inherited === undefined ? "New Worktree" : "Worktree" },
			]}
			className={pickerClass}
		/>
	);
}

export type WorktreeSelection =
	| {
			readonly mode: "local";
			/** Target local/remote branch to check out (or create) on session start; omitted keeps current HEAD. */
			readonly branch?: string;
			/** Optional base ref when creating a new local branch. */
			readonly baseRef?: string;
	  }
	| {
			readonly mode: "worktree";
			/** Base branch/ref to branch the new worktree from (omitted uses repo default/HEAD per settings). */
			readonly baseRef?: string;
			/** Optional explicit branch name (prefixed with `branchPrefix` unless it contains `/`). */
			readonly branch?: string;
			/** Fetch and branch from the tracked remote branch when available. */
			readonly startFromRemote?: boolean;
			/** If set, reuse an existing linked worktree directory instead of creating a new one. */
			readonly existingDirectory?: string;
	  };

export const worktreeKeys = ["worktrees", ...codeworkKey];

const worktreeSettingsAtom = Atom.family((key: string) => {
	const [machineId, projectId] = JSON.parse(key) as [string | null, string | null];
	return Server.query(
		"settings.read",
		{
			...(machineId === null ? {} : { machineId }),
			...(projectId === null ? {} : { projectId }),
			file: "settings",
		},
		{ reactivityKeys: ["settings", ...codeworkKey] },
	);
});

const branchesAtom = Atom.family((key: string) => {
	const [machineId, directory] = JSON.parse(key) as [string | null, string];
	return Server.query(
		"git.branches",
		{ ...(machineId === null ? {} : { machineId }), directory },
		{ reactivityKeys: worktreeKeys },
	);
});

const worktreesAtom = Atom.family((key: string) => {
	const [machineId, projectId, directory] = JSON.parse(key) as [string | null, string | null, string | null];
	return Server.query(
		"worktree.list",
		{
			...(machineId === null ? {} : { machineId }),
			...(projectId === null ? {} : { projectId }),
			...(directory === null ? {} : { directory }),
		},
		{ reactivityKeys: worktreeKeys },
	);
});

export const branchesOf = (directory: string, machineId?: string) =>
	branchesAtom(JSON.stringify([machineId ?? null, directory]));

export const worktreesOf = (input: { readonly projectId?: string; readonly directory?: string }, machineId?: string) =>
	worktreesAtom(JSON.stringify([machineId ?? null, input.projectId ?? null, input.directory ?? null]));

/** Effective `worktree.defaultMode` (`"local"` or `"worktree"`) for a machine + optional project; `undefined` while loading. */
export function useWorktreeDefaultMode(machineId?: string, projectId?: string): WorktreeDefaultMode | undefined {
	const settingsResult = useAtomValue(worktreeSettingsAtom(JSON.stringify([machineId ?? null, projectId ?? null])));
	if (!AsyncResult.isSuccess(settingsResult)) return undefined;
	const file = settingsResult.value;
	const root =
		Predicate.isObject(file.value) && !Array.isArray(file.value)
			? (file.value as Record<string, unknown>)
			: undefined;
	const wt =
		root !== undefined && Predicate.isObject(root.worktree) && !Array.isArray(root.worktree)
			? (root.worktree as Record<string, unknown>)
			: undefined;
	if (wt?.defaultMode === "worktree" || wt?.defaultMode === "local") return wt.defaultMode;
	return file.inherited?.worktree?.defaultMode ?? "local";
}

const slugify = (input: string) =>
	input
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9/_-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-/]+|[-/]+$/g, "");

/** Mirrors the harness naming rule: an input containing `/` is kept verbatim; otherwise `<prefix>/<slug>`. */
export function worktreePreviewBranch(prefix: string, raw: string): string {
	const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, "") || "codework";
	const trimmed = raw.trim();
	if (trimmed === "") return `${cleanPrefix}/<auto>`;
	if (trimmed.includes("/")) return trimmed;
	const slug = slugify(trimmed);
	return slug === "" ? `${cleanPrefix}/<auto>` : `${cleanPrefix}/${slug}`;
}

/** Middle-truncates long branch names on clean segment boundaries via `@codeworksh/ui`'s `MiddleTruncate`. */
function BranchText({ name }: { readonly name: string }) {
	return <MiddleTruncate value={name} showTitle={false} className="min-w-0" />;
}

/** Clean list row styled after t3code's combobox items: sans-serif, subtle selection fill, no checkmark gutter. */
const listRow =
	"flex min-h-7 cursor-pointer touch-manipulation pointer-coarse:min-h-11 items-center justify-between gap-2 rounded-sm px-2 py-1 text-ui text-ink outline-none select-none transition-colors duration-100 hover:bg-ink/[0.08] data-highlighted:bg-ink/[0.09] data-highlighted:text-ink";

const refPickerClass =
	"cw-picker flex max-h-(--available-height) w-80 max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0";

function RefCommand({
	searchRef,
	query,
	onQueryChange,
	listClassName,
	defaultValue,
	children,
}: {
	readonly searchRef: Ref<HTMLInputElement>;
	readonly query: string;
	readonly onQueryChange: (query: string) => void;
	readonly listClassName: string;
	readonly defaultValue?: string | undefined;
	readonly children: ReactNode;
}) {
	return (
		<Command
			filter={false}
			{...(defaultValue === undefined ? {} : { defaultValue })}
			query={query}
			onQueryChange={onQueryChange}
			className="flex min-h-0 flex-col border-0"
		>
			<label className="block min-w-0 shrink-0 cursor-text px-3 pt-2.5 pointer-coarse:pt-1.5">
				<div className="relative border-b border-edge pb-1.5 transition-colors duration-150 focus-within:border-ink/35">
					<Search
						className="pointer-events-none absolute top-1.5 left-0 size-3.5 pointer-coarse:top-3.5 text-ink-muted"
						aria-hidden
					/>
					<CommandInput
						ref={searchRef}
						type="search"
						spellCheck={false}
						autoComplete="off"
						data-1p-ignore
						data-lpignore="true"
						aria-label="Search Refs"
						placeholder="Search Refs…"
						className="h-6.5 w-full border-none bg-transparent pl-5.5 font-sans text-ui leading-6.5 text-ink outline-none placeholder:text-ink-muted/85 touch-manipulation pointer-coarse:h-11 pointer-coarse:text-base"
					/>
				</div>
			</label>
			<CommandList
				className={cn(
					"my-1.5 overflow-x-hidden overflow-y-auto px-1.5 py-0 scrollbar-gutter-stable scrollbar-thin",
					listClassName,
				)}
			>
				<CommandEmpty className="px-2 text-center text-xs text-ink-muted not-empty:py-2">
					No refs found
				</CommandEmpty>
				{children}
			</CommandList>
		</Command>
	);
}

function BranchItem({
	entry,
	selected,
	checkedOutElsewhere = false,
	onSelect,
}: {
	readonly entry: BranchEntry;
	readonly selected: boolean;
	readonly checkedOutElsewhere?: boolean;
	readonly onSelect: () => void;
}) {
	const meta = entry.current
		? "current"
		: checkedOutElsewhere
			? "worktree"
			: entry.kind === "remote"
				? "remote"
				: entry.isDefault
					? "default"
					: undefined;
	return (
		<CommandItem
			value={`${entry.kind}:${entry.name}`}
			onSelect={onSelect}
			className={cn(listRow, selected && "bg-ink/6")}
		>
			<span className="min-w-0 flex-1" title={entry.name}>
				<BranchText name={entry.name} />
			</span>
			{meta !== undefined && <span className="shrink-0 text-2xs text-ink-muted">{meta}</span>}
			{selected && <Check className="size-3.5 shrink-0" aria-hidden />}
		</CommandItem>
	);
}

export function BaseBranchPicker({
	id,
	branches,
	value,
	onChange,
	onOpen,
}: {
	readonly id: string;
	readonly branches: readonly BranchEntry[];
	readonly value: string;
	readonly onChange: (name: string) => void;
	readonly onOpen: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const needle = query.trim().toLowerCase();
	const selected = branches.find((entry) => entry.name === value);

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					setQuery("");
					onOpen();
				}
			}}
		>
			<PopoverTrigger
				id={id}
				type="button"
				title={value}
				className={cn(
					worktreeFieldClass,
					"group flex cursor-pointer items-center justify-between gap-2 border border-input bg-background text-left text-foreground shadow-xs/5 outline-none transition-[border-color,box-shadow,scale] duration-150 ease-out not-dark:bg-clip-padding not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-[0_-1px_--theme(--color-black/4%)] focus-visible:border-foreground/30 focus-visible:shadow-none focus-visible:ring-2 focus-visible:ring-foreground/10 motion-safe:active:scale-[0.97] dark:bg-input/32 dark:not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-[0_1px_--theme(--color-white/6%)]",
				)}
			>
				<BranchText name={value} />
				<ChevronDown
					className="size-3 shrink-0 text-ink-muted transition-transform duration-150 motion-reduce:transition-none group-data-open:rotate-180"
					aria-hidden
				/>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				sideOffset={6}
				collisionPadding={8}
				initialFocus={window.matchMedia("(pointer: coarse)").matches ? "content" : () => searchRef.current}
				onKeyDownCapture={(event) => {
					// Command otherwise consumes the first Escape to clear a nonempty query.
					if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
					event.preventDefault();
					event.stopPropagation();
					setOpen(false);
				}}
				className={cn(refPickerClass, "w-(--anchor-width) min-w-[min(14rem,calc(100vw-1rem))]")}
			>
				<RefCommand
					searchRef={searchRef}
					query={query}
					onQueryChange={setQuery}
					listClassName="h-56"
					defaultValue={selected && `${selected.kind}:${selected.name}`}
				>
					{branches
						.filter((entry) => entry.name.toLowerCase().includes(needle))
						.map((entry) => (
							<BranchItem
								key={`${entry.kind}:${entry.name}`}
								entry={entry}
								selected={entry.name === value}
								onSelect={() => {
									onChange(entry.name);
									setOpen(false);
								}}
							/>
						))}
				</RefCommand>
			</PopoverContent>
		</Popover>
	);
}

/** Quiet tray trigger with neutral inset focus ring (never clips inside tray, never flashes accent color on popover close). */
const trayTrigger =
	"group flex h-7 min-w-0 max-w-72 shrink items-center gap-1.5 rounded-md px-2 text-xs text-ink outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-selection focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/35 motion-safe:active:scale-[0.97] data-open:bg-selection";

const compactTrigger =
	"group inline-flex h-6.5 min-w-0 max-w-52 items-center gap-1 rounded-md bg-selection-subtle px-1.5 text-xs text-ink outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-selection-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/35 motion-safe:enabled:active:scale-[0.97] data-open:bg-selection-hover";

interface WorktreeSelectorProps {
	readonly directory: string;
	readonly machineId?: string | undefined;
	readonly projectId?: string | undefined;
	readonly value: WorktreeSelection;
	readonly onChange: (next: WorktreeSelection) => void;
	/** Optional explicit `worktree.branchPrefix` override (otherwise read from project/user settings). */
	readonly branchPrefix?: string | undefined;
	/** Allow toggling between Current Checkout and New Worktree. Defaults to true. */
	readonly allowLocal?: boolean | undefined;
	/** `tray` splits toggle (left) & branch (right) under the composer; `compact` fits inline inside banners. */
	readonly variant?: "tray" | "compact" | undefined;
	/** Popover vertical placement (`bottom` for composer tray, `top` for bottom banners). */
	readonly side?: "top" | "bottom" | undefined;
	readonly className?: string | undefined;
}

/** Quiet icon-only button that copies an absolute path to the clipboard with brief check feedback. */
export function CopyPathButton({
	path,
	label = "Copy path",
	className,
}: {
	readonly path: string;
	readonly label?: string;
	readonly className?: string;
}) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

	useEffect(() => () => clearTimeout(timerRef.current), []);

	const copy = () => {
		void navigator.clipboard
			.writeText(path)
			.then(() => {
				setCopied(true);
				clearTimeout(timerRef.current);
				timerRef.current = setTimeout(() => setCopied(false), 1500);
			})
			.catch(() => {
				toast.error("Could Not Copy Path");
			});
	};

	return (
		<button
			type="button"
			aria-label={copied ? "Copied path" : label}
			title={copied ? "Copied" : label}
			onClick={copy}
			className={cn(
				"grid size-6 shrink-0 place-items-center rounded-md text-ink-muted transition-[scale,background-color,color] duration-150 ease-out outline-none hover:bg-selection hover:text-ink focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/35 motion-safe:active:scale-[0.97]",
				copied && "text-ink",
				className,
			)}
		>
			{copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
		</button>
	);
}

/**
 * Dense Branch & Worktree selector used in the New Session composer tray and inside the
 * Deleted-Worktree recovery banner. Gracefully renders nothing for non-git folders.
 */
export function WorktreeSelector({
	directory,
	machineId,
	projectId,
	value,
	onChange,
	branchPrefix,
	allowLocal = true,
	variant = "tray",
	side,
	className,
}: WorktreeSelectorProps) {
	const branchesResult = useAtomValue(branchesOf(directory, machineId));
	const worktreesResult = useAtomValue(worktreesOf({ directory }, machineId));
	const refreshBranches = useAtomRefresh(branchesOf(directory, machineId));
	const refreshWorktrees = useAtomRefresh(worktreesOf({ directory }, machineId));
	const settingsResult = useAtomValue(worktreeSettingsAtom(JSON.stringify([machineId ?? null, projectId ?? null])));
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const branchInputRef = useRef<HTMLInputElement>(null);
	const worktreeToggleId = useId();
	const remoteToggleId = useId();

	const effectivePrefix = (() => {
		if (branchPrefix !== undefined && branchPrefix.trim() !== "") return branchPrefix;
		if (!AsyncResult.isSuccess(settingsResult)) return "codework";
		const file = settingsResult.value;
		const root =
			Predicate.isObject(file.value) && !Array.isArray(file.value)
				? (file.value as Record<string, unknown>)
				: undefined;
		const wt =
			root !== undefined && Predicate.isObject(root.worktree) && !Array.isArray(root.worktree)
				? (root.worktree as Record<string, unknown>)
				: undefined;
		if (typeof wt?.branchPrefix === "string" && wt.branchPrefix.trim() !== "") return wt.branchPrefix;
		return file.inherited?.worktree?.branchPrefix ?? "codework";
	})();

	const info = AsyncResult.isSuccess(branchesResult) ? branchesResult.value : undefined;
	const worktrees = AsyncResult.isSuccess(worktreesResult) ? worktreesResult.value : [];
	// Reserve fixed row height while initial branch read settles so the composer never jumps vertically.
	if (info === undefined) {
		return AsyncResult.isWaiting(branchesResult) && variant === "tray" ? (
			<div className="h-7 w-full" aria-hidden />
		) : null;
	}
	if (!info.isRepo) return variant === "tray" ? <div className="h-7 w-full" aria-hidden /> : null;

	const linkedWorktrees = worktrees.filter((wt) => !wt.main && !wt.prunable);
	const needle = query.trim().toLowerCase();
	const matches = linkedWorktrees.filter((wt) => (wt.branch ?? wt.location).toLowerCase().includes(needle));
	const filteredBranches = info.branches.filter((entry) => entry.name.toLowerCase().includes(needle));
	const exactMatch = info.branches.some((entry) => entry.name.toLowerCase() === needle);
	const canCreateLocal = value.mode === "local" && query.trim() !== "" && !exactMatch;

	const isWorktree = value.mode === "worktree";
	const defaultBase = info.defaultBranch ?? info.current ?? info.branches[0]?.name ?? "HEAD";
	const currentLocalLabel = value.mode === "local" ? (value.branch ?? info.current ?? "Detached HEAD") : undefined;
	const activeExisting =
		value.mode === "worktree" && value.existingDirectory !== undefined
			? linkedWorktrees.find((wt) => wt.location === value.existingDirectory)
			: undefined;
	const activeExistingBranch =
		activeExisting?.branch ??
		(value.mode === "worktree" && value.existingDirectory !== undefined
			? (info.branches.find((b) => b.worktreePath === value.existingDirectory)?.name ??
				value.existingDirectory.split("/").at(-1))
			: undefined);
	const isExistingWorktree = value.mode === "worktree" && value.existingDirectory !== undefined;
	const worktreeBase = value.mode === "worktree" ? (value.baseRef ?? defaultBase) : defaultBase;
	const customBranchPreview =
		value.mode === "worktree" && value.existingDirectory === undefined && (value.branch?.trim() ?? "") !== ""
			? worktreePreviewBranch(effectivePrefix, value.branch!)
			: undefined;

	const toggleWorktreeMode = (checked: boolean) => {
		if (checked) {
			onChange({ mode: "worktree", baseRef: defaultBase });
		} else {
			onChange({ mode: "local" });
		}
	};

	const isTray = variant === "tray";
	const popoverSide = side ?? (isTray ? "bottom" : "top");
	const popoverAlign = isTray ? "end" : "start";
	const triggerClass = isTray ? trayTrigger : compactTrigger;
	const cleanPrefix = effectivePrefix.trim().replace(/^\/+|\/+$/g, "") || "codework";
	const rawBranchInput =
		value.mode === "worktree" && value.existingDirectory === undefined ? (value.branch ?? "") : "";
	const showInlinePrefix = !rawBranchInput.includes("/");

	return (
		<div
			className={cn(
				"@container flex min-w-0 items-center",
				isTray ? "h-7 w-full justify-between gap-3" : "gap-1",
				className,
			)}
		>
			{allowLocal && (
				<label
					htmlFor={worktreeToggleId}
					className={cn(
						"inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs whitespace-nowrap text-ink-muted transition-colors duration-150 ease-out select-none hover:bg-selection hover:text-ink",
						isTray ? "-ml-1.5 h-7 gap-2 font-book" : "-ml-1.5 h-6.5",
						isWorktree && "text-ink",
					)}
				>
					<Switch
						id={worktreeToggleId}
						aria-label="Use Worktree"
						checked={isWorktree}
						onCheckedChange={toggleWorktreeMode}
						className="[--thumb-size:--spacing(3.25)] focus-visible:ring-ink/35"
					/>
					<span className="@max-[230px]:sr-only">
						{!isWorktree ? "Current Checkout" : isExistingWorktree ? "Existing Worktree" : "New Worktree"}
					</span>
				</label>
			)}

			<Popover
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (next) {
						setQuery("");
						refreshBranches();
						refreshWorktrees();
					}
				}}
			>
				<PopoverTrigger
					aria-label={isWorktree ? "Select worktree ref" : "Select branch"}
					title={
						isWorktree
							? isExistingWorktree
								? (activeExistingBranch ?? value.existingDirectory)
								: customBranchPreview !== undefined
									? `${worktreeBase} → ${customBranchPreview}`
									: worktreeBase
							: currentLocalLabel
					}
					className={cn(triggerClass, isTray && "-mr-2")}
				>
					{!isWorktree ? (
						<>
							<GitBranch className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							<BranchText name={currentLocalLabel ?? "Branch"} />
							{info.dirty && value.branch === undefined && (
								<span
									title="Uncommitted changes"
									className="size-1.5 shrink-0 rounded-full bg-warning"
									aria-hidden
								/>
							)}
						</>
					) : isExistingWorktree ? (
						<>
							<FolderGit2 className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							<BranchText name={activeExistingBranch ?? "worktree"} />
						</>
					) : (
						<>
							<GitFork className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							<BranchText name={customBranchPreview ?? worktreeBase} />
						</>
					)}
					<ChevronDown
						className="size-3 shrink-0 text-ink-muted transition-transform duration-150 ease-out motion-reduce:transition-none group-data-open:rotate-180"
						aria-hidden
					/>
				</PopoverTrigger>

				<PopoverContent
					align={popoverAlign}
					side={popoverSide}
					sideOffset={6}
					collisionPadding={8}
					initialFocus={() => searchRef.current}
					className={refPickerClass}
				>
					<RefCommand
						searchRef={searchRef}
						query={query}
						onQueryChange={setQuery}
						listClassName={isWorktree ? "max-h-42" : "max-h-56"}
					>
						{canCreateLocal && (
							<CommandItem
								value={`create:${query.trim()}`}
								onSelect={() => {
									onChange({
										mode: "local",
										branch: query.trim(),
										...(info.current === undefined ? {} : { baseRef: info.current }),
									});
									setOpen(false);
								}}
								className={listRow}
							>
								<span className="flex min-w-0 flex-1 items-center gap-1.5">
									<Plus className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
									<span className="min-w-0 truncate">Create {query.trim()}</span>
								</span>
								{info.current !== undefined && (
									<span className="max-w-[40%] truncate text-2xs text-ink-muted">{info.current}</span>
								)}
							</CommandItem>
						)}

						{filteredBranches.map((entry) => {
							const selected = !isWorktree
								? (value.branch ?? info.current) === entry.name
								: value.existingDirectory === undefined && worktreeBase === entry.name;
							const checkedOutElsewhere =
								!isWorktree && entry.worktreePath !== undefined && entry.worktreePath !== directory;
							return (
								<BranchItem
									key={`${entry.kind}:${entry.name}`}
									entry={entry}
									selected={selected}
									checkedOutElsewhere={checkedOutElsewhere}
									onSelect={() => {
										if (!isWorktree) {
											if (checkedOutElsewhere && entry.worktreePath !== undefined) {
												onChange({ mode: "worktree", existingDirectory: entry.worktreePath });
											} else {
												onChange(
													entry.name === info.current
														? { mode: "local" }
														: { mode: "local", branch: entry.name },
												);
											}
										} else {
											onChange({
												mode: "worktree",
												baseRef: entry.name,
												...(value.branch === undefined ? {} : { branch: value.branch }),
												...(value.startFromRemote === undefined
													? {}
													: { startFromRemote: value.startFromRemote }),
											});
										}
										setOpen(false);
									}}
								/>
							);
						})}

						{isWorktree && matches.length > 0 && (
							<>
								<div className="mt-1.5 border-t border-edge px-2 pt-1.5 pb-1 text-2xs font-medium text-ink-muted">
									Existing Worktrees
								</div>
								{matches.map((wt) => {
									const selected = value.existingDirectory === wt.location;
									const name = wt.branch ?? wt.location.split("/").at(-1) ?? wt.location;
									return (
										<CommandItem
											key={wt.location}
											value={`wt:${wt.location}`}
											onSelect={() => {
												onChange({ mode: "worktree", existingDirectory: wt.location });
												setOpen(false);
											}}
											className={cn(listRow, selected && "bg-ink/6")}
										>
											<span className="flex min-w-0 flex-1 items-center gap-1.5" title={name}>
												<FolderGit2 className="size-3.5 shrink-0 text-ink-muted/75" aria-hidden />
												<BranchText name={name} />
											</span>
											{selected && <Check className="size-3.5 shrink-0" aria-hidden />}
										</CommandItem>
									);
								})}
							</>
						)}
					</RefCommand>

					{isWorktree && (
						<div className="flex shrink-0 flex-col border-t border-edge">
							<form
								onSubmit={(event) => {
									event.preventDefault();
									setOpen(false);
								}}
								onClick={() => branchInputRef.current?.focus()}
								className="cursor-text px-3 pt-2"
							>
								<div className="relative flex items-center border-b border-edge pb-1.5 transition-colors duration-150 focus-within:border-ink/35">
									<GitBranch
										className="pointer-events-none mr-2 size-3.5 shrink-0 text-ink-muted"
										aria-hidden
									/>
									{showInlinePrefix && (
										<span
											className="max-w-1/2 truncate text-xs text-ink-muted select-none"
											title={cleanPrefix}
										>
											{cleanPrefix}/
										</span>
									)}
									<Input
										ref={branchInputRef}
										type="text"
										aria-label="New worktree branch"
										placeholder={showInlinePrefix ? "<auto>" : "branch-name"}
										spellCheck={false}
										autoComplete="off"
										data-1p-ignore
										data-lpignore="true"
										value={rawBranchInput}
										onChange={(event) => {
											const nextBranch = event.target.value;
											onChange({
												mode: "worktree",
												...(value.baseRef === undefined ? {} : { baseRef: value.baseRef }),
												...(value.startFromRemote === undefined
													? {}
													: { startFromRemote: value.startFromRemote }),
												...(nextBranch === "" ? {} : { branch: nextBranch }),
											});
										}}
										className="h-6 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 font-sans text-xs text-ink shadow-none inset-shadow-none outline-none placeholder:text-ink-muted/80 not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-none focus-visible:border-0 focus-visible:ring-0 sm:h-6 sm:text-xs dark:bg-transparent"
									/>
								</div>
							</form>

							<label
								htmlFor={remoteToggleId}
								className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs select-none"
							>
								<span className="flex min-w-0 items-center gap-1.5 font-medium text-ink-muted">
									<RefreshCw className="size-3 shrink-0" aria-hidden />
									<span className="truncate">Start from Remote</span>
								</span>
								<Switch
									id={remoteToggleId}
									aria-label="Start from Remote"
									checked={value.startFromRemote === true && value.existingDirectory === undefined}
									onCheckedChange={(checked) =>
										onChange({
											mode: "worktree",
											...(value.baseRef === undefined ? {} : { baseRef: value.baseRef }),
											...(value.branch === undefined ? {} : { branch: value.branch }),
											...(checked ? { startFromRemote: true } : {}),
										})
									}
									className="[--thumb-size:--spacing(3.25)] focus-visible:ring-ink/35"
								/>
							</label>
						</div>
					)}
				</PopoverContent>
			</Popover>
		</div>
	);
}
