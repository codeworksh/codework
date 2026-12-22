import type { WorktreeBaseRef, WorktreeEntry } from "@codeworksh/contract";
import { Input, MiddleTruncate, Switch } from "@codeworksh/ui";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { AlertTriangle, GitBranch, GitFork, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useContext, useId, useState } from "react";
import { toast } from "sonner";

import { branchesOf, CopyPathButton, worktreeKeys, worktreePreviewBranch, worktreesOf } from "@/components/worktree";
import { cn } from "@/lib/utils";
import { Server } from "../../kernel/rpc";
import { asRecord, Row, Section, SettingsMachine, Tag, useSettingsFile, useSettingsSet, useTilde } from "./config";

const refreshWorktrees = Server.mutation("worktree.refresh");
const createWorktree = Server.mutation("worktree.create");
const removeWorktree = Server.mutation("worktree.remove");

const btnClass =
	"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-edge/60 px-2.5 text-xs text-ink outline-none transition-[background-color,scale,opacity] duration-150 ease-out hover:bg-ink/6 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50";

const primaryBtnClass =
	"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs text-primary-foreground outline-none transition-[background-color,scale,opacity] duration-150 ease-out hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50";

/** Project-level worktrees management + `.codework/settings.jsonc` worktree overrides. */
export function ProjectWorktrees({ projectId, hostDir }: { readonly projectId: string; readonly hostDir: string }) {
	const machineId = useContext(SettingsMachine);
	const shorten = useTilde();
	const worktreesResult = useAtomValue(worktreesOf({ projectId, directory: hostDir }, machineId));
	const branchesResult = useAtomValue(branchesOf(hostDir, machineId));
	const reloadList = useAtomRefresh(worktreesOf({ projectId, directory: hostDir }, machineId));

	const settings = useSettingsFile(projectId, "settings");
	const set = useSettingsSet(projectId, "settings");
	const worktreeCfg = asRecord(asRecord(settings?.value).worktree);
	const inherited = settings?.inherited?.worktree;

	const runRefresh = useAtomSet(refreshWorktrees, { mode: "promise" });
	const runCreate = useAtomSet(createWorktree, { mode: "promiseExit" });
	const runRemove = useAtomSet(removeWorktree, { mode: "promiseExit" });

	const [refreshing, setRefreshing] = useState(false);
	const [creating, setCreating] = useState(false);
	const [submittingCreate, setSubmittingCreate] = useState(false);
	const [newBaseRef, setNewBaseRef] = useState<string>("");
	const [newBranch, setNewBranch] = useState("");
	const [startFromRemote, setStartFromRemote] = useState(false);
	const [confirmRemove, setConfirmRemove] = useState<{
		readonly location: string;
		readonly reason: string;
		readonly deleteBranch: boolean;
	}>();
	const [removing, setRemoving] = useState<string>();

	const entries = AsyncResult.isSuccess(worktreesResult) ? worktreesResult.value : [];
	const branchesInfo = AsyncResult.isSuccess(branchesResult) ? branchesResult.value : undefined;
	const isRepo = branchesInfo === undefined ? entries.length > 0 : branchesInfo.isRepo;
	const prefix =
		typeof worktreeCfg.branchPrefix === "string" && worktreeCfg.branchPrefix.trim() !== ""
			? worktreeCfg.branchPrefix
			: (inherited?.branchPrefix ?? "codework");

	const prefixId = useId();
	const includeId = useId();
	const setupId = useId();
	const archiveId = useId();
	const newBaseId = useId();
	const newBranchId = useId();
	const newRemoteId = useId();
	const deleteBranchId = useId();

	const handleRefresh = async () => {
		setRefreshing(true);
		try {
			await runRefresh({
				payload: { ...(machineId === undefined ? {} : { machineId }), projectId, directory: hostDir },
				reactivityKeys: worktreeKeys,
			});
			reloadList();
		} catch (error) {
			const description =
				typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
					? error.message
					: undefined;
			toast.error("Could Not Refresh Worktrees", description === undefined ? {} : { description });
		} finally {
			setRefreshing(false);
		}
	};

	const handleCreate = async () => {
		setSubmittingCreate(true);
		const base = newBaseRef.trim() || branchesInfo?.defaultBranch || branchesInfo?.current;
		const exit = await runCreate({
			payload: {
				...(machineId === undefined ? {} : { machineId }),
				directory: hostDir,
				hostDir,
				...(base === undefined ? {} : { baseRef: base }),
				...(newBranch.trim() === "" ? {} : { branch: newBranch.trim() }),
				...(startFromRemote ? { startFromRemote: true } : {}),
			},
			reactivityKeys: worktreeKeys,
		});
		setSubmittingCreate(false);
		if (exit._tag === "Success") {
			toast.success("Worktree Created", { description: exit.value.branch ?? exit.value.name });
			setCreating(false);
			setNewBranch("");
			setStartFromRemote(false);
			reloadList();
			return;
		}
		const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
		const description = err !== undefined && "message" in err ? String(err.message) : undefined;
		toast.error("Could Not Create Worktree", description === undefined ? {} : { description });
	};

	const handleRemove = async (entry: WorktreeEntry, force: boolean, deleteBranch: boolean) => {
		setRemoving(entry.location);
		const exit = await runRemove({
			payload: {
				...(machineId === undefined ? {} : { machineId }),
				...(entry.spaceId === undefined ? { directory: entry.location } : { spaceId: entry.spaceId }),
				force,
				deleteBranch,
			},
			reactivityKeys: worktreeKeys,
		});
		setRemoving(undefined);
		if (exit._tag === "Success") {
			setConfirmRemove(undefined);
			toast.success("Worktree Removed", { description: entry.branch ?? entry.location.split("/").at(-1) });
			reloadList();
			return;
		}
		const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
		if (err?._tag === "Server.WorktreeError" && err.forceRequired === true && !force) {
			setConfirmRemove({ location: entry.location, reason: err.message, deleteBranch });
			return;
		}
		const description = err !== undefined && "message" in err ? String(err.message) : undefined;
		toast.error("Could Not Remove Worktree", description === undefined ? {} : { description });
	};

	const includeValue = Array.isArray(worktreeCfg.include)
		? worktreeCfg.include.filter((item): item is string => typeof item === "string").join(", ")
		: "";
	const baseRefValue =
		worktreeCfg.baseRef === "fresh" || worktreeCfg.baseRef === "head"
			? (worktreeCfg.baseRef as WorktreeBaseRef)
			: undefined;

	const updateWorktreeKey = (key: string, value: unknown) => {
		if (value === undefined) {
			const remaining = Object.keys(worktreeCfg).filter((k) => k !== key);
			return (remaining.length === 0 ? set(["worktree"]) : set(["worktree", key])).catch(() => undefined);
		}
		return set(["worktree", key], value).catch(() => undefined);
	};

	return (
		<>
			{isRepo && (
				<Section
					title="Worktrees"
					count={entries.length}
					description="Isolated git worktrees for parallel sessions in this repository"
					action={
						<div className="flex items-center gap-1.5">
							<button
								type="button"
								disabled={refreshing}
								onClick={() => void handleRefresh()}
								title="Reconcile worktrees with disk"
								className={btnClass}
							>
								<RefreshCw className="size-3" aria-hidden />
								Refresh
							</button>
							<button type="button" onClick={() => setCreating((prev) => !prev)} className={primaryBtnClass}>
								<Plus className="size-3.5" aria-hidden />
								New Worktree
							</button>
						</div>
					}
				>
					{creating && (
						<form
							onSubmit={(event) => {
								event.preventDefault();
								void handleCreate();
							}}
							className="flex flex-col gap-2.5 bg-frame-top/60 px-4 py-3"
						>
							<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
								<div className="flex flex-col gap-1">
									<label htmlFor={newBaseId} className="text-2xs font-medium text-ink-muted select-none">
										Base Branch
									</label>
									<select
										id={newBaseId}
										value={newBaseRef || branchesInfo?.defaultBranch || branchesInfo?.current || ""}
										onChange={(event) => setNewBaseRef(event.target.value)}
										className="h-7 rounded-md border border-input bg-background px-2 font-mono text-xs text-ink outline-none transition-[border-color,box-shadow] duration-150 ease-out focus-visible:border-foreground/30 focus-visible:ring-2 focus-visible:ring-foreground/10 dark:bg-input/32"
									>
										{(branchesInfo?.branches ?? []).map((b) => (
											<option key={`${b.kind}:${b.name}`} value={b.name}>
												{b.name}
												{b.isDefault ? " (default)" : b.current ? " (current)" : ""}
											</option>
										))}
									</select>
								</div>
								<div className="flex flex-col gap-1">
									<div className="flex items-baseline justify-between gap-2">
										<label htmlFor={newBranchId} className="text-2xs font-medium text-ink-muted select-none">
											Branch Name
										</label>
										<span className="truncate font-mono text-2xs text-ink-muted">
											{worktreePreviewBranch(prefix, newBranch)}
										</span>
									</div>
									<Input
										id={newBranchId}
										type="text"
										placeholder="Optional, e.g. add-search"
										spellCheck={false}
										autoComplete="off"
										data-1p-ignore
										data-lpignore="true"
										value={newBranch}
										onChange={(event) => setNewBranch(event.target.value)}
										className="h-7 rounded-md px-2 font-mono text-xs sm:h-7 sm:text-xs"
									/>
								</div>
							</div>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<label
									htmlFor={newRemoteId}
									className="flex cursor-pointer items-center gap-2 text-xs text-ink-secondary select-none"
								>
									<Switch
										id={newRemoteId}
										type="button"
										aria-label="Start from Remote"
										checked={startFromRemote}
										onCheckedChange={setStartFromRemote}
										className="[--thumb-size:--spacing(3.5)]"
									/>
									<span>Start from Remote</span>
								</label>
								<div className="flex items-center gap-1.5">
									<button type="button" onClick={() => setCreating(false)} className={btnClass}>
										Cancel
									</button>
									<button type="submit" disabled={submittingCreate} className={primaryBtnClass}>
										{submittingCreate ? "Creating…" : "Create Worktree"}
									</button>
								</div>
							</div>
						</form>
					)}

					{entries.length === 0 ? (
						<Row
							title={<span className="text-ink-muted">No Worktrees</span>}
							description="Create a worktree to run sessions in isolated branches"
						/>
					) : (
						entries.map((entry) => {
							const confirming = confirmRemove?.location === entry.location ? confirmRemove : undefined;
							const busy = removing === entry.location;
							return (
								<div key={entry.location} className="flex flex-col">
									<Row
										title={
											<>
												{entry.main ? (
													<GitBranch className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
												) : (
													<GitFork className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
												)}
												<span className="min-w-0 flex-1 font-mono text-xs">
													<MiddleTruncate
														value={entry.branch ?? entry.head?.slice(0, 7) ?? "Detached HEAD"}
													/>
												</span>
												{entry.main && <Tag>main</Tag>}
												{entry.prunable && (
													<span className="shrink-0 text-2xs font-medium text-warning-foreground">
														Missing on Disk
													</span>
												)}
											</>
										}
										description={
											<span className="inline-flex max-w-full items-center gap-1 font-mono text-2xs text-ink-muted">
												<MiddleTruncate
													value={shorten(entry.location)}
													showTitle={false}
													className="max-w-72"
												/>
											</span>
										}
									>
										<div className="flex shrink-0 items-center gap-1">
											<CopyPathButton
												path={entry.location}
												label="Copy worktree path"
												className="size-7 rounded-md"
											/>
											{!entry.main && (
												<button
													type="button"
													disabled={busy}
													aria-label="Remove worktree"
													title="Remove worktree"
													onClick={() => void handleRemove(entry, false, false)}
													className="grid size-7 shrink-0 place-items-center rounded-md text-ink-muted outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-destructive/10 hover:text-destructive focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/25 active:scale-[0.95] disabled:pointer-events-none disabled:opacity-50"
												>
													<Trash2 className="size-3.5" aria-hidden />
												</button>
											)}
										</div>
									</Row>
									{confirming !== undefined && (
										<div className="flex flex-col gap-2 border-t border-warning/30 bg-[color-mix(in_oklab,var(--cw-warning)_7%,var(--cw-frame))] px-4 py-2.5 text-xs">
											<div className="flex items-start gap-2 text-ink">
												<AlertTriangle
													className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
													aria-hidden
												/>
												<span className="min-w-0 flex-1 text-ink-muted">{confirming.reason}</span>
											</div>
											<div className="flex flex-wrap items-center justify-between gap-2 pl-5.5">
												<label
													htmlFor={deleteBranchId}
													className="flex cursor-pointer items-center gap-2 text-xs text-ink-secondary select-none"
												>
													<Switch
														id={deleteBranchId}
														aria-label="Also delete local branch"
														checked={confirming.deleteBranch}
														onCheckedChange={(checked) =>
															setConfirmRemove({ ...confirming, deleteBranch: checked })
														}
														className="[--thumb-size:--spacing(3.5)]"
													/>
													<span>Also Delete Local Branch</span>
												</label>
												<div className="flex items-center gap-1.5">
													<button
														type="button"
														onClick={() => setConfirmRemove(undefined)}
														className={btnClass}
													>
														Cancel
													</button>
													<button
														type="button"
														disabled={busy}
														onClick={() => void handleRemove(entry, true, confirming.deleteBranch)}
														className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-destructive px-2.5 text-xs font-medium text-white outline-none transition-[background-color,scale,opacity] duration-150 ease-out hover:bg-destructive/90 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] disabled:opacity-50"
													>
														Force Remove
													</button>
												</div>
											</div>
										</div>
									)}
								</div>
							);
						})
					)}
				</Section>
			)}

			<Section
				title="Worktree Settings"
				description="Saved in .codework/settings.jsonc; blank fields inherit your machine defaults"
			>
				<Row
					title="Branch Prefix"
					description="Prefix added to new worktree branches unless the name includes a /"
					htmlFor={prefixId}
				>
					<TextSetting
						key={`prefix:${String(worktreeCfg.branchPrefix)}`}
						id={prefixId}
						value={typeof worktreeCfg.branchPrefix === "string" ? worktreeCfg.branchPrefix : ""}
						placeholder={inherited?.branchPrefix ?? "codework"}
						className="w-40 font-mono"
						onCommit={(next) => void updateWorktreeKey("branchPrefix", next === "" ? undefined : next)}
					/>
				</Row>
				<Row
					title="Default Base"
					description="Use the repository default branch (fresh) or the current checkout (head)"
				>
					<div className="inline-flex items-center rounded-md border border-edge/60 bg-frame p-0.5 text-xs">
						{(
							[
								{ value: undefined, label: `Inherit (${inherited?.baseRef ?? "fresh"})` },
								{ value: "fresh", label: "fresh" },
								{ value: "head", label: "head" },
							] as const
						).map((option) => (
							<button
								key={option.label}
								type="button"
								onClick={() => void updateWorktreeKey("baseRef", option.value)}
								className={cn(
									"h-6 rounded-sm px-2 text-2xs font-medium transition-colors",
									baseRefValue === option.value
										? "bg-selection-strong text-ink"
										: "text-ink-muted hover:text-ink",
								)}
							>
								{option.label}
							</button>
						))}
					</div>
				</Row>
				<Row
					title="Include Patterns"
					description="Comma-separated gitignored files copied from main checkout (merged with .worktreeinclude)"
					htmlFor={includeId}
				>
					<TextSetting
						key={`include:${includeValue}`}
						id={includeId}
						value={includeValue}
						placeholder=".env.local, .env.*"
						className="w-60 font-mono"
						onCommit={(next) => {
							const list = next
								.split(",")
								.map((item) => item.trim())
								.filter(Boolean);
							void updateWorktreeKey("include", list.length === 0 ? undefined : list);
						}}
					/>
				</Row>
				<Row
					title="Setup Script"
					description="Shell command run inside new worktrees ($CODEWORK_WORKTREE_PATH, $CODEWORK_WORKTREE_ROOT)"
					htmlFor={setupId}
				>
					<TextSetting
						key={`setup:${String(worktreeCfg.setup)}`}
						id={setupId}
						value={typeof worktreeCfg.setup === "string" ? worktreeCfg.setup : ""}
						placeholder="pnpm install"
						className="w-60 font-mono"
						onCommit={(next) => void updateWorktreeKey("setup", next === "" ? undefined : next)}
					/>
				</Row>
				<Row
					title="Archive Script"
					description="Shell command run before a worktree is removed"
					htmlFor={archiveId}
				>
					<TextSetting
						key={`archive:${String(worktreeCfg.archive)}`}
						id={archiveId}
						value={typeof worktreeCfg.archive === "string" ? worktreeCfg.archive : ""}
						placeholder="Optional cleanup command"
						className="w-60 font-mono"
						onCommit={(next) => void updateWorktreeKey("archive", next === "" ? undefined : next)}
					/>
				</Row>
			</Section>
		</>
	);
}

function TextSetting({
	id,
	value,
	placeholder,
	className,
	onCommit,
}: {
	readonly id: string;
	readonly value: string;
	readonly placeholder?: string;
	readonly className?: string;
	readonly onCommit: (next: string) => void;
}) {
	const [draft, setDraft] = useState(value);
	const commit = () => {
		const trimmed = draft.trim();
		if (trimmed === value) {
			setDraft(value);
			return;
		}
		onCommit(trimmed);
	};
	return (
		<Input
			id={id}
			type="text"
			spellCheck={false}
			autoComplete="off"
			data-1p-ignore
			data-lpignore="true"
			value={draft}
			placeholder={placeholder}
			onChange={(event) => setDraft(event.target.value)}
			onBlur={commit}
			onKeyDown={(event) => {
				if (event.key === "Enter") event.currentTarget.blur();
				if (event.key === "Escape") {
					event.preventDefault();
					setDraft(value);
				}
			}}
			className={cn("h-7 rounded-md px-2 text-xs sm:h-7 sm:text-xs", className)}
		/>
	);
}
