import {
	createTabsController,
	Tabs as SdkTabs,
	TabsIndicator as SdkTabsIndicator,
	TabsList as SdkTabsList,
	TabsPanel as SdkTabsPanel,
	TabsTab as SdkTabsTab,
	TabsTabIcon as SdkTabsTabIcon,
} from "@ui-sdk/react/tabs";
import { type ComponentProps, createContext, useContext } from "react";
import { cn } from "./cn.ts";

export { createTabsController, SdkTabs as Tabs, SdkTabsIndicator as TabsIndicator, SdkTabsTabIcon as TabsTabIcon };

export type TabsVariant = "default" | "underline";

const TabsVariantContext = createContext<TabsVariant>("default");

export function TabsList({
	variant = "default",
	className,
	...props
}: Omit<ComponentProps<typeof SdkTabsList>, "className"> & {
	readonly variant?: TabsVariant;
	readonly className?: string;
}) {
	return (
		<TabsVariantContext.Provider value={variant}>
			<SdkTabsList
				{...props}
				data-variant={variant}
				className={cn(
					"relative z-0 flex w-fit items-center justify-center gap-0.5 text-muted-foreground data-[orientation=vertical]:flex-col [-webkit-app-region:no-drag]",
					variant === "default"
						? "rounded-lg border-0 bg-muted p-0.5 text-muted-foreground/72"
						: "border-b border-border py-1 data-[orientation=vertical]:border-e data-[orientation=vertical]:border-b-0 data-[orientation=vertical]:px-1",
					className,
				)}
			/>
		</TabsVariantContext.Provider>
	);
}

export function TabsTab({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTabsTab>, "className"> & { readonly className?: string }) {
	const variant = useContext(TabsVariantContext);
	return (
		<SdkTabsTab
			{...props}
			className={cn(
				"relative mb-0 inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent px-2.5 text-sm font-medium whitespace-nowrap outline-none transition-[color,background-color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-selected:text-foreground",
				variant === "default"
					? "text-muted-foreground/72 hover:text-muted-foreground data-selected:border-transparent data-selected:bg-background data-selected:shadow-sm/5 dark:data-selected:bg-input"
					: "text-muted-foreground hover:bg-accent hover:text-foreground data-selected:border-transparent data-selected:bg-accent",
				className,
			)}
		/>
	);
}

export function TabsPanel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTabsPanel>, "className"> & { readonly className?: string }) {
	return <SdkTabsPanel {...props} className={cn("min-h-0 flex-1 outline-none", className)} />;
}
