import {
	AlertDialog as SdkAlertDialog,
	AlertDialogBackdrop as SdkAlertDialogBackdrop,
	AlertDialogClose as SdkAlertDialogClose,
	AlertDialogContent as SdkAlertDialogContent,
	AlertDialogDescription as SdkAlertDialogDescription,
	AlertDialogTitle as SdkAlertDialogTitle,
	AlertDialogTrigger as SdkAlertDialogTrigger,
	confirm,
	createAlertDialogController,
} from "@ui-sdk/react/alert-dialog";
import {
	createDialogController,
	Dialog as SdkDialog,
	DialogBackdrop as SdkDialogBackdrop,
	DialogClose as SdkDialogClose,
	DialogContent as SdkDialogContent,
	DialogDescription as SdkDialogDescription,
	DialogTitle as SdkDialogTitle,
	DialogTrigger as SdkDialogTrigger,
	DialogViewport as SdkDialogViewport,
} from "@ui-sdk/react/dialog";
import type { ComponentProps, HTMLAttributes, ReactNode } from "react";
import { Button, type ButtonProps } from "./button.tsx";
import { cn } from "./cn.ts";
import { resolveAsChild } from "./render.ts";

export {
	confirm,
	createAlertDialogController,
	createDialogController,
	SdkAlertDialog as AlertDialog,
	SdkAlertDialogClose as AlertDialogClose,
	SdkDialog as Dialog,
	SdkDialogClose as DialogClose,
};

const backdropClass = "bg-black/32 backdrop-blur-sm [-webkit-app-region:no-drag]";
const surfaceClass =
	"m-auto max-w-[calc(100vw-2rem)] rounded-2xl border border-border bg-popover text-popover-foreground shadow-(--cw-dialog-shadow) outline-none not-dark:bg-clip-padding [-webkit-app-region:no-drag]";

export function DialogTrigger({
	asChild,
	children,
	...props
}: Omit<ComponentProps<typeof SdkDialogTrigger>, "children"> & {
	readonly asChild?: boolean;
	readonly children?: ReactNode;
}) {
	return <SdkDialogTrigger {...props} {...resolveAsChild(asChild, children)} />;
}

export function AlertDialogTrigger({
	asChild,
	children,
	...props
}: Omit<ComponentProps<typeof SdkAlertDialogTrigger>, "children"> & {
	readonly asChild?: boolean;
	readonly children?: ReactNode;
}) {
	return <SdkAlertDialogTrigger {...props} {...resolveAsChild(asChild, children)} />;
}

export function DialogBackdrop({
	className,
	...props
}: Omit<ComponentProps<typeof SdkDialogBackdrop>, "className"> & { readonly className?: string }) {
	return <SdkDialogBackdrop {...props} className={cn(backdropClass, className)} />;
}

export function DialogViewport({
	className,
	...props
}: Omit<ComponentProps<typeof SdkDialogViewport>, "className"> & { readonly className?: string }) {
	return <SdkDialogViewport {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
}

export function DialogContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkDialogContent>, "className"> & { readonly className?: string }) {
	return <SdkDialogContent {...props} className={cn(surfaceClass, className)} />;
}

export function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return <div {...props} className={cn("flex min-w-0 flex-col gap-2", className)} />;
}

export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return <div {...props} className={cn("flex flex-wrap items-center justify-end gap-2", className)} />;
}

export function DialogTitle({
	className,
	...props
}: Omit<ComponentProps<typeof SdkDialogTitle>, "className"> & { readonly className?: string }) {
	return (
		<SdkDialogTitle
			{...props}
			className={cn("text-base leading-snug font-semibold tracking-tight text-balance wrap-anywhere", className)}
		/>
	);
}

export function DialogDescription({
	className,
	...props
}: Omit<ComponentProps<typeof SdkDialogDescription>, "className"> & { readonly className?: string }) {
	return (
		<SdkDialogDescription
			{...props}
			className={cn("m-0 text-sm leading-relaxed text-pretty wrap-anywhere text-muted-foreground", className)}
		/>
	);
}

export function AlertDialogBackdrop({
	className,
	...props
}: Omit<ComponentProps<typeof SdkAlertDialogBackdrop>, "className"> & { readonly className?: string }) {
	return <SdkAlertDialogBackdrop {...props} className={cn(backdropClass, className)} />;
}

export function AlertDialogContent({
	className,
	...props
}: Omit<ComponentProps<typeof SdkAlertDialogContent>, "className"> & { readonly className?: string }) {
	return (
		<>
			<AlertDialogBackdrop />
			<SdkAlertDialogContent
				{...props}
				className={cn(
					surfaceClass,
					"w-[min(28rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0 tabular-nums",
					className,
				)}
			/>
		</>
	);
}

export function AlertDialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return <div {...props} className={cn("flex min-w-0 flex-col gap-1.5 px-6 pt-6 pb-4", className)} />;
}

export function AlertDialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return (
		<div
			{...props}
			className={cn(
				"flex flex-wrap items-center justify-end gap-2 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-border bg-muted/72 px-6 py-4",
				className,
			)}
		/>
	);
}

export function AlertDialogTitle({
	className,
	...props
}: Omit<ComponentProps<typeof SdkAlertDialogTitle>, "className"> & { readonly className?: string }) {
	return (
		<SdkAlertDialogTitle
			{...props}
			className={cn("text-base leading-snug font-semibold tracking-tight text-balance wrap-anywhere", className)}
		/>
	);
}

export function AlertDialogDescription({
	className,
	...props
}: Omit<ComponentProps<typeof SdkAlertDialogDescription>, "className"> & { readonly className?: string }) {
	return (
		<SdkAlertDialogDescription
			{...props}
			className={cn("m-0 text-sm leading-relaxed text-pretty wrap-anywhere text-muted-foreground", className)}
		/>
	);
}

export function AlertDialogAction({ variant = "primary", size = "sm", ...props }: ButtonProps) {
	return <SdkAlertDialogClose render={<Button variant={variant} size={size} {...props} />} />;
}

export function AlertDialogCancel({ variant = "outline", size = "sm", ...props }: ButtonProps) {
	return <SdkAlertDialogClose render={<Button variant={variant} size={size} {...props} />} />;
}
