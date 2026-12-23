import { AlertCircle, AlertTriangle, ChevronUp, Clock, Info, type LucideIcon as Icon, X } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useLast } from "@/hooks/last";
import { cn } from "@/lib/utils";

/** A short Title Case heading and a description only when it adds a fact. */
export interface Notice {
	readonly title: string;
	readonly description?: string;
	readonly tone: "error" | "warning" | "info" | "expired";
	readonly actions?: ReadonlyArray<NoticeAction>;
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
	readonly onDismiss: () => void;
}

/** Hide a persistent notice until it clears or changes state, not on every progress update. */
export function useDismissibleNotice(id: string, notice: Notice | undefined): AlertItem | undefined {
	const [dismissed, setDismissed] = useState<string>();
	const key =
		notice && `${id}:${notice.tone}:${notice.title}:${notice.tone === "info" ? "" : (notice.description ?? "")}`;
	if (dismissed !== undefined && dismissed !== key) setDismissed(undefined);
	if (notice === undefined || dismissed === key) return undefined;
	return { id, ...notice, onDismiss: () => setDismissed(key) };
}

export const warningSurface = "border-warning/25 bg-[color-mix(in_oklab,var(--cw-warning)_7%,var(--cw-frame))]";

const tones = {
	error: {
		icon: AlertCircle,
		ink: "text-destructive-foreground",
		surface: "border-destructive/20 bg-[color-mix(in_oklab,var(--cw-danger)_5%,var(--cw-frame))]",
	},
	warning: {
		icon: AlertTriangle,
		ink: "text-warning-foreground",
		surface: warningSurface,
	},
	info: {
		icon: Info,
		ink: "text-info-foreground",
		surface: "border-info/20 bg-[color-mix(in_oklab,var(--cw-info)_6%,var(--cw-frame))]",
	},
	expired: {
		icon: Clock,
		ink: "text-ink-muted",
		surface: "border-edge bg-frame",
	},
};

/** Strips raw CLI/git prefixes and normalizes collapsed newlines for alert descriptions. */
export function cleanAlertMessage(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/^(?:error|fatal):\s*/i, "")
		.replace(/\nAborting$/i, "")
		.replace(/\s+/g, " ");
	if (cleaned === "") return raw.trim();
	return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function isUnreachableMessage(message: string): boolean {
	return /not reachable|did not answer|not connected/i.test(message);
}

const control =
	"inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-md text-2xs font-medium text-ink-muted outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-ink/8 hover:text-ink focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink/40 motion-safe:enabled:active:scale-[0.97] disabled:pointer-events-none disabled:opacity-55";

function ComposerAlertCard({
	title,
	description,
	tone,
	actions,
	body,
	onDismiss,
	stackBadge,
}: AlertItem & { readonly stackBadge?: ReactNode }) {
	const { icon: Icon, ink, surface } = tones[tone];
	const hasActions = actions !== undefined && actions.length > 0;
	return (
		<div
			role={tone === "info" ? "status" : "alert"}
			className={cn("@container mb-1.5 rounded-lg border px-3 py-2 text-xs", surface)}
		>
			<div className="flex flex-wrap items-start gap-2">
				<Icon className={cn("mt-px size-3.5 shrink-0", ink)} aria-hidden />
				<div className="min-w-0 flex-1">
					<p className={cn("truncate text-xs leading-4 font-medium", ink)} title={title}>
						{title}
					</p>
					{description && (
						<p title={description} className="mt-0.5 line-clamp-2 text-xs leading-4 wrap-anywhere text-ink-muted">
							{description}
						</p>
					)}
				</div>
				{hasActions && (
					<div className="flex flex-wrap items-center gap-1.5 self-center @max-[420px]:order-last @max-[420px]:w-full @max-[420px]:pl-5.5">
						{actions.map((action) => (
							<button
								key={action.label}
								type="button"
								disabled={action.disabled}
								onClick={action.onClick}
								className={cn(
									control,
									"h-6.5 gap-1.5 border border-ink/15 bg-frame-top px-2 text-xs text-ink shadow-xs/5 hover:border-ink/25 hover:bg-frame",
								)}
							>
								{action.icon !== undefined && <action.icon className="size-3.5 shrink-0" aria-hidden />}
								{action.label}
							</button>
						))}
					</div>
				)}
				<div
					className={cn(
						"-my-1 -mr-1.5 flex shrink-0 items-center gap-1",
						hasActions && "@min-[420px]:self-center",
					)}
				>
					{stackBadge}
					<button
						type="button"
						aria-label={`Dismiss ${title}`}
						title="Dismiss"
						onClick={onDismiss}
						className={cn(control, "w-6")}
					>
						<X className="size-3.5" aria-hidden />
					</button>
				</div>
			</div>
			{body !== undefined && <div className="mt-1.5 pl-5.5">{body}</div>}
		</div>
	);
}

const reveal = "grid transition-[grid-template-rows,opacity] ease-out motion-reduce:transition-none";

/** Keep the cards mounted when folded so recovery choices and keyboard focus survive a toggle. */
export function ComposerAlertStack({
	items,
	className,
}: {
	readonly items: ReadonlyArray<AlertItem>;
	readonly className?: string;
}) {
	const [expanded, setExpanded] = useState(false);
	const active = items.length > 0;
	const rendered = useLast(active ? items : undefined) ?? [];
	const stacked = rendered.length > 2;
	if (expanded && items.length <= 2) setExpanded(false);
	const collapsed = stacked && !expanded;
	const count = rendered.length - 1;
	const toggle = stacked && (
		<button
			type="button"
			onClick={() => setExpanded(!expanded)}
			aria-expanded={expanded}
			aria-label={expanded ? "Collapse alerts" : `Show ${count} more alerts`}
			className={cn(control, "min-w-6 bg-ink/5 px-1.5 tabular-nums")}
		>
			{expanded ? <ChevronUp className="size-3.5" aria-hidden /> : `+${count}`}
		</button>
	);

	return (
		<div
			data-open={active}
			data-collapsed={collapsed || undefined}
			inert={!active}
			className={cn(
				"relative z-10",
				reveal,
				active ? "grid-rows-[1fr] opacity-100 duration-200" : "grid-rows-[0fr] opacity-0 duration-150",
				className,
			)}
		>
			<div className="min-h-0 overflow-hidden">
				{rendered.map((item, index) => {
					const depth = count - index;
					const hidden = collapsed && depth > 0;
					return (
						<div
							key={item.id}
							inert={hidden}
							className={cn(
								reveal,
								"duration-150",
								!hidden
									? "grid-rows-[minmax(6px,1fr)]"
									: depth > 2
										? "grid-rows-[0fr]"
										: "grid-rows-[minmax(6px,0fr)]",
								hidden && (depth === 1 ? "mx-2" : "mx-4"),
							)}
						>
							<div className="min-h-0 overflow-hidden">
								<ComposerAlertCard {...item} stackBadge={depth === 0 && toggle} />
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
