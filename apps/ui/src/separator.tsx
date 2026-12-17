import { Separator as SdkSeparator } from "@ui-sdk/react/separator";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export type SeparatorProps = Omit<ComponentProps<typeof SdkSeparator>, "className"> & {
	readonly className?: string | undefined;
};

export function Separator({ orientation = "horizontal", className, ...props }: SeparatorProps) {
	return (
		<SdkSeparator
			orientation={orientation}
			{...props}
			className={cn(
				"shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-px data-[orientation=vertical]:self-stretch",
				className,
			)}
		/>
	);
}
