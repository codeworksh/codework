import type { WorktreeEntry } from "@codeworksh/contract";
import { Input, MiddleTruncate, Switch } from "@codeworksh/ui";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { AlertTriangle, BrushCleaning, GitBranch, GitFork, Plus, RefreshCw, Trash2 } from "lucide-react";
import { type ReactNode, useContext, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { warningSurface } from "@/components/banner";
import {
	branchesOf,
	BaseBranchPicker,
	CopyPathButton,
	WorktreeBasePicker,
	WorktreeDefaultModePicker,
	worktreeFieldClass as field,
	worktreeInputClass,
	worktreeKeys,
	worktreePreviewBranch,
	worktreesOf,
} from "@/components/worktree";
import { cn } from "@/lib/utils";
import { Server } from "../../kernel/rpc";
import { asRecord, Row, Section, SettingsMachine, Tag, useSettingsFile, useSettingsSet, useTilde } from "./config";

const refreshWorktrees = Server.mutation("worktree.refresh");
const createWorktree = Server.mutation("worktree.create");
const removeWorktree = Server.mutation("worktree.remove");

const button =
	"inline-flex h-7 touch-manipulation pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-md border border-transparent px-2.5 text-xs font-medium whitespace-nowrap outline-none transition-[background-color,border-color,color,scale,opacity] duration-150 ease-out focus-visible:ring-1 focus-visible:ring-ink/40 focus-visible:ring-offset-1 focus-visible:ring-offset-frame motion-safe:enabled:active:scale-[0.97] motion-reduce:transition-none disabled:pointer-events-none disabled:opacity-50";
const btnClass = cn(
	button,
	"border-edge bg-frame-top/70 text-ink-secondary hover:border-ink/20 hover:bg-selection hover:text-ink",
);
const primaryBtnClass = `${button} bg-primary text-primary-foreground hover:bg-primary/90`;

function RemovalConfirmation({
	reason,
	action,
	busy,
	onCancel,
	onConfirm,
	children,
}: {
	readonly reason: string;
	readonly action: string;
	readonly busy: boolean;
	readonly onCancel: () => void;
	readonly onConfirm: () => void;
	readonly children?: ReactNode;
}) {
	const reasonId = useId();
	return (
		<div
			role="group"
			data-escape-scope=""
			aria-labelledby={reasonId}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.stopPropagation();
				if (!busy) onCancel();
			}}
			className={cn(
				"flex flex-wrap items-center gap-x-2 gap-y-2.5 border-t px-4 py-3 text-xs leading-4",
				warningSurface,
			)}
		>
			<div className={cn("flex min-w-0 flex-1 items-start gap-2", children ? "basis-full" : "basis-52")}>
				<AlertTriangle className="mt-px size-3.5 shrink-0 text-warning-foreground" aria-hidden />
				<span id={reasonId} className="text-pretty text-ink-secondary tabular-nums wrap-anywhere">
					{reason}
				</span>
			</div>
			{children}
			<div className="ml-auto flex flex-wrap justify-end gap-1.5">
				<button type="button" autoFocus disabled={busy} onClick={onCancel} className={btnClass}>
					Cancel
				</button>
				<button
					type="button"
					disabled={busy}
					onClick={onConfirm}
					className={`${button} bg-destructive text-destructive-ink hover:bg-destructive/90`}
				>
					{busy ? "Removing…" : action}
				</button>
			</div>
		</div>
	);
}

/** Project-level worktrees management + `.codework/settings.jsonc` worktree overrides. */
export function ProjectWorktrees({ projectId, hostDir }: { readonly projectId: string; readonly hostDir: string }) {
	const machineId = useContext(SettingsMachine);
	const shorten = useTilde();
	const worktreesResult = useAtomValue(worktreesOf({ projectId, directory: hostDir }, machineId));
	const branchesResult = useAtomValue(branchesOf(hostDir, machineId));
	const refreshBranches = useAtomRefresh(branchesOf(hostDir, machineId));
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
	const createTrigger = useRef<HTMLButtonElement>(null);
	const removalTrigger = useRef<HTMLButtonElement>(null);
	const [confirmRemove, setConfirmRemove] = useState<
		| "clean"
		| {
				readonly location: string;
				readonly reason: string;
				readonly mode: "confirm" | "force";
				readonly deleteBranch: boolean;
		  }
	>();
	const [removing, setRemoving] = useState(false);
	const [cleaning, setCleaning] = useState(false);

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

	const closeCreate = () => {
		setCreating(false);
		setNewBaseRef("");
		setNewBranch("");
		setStartFromRemote(false);
		createTrigger.current?.focus();
	};

	const cancelRemoval = () => {
		setConfirmRemove(undefined);
		removalTrigger.current?.focus();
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
			closeCreate();
			reloadList();
			return;
		}
		const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
		const description = err !== undefined && "message" in err ? String(err.message) : undefined;
		toast.error("Could Not Create Worktree", description === undefined ? {} : { description });
	};

	const handleRemove = async (entry: WorktreeEntry, force: boolean, deleteBranch: boolean) => {
		setRemoving(true);
		const exit = await runRemove({
			payload: {
				...(machineId === undefined ? {} : { machineId }),
				...(entry.spaceId === undefined ? { directory: entry.location } : { spaceId: entry.spaceId }),
				force,
				deleteBranch,
			},
			reactivityKeys: worktreeKeys,
		});
		setRemoving(false);
		if (exit._tag === "Success") {
			setConfirmRemove(undefined);
			toast.success("Worktree Removed", { description: entry.branch ?? entry.location.split("/").at(-1) });
			reloadList();
			return;
		}
		const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
		if (err?._tag === "Server.WorktreeError" && err.forceRequired === true && !force) {
			setConfirmRemove({ location: entry.location, reason: err.message, mode: "force", deleteBranch });
			return;
		}
		const description = err !== undefined && "message" in err ? String(err.message) : undefined;
		toast.error("Could Not Remove Worktree", description === undefined ? {} : { description });
	};

	const requestRemove = (entry: WorktreeEntry, trigger: HTMLButtonElement) => {
		removalTrigger.current = trigger;
		const linked = entry.sessionCount ?? 0;
		setConfirmRemove({
			location: entry.location,
			mode: "confirm",
			reason:
				linked > 0
					? `${linked === 1 ? "1 session uses" : `${linked} sessions use`} this worktree. Removing it will prompt recovery there.`
					: "Remove this worktree from disk?",
			deleteBranch: false,
		});
	};

	const cleanable = entries.filter((entry) => !entry.main && (entry.prunable || (entry.sessionCount ?? 0) === 0));

	const handleCleanUnused = async () => {
		if (cleanable.length === 0) return;
		setConfirmRemove(undefined);
		setCleaning(true);
		if (cleanable.some((entry) => entry.spaceId === undefined)) {
			await runRefresh({
				payload: { ...(machineId === undefined ? {} : { machineId }), projectId, directory: hostDir },
				reactivityKeys: worktreeKeys,
			}).catch(() => undefined);
		}
		let removed = 0;
		let skipped = 0;
		for (const entry of cleanable) {
			const exit = await runRemove({
				payload: {
					...(machineId === undefined ? {} : { machineId }),
					...(entry.spaceId === undefined ? { directory: entry.location } : { spaceId: entry.spaceId }),
					force: false,
					deleteBranch: false,
				},
				reactivityKeys: worktreeKeys,
			});
			if (exit._tag === "Success") removed += 1;
			else skipped += 1;
		}
		setCleaning(false);
		reloadList();
		if (removed > 0 && skipped === 0) {
			toast.success("Cleaned Unused Worktrees", {
				description: `${removed} ${removed === 1 ? "worktree" : "worktrees"} removed`,
			});
		} else if (removed > 0) {
			toast.success("Cleaned Unused Worktrees", {
				description: `${removed} removed, ${skipped} skipped with uncommitted changes`,
			});
		} else if (skipped > 0) {
			toast.info("No Worktrees Removed", {
				description: `${skipped} unused ${skipped === 1 ? "worktree has" : "worktrees have"} uncommitted changes`,
			});
		}
	};

	const includeValue = Array.isArray(worktreeCfg.include)
		? worktreeCfg.include.filter((item): item is string => typeof item === "string").join(", ")
		: "";
	const baseRefValue =
		worktreeCfg.baseRef === "default" || worktreeCfg.baseRef === "current" ? worktreeCfg.baseRef : undefined;
	const defaultModeValue =
		worktreeCfg.defaultMode === "local" || worktreeCfg.defaultMode === "worktree"
			? worktreeCfg.defaultMode
			: undefined;

	const updateWorktreeKey = (key: string, value: unknown) => {
		if (value === undefined) {
			const remaining = Object.keys(worktreeCfg).filter((k) => k !== key);
			return (remaining.length === 0 ? set(["worktree"]) : set(["worktree", key])).catch(() => undefined);
		}
		return set(["worktree", key], value).catch(() => undefined);
	};

	return (
		<div className="@container flex flex-col gap-10">
			{isRepo && (
				<Section
					title="Worktrees"
					count={entries.length}
					description="Isolated Git checkouts for parallel sessions"
					action={
						<div className="flex shrink-0 items-center gap-1.5 pr-2">
							{(cleaning || cleanable.length > 0) && (
								<button
									type="button"
									disabled={cleaning || refreshing || removing}
									aria-expanded={confirmRemove === "clean"}
									onClick={(event) => {
										removalTrigger.current = event.currentTarget;
										setConfirmRemove(confirmRemove === "clean" ? undefined : "clean");
									}}
									title="Remove clean worktrees with no sessions and prune missing ones"
									className={cn(btnClass, "@max-[480px]:w-7 @max-[480px]:px-0")}
								>
									<BrushCleaning className="size-3.5 text-ink-muted" aria-hidden />
									<span className="grid @max-[480px]:sr-only">
										<span className={cn("col-start-1 row-start-1", cleaning && "invisible")}>
											Clean Unused
										</span>
										{cleaning && <span className="col-start-1 row-start-1">Cleaning…</span>}
									</span>
								</button>
							)}
							<button
								type="button"
								disabled={refreshing || cleaning || removing}
								onClick={() => {
									setConfirmRemove(undefined);
									void handleRefresh();
								}}
								aria-label="Refresh Worktrees"
								title="Refresh Worktrees"
								className={cn(btnClass, "@max-[600px]:w-7 @max-[600px]:px-0")}
							>
								<RefreshCw className="size-3.5 text-ink-muted" aria-hidden />
								<span className="hidden @min-[600px]:inline">Refresh</span>
							</button>
							<button
								type="button"
								ref={createTrigger}
								aria-expanded={creating}
								onClick={() => (creating ? closeCreate() : setCreating(true))}
								title="New Worktree"
								className={cn(creating ? btnClass : primaryBtnClass, "@max-[380px]:w-7 @max-[380px]:px-0")}
							>
								<Plus className="size-3.5" aria-hidden />
								<span className="@max-[380px]:sr-only">New Worktree</span>
							</button>
						</div>
					}
				>
					{confirmRemove === "clean" && cleanable.length > 0 && (
						<RemovalConfirmation
							reason={`Clean ${cleanable.length} unused ${cleanable.length === 1 ? "worktree" : "worktrees"}? Uncommitted changes will be skipped.`}
							action="Clean Unused"
							busy={cleaning}
							onCancel={cancelRemoval}
							onConfirm={() => void handleCleanUnused()}
						/>
					)}
					{creating && (
						<form
							data-escape-scope=""
							onSubmit={(event) => {
								event.preventDefault();
								void handleCreate();
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape" && !event.nativeEvent.isComposing) {
									event.stopPropagation();
									closeCreate();
								}
							}}
							className="flex flex-col gap-2.5 bg-frame-top/60 px-4 py-3"
						>
							<div className="grid grid-cols-1 gap-3 @min-[480px]:grid-cols-2">
								<div className="flex min-w-0 flex-col gap-1">
									<label
										htmlFor={newBaseId}
										className="cursor-pointer text-xs font-medium text-ink-secondary select-none"
									>
										Base Branch
									</label>
									<BaseBranchPicker
										id={newBaseId}
										branches={branchesInfo?.branches ?? []}
										value={newBaseRef || branchesInfo?.defaultBranch || branchesInfo?.current || "HEAD"}
										onChange={setNewBaseRef}
										onOpen={refreshBranches}
									/>
								</div>
								<div className="flex min-w-0 flex-col gap-1">
									<div className="flex items-center justify-between gap-2">
										<label
											htmlFor={newBranchId}
											className="shrink-0 text-xs font-medium text-ink-secondary select-none"
										>
											Branch Name
										</label>
										<MiddleTruncate
											value={worktreePreviewBranch(prefix, newBranch)}
											className="font-mono text-2xs text-ink-muted"
										/>
									</div>
									<Input
										id={newBranchId}
										type="text"
										placeholder="Auto-generated if blank"
										spellCheck={false}
										autoComplete="off"
										data-1p-ignore
										data-lpignore="true"
										value={newBranch}
										onChange={(event) => setNewBranch(event.target.value)}
										className={field}
									/>
								</div>
							</div>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<label
									htmlFor={newRemoteId}
									className="flex touch-manipulation pointer-coarse:min-h-11 cursor-pointer items-center gap-2 text-xs text-ink-secondary select-none"
								>
									<Switch
										id={newRemoteId}
										type="button"
										aria-label="Start from Remote"
										checked={startFromRemote}
										onCheckedChange={setStartFromRemote}
										className="[--thumb-size:--spacing(3.5)] focus-visible:ring-ink/35"
									/>
									<span>Start from Remote</span>
								</label>
								<div className="flex items-center gap-1.5">
									<button type="button" onClick={closeCreate} className={btnClass}>
										Cancel
									</button>
									<button type="submit" disabled={submittingCreate} className={`${primaryBtnClass} min-w-30`}>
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
							const confirming =
								confirmRemove !== "clean" && confirmRemove?.location === entry.location
									? confirmRemove
									: undefined;
							const sessions = entry.sessionCount;
							const showSessions = sessions !== undefined && (entry.main ? sessions > 0 : !entry.prunable);
							return (
								<div key={entry.location} className="flex flex-col">
									<Row
										title={
											<>
												{entry.main ? (
													<GitBranch
														className="size-3.5 shrink-0 text-ink-muted @max-[380px]:mt-px @max-[380px]:self-start"
														aria-hidden
													/>
												) : (
													<GitFork className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
												)}
												<span
													className={cn(
														"flex min-w-0 items-center gap-x-2 gap-y-0.5",
														entry.main && "@max-[380px]:flex-wrap",
													)}
												>
													<MiddleTruncate
														value={entry.branch ?? entry.head?.slice(0, 7) ?? "Detached HEAD"}
														className={cn("font-mono text-xs", entry.main && "@max-[380px]:basis-full")}
													/>
													{entry.main && <Tag>Main Checkout</Tag>}
													{!entry.main && entry.prunable && (
														<span className="shrink-0 text-2xs font-medium text-warning-foreground">
															Missing on Disk
														</span>
													)}
													{showSessions && (
														<span className="inline-flex shrink-0 items-center gap-2 text-2xs text-ink-muted tabular-nums">
															<span aria-hidden className="size-0.5 rounded-full bg-ink-muted/60" />
															{sessions === 0
																? "Unused"
																: sessions === 1
																	? "1 session"
																	: `${sessions} sessions`}
														</span>
													)}
												</span>
											</>
										}
										description={
											<MiddleTruncate
												value={shorten(entry.location)}
												tail={Math.min(22, entry.location.length - entry.location.lastIndexOf("/"))}
												title={entry.location}
												className="flex max-w-[min(100%,28rem)] font-mono text-2xs"
											/>
										}
									>
										<div className="flex w-15 pointer-coarse:w-23 shrink-0 items-center gap-1">
											<CopyPathButton
												path={entry.location}
												label="Copy Worktree Path"
												className="size-7 touch-manipulation rounded-md pointer-coarse:size-11"
											/>
											{!entry.main && (
												<button
													type="button"
													disabled={removing || cleaning || refreshing}
													aria-label="Remove Worktree"
													title="Remove Worktree"
													aria-expanded={confirming !== undefined}
													onClick={(event) => requestRemove(entry, event.currentTarget)}
													className="grid size-7 touch-manipulation pointer-coarse:size-11 shrink-0 place-items-center rounded-md text-ink-muted outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-destructive/10 hover:text-destructive focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/35 motion-safe:active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50"
												>
													<Trash2 className="size-3.5" aria-hidden />
												</button>
											)}
										</div>
									</Row>
									{confirming !== undefined && (
										<RemovalConfirmation
											key={confirming.mode}
											reason={confirming.reason}
											action={confirming.mode === "force" ? "Force Remove" : "Remove Worktree"}
											busy={removing}
											onCancel={cancelRemoval}
											onConfirm={() =>
												void handleRemove(entry, confirming.mode === "force", confirming.deleteBranch)
											}
										>
											<label
												htmlFor={deleteBranchId}
												className="flex touch-manipulation pointer-coarse:min-h-11 cursor-pointer items-center gap-2 text-xs text-ink-secondary select-none"
											>
												<Switch
													id={deleteBranchId}
													aria-label="Also Delete Local Branch"
													disabled={removing}
													checked={confirming.deleteBranch}
													onCheckedChange={(checked) =>
														setConfirmRemove({ ...confirming, deleteBranch: checked })
													}
													className="[--thumb-size:--spacing(3.5)] focus-visible:ring-ink/35"
												/>
												<span>Also Delete Local Branch</span>
											</label>
										</RemovalConfirmation>
									)}
								</div>
							);
						})
					)}
				</Section>
			)}

			<Section
				title="Worktree Settings"
				description="Blank fields inherit machine defaults. Overrides are saved in .codework/settings.jsonc."
			>
				<Row
					wrap
					title="Branch Prefix"
					description="Added to branch names unless they contain a slash."
					htmlFor={prefixId}
				>
					<TextSetting
						key={`prefix:${String(worktreeCfg.branchPrefix)}`}
						id={prefixId}
						value={typeof worktreeCfg.branchPrefix === "string" ? worktreeCfg.branchPrefix : ""}
						placeholder={inherited?.branchPrefix ?? "codework"}
						onCommit={(next) => void updateWorktreeKey("branchPrefix", next === "" ? undefined : next)}
					/>
				</Row>
				<Row
					wrap
					title="Default Mode"
					description={`Machine default for new sessions: ${inherited?.defaultMode === "worktree" ? "New Worktree" : "Current Checkout"}.`}
				>
					<WorktreeDefaultModePicker
						value={defaultModeValue}
						inherited={inherited?.defaultMode ?? "local"}
						onChange={(next) => void updateWorktreeKey("defaultMode", next)}
					/>
				</Row>
				<Row
					wrap
					title="Default Base"
					description={`Machine default for new worktrees: ${inherited?.baseRef === "current" ? "Current Branch" : "Default Branch"}.`}
				>
					<WorktreeBasePicker
						value={baseRefValue}
						inherited={inherited?.baseRef ?? "default"}
						onChange={(next) => void updateWorktreeKey("baseRef", next)}
					/>
				</Row>
				<Row
					wrap
					title="Include Patterns"
					description="Copy ignored files matching these comma-separated patterns and the project’s .worktreeinclude."
					htmlFor={includeId}
				>
					<TextSetting
						key={`include:${includeValue}`}
						id={includeId}
						value={includeValue}
						placeholder=".env.local, config/*.json"
						onCommit={(next) => {
							const list = next
								.split(",")
								.map((item) => item.trim())
								.filter(Boolean);
							void updateWorktreeKey("include", list.length === 0 ? undefined : list);
						}}
					/>
				</Row>
				<Row wrap title="Setup Script" description="Runs inside each new worktree." htmlFor={setupId}>
					<TextSetting
						key={`setup:${String(worktreeCfg.setup)}`}
						id={setupId}
						value={typeof worktreeCfg.setup === "string" ? worktreeCfg.setup : ""}
						placeholder="pnpm install"
						onCommit={(next) => void updateWorktreeKey("setup", next === "" ? undefined : next)}
					/>
				</Row>
				<Row wrap title="Archive Script" description="Runs before a worktree is removed." htmlFor={archiveId}>
					<TextSetting
						key={`archive:${String(worktreeCfg.archive)}`}
						id={archiveId}
						value={typeof worktreeCfg.archive === "string" ? worktreeCfg.archive : ""}
						placeholder="pnpm run cleanup"
						onCommit={(next) => void updateWorktreeKey("archive", next === "" ? undefined : next)}
					/>
				</Row>
			</Section>
		</div>
	);
}

function TextSetting({
	id,
	value,
	placeholder,
	onCommit,
}: {
	readonly id: string;
	readonly value: string;
	readonly placeholder?: string;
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
			className={worktreeInputClass}
		/>
	);
}
