import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export type EmptyMediaVariant = "default" | "icon";

const mediaBaseClass = "flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0";
const mediaIconClass =
	"relative flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-card text-foreground shadow-sm/5 not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)] [&_svg:not([class*='size-'])]:size-4.5";

export function Empty({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="empty"
			{...props}
			className={cn(
				"flex min-w-0 flex-1 flex-col items-center justify-center gap-5 px-6 py-12 text-center text-balance md:py-16",
				className,
			)}
		/>
	);
}

export function EmptyHeader({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-header"
			{...props}
			className={cn("flex max-w-sm flex-col items-center text-center", className)}
		/>
	);
}

export function EmptyMedia({
	variant = "default",
	className,
	children,
	...props
}: ComponentProps<"div"> & { readonly variant?: EmptyMediaVariant | undefined }) {
	const surface = cn(mediaBaseClass, variant === "icon" ? mediaIconClass : "bg-transparent");
	return (
		<div data-slot="empty-media" data-variant={variant} {...props} className={cn("relative mb-5", className)}>
			{variant === "icon" && (
				<>
					<div
						aria-hidden="true"
						className={cn(
							surface,
							"pointer-events-none absolute bottom-px origin-bottom-left -translate-x-0.5 scale-84 -rotate-10 shadow-none",
						)}
					/>
					<div
						aria-hidden="true"
						className={cn(
							surface,
							"pointer-events-none absolute bottom-px origin-bottom-right translate-x-0.5 scale-84 rotate-10 shadow-none",
						)}
					/>
				</>
			)}
			<div className={surface}>{children}</div>
		</div>
	);
}

export function EmptyTitle({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-title"
			{...props}
			className={cn("text-base font-semibold tracking-tight text-foreground", className)}
		/>
	);
}

export function EmptyDescription({ className, ...props }: ComponentProps<"p">) {
	return (
		<p
			data-slot="empty-description"
			{...props}
			className={cn(
				"m-0 text-sm text-muted-foreground [[data-slot=empty-title]+&]:mt-1 [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
				className,
			)}
		/>
	);
}

export function EmptyContent({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-content"
			{...props}
			className={cn("flex w-full max-w-sm min-w-0 flex-col items-center gap-3 text-sm text-balance", className)}
		/>
	);
}
