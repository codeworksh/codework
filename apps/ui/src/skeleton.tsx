import type { HTMLAttributes } from "react";
import { cn } from "./cn.ts";

export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return <div data-slot="skeleton" {...props} className={cn("animate-pulse bg-[var(--ui-muted)]", className)} />;
}
