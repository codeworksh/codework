import {
	Command as SdkCommand,
	CommandEmpty as SdkCommandEmpty,
	CommandGroup as SdkCommandGroup,
	CommandGroupLabel as SdkCommandGroupLabel,
	CommandInput as SdkCommandInput,
	CommandItem as SdkCommandItem,
	CommandItemIcon as SdkCommandItemIcon,
	CommandItemText as SdkCommandItemText,
	CommandList as SdkCommandList,
	CommandPage as SdkCommandPage,
	CommandSeparator as SdkCommandSeparator,
	CommandShortcut as SdkCommandShortcut,
	CommandStatus as SdkCommandStatus,
	createCommandController,
} from "@ui-sdk/react/command";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "./dialog.tsx";

export {
	createCommandController,
	SdkCommandItemIcon as CommandItemIcon,
	SdkCommandItemText as CommandItemText,
	SdkCommandPage as CommandPage,
	SdkCommandStatus as CommandStatus,
};

export function Command({
	className,
	...props
}: Omit<ComponentProps<typeof SdkCommand>, "className"> & { readonly className?: string }) {
	return <SdkCommand {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
}

export function CommandDialog({
	title = "Command Palette",
	description = "Search for a command to run…",
	children,
	className,
	command,
	...props
}: ComponentProps<typeof Dialog> & {
	readonly command?: Omit<ComponentProps<typeof SdkCommand>, "className"> & { readonly className?: string };
	readonly title?: string;
	readonly description?: string;
	readonly className?: string;
	readonly children?: ReactNode;
}) {
	return (
		<Dialog {...props}>
			<DialogBackdrop data-instant="" />
			<DialogContent
				data-instant=""
				className={cn(
					"mt-[max(min(25dvh,calc(90dvh-26.25rem)),10dvh,calc(var(--cw-titlebar-height)+0.5rem))] mb-auto w-full max-w-xl overflow-hidden p-0",
					className,
				)}
			>
				<DialogTitle className="sr-only">{title}</DialogTitle>
				<DialogDescription className="sr-only">{description}</DialogDescription>
				<Command {...command} className={cn("h-full w-full", command?.className)}>
					{children}
				</Command>
			</DialogContent>
		</Dialog>
	);
}

export function CommandInput({
	className,
	start,
	end,
	...props
}: Omit<ComponentProps<typeof SdkCommandInput>, "className"> & {
	readonly className?: string | undefined;
	readonly start?: ReactNode | undefined;
	readonly end?: ReactNode | undefined;
}) {
	if (start === undefined && end === undefined) {
		return <SdkCommandInput {...props} className={cn(className)} />;
	}
	return (
		<div
			data-slot="command-input-wrap"
			className="flex shrink-0 items-center gap-2.5 border-b border-[var(--ui-border)] px-3.5"
		>
			{start}
			<SdkCommandInput {...props} className={cn("min-w-0 flex-1 border-b-0 px-0", className)} />
			{end}
		</div>
	);
}

export function CommandList({
	className,
	...props
}: Omit<ComponentProps<typeof SdkCommandList>, "className"> & { readonly className?: string }) {
	return <SdkCommandList {...props} className={cn("max-h-[340px] overflow-y-auto", className)} />;
}

export function CommandGroup({
	className,
	heading,
	children,
	...props
}: Omit<ComponentProps<typeof SdkCommandGroup>, "className" | "children"> & {
	readonly className?: string;
	readonly heading?: ReactNode;
	readonly children?: ReactNode;
}) {
	return (
		<SdkCommandGroup {...props} className={cn(className)}>
			{heading !== undefined && <SdkCommandGroupLabel>{heading}</SdkCommandGroupLabel>}
			{children}
		</SdkCommandGroup>
	);
}

export function CommandGroupLabel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkCommandGroupLabel>, "className"> & { readonly className?: string }) {
	return <SdkCommandGroupLabel {...props} className={cn(className)} />;
}

export function CommandItem({
	className,
	onMouseDown,
	...props
}: Omit<ComponentProps<typeof SdkCommandItem>, "className"> & { readonly className?: string }) {
	return (
		<SdkCommandItem
			{...props}
			onMouseDown={(event) => {
				event.preventDefault();
				onMouseDown?.(event);
			}}
			className={cn(className)}
		/>
	);
}

const SHORTCUT_SPLIT = /\+(?!$)|(?<=[⌃⌥⇧⌘])/;

export function CommandShortcut({
	className,
	children,
	...props
}: Omit<ComponentProps<typeof SdkCommandShortcut>, "className"> & { readonly className?: string | undefined }) {
	const keys = typeof children === "string" ? children.split(SHORTCUT_SPLIT).filter(Boolean) : null;
	return (
		<SdkCommandShortcut {...props} className={cn("ml-auto inline-flex shrink-0 items-center gap-1", className)}>
			{keys !== null
				? keys.map((key, index) => (
						<kbd
							key={`${index}:${key}`}
							className="inline-flex min-w-5 items-center justify-center border-edge bg-muted/65 px-1 py-0.5 font-sans text-2xs leading-none text-ink-muted"
						>
							{key}
						</kbd>
					))
				: children}
		</SdkCommandShortcut>
	);
}

export function CommandSeparator({
	className,
	...props
}: Omit<ComponentProps<typeof SdkCommandSeparator>, "className"> & { readonly className?: string }) {
	return <SdkCommandSeparator {...props} className={cn(className)} />;
}

export function CommandEmpty({
	className,
	...props
}: Omit<ComponentProps<typeof SdkCommandEmpty>, "className"> & { readonly className?: string }) {
	return <SdkCommandEmpty {...props} className={cn(className)} />;
}
