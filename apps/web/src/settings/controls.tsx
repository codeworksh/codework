import { CheckCircle2, Search, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef } from "react";

import { Input } from "@codeworksh/ui";
import { useNowMinute } from "@/hooks/now";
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
			className="flex animate-in items-center gap-1.5 text-xs text-ink-secondary duration-200 ease-(--ease-out) fade-in-0 motion-reduce:animate-none"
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
	className = "h-9 sm:h-9",
	onKeyDown,
}: {
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly label: string;
	readonly placeholder: string;
	readonly className?: string;
	readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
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
						event.stopPropagation();
						onChange("");
						return;
					}
					onKeyDown?.(event);
				}}
				placeholder={placeholder}
				className={`bg-frame-top pr-8 pl-8 ${className}`}
			/>
			{value !== "" && (
				<button
					type="button"
					aria-label="Clear search"
					title="Clear Search (Esc)"
					onClick={() => {
						onChange("");
						input.current?.focus();
					}}
					className="absolute top-1/2 right-0.5 grid size-8 -translate-y-1/2 place-items-center rounded-md text-ink-muted outline-none transition-[background-color,color,scale] duration-100 ease-(--ease-out) hover:bg-ink/8 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-[0.96] motion-reduce:transition-none"
				>
					<X className="size-3.5" aria-hidden />
				</button>
			)}
		</div>
	);
}

/** Inline error message announced via `role="alert"`. */
export function FieldError({ id, children }: { readonly id?: string; readonly children: ReactNode }) {
	return (
		<span id={id} role="alert" className="text-destructive">
			{children}
		</span>
	);
}

/** Segmented radiogroup with roving `tabIndex` and arrow/Home/End keyboard navigation. */
export function SegmentedRadioGroup<T extends string>({
	value,
	options,
	onChange,
	ariaLabelledBy,
	ariaLabel,
	idPrefix,
	className,
}: {
	readonly value: T;
	readonly options: ReadonlyArray<{ readonly value: T; readonly label: ReactNode }>;
	readonly onChange: (next: T) => void;
	readonly ariaLabelledBy?: string;
	readonly ariaLabel?: string;
	readonly idPrefix?: string;
	readonly className?: string;
}) {
	const refs = useRef<Array<HTMLButtonElement | null>>([]);
	const onKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
		let nextIndex: number | undefined;
		if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = (index + 1) % options.length;
		else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
			nextIndex = (index - 1 + options.length) % options.length;
		else if (event.key === "Home") nextIndex = 0;
		else if (event.key === "End") nextIndex = options.length - 1;
		if (nextIndex === undefined) return;
		const target = options[nextIndex];
		if (target === undefined) return;
		event.preventDefault();
		refs.current[nextIndex]?.focus();
		onChange(target.value);
	};
	return (
		<div
			role="radiogroup"
			aria-labelledby={ariaLabelledBy}
			aria-label={ariaLabel}
			className={className ?? "inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-selection p-0.5"}
		>
			{options.map((option, index) => {
				const active = option.value === value;
				return (
					<button
						key={option.value}
						ref={(node) => {
							refs.current[index] = node;
						}}
						id={idPrefix === undefined ? undefined : `${idPrefix}-${option.value}`}
						type="button"
						role="radio"
						aria-checked={active}
						tabIndex={active ? 0 : -1}
						onClick={() => onChange(option.value)}
						onKeyDown={(event) => onKeyDown(index, event)}
						className={`inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium outline-none transition-[background-color,color,box-shadow,scale] duration-150 ease-(--ease-out) focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-[0.96] motion-reduce:transition-none ${
							active ? "bg-frame-top text-ink shadow-xs" : "text-ink-muted hover:text-ink"
						}`}
					>
						{option.label}
					</button>
				);
			})}
		</div>
	);
}
