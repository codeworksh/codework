import { Button } from "@codeworksh/ui";
import { useBus } from "@codeworksh/widget/view";
import { useAtomSet } from "@effect/atom-react";
import { Option, Schema } from "effect";
import { useState } from "react";

import type { AlertItem } from "@/components/banner";
import { CopyPathButton, WorktreeSelector, type WorktreeSelection, worktreeKeys } from "@/components/worktree";
import { Server } from "../../kernel/rpc";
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
 * Compact single-row controls rendered inside the Worktree Directory Unavailable alert.
 * Keeps CTAs subtle and on one line so recovery feels calm instead of noisy.
 */
function WorktreeRecoveryControls({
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
				onError(reply?.message ?? "The CodeWork server is not reachable.");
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
			onError(reply?.message ?? "The CodeWork server is not reachable.");
		}
	};

	const primaryLabel =
		selection.mode === "worktree" && selection.existingDirectory === undefined ? "Create & Relink" : "Relink";

	return (
		<div className="flex min-w-0 items-center justify-between gap-2 pt-0.5">
			<WorktreeSelector
				directory={hostDir}
				machineId={info.machineId}
				projectId={info.project?.id}
				value={selection}
				onChange={setSelection}
				variant="compact"
				side="top"
				className="min-w-0 flex-1"
			/>
			<div className="flex shrink-0 items-center gap-1">
				{info.directory !== undefined && (
					<CopyPathButton path={info.directory} label="Copy unavailable worktree path" className="size-6.5" />
				)}
				{selection.mode === "worktree" && (
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={busy !== undefined}
						title="Relink to main checkout"
						onClick={() => void relinkToMain()}
						className="h-6.5 rounded-md border border-edge/70 bg-frame/70 px-2 text-2xs font-medium text-ink-muted shadow-none hover:bg-selection hover:text-ink sm:h-6.5"
					>
						{busy === "main" ? "Relinking…" : "Main"}
					</Button>
				)}
				<Button
					type="button"
					variant="outline"
					size="xs"
					disabled={busy !== undefined}
					onClick={() => void relinkSelected()}
					className="h-6.5 rounded-md border-warning/35 bg-warning/12 px-2 text-2xs font-medium text-warning-foreground shadow-none hover:bg-warning/20 sm:h-6.5"
				>
					{busy === "primary" ? "Relinking…" : primaryLabel}
				</Button>
			</div>
		</div>
	);
}

/** Builds a unified ComposerAlertStack item for an unavailable linked worktree. */
export function buildWorktreeRecoveryAlert({
	thread,
	info,
	onError,
	onDismiss,
}: {
	readonly thread: ThreadRef;
	readonly info: Info;
	readonly onError: (message: string | undefined) => void;
	readonly onDismiss: () => void;
}): AlertItem | undefined {
	if (!needsWorktreeRecovery(info)) return undefined;
	return {
		id: `worktree-recovery:${info.spaceId}`,
		title: "Worktree Directory Unavailable",
		description: "Pick a branch or worktree below to continue without losing history.",
		tone: "warning",
		onDismiss,
		body: <WorktreeRecoveryControls thread={thread} info={info} onError={onError} />,
	};
}
