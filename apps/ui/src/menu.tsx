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
	return <SdkMenuContent sideOffset={4} {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
}

export function MenuSubContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuSubContent>, "className"> & { readonly className?: string }) {
	return <SdkMenuSubContent sideOffset={4} {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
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
	return <SdkMenuItem {...props} destructive={destructive ?? variant === "destructive"} className={cn(className)} />;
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
		<SdkMenuCheckboxItem {...props} className={cn(className)}>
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
		<SdkMenuRadioItem {...props} className={cn(className)}>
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
		<SdkMenuSubTrigger {...props} className={cn(className)}>
			{children}
		</SdkMenuSubTrigger>
	);
}

export function MenuGroupLabel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuGroupLabel>, "className"> & { readonly className?: string }) {
	return <SdkMenuGroupLabel {...props} className={cn(className)} />;
}

export function MenuSeparator({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuSeparator>, "className"> & { readonly className?: string }) {
	return <SdkMenuSeparator {...props} className={cn(className)} />;
}

export function MenuShortcut({
	className,
	...props
}: Omit<ComponentProps<typeof SdkMenuShortcut>, "className"> & { readonly className?: string }) {
	return <SdkMenuShortcut {...props} className={cn(className)} />;
}
