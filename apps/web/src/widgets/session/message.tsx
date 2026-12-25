import { Menu, MenuContent, MenuItem, MenuTrigger } from "@codeworksh/ui";
import { Check, Copy, FolderGit2, GitFork } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";

import { cn } from "../../lib/utils";

const messageAction =
	"grid size-7 place-items-center rounded-md text-ink-muted outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-ink/8 hover:text-ink focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/35 data-open:bg-ink/8 data-open:text-ink motion-safe:enabled:active:scale-[0.97]";

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * Wall-clock stamp for a message or finished turn:
 * same day → `HH:mm`, same year → `DD/MM HH:mm`, different year → `DD/MM/YY HH:mm`.
 */
function clockTime(epochMs: number, now = new Date()) {
	const d = new Date(epochMs);
	const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
	const sameYear = d.getFullYear() === now.getFullYear();
	if (sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
		return hhmm;
	}
	const ddmm = `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
	if (sameYear) return `${ddmm} ${hhmm}`;
	return `${ddmm}/${pad2(d.getFullYear() % 100)} ${hhmm}`;
}

export function CopyButton({
	text,
	label,
	className,
	iconClassName,
}: {
	readonly text: string;
	readonly label: string;
	readonly className?: string | undefined;
	readonly iconClassName?: string | undefined;
}) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<button
			type="button"
			title={copied ? "Copied" : label}
			aria-label={copied ? "Copied" : label}
			onClick={() =>
				void navigator.clipboard.writeText(text).then(
					() => setCopied(true),
					() => toast.error("Could not copy text"),
				)
			}
			className={cn(messageAction, className)}
		>
			<Copy
				className={cn(
					"col-start-1 row-start-1 size-3.5 motion-safe:transition-[scale,opacity] duration-150 ease-out",
					copied ? "scale-95 opacity-0" : "scale-100 opacity-100",
					iconClassName,
				)}
				aria-hidden
			/>
			<Check
				className={cn(
					"col-start-1 row-start-1 size-3.5 motion-safe:transition-[scale,opacity] duration-150 ease-out",
					copied ? "scale-100 opacity-100" : "scale-95 opacity-0",
					iconClassName,
				)}
				aria-hidden
			/>
		</button>
	);
}

function ForkButton({
	onFork,
	onForkWorktree,
}: {
	readonly onFork: () => void;
	readonly onForkWorktree?: (() => void) | undefined;
}) {
	if (onForkWorktree === undefined) {
		return (
			<button
				type="button"
				title="Fork from here"
				aria-label="Fork from here"
				onClick={onFork}
				className={messageAction}
			>
				<GitFork className="size-3.5" aria-hidden />
			</button>
		);
	}
	return (
		<Menu>
			<MenuTrigger title="Fork from here" aria-label="Fork from here" className={messageAction}>
				<GitFork className="size-3.5" aria-hidden />
			</MenuTrigger>
			<MenuContent align="start" side="top" sideOffset={4} className="w-52">
				<MenuItem onSelect={onFork} className="flex items-center gap-2 text-xs">
					<GitFork className="size-3.5 text-ink-muted" aria-hidden />
					<span>Fork in Current Space</span>
				</MenuItem>
				<MenuItem onSelect={onForkWorktree} className="flex items-center gap-2 text-xs">
					<FolderGit2 className="size-3.5 text-ink-muted" aria-hidden />
					<span>Fork in New Worktree</span>
				</MenuItem>
			</MenuContent>
		</Menu>
	);
}

/**
 * A user message sits in a right-aligned bubble with its actions and timestamp tucked beneath; an
 * assistant reply flows directly down the reading column and signs off with its copy action and time.
 */
export function Message({
	role,
	promptId,
	at,
	ended,
	copyText,
	onFork,
	onForkWorktree,
	children,
}: {
	readonly role: "user" | "assistant";
	readonly promptId?: string | undefined;
	readonly at: number | undefined;
	readonly ended?: number | undefined;
	readonly copyText?: string | undefined;
	/** Forks the conversation at this message; absent where it cannot be forked. */
	readonly onFork?: (() => void) | undefined;
	/** Forks the conversation into an isolated git worktree. */
	readonly onForkWorktree?: (() => void) | undefined;
	readonly children: ReactNode;
}) {
	if (role === "user") {
		const hasCopy = copyText !== undefined && copyText !== "";
		return (
			<article
				aria-label="Your message"
				data-prompt-anchor={promptId}
				className="user-message-row flex flex-col items-end pt-1.5 pr-4 pb-4 pl-14 pointer-fine:pb-7"
			>
				<div className="user-message-hover-zone flex w-fit max-w-[85%] min-w-0 flex-col items-end sm:max-w-[78%]">
					<div className="w-fit max-w-full min-w-0 rounded-2xl bg-message px-3.5 py-2.5 text-sm leading-relaxed text-message-ink">
						{children}
					</div>
					{(hasCopy || at !== undefined) && (
						<div className="user-message-actions flex items-center gap-2 pt-1 pr-0.5">
							{hasCopy && <CopyButton text={copyText} label="Copy message" />}
							{hasCopy && at !== undefined && (
								<span aria-hidden className="size-1 shrink-0 rounded-full bg-ink/25" />
							)}
							{at !== undefined && (
								<time
									dateTime={new Date(at).toISOString()}
									title={new Date(at).toLocaleString()}
									className="text-xs text-ink-muted tabular-nums"
								>
									{clockTime(at)}
								</time>
							)}
						</div>
					)}
				</div>
			</article>
		);
	}

	const hasCopy = copyText !== undefined && copyText !== "";
	const hasActions = hasCopy || onFork !== undefined;
	return (
		<article
			aria-label="Assistant message"
			data-assistant-reply=""
			className="flex min-w-0 flex-col text-sm leading-relaxed wrap-anywhere"
		>
			{children}
			{ended !== undefined && (
				<div className="flex w-full min-w-0 items-center gap-2.5 px-4 pt-1 pb-2 text-ink-muted">
					{hasActions && (
						<span className="-ml-1.5 flex shrink-0 items-center gap-0.5">
							{hasCopy && <CopyButton text={copyText} label="Copy response" />}
							{onFork !== undefined && <ForkButton onFork={onFork} onForkWorktree={onForkWorktree} />}
						</span>
					)}
					{ended > 0 && (
						<span className="flex shrink-0 items-center gap-2.5">
							{hasActions && <span aria-hidden className="size-1 shrink-0 rounded-full bg-ink/25" />}
							<time
								dateTime={new Date(ended).toISOString()}
								title={new Date(ended).toLocaleString()}
								className="shrink-0 text-xs text-ink-muted tabular-nums"
							>
								{clockTime(ended)}
							</time>
						</span>
					)}
				</div>
			)}
		</article>
	);
}
