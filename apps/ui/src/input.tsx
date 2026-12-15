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
	return <SdkInput {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
}

export type InputGroupProps = Omit<ComponentProps<typeof SdkInputGroup>, "className"> & {
	readonly className?: string;
};

export function InputGroup({ className, ...props }: InputGroupProps) {
	return <SdkInputGroup {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
}

export type InputClearProps = Omit<ComponentProps<typeof SdkInputClear>, "className"> & {
	readonly className?: string;
};

export function InputClear({ className, ...props }: InputClearProps) {
	return <SdkInputClear {...props} className={cn(className)} />;
}
