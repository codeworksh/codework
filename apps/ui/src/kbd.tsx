import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export function Kbd({ className, ...props }: ComponentProps<"kbd">) {
	return (
		<kbd
			data-slot="kbd"
			{...props}
			className={cn(
				"pointer-events-none inline-flex h-5 min-w-5 items-center justify-center gap-1 rounded-[0.25rem] border border-border bg-muted/72 px-1 font-sans text-2xs leading-none font-medium text-muted-foreground select-none [&_svg:not([class*='size-'])]:size-3",
				className,
			)}
		/>
	);
}

export function KbdGroup({ className, ...props }: ComponentProps<"span">) {
	return <span data-slot="kbd-group" {...props} className={cn("inline-flex items-center gap-1", className)} />;
}
