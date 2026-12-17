import { Button as SdkButton, type ButtonProps as SdkButtonProps } from "@ui-sdk/react/button";
import type { ReactNode } from "react";
import { cn } from "./cn.ts";
import { resolveAsChild } from "./render.ts";

export type ButtonVariant =
	| "default"
	| "primary"
	| "outline"
	| "secondary"
	| "ghost"
	| "destructive"
	| "destructive-outline"
	| "link";
export type ButtonSize = "xs" | "sm" | "default" | "lg" | "icon" | "icon-xs" | "icon-sm";

const sizeClasses: Record<ButtonSize, string> = {
	xs: "h-7 gap-1 rounded-md px-[calc(--spacing(2)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] sm:h-6 [&_svg:not([class*='size-'])]:size-3.5",
	sm: "h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] text-xs sm:h-7 [&_svg:not([class*='size-'])]:size-3.5",
	default: "h-9 px-[calc(--spacing(3)-1px)] sm:h-8",
	lg: "h-10 px-[calc(--spacing(3.5)-1px)] sm:h-9",
	icon: "size-9 p-0 sm:size-8",
	"icon-xs":
		"size-7 rounded-md p-0 before:rounded-[calc(var(--radius-md)-1px)] sm:size-6 [&_svg:not([class*='size-'])]:size-3.5",
	"icon-sm": "size-8 p-0 sm:size-7 [&_svg:not([class*='size-'])]:size-3.5",
};

const outlineClass =
	"border-input bg-popover not-dark:bg-clip-padding text-foreground shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] hover:bg-accent/50 data-pressed:bg-accent/50 dark:bg-input/32 dark:hover:bg-input/64 dark:data-pressed:bg-input/64 dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none";

const variantClasses: Record<ButtonVariant, string> = {
	default: outlineClass,
	outline: outlineClass,
	primary:
		"border-primary bg-primary text-primary-foreground shadow-xs shadow-primary/24 not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] hover:bg-primary/90 data-pressed:bg-primary/90 [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none",
	secondary:
		"border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/90 data-pressed:bg-secondary/90 [:active,[data-pressed]]:bg-secondary/80",
	ghost: "border-transparent bg-transparent text-foreground hover:bg-accent data-pressed:bg-accent",
	destructive:
		"border-destructive bg-destructive text-[var(--cw-danger-ink)] shadow-xs shadow-destructive/24 not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] hover:bg-destructive/90 data-pressed:bg-destructive/90 [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none",
	"destructive-outline":
		"border-input bg-popover not-dark:bg-clip-padding text-destructive-foreground shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] hover:border-destructive/32 hover:bg-destructive/4 data-pressed:border-destructive/32 data-pressed:bg-destructive/4 dark:bg-input/32 dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none",
	link: "h-auto border-transparent bg-transparent p-0 text-foreground underline-offset-4 hover:bg-transparent hover:underline data-pressed:underline",
};

function sdkVariantOf(variant: ButtonVariant): string | undefined {
	if (variant === "primary") return "solid";
	if (variant === "destructive") return "destructive";
	return undefined;
}

export interface ButtonProps extends Omit<SdkButtonProps, "className" | "children"> {
	readonly variant?: ButtonVariant | undefined;
	readonly size?: ButtonSize | undefined;
	readonly asChild?: boolean | undefined;
	readonly className?: string | undefined;
	readonly children?: ReactNode;
}

export function Button({ variant = "default", size = "default", asChild, className, children, ...props }: ButtonProps) {
	const slotted = resolveAsChild(asChild, children);
	return (
		<SdkButton
			{...props}
			{...slotted}
			data-ui-button=""
			data-variant={sdkVariantOf(variant)}
			data-size={size}
			className={cn(
				"relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg border text-sm font-medium whitespace-nowrap outline-none transition-[box-shadow,background-color,border-color,color,scale] duration-100 ease-out before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background focus-visible:outline-none disabled:pointer-events-none disabled:opacity-64 aria-disabled:cursor-not-allowed aria-disabled:opacity-64 motion-safe:[&:active:not([aria-haspopup])]:scale-[0.98] [-webkit-app-region:no-drag] [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4",
				sizeClasses[size],
				variantClasses[variant],
				className,
			)}
		/>
	);
}
