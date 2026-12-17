import {
	Field as SdkField,
	FieldControl as SdkFieldControl,
	FieldDescription as SdkFieldDescription,
	FieldError as SdkFieldError,
	FieldGroup as SdkFieldGroup,
	FieldLabel as SdkFieldLabel,
	FieldLegend as SdkFieldLegend,
	FieldSet as SdkFieldSet,
	useFieldControl,
} from "@ui-sdk/react/field";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export {
	SdkFieldControl as FieldControl,
	SdkFieldGroup as FieldGroup,
	SdkFieldLegend as FieldLegend,
	SdkFieldSet as FieldSet,
	useFieldControl,
};

export function Field({
	className,
	...props
}: Omit<ComponentProps<typeof SdkField>, "className"> & { readonly className?: string | undefined }) {
	return <SdkField {...props} className={cn("flex flex-col items-start gap-2", className)} />;
}

export function FieldLabel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkFieldLabel>, "className"> & { readonly className?: string | undefined }) {
	return (
		<SdkFieldLabel
			{...props}
			className={cn(
				"inline-flex items-center gap-2 text-sm/4 font-medium text-foreground data-disabled:opacity-64",
				className,
			)}
		/>
	);
}

export function FieldDescription({
	className,
	...props
}: Omit<ComponentProps<typeof SdkFieldDescription>, "className"> & { readonly className?: string | undefined }) {
	return <SdkFieldDescription {...props} className={cn("text-xs text-muted-foreground", className)} />;
}

export function FieldError({
	className,
	...props
}: Omit<ComponentProps<typeof SdkFieldError>, "className"> & { readonly className?: string | undefined }) {
	return <SdkFieldError {...props} className={cn("text-xs text-destructive-foreground", className)} />;
}
