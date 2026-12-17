import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export interface SpinnerProps extends ComponentProps<"svg"> {
	readonly size?: number | undefined;
}

export function Spinner({ size, className, width, height, ...props }: SpinnerProps) {
	const resolved = size ?? undefined;
	return (
		<svg
			data-slot="spinner"
			role="status"
			aria-label="Loading"
			viewBox="0 0 24 24"
			width={width ?? resolved ?? 16}
			height={height ?? resolved ?? 16}
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			{...props}
			className={cn("animate-spin motion-reduce:animate-none", className)}
		>
			<path d="M21 12a9 9 0 1 1-6.219-8.56" />
		</svg>
	);
}
