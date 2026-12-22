import { MiddleTruncate } from "@codeworksh/ui";
import { useAtomValue } from "@effect/atom-react";
import { AlertTriangle, GitBranch, GitFork, HardDrive, Laptop } from "lucide-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";

import { availabilityOf, useMachineName, useReason } from "@/components/machine";
import { serversAtom } from "@/kernel/servers";
import { statusAtom } from "../changes/data";
import { projectsAtom } from "./projects";
import type { Info, ThreadRef } from "./schema";

/**
 * Where the session runs, under its composer: the machine and whether it can be reached, then the
 * branch, with a fork for a worktree. A folder without git shows no branch.
 */
export function SessionPlace({ thread, info }: { readonly thread: ThreadRef; readonly info: Info }) {
	const servers = useAtomValue(serversAtom);
	const projects = useAtomValue(projectsAtom);
	const name = useMachineName(info.machineId);
	const status = AsyncResult.isSuccess(servers)
		? servers.value.find((candidate) => candidate.id === info.machineId)
		: undefined;
	const availability = status === undefined ? undefined : availabilityOf(status);
	const reason = useReason({ availability: availability ?? { kind: "ready" } });
	const changes = Option.getOrUndefined(
		AsyncResult.value(useAtomValue(statusAtom(`${info.machineId}/${info.spaceId}`))),
	);
	const branch = changes?.branch ?? changes?.head?.slice(0, 7);
	const worktree =
		info.spaceKind !== undefined
			? info.spaceKind === "linked"
			: thread.threadId === undefined &&
				AsyncResult.isSuccess(projects) &&
				projects.value.some((project) =>
					project.sessions.some((session) => session.id === thread.sessionId && session.spaceKind === "linked"),
				);
	const archived = info.spaceStatus === "archived";

	const Machine = status?.kind === "local" ? Laptop : HardDrive;
	const Branch = worktree ? GitFork : GitBranch;
	return (
		// Always laid out, so the composer keeps its height while the machine and branch load.
		<div className="flex h-6 min-w-0 flex-1 items-center gap-3 text-xs whitespace-nowrap text-ink-muted">
			{name !== undefined && availability !== undefined && (
				<span
					title={[...new Set([name, status?.host]), reason ?? "Online"].filter(Boolean).join("\n")}
					className="flex min-w-0 items-center gap-1.5"
				>
					<Machine className="size-3.5 shrink-0" aria-hidden />
					<span className="truncate text-ink-secondary">{name}</span>
					<span
						aria-hidden
						className={`size-1.5 shrink-0 rounded-full ${reason === null ? "bg-success" : "border border-ink-muted"}`}
					/>
					<span className={reason === null ? "sr-only" : "shrink-0"}>{reason ?? "Online"}</span>
				</span>
			)}
			{archived ? (
				<span
					title={info.directory ? `Missing worktree: ${info.directory}` : "Worktree directory was removed"}
					className="flex min-w-0 items-center gap-1.5 text-warning-foreground"
				>
					<AlertTriangle className="size-3.5 shrink-0" aria-hidden />
					<span className="truncate font-medium">Worktree Removed</span>
				</span>
			) : (
				branch !== undefined && (
					<span
						title={worktree ? `${branch}\nWorktree` : branch}
						className="flex max-w-[45%] min-w-0 items-center gap-1.5"
					>
						<Branch className="size-3.5 shrink-0" aria-hidden />
						{worktree && <span className="sr-only">Worktree, </span>}
						<MiddleTruncate value={branch} showTitle={false} className="min-w-0" />
					</span>
				)
			)}
		</div>
	);
}
