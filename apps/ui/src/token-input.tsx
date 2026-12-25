import {
	createTokenInputController,
	defaultCodec,
	fromText,
	TokenInput as SdkTokenInput,
	TokenInputEditor as SdkTokenInputEditor,
	TokenInputToken as SdkTokenInputToken,
	TokenInputTokenRemove as SdkTokenInputTokenRemove,
	toLabel,
	toText,
	type Token,
	type TokenCodec,
	type TokenInputController,
	type TokenInputEditorProps,
	type TokenInputProps,
	type TokenInputSubmitDetails,
	type TokenInputValue,
	type TokenInputValueChangeDetails,
	type TokenInsert,
} from "@ui-sdk/react/token-input";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export {
	createTokenInputController,
	defaultCodec,
	fromText,
	SdkTokenInput as TokenInput,
	toLabel,
	toText,
	type Token,
	type TokenCodec,
	type TokenInputController,
	type TokenInputEditorProps,
	type TokenInputProps,
	type TokenInputSubmitDetails,
	type TokenInputValue,
	type TokenInputValueChangeDetails,
	type TokenInsert,
};

export function TokenInputEditor({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTokenInputEditor>, "className"> & { readonly className?: string }) {
	return (
		<SdkTokenInputEditor
			{...props}
			className={cn(
				"relative block w-full rounded-none border-0 bg-transparent p-0 text-sm text-foreground outline-none whitespace-pre-wrap wrap-break-word pointer-coarse:text-base data-empty:before:pointer-events-none data-empty:before:inset-x-0 data-empty:before:overflow-hidden data-empty:before:text-ellipsis data-empty:before:whitespace-nowrap data-empty:before:text-muted-foreground/72 data-empty:before:content-[attr(aria-placeholder)]",
				className,
			)}
		/>
	);
}

export function TokenInputToken({
	variant = "pill",
	className,
	...props
}: Omit<ComponentProps<typeof SdkTokenInputToken>, "className"> & {
	readonly variant?: "pill" | "inline";
	readonly className?: string;
}) {
	return (
		<SdkTokenInputToken
			{...props}
			className={cn(
				variant === "inline"
					? "inline-flex h-auto max-w-full items-center gap-[0.2em] rounded-sm border-0 bg-transparent p-0 text-inherit font-medium leading-[normal] align-baseline shadow-none select-none data-selected:bg-accent/60 data-selected:ring-2 data-selected:ring-ring/30"
					: "mx-0.5 inline-flex h-5.5 max-w-[260px] items-center gap-1 rounded-md border border-border bg-background px-1.5 text-xs leading-none font-medium whitespace-nowrap text-foreground align-middle shadow-2xs select-none not-dark:bg-clip-padding data-selected:border-foreground/60 data-selected:ring-2 data-selected:ring-ring/30 dark:bg-input/80",
				className,
			)}
		/>
	);
}

export function TokenInputTokenRemove({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTokenInputTokenRemove>, "className"> & { readonly className?: string }) {
	return (
		<SdkTokenInputTokenRemove
			{...props}
			className={cn(
				"relative -mr-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-foreground transition-colors duration-150 before:absolute before:-inset-1.5 hover:bg-accent hover:text-foreground pointer-coarse:before:-inset-3.5",
				className,
			)}
		/>
	);
}
