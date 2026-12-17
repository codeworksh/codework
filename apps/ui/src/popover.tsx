import {
	createPopoverController,
	Popover as SdkPopover,
	PopoverArrow as SdkPopoverArrow,
	PopoverClose as SdkPopoverClose,
	PopoverContent as SdkPopoverContent,
	PopoverDescription as SdkPopoverDescription,
	PopoverTitle as SdkPopoverTitle,
	PopoverTrigger as SdkPopoverTrigger,
} from "@ui-sdk/react/popover";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { resolveAsChild } from "./render.ts";

export {
	createPopoverController,
	SdkPopover as Popover,
	SdkPopoverArrow as PopoverArrow,
	SdkPopoverClose as PopoverClose,
};

export function PopoverTrigger({
	asChild,
	children,
	className,
	...props
}: Omit<ComponentProps<typeof SdkPopoverTrigger>, "className" | "children"> & {
	readonly asChild?: boolean;
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return <SdkPopoverTrigger {...props} {...resolveAsChild(asChild, children)} className={cn(className)} />;
}

export function PopoverContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkPopoverContent>, "className"> & { readonly className?: string }) {
	return (
		<SdkPopoverContent
			sideOffset={6}
			{...props}
			className={cn(
				"origin-(--transform-origin) rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-(--cw-menu-shadow) outline-none not-dark:bg-clip-padding [-webkit-app-region:no-drag]",
				className,
			)}
		/>
	);
}

export function PopoverTitle({
	className,
	...props
}: Omit<ComponentProps<typeof SdkPopoverTitle>, "className"> & { readonly className?: string }) {
	return (
		<SdkPopoverTitle {...props} className={cn("text-sm leading-none font-semibold text-foreground", className)} />
	);
}

export function PopoverDescription({
	className,
	...props
}: Omit<ComponentProps<typeof SdkPopoverDescription>, "className"> & { readonly className?: string }) {
	return <SdkPopoverDescription {...props} className={cn("text-sm text-muted-foreground", className)} />;
}
