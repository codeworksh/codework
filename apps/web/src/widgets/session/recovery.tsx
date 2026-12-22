import { Button } from "@codeworksh/ui";
import { useBus } from "@codeworksh/widget/view";
import { useAtomSet } from "@effect/atom-react";
import { Option, Schema } from "effect";
import { AlertTriangle, Folder, GitFork } from "lucide-react";
import { useState } from "react";

import { WorktreeSelector, type WorktreeSelection, worktreeKeys } from "@/components/worktree";
import { Server } from "../../kernel/rpc";
import { trayCard } from "./queue";
import { type Info, Json, type ThreadRef, topics } from "./schema";

const encodeRelink = Schema.encodeSync(Json.Relink);
const decodeReply = Schema.decodeUnknownOption(Json.Reply);
const checkoutBranch = Server.mutation("git.checkout");

/** True when a session/thread's worktree was deleted or archived and needs an explicit relink. */
export function needsWorktreeRecovery(info: Info): boolean {
	if (info.hostDir === undefined) return false;
	if (info.spaceStatus === "archived") return true;
	const failure = info.failure;
	if (failure === undefined) return false;
	const text = `${failure.kind} ${failure.message}`.toLowerCase();
	return (
		(info.spaceKind === "linked" &&
			(text.includes("enoent") || text.includes("no longer exists") || text.includes("missing"))) ||
		text.includes("worktree directory")
	);
}

/**
 * Explicit 1-click recovery banner shown directly above the session composer whenever the
 * thread's linked worktree is archived or missing on disk. Reuses the shared WorktreeSelector.
 */
export function WorktreeRecoveryBanner({
	thread,
	info,
	onError,
}: {
	readonly thread: ThreadRef;
	readonly info: Info;
	readonly onError: (message: string | undefined) => void;
}) {
	const bus = useBus();
	const runCheckout = useAtomSet(checkoutBranch, { mode: "promise" });
	const hostDir = info.hostDir;
	const [selection, setSelection] = useState<WorktreeSelection>({ mode: "worktree" });
	const [busy, setBusy] = useState<"primary" | "main">();

	if (hostDir === undefined) return null;

	const relinkToMain = async (branch?: string, baseRef?: string) => {
		setBusy("main");
		onError(undefined);
		try {
			if (branch !== undefined) {
				await runCheckout({
					payload: {
						machineId: info.machineId,
						directory: hostDir,
						branch,
						...(baseRef === undefined ? {} : { create: true, startPoint: baseRef }),
					},
					reactivityKeys: worktreeKeys,
				});
			}
			const reply = await bus
				.request({
					topic: topics.relink,
					payload: encodeRelink({
						...thread,
						directory: hostDir,
						...(info.parked ? { resumeParked: true } : {}),
					}),
				})
				.then((res) => Option.getOrUndefined(decodeReply(res.payload)))
				.catch(() => undefined);
			if (reply?._tag !== "Done") {
				onError(reply?.message ?? "Could not relink session to main checkout.");
			}
		} catch (error) {
			onError(error instanceof Error ? error.message : "Could not switch branch before relinking.");
		} finally {
			setBusy(undefined);
		}
	};

	const relinkSelected = async () => {
		if (selection.mode === "local") {
			return relinkToMain(selection.branch, selection.baseRef);
		}
		setBusy("primary");
		onError(undefined);
		const useExisting = selection.existingDirectory !== undefined;
		const payload = useExisting
			? encodeRelink({
					...thread,
					directory: selection.existingDirectory!,
					...(info.parked ? { resumeParked: true } : {}),
				})
			: encodeRelink({
					...thread,
					worktree: {
						...(selection.baseRef === undefined ? {} : { baseRef: selection.baseRef }),
						...(selection.branch === undefined || selection.branch.trim() === ""
							? {}
							: { branch: selection.branch.trim() }),
						...(selection.startFromRemote === true ? { startFromRemote: true } : {}),
					},
					...(info.parked ? { resumeParked: true } : {}),
				});
		const reply = await bus
			.request({ topic: topics.relink, payload })
			.then((res) => Option.getOrUndefined(decodeReply(res.payload)))
			.catch(() => undefined);
		setBusy(undefined);
		if (reply?._tag !== "Done") {
			onError(reply?.message ?? "Could not relink session to worktree.");
		}
	};

	const primaryLabel =
		selection.mode === "local"
			? "Relink to Main Checkout"
			: selection.existingDirectory !== undefined
				? "Relink to Worktree"
				: "Create Worktree & Relink";

	return (
		<div
			role="region"
			aria-label="Worktree recovery"
			className={`${trayCard} relative mx-2 flex flex-col gap-2.5 rounded-t-lg border-warning/35 bg-warning/8 px-3.5 py-2.5 text-xs`}
		>
			<div className="flex items-start gap-2">
				<AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="font-medium text-ink">Worktree directory is unavailable</span>
					<span className="truncate text-ink-muted" title={info.directory}>
						{info.directory ?? "This session's worktree was removed."} Pick a branch or worktree below to continue
						without losing conversation history.
					</span>
				</div>
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2 pl-6">
				<WorktreeSelector
					directory={hostDir}
					machineId={info.machineId}
					projectId={info.project?.id}
					value={selection}
					onChange={setSelection}
					variant="compact"
					side="top"
				/>
				<div className="flex shrink-0 items-center gap-1.5">
					{selection.mode === "worktree" && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy !== undefined}
							onClick={() => void relinkToMain()}
							className="h-7 rounded-md border-edge bg-frame px-2.5 text-xs font-medium text-ink shadow-none hover:bg-selection-hover sm:h-7"
						>
							<Folder className="size-3.5 text-ink-muted" aria-hidden />
							{busy === "main" ? "Relinking…" : "Use main checkout"}
						</Button>
					)}
					<Button
						type="button"
						variant="primary"
						size="sm"
						disabled={busy !== undefined}
						onClick={() => void relinkSelected()}
						className="h-7 rounded-md px-2.5 text-xs font-medium shadow-none sm:h-7"
					>
						<GitFork className="size-3.5" aria-hidden />
						{busy === "primary" ? "Relinking…" : primaryLabel}
					</Button>
				</div>
			</div>
		</div>
	);
}
