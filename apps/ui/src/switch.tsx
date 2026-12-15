import { createSwitchController, Switch as SdkSwitch, SwitchThumb as SdkSwitchThumb } from "@ui-sdk/react/switch";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createSwitchController };

export type SwitchProps = Omit<ComponentProps<typeof SdkSwitch>, "className"> & {
	readonly className?: string;
};

export function Switch({ className, ...props }: SwitchProps) {
	return (
		<SdkSwitch {...props} className={cn("[-webkit-app-region:no-drag]", className)}>
			<SdkSwitchThumb />
		</SdkSwitch>
	);
}
