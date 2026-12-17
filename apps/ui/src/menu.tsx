import {
	createMenuController,
	Menu as SdkMenu,
	MenuCheckboxItem as SdkMenuCheckboxItem,
	MenuContent as SdkMenuContent,
	MenuContextTrigger as SdkMenuContextTrigger,
	MenuGroup as SdkMenuGroup,
	MenuGroupLabel as SdkMenuGroupLabel,
	MenuItem as SdkMenuItem,
	MenuItemIcon as SdkMenuItemIcon,
	MenuItemIndicator as SdkMenuItemIndicator,
	MenuRadioGroup as SdkMenuRadioGroup,
	MenuRadioItem as SdkMenuRadioItem,
	MenuSeparator as SdkMenuSeparator,
	MenuShortcut as SdkMenuShortcut,
	MenuSub as SdkMenuSub,
	MenuSubContent as SdkMenuSubContent,
	MenuSubTrigger as SdkMenuSubTrigger,
	MenuTrigger as SdkMenuTrigger,
	type MenuController,
} from "@ui-sdk/react/menu";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { resolveAsChild } from "./render.ts";

export {
	createMenuController,
	type MenuController,
	SdkMenu as Menu,
	SdkMenuContextTrigger as MenuContextTrigger,
	SdkMenuGroup as MenuGroup,
	SdkMenuItemIcon as MenuItemIcon,
	SdkMenuRadioGroup as MenuRadioGroup,
	SdkMenuSub as MenuSub,
};

export const menuSurfaceClass =
	"origin-(--transform-origin) max-w-[calc(100vw-2rem)] rounded-lg border border-(--cw-menu-border,var(--ui-border)) bg-popover/90 text-popover-foreground shadow-(--cw-menu-shadow) outline-none backdrop-blur-md not-dark:bg-clip-padding [-webkit-app-region:no-drag]";

const contentClass = `${menuSurfaceClass} min-w-36 p-1 will-change-[scale] transition-[opacity,scale] duration-150 ease-out data-starting-style:scale-[0.96] data-starting-style:opacity-0 data-ending-style:scale-[0.96] data-ending-style:opacity-0 data-ending-style:duration-100 data-nested:duration-120 data-nested:data-starting-style:scale-[0.97] data-nested:data-ending-style:scale-[0.97] data-nested:data-ending-style:duration-75 data-[modality=keyboard]:transition-none data-instant:transition-none motion-reduce:transition-none`;

const itemClass =
	"flex min-h-8 cursor-default items-center gap-2 rounded-sm px-2 py-1 text-sm text-foreground outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground sm:min-h-7 [&>svg]:pointer-events-none [&>svg]:-mx-0.5 [&>svg]:shrink-0 [&>svg:not([class*='opacity-'])]:opacity-80 [&>svg:not([class*='size-'])]:size-4";

export function MenuTrigger({
	asChild,
	children,
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuTrigger>, "className" | "children"> & {
	readonly asChild?: boolean;
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return <SdkMenuTrigger {...props} {...resolveAsChild(asChild, children)} className={cn(className)} />;
}

export function MenuContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuContent>, "className"> & { readonly className?: string }) {
	return <SdkMenuContent sideOffset={4} {...props} className={cn(contentClass, className)} />;
}

export function MenuSubContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuSubContent>, "className"> & { readonly className?: string }) {
	// Anchor is the MenuSubTrigger, inset 5px (4px padding + 1px border) inside the parent MenuContent;
	// alignOffset={-5} lines the submenu's first row up with its parent trigger row.
	return <SdkMenuSubContent sideOffset={8} alignOffset={-5} {...props} className={cn(contentClass, className)} />;
}

export function MenuItem({
	className,
	variant,
	destructive,
	...props
}: Omit<ComponentProps<typeof SdkMenuItem>, "className"> & {
	readonly className?: string;
	readonly variant?: "default" | "destructive";
}) {
	return (
		<SdkMenuItem
			{...props}
			destructive={destructive ?? variant === "destructive"}
			className={cn(itemClass, "data-destructive:text-destructive-foreground", className)}
		/>
	);
}

export function MenuCheckboxItem({
	className,
	children,
	...props
}: Omit<ComponentProps<typeof SdkMenuCheckboxItem>, "className" | "children"> & {
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return (
		<SdkMenuCheckboxItem {...props} className={cn(itemClass, "relative ps-8 pe-4", className)}>
			<SdkMenuItemIndicator keepMounted />
			{children}
		</SdkMenuCheckboxItem>
	);
}

export function MenuRadioItem({
	className,
	children,
	...props
}: Omit<ComponentProps<typeof SdkMenuRadioItem>, "className" | "children"> & {
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return (
		<SdkMenuRadioItem {...props} className={cn(itemClass, "relative ps-8 pe-4", className)}>
			<SdkMenuItemIndicator keepMounted />
			{children}
		</SdkMenuRadioItem>
	);
}

export function MenuSubTrigger({
	className,
	children,
	...props
}: Omit<ComponentProps<typeof SdkMenuSubTrigger>, "className" | "children"> & {
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return (
		<SdkMenuSubTrigger
			{...props}
			className={cn(itemClass, "data-open:bg-accent data-open:text-accent-foreground", className)}
		>
			{children}
		</SdkMenuSubTrigger>
	);
}

export function MenuGroupLabel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuGroupLabel>, "className"> & { readonly className?: string }) {
	return (
		<SdkMenuGroupLabel
			{...props}
			className={cn("px-2 py-1.5 text-xs font-medium text-muted-foreground", className)}
		/>
	);
}

export function MenuSeparator({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuSeparator>, "className"> & { readonly className?: string }) {
	return <SdkMenuSeparator {...props} className={cn("mx-2 my-1 h-px bg-border", className)} />;
}

export function MenuShortcut({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuShortcut>, "className"> & { readonly className?: string }) {
	return (
		<SdkMenuShortcut
			{...props}
			className={cn("ms-auto font-sans text-xs font-medium tracking-widest text-muted-foreground/72", className)}
		/>
	);
}
