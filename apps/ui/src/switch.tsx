import { createSwitchController, Switch as SdkSwitch, SwitchThumb as SdkSwitchThumb } from "@ui-sdk/react/switch";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createSwitchController };

export type SwitchProps = Omit<ComponentProps<typeof SdkSwitch>, "className"> & {
	readonly className?: string;
};

export function Switch({ className, ...props }: SwitchProps) {
	return (
		<SdkSwitch
			{...props}
			className={cn(
				"relative inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 cursor-pointer items-center rounded-full border-0 p-px outline-none transition-[background-color,box-shadow] duration-200 [--thumb-size:--spacing(4)] pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background focus-visible:outline-none data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-64 data-unchecked:bg-black/14 dark:data-unchecked:bg-white/20 [-webkit-app-region:no-drag]",
				className,
			)}
		>
			{/* Cancel @ui-sdk's `margin-inline-start: auto` on checked so translate drives motion cleanly. */}
			<SdkSwitchThumb className="pointer-events-none block aspect-square h-full w-auto origin-left rounded-full bg-white shadow-sm/5 transition-[translate,transform-origin] duration-150 ease-out data-checked:ms-0 data-checked:translate-x-[calc(var(--thumb-size)-4px)] data-checked:bg-primary-foreground dark:bg-neutral-300" />
		</SdkSwitch>
	);
}
