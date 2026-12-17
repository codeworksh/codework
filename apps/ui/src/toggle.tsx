import {
	createToggleController,
	createToggleGroupController,
	Toggle as SdkToggle,
	ToggleGroup as SdkToggleGroup,
	ToggleIcon as SdkToggleIcon,
} from "@ui-sdk/react/toggle";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createToggleController, createToggleGroupController, SdkToggleIcon as ToggleIcon };

export type ToggleVariant = "default" | "outline";
export type ToggleSize = "sm" | "default" | "lg";

const variantClasses: Record<ToggleVariant, string> = {
	default: "border-transparent bg-transparent",
	outline:
		"border-input bg-background not-dark:bg-clip-padding shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:bg-input/32 dark:hover:bg-input/64 dark:data-pressed:bg-input dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none",
};

const sizeClasses: Record<ToggleSize, string> = {
	sm: "h-8 min-w-8 px-[calc(--spacing(1.5)-1px)] sm:h-7 sm:min-w-7",
	default: "h-9 min-w-9 px-[calc(--spacing(2)-1px)] sm:h-8 sm:min-w-8",
	lg: "h-10 min-w-10 px-[calc(--spacing(2.5)-1px)] sm:h-9 sm:min-w-9",
};

export interface ToggleProps extends Omit<ComponentProps<typeof SdkToggle>, "className"> {
	readonly variant?: ToggleVariant | undefined;
	readonly size?: ToggleSize | undefined;
	readonly className?: string | undefined;
}

export function Toggle({ variant = "default", size = "default", className, ...props }: ToggleProps) {
	return (
		<SdkToggle
			{...props}
			data-variant={variant}
			data-size={size}
			className={cn(
				"relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg border text-sm font-medium whitespace-nowrap text-foreground outline-none transition-shadow select-none before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background focus-visible:outline-none disabled:pointer-events-none disabled:opacity-64 data-pressed:bg-input/64 data-pressed:text-accent-foreground [-webkit-app-region:no-drag] [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4",
				sizeClasses[size],
				variantClasses[variant],
				className,
			)}
		/>
	);
}

export type ToggleGroupProps = Omit<ComponentProps<typeof SdkToggleGroup>, "className"> & {
	readonly className?: string | undefined;
};

export function ToggleGroup({ className, ...props }: ToggleGroupProps) {
	return (
		<SdkToggleGroup
			{...props}
			className={cn("inline-flex items-center gap-1 [-webkit-app-region:no-drag]", className)}
		/>
	);
}
