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
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";
import { Server } from "../kernel/rpc";
import { codeworkKey } from "../kernel/servers";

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
	"flex min-h-7 cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1 text-ui text-ink outline-none select-none transition-colors duration-100 hover:bg-ink/[0.08] data-highlighted:bg-ink/[0.09] data-highlighted:text-ink";

/** Quiet tray trigger with neutral inset focus ring (never clips inside tray, never flashes accent color on popover close). */
const trayTrigger =
	"group flex h-7 min-w-0 max-w-72 shrink items-center gap-1.5 rounded-md px-2 text-xs text-ink outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-selection focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/25 active:scale-[0.96] data-open:bg-selection";

const compactTrigger =
	"group inline-flex h-6.5 min-w-0 max-w-52 items-center gap-1 rounded-md bg-selection-subtle px-1.5 text-xs text-ink outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-selection-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/25 enabled:active:scale-[0.96] data-open:bg-selection-hover";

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
				"grid size-6 shrink-0 place-items-center rounded-md text-ink-muted transition-[scale,background-color,color] duration-150 ease-out outline-none hover:bg-selection hover:text-ink focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/25 active:scale-[0.95]",
				copied && "text-ink",
				className,
			)}
		>
			{copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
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
			className={cn("flex min-w-0 items-center", isTray ? "h-7 w-full justify-between gap-3" : "gap-1", className)}
		>
			{allowLocal && (
				<label
					htmlFor={worktreeToggleId}
					className={cn(
						"inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs whitespace-nowrap text-ink-muted transition-colors duration-150 ease-out select-none hover:bg-selection hover:text-ink",
						isTray ? "-ml-1.5 h-7" : "h-6.5",
						isWorktree && "text-ink",
					)}
				>
					<Switch
						id={worktreeToggleId}
						aria-label={isWorktree ? "New Worktree" : "Current Checkout"}
						checked={isWorktree}
						onCheckedChange={toggleWorktreeMode}
						className="[--thumb-size:--spacing(3.25)]"
					/>
					{/* Stack both labels in one grid cell so toggling never shifts horizontal layout. */}
					<span className="grid">
						<span aria-hidden={isWorktree} className={cn("col-start-1 row-start-1", isWorktree && "invisible")}>
							Current Checkout
						</span>
						<span aria-hidden={!isWorktree} className={cn("col-start-1 row-start-1", !isWorktree && "invisible")}>
							New Worktree
						</span>
					</span>
				</label>
			)}

			<Popover
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (next) {
						refreshBranches();
						refreshWorktrees();
					} else {
						setQuery("");
					}
				}}
			>
				<PopoverTrigger
					aria-label={isWorktree ? "Select worktree ref" : "Select branch"}
					title={
						isWorktree
							? activeExisting !== undefined
								? (activeExisting.branch ?? activeExisting.location)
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
					) : activeExisting !== undefined ? (
						<>
							<GitFork className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							<BranchText
								name={activeExisting.branch ?? activeExisting.location.split("/").at(-1) ?? "worktree"}
							/>
						</>
					) : (
						<>
							<GitFork className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
							<BranchText name={customBranchPreview ?? worktreeBase} />
						</>
					)}
					<ChevronDown
						className="size-3 shrink-0 text-ink-muted transition-transform duration-150 ease-out group-data-open:rotate-180"
						aria-hidden
					/>
				</PopoverTrigger>

				<PopoverContent
					align={popoverAlign}
					side={popoverSide}
					sideOffset={6}
					collisionPadding={8}
					initialFocus={() => searchRef.current}
					className="cw-picker w-80 max-w-[calc(100vw-1rem)] overflow-hidden p-0 shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]"
				>
					<Command filter={false} query={query} onQueryChange={setQuery} className="flex flex-col border-0">
						{/* Inset underlined search input modeled on t3code's ComboboxSearchInput */}
						<label
							onClick={() => searchRef.current?.focus()}
							className="block min-w-0 shrink-0 cursor-text px-3 pt-2.5"
						>
							<div className="relative border-b border-edge/70 pb-1.5 transition-colors duration-150 focus-within:border-ring">
								<Search
									className="pointer-events-none absolute top-1.5 left-0 size-3.5 shrink-0 text-ink-muted/60"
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
									className="h-6.5 w-full border-none bg-transparent pl-5.5 font-sans text-ui leading-6.5 text-ink outline-none placeholder:text-ink-muted/60"
								/>
							</div>
						</label>

						<CommandList className="max-h-56 overflow-x-hidden overflow-y-auto px-1.5 py-2 [scrollbar-gutter:stable] [scrollbar-width:thin]">
							<CommandEmpty className="px-2 py-2 text-center text-xs text-ink-muted">No refs found</CommandEmpty>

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
										<span className="shrink-0 text-2xs text-ink-muted/55">{info.current}</span>
									)}
								</CommandItem>
							)}

							{filteredBranches.map((entry) => {
								const selected = !isWorktree
									? (value.branch ?? info.current) === entry.name
									: value.existingDirectory === undefined && worktreeBase === entry.name;
								const checkedOutElsewhere =
									!isWorktree && entry.worktreePath !== undefined && entry.worktreePath !== directory;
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
										key={`${entry.kind}:${entry.name}`}
										value={`${entry.kind}:${entry.name}`}
										onSelect={() => {
											if (!isWorktree) {
												onChange(
													entry.name === info.current
														? { mode: "local" }
														: { mode: "local", branch: entry.name },
												);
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
										className={cn(listRow, selected && "bg-ink/[0.06]")}
									>
										<span className="min-w-0 flex-1" title={entry.name}>
											<BranchText name={entry.name} />
										</span>
										{meta !== undefined && (
											<span className="shrink-0 text-2xs text-ink-muted/55">{meta}</span>
										)}
									</CommandItem>
								);
							})}

							{isWorktree && linkedWorktrees.length > 0 && needle === "" && (
								<>
									<div className="mt-1.5 px-2 pt-1.5 pb-1 text-2xs font-medium text-ink-muted/70">
										Existing worktrees
									</div>
									{linkedWorktrees.map((wt) => {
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
												className={cn(listRow, selected && "bg-ink/[0.06]")}
											>
												<span className="flex min-w-0 flex-1 items-center gap-1.5" title={name}>
													<FolderGit2 className="size-3.5 shrink-0 text-ink-muted/75" aria-hidden />
													<BranchText name={name} />
												</span>
												<span className="shrink-0 text-2xs text-ink-muted/55">worktree</span>
											</CommandItem>
										);
									})}
								</>
							)}
						</CommandList>
					</Command>

					{isWorktree && (
						<div className="flex flex-col border-t border-edge/60">
							<form
								onSubmit={(event) => {
									event.preventDefault();
									setOpen(false);
								}}
								onClick={() => branchInputRef.current?.focus()}
								className="cursor-text px-3 pt-2"
							>
								<div className="relative flex items-center border-b border-edge/70 pb-1.5 transition-colors duration-150 focus-within:border-ring">
									<GitBranch
										className="pointer-events-none mr-2 size-3.5 shrink-0 text-ink-muted/60"
										aria-hidden
									/>
									{showInlinePrefix && (
										<span className="shrink-0 text-xs text-ink-muted/65 select-none">{cleanPrefix}/</span>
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
										className="h-6 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 font-sans text-xs text-ink shadow-none inset-shadow-none outline-none placeholder:text-ink-muted/50 focus-visible:border-0 focus-visible:ring-0 sm:h-6 sm:text-xs dark:bg-transparent"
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
									className="[--thumb-size:--spacing(3.25)]"
								/>
							</label>
						</div>
					)}
				</PopoverContent>
			</Popover>
		</div>
	);
}
