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
import { menuSurfaceClass } from "./menu.tsx";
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
			sideOffset={4}
			{...props}
			className={cn(
				menuSurfaceClass,
				"p-4 will-change-[scale] transition-[opacity,scale] duration-150 ease-out data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:duration-100 data-[modality=keyboard]:transition-none data-instant:transition-none motion-reduce:transition-none",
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
