import { AlertCircle } from "lucide-react";

import { cn } from "@/lib/utils";
import type { Problem } from "../kernel/servers";
import { openInShell } from "../shell/shell";

/**
 * Where this machine's server problem shows, in the sidebar and the composer alike: one way to its
 * page, which says what is wrong and fixes it. The problem reads on hover.
 */
export function OpenMachineSettings({ problem, className }: { problem: Problem; className?: string }) {
	return (
		<button
			type="button"
			title={`${problem.title}: ${problem.line}`}
			onClick={() => openInShell("codework://settings/machines/localhost", { smart: true, focus: true })}
			className={cn(
				"flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-ink transition-colors hover:bg-selection focus-visible:outline-2 focus-visible:outline-ring",
				className,
			)}
		>
			<AlertCircle className="size-3.5 shrink-0" strokeWidth={2.25} aria-hidden />
			<span className="truncate">Open Machine Settings</span>
		</button>
	);
}
