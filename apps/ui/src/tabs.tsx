import {
	createTabsController,
	Tabs as SdkTabs,
	TabsIndicator as SdkTabsIndicator,
	TabsList as SdkTabsList,
	TabsPanel as SdkTabsPanel,
	TabsTab as SdkTabsTab,
	TabsTabIcon as SdkTabsTabIcon,
} from "@ui-sdk/react/tabs";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export { createTabsController, SdkTabs as Tabs, SdkTabsIndicator as TabsIndicator, SdkTabsTabIcon as TabsTabIcon };

export function TabsList({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTabsList>, "className"> & { readonly className?: string }) {
	return <SdkTabsList {...props} className={cn("[-webkit-app-region:no-drag]", className)} />;
}

export function TabsTab({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTabsTab>, "className"> & { readonly className?: string }) {
	return <SdkTabsTab {...props} className={cn(className)} />;
}

export function TabsPanel({
	className,
	...props
}: Omit<ComponentProps<typeof SdkTabsPanel>, "className"> & { readonly className?: string }) {
	return <SdkTabsPanel {...props} className={cn("min-h-0 flex-1 outline-none", className)} />;
}
