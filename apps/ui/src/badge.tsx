import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export type BadgeVariant =
	| "default"
	| "outline"
	| "secondary"
	| "destructive"
	| "error"
	| "info"
	| "success"
	| "warning";
export type BadgeSize = "sm" | "default" | "lg";

const variantClasses: Record<BadgeVariant, string> = {
	default: "bg-primary text-primary-foreground",
	outline: "border-input bg-background text-foreground dark:bg-input/32",
	secondary: "bg-secondary text-secondary-foreground",
	destructive: "bg-destructive text-white",
	error: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
	info: "bg-info/8 text-info-foreground dark:bg-info/16",
	success: "bg-success/8 text-success-foreground dark:bg-success/16",
	warning: "bg-warning/8 text-warning-foreground dark:bg-warning/16",
};

const sizeClasses: Record<BadgeSize, string> = {
	sm: "h-4 min-w-4 rounded-[0.25rem] px-[calc(--spacing(1)-1px)] text-[0.625rem]",
	default: "h-5 min-w-5 px-[calc(--spacing(1.5)-1px)] text-xs sm:h-4.5 sm:min-w-4.5",
	lg: "h-6 min-w-6 px-[calc(--spacing(2)-1px)] text-xs sm:h-5.5 sm:min-w-5.5 sm:text-sm",
};

export interface BadgeProps extends ComponentProps<"span"> {
	readonly variant?: BadgeVariant | undefined;
	readonly size?: BadgeSize | undefined;
}

export function Badge({ variant = "default", size = "default", className, ...props }: BadgeProps) {
	return (
		<span
			data-slot="badge"
			data-variant={variant}
			data-size={size}
			{...props}
			className={cn(
				"inline-flex shrink-0 items-center justify-center gap-1 rounded-sm border border-transparent font-medium whitespace-nowrap [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-3",
				sizeClasses[size],
				variantClasses[variant],
				className,
			)}
		/>
	);
}
