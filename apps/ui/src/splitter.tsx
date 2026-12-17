import {
	createResizableController,
	Resizable as SdkResizable,
	ResizableHandle as SdkResizableHandle,
	ResizablePanel as SdkResizablePanel,
} from "@ui-sdk/react/resizable";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createResizableController as createSplitterController };

export type SplitterProps = Omit<ComponentProps<typeof SdkResizable>, "className"> & {
	readonly className?: string;
};

export function Splitter({ className, orientation = "horizontal", ...props }: SplitterProps) {
	return (
		<SdkResizable
			orientation={orientation}
			{...props}
			className={cn(
				"flex min-h-0 min-w-0 flex-1 overflow-hidden border-0",
				orientation === "vertical" ? "flex-col" : "flex-row",
				className,
			)}
		/>
	);
}

export type SplitterPanelProps = Omit<ComponentProps<typeof SdkResizablePanel>, "className"> & {
	readonly className?: string;
};

export function SplitterPanel({ className, ...props }: SplitterPanelProps) {
	return (
		<SdkResizablePanel {...props} className={cn("flex min-h-0 min-w-0 flex-col overflow-hidden p-0", className)} />
	);
}

export type SplitterHandleProps = Omit<ComponentProps<typeof SdkResizableHandle>, "className"> & {
	readonly className?: string;
};

export function SplitterHandle({ className, ...props }: SplitterHandleProps) {
	return (
		<SdkResizableHandle
			{...props}
			className={cn(
				"bg-border transition-colors hover:bg-ring/50 data-dragging:bg-ring [-webkit-app-region:no-drag]",
				className,
			)}
		/>
	);
}
