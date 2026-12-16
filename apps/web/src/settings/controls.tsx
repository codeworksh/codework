import { CheckCircle2, Search, X } from "lucide-react";
import { type ReactNode, useRef } from "react";

import { Input } from "@codeworksh/ui";
import { useNowMinute } from "@/hooks/now";
import { quietField } from "./blocks";
import { ago } from "../widgets/time";

export type StatusTone = "success" | "warning" | "danger" | "info" | "muted";

const DOTS: Record<StatusTone, string> = {
	success: "bg-success",
	warning: "bg-warning",
	danger: "bg-destructive",
	info: "bg-info",
	muted: "bg-ink-muted/50",
};

/** A compact status dot paired with a text label. */
export function StatusDot({ tone, children }: { readonly tone: StatusTone; readonly children: ReactNode }) {
	// Cut short in a narrow column; the whole status shows on hover.
	const title = typeof children === "string" ? children : undefined;
	return (
		<span className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs text-ink-muted">
			<span className={`size-1.5 shrink-0 rounded-full ${DOTS[tone]}`} aria-hidden />
			<span className="truncate" title={title}>
				{children}
			</span>
		</span>
	);
}

/** Whether a machine answers now, else when it last did. */
export function SeenStatus({ online, seenAt }: { readonly online: boolean; readonly seenAt: number | null }) {
	if (online) return <StatusDot tone="success">Online</StatusDot>;
	// Read as a number: a server that predates the field sends none.
	if (typeof seenAt !== "number") return <StatusDot tone="muted">Never Seen</StatusDot>;
	return (
		<StatusDot tone="muted">
			<span className="tabular-nums">
				<LastSeen time={seenAt} />
			</span>
		</StatusDot>
	);
}

/** A short confirmation that something just worked, fading in where it appears. */
export function Done({ children }: { readonly children: ReactNode }) {
	return (
		<span
			role="status"
			className="flex animate-in items-center gap-1.5 text-xs text-ink-secondary duration-200 fade-in-0 motion-reduce:animate-none"
		>
			<CheckCircle2 size={14} className="shrink-0 text-success" aria-hidden />
			{children}
		</span>
	);
}

/** A quiet empty-state card inside a settings section. */
export function EmptyState({
	icon,
	title,
	description,
	action,
	muted = false,
}: {
	readonly icon?: ReactNode;
	readonly title: string;
	readonly description?: string;
	readonly action?: ReactNode;
	/** For a section that does not apply here. */
	readonly muted?: boolean;
}) {
	return (
		<div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-edge bg-frame-top px-5 py-7 text-center">
			{icon !== undefined && (
				<div className="pointer-events-none mb-1.5 grid size-10 place-items-center rounded-md bg-selection-subtle text-ink-muted">
					{icon}
				</div>
			)}
			<p className={`font-medium ${muted ? "text-ink-muted" : "text-ink"}`}>{title}</p>
			{description !== undefined && (
				<p className="max-w-sm text-xs leading-relaxed text-balance wrap-anywhere text-ink-muted">{description}</p>
			)}
			{action !== undefined && <div className="mt-2">{action}</div>}
		</div>
	);
}

/** "Last Seen Now", "Last Seen 5h Ago": a status label, in title case. */
function LastSeen({ time }: { readonly time: number }) {
	const since = ago(time, useNowMinute());
	return since === "now" ? "Last Seen Now" : `Last Seen ${since} Ago`;
}

/** A list's search box: Escape or its own clear button empties it, in place of the browser's. */
export function SearchField({
	value,
	onChange,
	label,
	placeholder,
	className = "h-9",
}: {
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly label: string;
	readonly placeholder: string;
	readonly className?: string;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className="relative">
			<Search
				size={14}
				className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
				aria-hidden
			/>
			<Input
				ref={input}
				type="search"
				aria-label={label}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && value !== "") {
						event.preventDefault();
						onChange("");
					}
				}}
				placeholder={placeholder}
				className={`bg-frame-top pr-8 pl-8 ${quietField} [&::-webkit-search-cancel-button]:appearance-none ${className}`}
			/>
			{value !== "" && (
				<button
					type="button"
					aria-label="Clear search"
					title="Clear search (Esc)"
					onClick={() => {
						onChange("");
						input.current?.focus();
					}}
					className="absolute top-1/2 right-0 grid size-8 -translate-y-1/2 place-items-center rounded-md text-ink-muted outline-none hover:bg-ink/8 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
				>
					<X className="size-3.5" aria-hidden />
				</button>
			)}
		</div>
	);
}
