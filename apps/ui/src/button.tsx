import { Button as SdkButton, type ButtonProps as SdkButtonProps } from "@ui-sdk/react/button";
import type { ReactNode } from "react";
import { cn } from "./cn.ts";
import { resolveAsChild } from "./render.ts";

export type ButtonVariant = "default" | "primary" | "outline" | "secondary" | "ghost" | "destructive" | "link";
export type ButtonSize = "xs" | "sm" | "default" | "lg" | "icon" | "icon-xs" | "icon-sm";

const sizeClasses: Record<ButtonSize, string> = {
	xs: "h-6 px-2 text-xs gap-1",
	sm: "h-7 px-2.5 text-xs gap-1.5",
	default: "",
	lg: "h-9 px-4 gap-2",
	icon: "size-7 p-0",
	"icon-xs": "size-5 p-0",
	"icon-sm": "size-6 p-0",
};

const variantClasses: Record<ButtonVariant, string> = {
	default: "",
	primary: "",
	outline: "",
	secondary: "border-transparent bg-[var(--ui-muted)] text-[var(--ui-foreground)]",
	ghost: "border-transparent bg-transparent text-[var(--ui-muted-foreground)] hover:bg-[var(--ui-muted)] hover:text-[var(--ui-foreground)]",
	destructive: "",
	link: "h-auto border-transparent bg-transparent p-0 underline-offset-4 hover:bg-transparent hover:underline",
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
				"shrink-0 transition-[background-color,border-color,color,transform] duration-100 delay-0 ease-out motion-safe:active:scale-[0.97] [-webkit-app-region:no-drag]",
				sizeClasses[size],
				variantClasses[variant],
				className,
			)}
		/>
	);
}
