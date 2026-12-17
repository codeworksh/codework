import { createInputController as createTextareaController, Textarea as SdkTextarea } from "@ui-sdk/react/textarea";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createTextareaController };

export type TextareaProps = Omit<ComponentProps<typeof SdkTextarea>, "className"> & {
	readonly className?: string | undefined;
};

export function Textarea({ className, ...props }: TextareaProps) {
	return (
		<SdkTextarea
			{...props}
			className={cn(
				"min-h-18 w-full min-w-0 resize-y rounded-lg border border-input bg-background px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] text-sm text-foreground shadow-xs/5 ring-ring/24 outline-none transition-shadow placeholder:text-muted-foreground/72 not-dark:bg-clip-padding not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-[0_-1px_--theme(--color-black/4%)] focus-visible:border-ring focus-visible:shadow-none focus-visible:ring-[3px] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-64 aria-invalid:border-destructive/36 aria-invalid:shadow-none focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 dark:bg-input/32 dark:not-disabled:not-focus-visible:not-aria-invalid:inset-shadow-[0_1px_--theme(--color-white/6%)] dark:focus-visible:aria-invalid:ring-destructive/24 [-webkit-app-region:no-drag]",
				className,
			)}
		/>
	);
}
