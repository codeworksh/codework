import { type ReactNode, useState } from "react";

import { Input, Kbd, Skeleton } from "@codeworksh/ui";

/** Building blocks every settings section is made of: a page of titled sections of row groups. */

export function Page({
	title,
	count,
	description,
	actions,
	children,
}: {
	title: string;
	/** Optional total beside the title, for list drill-ins. */
	count?: number | undefined;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="@container mx-auto flex w-full max-w-3xl flex-col gap-9 px-5 pt-12 pb-16 text-ui sm:px-8">
			<header className="-mb-2 flex flex-col gap-1.5">
				<div className="flex flex-col items-start gap-2 @min-[560px]:flex-row @min-[560px]:items-center @min-[560px]:gap-4">
					<h1 className="min-w-0 flex-1 text-2xl/8 font-semibold tracking-tight text-balance wrap-break-word">
						{title}
						{count !== undefined && (
							<span className="ml-2.5 text-base font-normal text-ink-muted tabular-nums">{count}</span>
						)}
					</h1>
					{actions}
				</div>
				{description !== undefined && (
					<p className="leading-relaxed text-pretty wrap-anywhere text-ink-muted">{description}</p>
				)}
			</header>
			{children}
		</div>
	);
}

/** The way back to a settings list, in the panel's top-left corner, outside the content column. */
export const BACK_CLASS =
	"absolute top-2.5 left-2 flex h-9 items-center gap-1 rounded-full pr-2.5 pl-1.5 text-ui font-medium text-ink-muted outline-none hover:bg-selection-subtle hover:text-ink focus-visible:ring-2 focus-visible:ring-ring motion-safe:transition-[scale,background-color,color] motion-safe:duration-150 motion-safe:ease-(--ease-out) motion-safe:active:scale-[0.96]";

export function Section({
	title,
	count,
	description,
	action,
	children,
}: {
	title: string;
	/** How many items it lists, after the title; none when there are none. */
	count?: number | undefined;
	/** A line under the title, for what is true of the whole section. */
	description?: string | undefined;
	/** A control at the right of the title. */
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="flex scroll-mt-6 flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-1 basis-48 flex-col">
					<h2 className="flex min-h-7 min-w-0 items-center text-section font-semibold tracking-tight text-balance">
						<span className="truncate" title={title}>
							{title}
						</span>
						{count !== undefined && count > 0 && (
							<span className="ml-2 shrink-0 rounded-sm bg-selection px-1.5 py-0.5 text-xs font-medium tracking-normal text-ink-muted tabular-nums">
								{count}
							</span>
						)}
					</h2>
					{description !== undefined && (
						<p className="leading-relaxed text-pretty wrap-anywhere text-ink-muted">{description}</p>
					)}
				</div>
				{action}
			</div>
			{children}
		</section>
	);
}

/** A card of rows with a divider between each, raised on the page's brightest surface. */
export function Group({ children }: { children: ReactNode }) {
	return (
		<div className="flex flex-col divide-y divide-edge overflow-hidden rounded-lg border border-edge bg-frame-top shadow-(--cw-card-shadow)">
			{children}
		</div>
	);
}

/** A labelled setting: title and a one-line description on the left, its control on the right. */
export function Row({
	title,
	description,
	htmlFor,
	children,
}: {
	title: ReactNode;
	htmlFor?: string;
	description?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<div className="flex min-h-16 flex-col items-start gap-3 px-4 py-3 @min-[560px]:flex-row @min-[560px]:items-center @min-[560px]:gap-4">
			<div className="flex w-full min-w-0 flex-1 flex-col gap-1 @min-[560px]:w-auto">
				{htmlFor ? (
					<label htmlFor={htmlFor} className="font-medium">
						{title}
					</label>
				) : (
					<span className="font-medium">{title}</span>
				)}
				{description !== undefined && (
					<span className="text-xs leading-relaxed text-pretty wrap-anywhere text-ink-muted">{description}</span>
				)}
			</div>
			{children}
		</div>
	);
}

/** Rows the size of real ones while the first answer is on its way, so nothing jumps when it lands. */
export function Placeholder({ rows }: { readonly rows: number }) {
	return (
		<Group>
			{Array.from({ length: rows }, (_, index) => (
				<div key={index} aria-hidden className="flex min-h-16 items-center gap-4 px-4 py-3">
					<div className="flex min-w-0 flex-1 flex-col gap-2">
						<Skeleton className="h-3.5 w-40" />
						<Skeleton className="h-3 w-64 max-w-full" />
					</div>
					<Skeleton className="h-3 w-16" />
				</div>
			))}
		</Group>
	);
}

/** A shortcut as the keys to press. */
export function Keys({ children }: { children: ReactNode }) {
	return <Kbd className="h-auto shrink-0 rounded-md px-1.5 py-0.5 text-[inherit]">{children}</Kbd>;
}

/** A field that saves itself: Enter or leaving it passes on a changed value, trimmed; Escape puts the saved one back. */
export function SavingInput({
	id,
	value,
	label,
	placeholder,
	title,
	autoFocus = false,
	className,
	onCommit,
}: {
	id?: string | undefined;
	value: string;
	label: string;
	placeholder?: string | undefined;
	/** The whole value on hover, for one longer than the field. */
	title?: string | undefined;
	autoFocus?: boolean;
	className?: string;
	onCommit: (name: string) => void;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	// Reads the field itself: Escape resets it just before blurring, sooner than state would.
	const commit = (next: string) => {
		const trimmed = next.trim();
		setDraft(null);
		if (trimmed !== value) onCommit(trimmed);
	};
	return (
		<Input
			id={id}
			aria-label={label}
			value={draft ?? value}
			placeholder={placeholder}
			title={title}
			autoFocus={autoFocus}
			onFocus={(event) => autoFocus && event.currentTarget.select()}
			className={className}
			onChange={(event) => setDraft(event.target.value)}
			onBlur={(event) => commit(event.currentTarget.value)}
			onKeyDown={(event) => {
				if (event.key === "Enter") event.currentTarget.blur();
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					event.currentTarget.value = value;
					event.currentTarget.blur();
				}
			}}
		/>
	);
}
