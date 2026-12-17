import {
	Checkbox as SdkCheckbox,
	CheckboxGroup as SdkCheckboxGroup,
	CheckboxIndicator as SdkCheckboxIndicator,
	createCheckboxController,
	createCheckboxGroupController,
} from "@ui-sdk/react/checkbox";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createCheckboxController, createCheckboxGroupController, SdkCheckboxGroup as CheckboxGroup };

export type CheckboxProps = Omit<ComponentProps<typeof SdkCheckbox>, "className" | "children"> & {
	readonly className?: string | undefined;
};

export function Checkbox({ className, ...props }: CheckboxProps) {
	return (
		<SdkCheckbox
			{...props}
			className={cn(
				"relative inline-flex size-4.5 shrink-0 cursor-pointer items-center justify-center rounded-[0.25rem] border border-input bg-background shadow-xs/5 ring-ring outline-none transition-shadow not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[3px] pointer-coarse:after:absolute pointer-coarse:after:-inset-3 not-data-checked:not-data-disabled:not-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-background focus-visible:outline-none aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/48 data-checked:border-primary data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-64 data-indeterminate:border-primary data-indeterminate:bg-primary sm:size-4 not-data-checked:dark:bg-input/32 dark:not-data-checked:not-data-disabled:not-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)] dark:aria-invalid:ring-destructive/24 [-webkit-app-region:no-drag] [[data-disabled],[data-checked],[data-indeterminate],[aria-invalid]]:shadow-none",
				className,
			)}
		>
			<SdkCheckboxIndicator className="flex items-center justify-center text-primary-foreground">
				<svg
					aria-hidden="true"
					className="size-3 in-[[data-indeterminate]]:hidden"
					fill="none"
					stroke="currentColor"
					strokeLinecap="round"
					strokeLinejoin="round"
					strokeWidth="3"
					viewBox="0 0 24 24"
				>
					<path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
				</svg>
				<svg
					aria-hidden="true"
					className="hidden size-3 in-[[data-indeterminate]]:block"
					fill="none"
					stroke="currentColor"
					strokeLinecap="round"
					strokeLinejoin="round"
					strokeWidth="3"
					viewBox="0 0 24 24"
				>
					<path d="M5.252 12h13.496" />
				</svg>
			</SdkCheckboxIndicator>
		</SdkCheckbox>
	);
}
