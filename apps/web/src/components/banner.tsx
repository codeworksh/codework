import { AlertCircle, AlertTriangle, ChevronUp, Clock, Download, type LucideIcon as Icon, X } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useLast } from "@/hooks/last";
import { cn } from "@/lib/utils";

/**
 * Something the reader should know before writing more: a short Title Case heading, and a concise
 * description only when it adds a fact. `expired` is a state the session is in, not a fault.
 */
export interface Notice {
	readonly title: string;
	readonly description?: string;
	readonly tone: "error" | "warning" | "info" | "expired";
	readonly actions?: ReadonlyArray<NoticeAction>;
	/** Optional compact inline row rendered beneath the alert copy (e.g. worktree recovery controls). */
	readonly body?: ReactNode;
}

export interface NoticeAction {
	readonly label: string;
	readonly icon?: Icon;
	readonly disabled?: boolean;
	readonly onClick: () => void;
}

export interface AlertItem extends Notice {
	readonly id: string;
	readonly onDismiss?: () => void;
}

const tones: Record<
	Notice["tone"],
	{
		readonly icon: Icon;
		readonly iconClass: string;
		readonly titleClass: string;
		readonly surface: string;
		readonly peekMix: string;
	}
> = {
	error: {
		icon: AlertCircle,
		iconClass: "text-destructive",
		titleClass: "text-destructive-foreground",
		surface: "border-destructive/25 bg-[color-mix(in_oklab,var(--cw-danger)_5%,var(--cw-frame))]",
		peekMix: "var(--cw-danger)",
	},
	warning: {
		icon: AlertTriangle,
		iconClass: "text-warning-foreground",
		titleClass: "text-warning-foreground",
		surface: "border-warning/30 bg-[color-mix(in_oklab,var(--cw-warning)_7%,var(--cw-frame))]",
		peekMix: "var(--cw-warning)",
	},
	info: {
		icon: Download,
		iconClass: "text-ink-muted",
		titleClass: "text-ink",
		surface: "border-edge bg-frame-top",
		peekMix: "var(--cw-ink)",
	},
	expired: {
		icon: Clock,
		iconClass: "text-ink-muted",
		titleClass: "text-ink",
		surface: "border-edge bg-frame",
		peekMix: "var(--cw-ink)",
	},
};

/** Strips raw CLI/git `error:` prefixes and normalizes collapsed newlines for alert descriptions. */
export function cleanAlertMessage(raw: string): string {
	const cleaned = raw
		.replace(/^(?:error|fatal):\s*/i, "")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned === "") return raw.trim();
	return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** True when a failure message indicates the local or remote CodeWork server could not be reached. */
export function isUnreachableMessage(message: string): boolean {
	return /not reachable|did not answer|not connected/i.test(message);
}

/** Dense subtle alert card used above composers: Title Case title, text-xs description, optional body/actions, and dismiss cross. */
function ComposerAlertCard({
	title,
	description,
	tone,
	actions = [],
	body,
	onDismiss,
	stackBadge,
	className,
}: Notice & {
	readonly onDismiss?: () => void;
	readonly stackBadge?: ReactNode;
	readonly className?: string;
}) {
	const { icon: Icon, iconClass, titleClass, surface } = tones[tone];
	return (
		<div
			role="alert"
			className={cn("flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-xs", surface, className)}
		>
			<div className="flex items-start gap-2">
				<Icon className={cn("mt-0.5 size-3.5 shrink-0", iconClass)} strokeWidth={2} aria-hidden />
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-1.5">
						<p className={cn("min-w-0 truncate text-xs leading-4 font-medium", titleClass)}>{title}</p>
					</div>
					{description !== undefined && (
						<p title={description} className="mt-0.5 line-clamp-2 text-xs leading-4 text-ink-muted">
							{description}
						</p>
					)}
				</div>
				{actions.length > 0 && (
					<div className="flex shrink-0 items-center gap-1 self-start">
						{actions.map((action) => (
							<button
								key={action.label}
								type="button"
								disabled={action.disabled}
								onClick={action.onClick}
								className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-edge/80 bg-frame/70 px-2 text-2xs font-medium text-ink transition-[scale,background-color,color] duration-150 ease-out hover:bg-selection focus-visible:outline-2 focus-visible:outline-ring motion-safe:enabled:active:scale-[0.96] disabled:pointer-events-none disabled:opacity-55"
							>
								{action.icon !== undefined && <action.icon className="size-3" strokeWidth={2} aria-hidden />}
								{action.label}
							</button>
						))}
					</div>
				)}
				{stackBadge}
				{onDismiss !== undefined && (
					<button
						type="button"
						aria-label={`Dismiss ${title}`}
						title="Dismiss"
						onClick={onDismiss}
						className="-mr-0.5 grid size-5 shrink-0 place-items-center rounded text-ink-muted transition-[scale,background-color,color] duration-150 ease-out hover:bg-ink/10 hover:text-ink focus-visible:outline-2 focus-visible:outline-ring motion-safe:enabled:active:scale-[0.95]"
					>
						<X className="size-3" aria-hidden />
					</button>
				)}
			</div>
			{body !== undefined && <div className="pl-5.5">{body}</div>}
		</div>
	);
}

/** How many peeking card edges show behind the front alert when > 2 alerts collapse into a playing-card stack. */
const MAX_STACK_PEEKS = 2;
const STACK_PEEK_PX = 6;
const STACK_INSET_PX = 8;

const coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/**
 * Smooth, dense alert stack mounted directly above a composer.
 * - Uses CSS grid-row interpolation (`0fr` ↔ `1fr`) so entering/exiting alerts glide smoothly without jitter.
 * - Shows 1–2 alerts cleanly stacked.
 * - When more than 2 alerts are active, collapses into a subtle playing-card deck (peeking top edges behind
 *   the newest alert) that fans out smoothly on click, hover, or keyboard focus.
 */
export function ComposerAlertStack({
	items,
	className,
}: {
	readonly items: ReadonlyArray<AlertItem>;
	readonly className?: string;
}) {
	const [pinnedOpen, setPinnedOpen] = useState(false);
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);

	const active = items.length > 0;
	// Keep the last non-empty snapshot briefly while grid-rows collapses to 0fr so exit is smooth rather than abrupt.
	const rendered = useLast(active ? items : undefined) ?? [];

	const stacked = rendered.length > 2;
	const spread = !stacked || pinnedOpen || hovered || focused || coarsePointer;

	// Reset pin once the stack drops back to <= 2 alerts.
	if (!stacked && pinnedOpen) setPinnedOpen(false);

	const front = rendered.at(-1);
	const behind = stacked ? rendered.slice(0, -1) : [];
	const peekCards = behind.slice(-MAX_STACK_PEEKS);

	return (
		<div
			data-open={active}
			aria-hidden={!active || undefined}
			inert={!active || undefined}
			className={cn(
				"grid transition-[grid-template-rows,opacity,margin] duration-200 ease-out motion-reduce:transition-none",
				active ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
				className,
			)}
		>
			<div className="min-h-0 overflow-hidden">
				{rendered.length > 0 && (
					<div
						className="pb-1.5"
						onPointerEnter={() => {
							if (stacked) setHovered(true);
						}}
						onPointerLeave={() => setHovered(false)}
						onFocus={() => {
							if (stacked) setFocused(true);
						}}
						onBlur={(event) => {
							if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
						}}
					>
						{stacked && !spread && front !== undefined ? (
							<div className="relative flex flex-col">
								{/* Subtle playing-card peeks stacked behind the front alert */}
								<div
									aria-hidden
									style={{ height: peekCards.length * STACK_PEEK_PX }}
									className="relative w-full"
								>
									{peekCards.map((item, idx) => {
										const depth = peekCards.length - idx;
										const tone = tones[item.tone];
										return (
											<div
												key={item.id}
												style={{
													insetInline: depth * STACK_INSET_PX,
													top: idx * STACK_PEEK_PX,
													height: STACK_PEEK_PX + 10,
													zIndex: idx + 1,
													backgroundColor: `color-mix(in oklab, ${tone.peekMix} ${4 + depth * 3}%, var(--cw-frame))`,
												}}
												className="absolute rounded-t-lg border border-b-0 border-edge/80 transition-[inset,opacity] duration-200 ease-out"
											/>
										);
									})}
								</div>
								<div className="relative z-10">
									<ComposerAlertCard
										{...front}
										stackBadge={
											<button
												type="button"
												onClick={() => setPinnedOpen(true)}
												aria-label={`Show ${behind.length} more alerts`}
												className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded px-1.5 text-2xs font-medium text-ink-muted tabular-nums transition-colors duration-150 hover:bg-ink/8 hover:text-ink focus-visible:outline-2 focus-visible:outline-ring"
											>
												+{behind.length}
											</button>
										}
									/>
								</div>
							</div>
						) : (
							<div className="flex flex-col gap-1.5">
								{rendered.map((item, index) => {
									const isFront = index === rendered.length - 1;
									return (
										<ComposerAlertCard
											key={item.id}
											{...item}
											stackBadge={
												stacked && isFront && pinnedOpen ? (
													<button
														type="button"
														onClick={() => {
															setPinnedOpen(false);
															setHovered(false);
															setFocused(false);
														}}
														aria-label="Collapse alerts"
														title="Collapse alerts"
														className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-2xs font-medium text-ink-muted transition-colors duration-150 hover:bg-ink/8 hover:text-ink focus-visible:outline-2 focus-visible:outline-ring"
													>
														<ChevronUp className="size-3" aria-hidden />
													</button>
												) : undefined
											}
										/>
									);
								})}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
