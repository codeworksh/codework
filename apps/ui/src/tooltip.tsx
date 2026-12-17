import {
	createTooltipController,
	Tooltip as SdkTooltip,
	TooltipArrow as SdkTooltipArrow,
	TooltipContent as SdkTooltipContent,
	TooltipShortcut as SdkTooltipShortcut,
	TooltipTrigger as SdkTooltipTrigger,
} from "@ui-sdk/react/tooltip";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { resolveAsChild } from "./render.ts";

export { createTooltipController, SdkTooltip as Tooltip, SdkTooltipArrow as TooltipArrow };

export function TooltipTrigger({
	asChild,
	children,
	className,
	...props
}: Omit<ComponentProps<typeof SdkTooltipTrigger>, "className" | "children"> & {
	readonly asChild?: boolean;
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return <SdkTooltipTrigger {...props} {...resolveAsChild(asChild, children)} className={cn(className)} />;
}

export function TooltipContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTooltipContent>, "className"> & { readonly className?: string }) {
	return (
		<SdkTooltipContent
			sideOffset={6}
			{...props}
			className={cn(
				"w-fit origin-(--transform-origin) rounded-md border border-border bg-popover px-2 py-1 text-xs text-balance text-popover-foreground shadow-(--cw-tooltip-shadow) outline-none not-dark:bg-clip-padding",
				className,
			)}
		/>
	);
}

export function TooltipShortcut({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTooltipShortcut>, "className"> & { readonly className?: string }) {
	return (
		<SdkTooltipShortcut
			{...props}
			className={cn("ms-1.5 font-sans text-2xs font-medium text-muted-foreground/72", className)}
		/>
	);
}
