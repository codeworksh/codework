import {
	createInputController,
	Input as SdkInput,
	InputClear as SdkInputClear,
	InputGroup as SdkInputGroup,
} from "@ui-sdk/react/input";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createInputController };

export type InputProps = Omit<ComponentProps<typeof SdkInput>, "className"> & {
	readonly className?: string | undefined;
};

export function Input({ className, ...props }: InputProps) {
	return (
		<SdkInput
			{...props}
			className={cn(
				"h-9 w-full min-w-0 rounded-lg border border-input bg-background px-[calc(--spacing(3)-1px)] text-base text-foreground shadow-xs/5 outline-none transition-[border-color,box-shadow] duration-150 ease-out placeholder:text-muted-foreground/72 not-dark:bg-clip-padding not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-[0_-1px_--theme(--color-black/4%)] autofill:[-webkit-text-fill-color:var(--ui-foreground)] focus-visible:border-foreground/30 focus-visible:shadow-none focus-visible:ring-2 focus-visible:ring-foreground/10 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-64 aria-invalid:border-destructive/36 aria-invalid:shadow-none focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 sm:h-8 sm:text-sm dark:bg-input/32 dark:not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-[0_1px_--theme(--color-white/6%)] dark:focus-visible:aria-invalid:ring-destructive/24 [-webkit-app-region:no-drag]",
				props.type === "search" &&
					"[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none [&::-webkit-search-results-button]:appearance-none [&::-webkit-search-results-decoration]:appearance-none",
				className,
			)}
		/>
	);
}

export type InputGroupProps = Omit<ComponentProps<typeof SdkInputGroup>, "className"> & {
	readonly className?: string;
};

export function InputGroup({ className, ...props }: InputGroupProps) {
	return (
		<SdkInputGroup
			{...props}
			className={cn(
				"relative inline-flex w-full items-center rounded-lg border border-input bg-background shadow-xs/5 transition-[border-color,box-shadow] duration-150 ease-out not-dark:bg-clip-padding has-focus-visible:border-foreground/30 has-focus-visible:shadow-none has-focus-visible:ring-2 has-focus-visible:ring-foreground/10 dark:bg-input/32 [-webkit-app-region:no-drag]",
				className,
			)}
		/>
	);
}

export type InputClearProps = Omit<ComponentProps<typeof SdkInputClear>, "className"> & {
	readonly className?: string;
};

export function InputClear({ className, ...props }: InputClearProps) {
	return (
		<SdkInputClear
			{...props}
			className={cn(
				"rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
				className,
			)}
		/>
	);
}
