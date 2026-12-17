import {
	createTriggerMenuController,
	TriggerMenu as SdkTriggerMenu,
	TriggerMenuContent as SdkTriggerMenuContent,
	TriggerMenuEmpty as SdkTriggerMenuEmpty,
	TriggerMenuGroup as SdkTriggerMenuGroup,
	TriggerMenuGroupLabel as SdkTriggerMenuGroupLabel,
	TriggerMenuHint as SdkTriggerMenuHint,
	TriggerMenuInput as SdkTriggerMenuInput,
	TriggerMenuItem as SdkTriggerMenuItem,
	TriggerMenuItemIcon as SdkTriggerMenuItemIcon,
	TriggerMenuItems as SdkTriggerMenuItems,
	TriggerMenuList as SdkTriggerMenuList,
	TriggerMenuSeparator as SdkTriggerMenuSeparator,
	TriggerMenuStatus as SdkTriggerMenuStatus,
	type TriggerDefinition,
	type TriggerMatch,
	type TriggerMenuContentProps,
	type TriggerMenuController,
	type TriggerMenuData,
	type TriggerMenuItemProps,
	type TriggerMenuProps,
	type TriggerMenuSelectDetails,
} from "@ui-sdk/react/trigger-menu";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export {
	createTriggerMenuController,
	SdkTriggerMenu as TriggerMenu,
	SdkTriggerMenuHint as TriggerMenuHint,
	SdkTriggerMenuInput as TriggerMenuInput,
	SdkTriggerMenuItemIcon as TriggerMenuItemIcon,
	SdkTriggerMenuItems as TriggerMenuItems,
	SdkTriggerMenuStatus as TriggerMenuStatus,
	type TriggerDefinition,
	type TriggerMatch,
	type TriggerMenuContentProps,
	type TriggerMenuController,
	type TriggerMenuData,
	type TriggerMenuItemProps,
	type TriggerMenuProps,
	type TriggerMenuSelectDetails,
};

export function TriggerMenuContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuContent>, "className"> & { readonly className?: string }) {
	return (
		<SdkTriggerMenuContent
			side="top"
			align="start"
			sideOffset={6}
			{...props}
			className={cn(
				"z-50 overflow-hidden rounded-xl border border-border bg-popover p-0 text-popover-foreground shadow-(--cw-menu-shadow) outline-none not-dark:bg-clip-padding [-webkit-app-region:no-drag]",
				className,
			)}
		/>
	);
}

export function TriggerMenuList({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuList>, "className"> & { readonly className?: string }) {
	return (
		<SdkTriggerMenuList
			{...props}
			className={cn("max-h-72 overflow-y-auto overscroll-contain p-1 outline-none", className)}
		/>
	);
}

export function TriggerMenuGroup({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuGroup>, "className"> & { readonly className?: string }) {
	return <SdkTriggerMenuGroup {...props} className={cn("py-0.5", className)} />;
}

export function TriggerMenuGroupLabel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuGroupLabel>, "className"> & { readonly className?: string }) {
	return (
		<SdkTriggerMenuGroupLabel
			{...props}
			className={cn(
				"px-2 pt-1.5 pb-1 text-3xs font-medium tracking-wider text-muted-foreground uppercase select-none",
				className,
			)}
		/>
	);
}

export function TriggerMenuItem({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuItem>, "className"> & { readonly className?: string }) {
	return (
		<SdkTriggerMenuItem
			{...props}
			className={cn(
				"flex min-h-8 cursor-default items-center gap-2 rounded-md px-2 py-1 text-sm text-foreground outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground sm:min-h-7",
				className,
			)}
		/>
	);
}

export function TriggerMenuSeparator({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuSeparator>, "className"> & { readonly className?: string }) {
	return <SdkTriggerMenuSeparator {...props} className={cn("mx-1 my-1 h-px bg-border", className)} />;
}

export function TriggerMenuEmpty({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTriggerMenuEmpty>, "className"> & { readonly className?: string }) {
	return (
		<SdkTriggerMenuEmpty
			{...props}
			className={cn("px-3 py-6 text-center text-xs text-muted-foreground", className)}
		/>
	);
}
