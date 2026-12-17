import type { ComponentProps, ReactNode } from "react";

import { Button } from "@codeworksh/ui";
import { Menu, MenuContent, MenuTrigger } from "@codeworksh/ui";
import { SlidersHorizontal } from "lucide-react";

/** A view's display options: a dense menu whose choices open to the side, as an OS menu's do. */
export function DisplayMenu({
	children,
	align = "end",
	side = "bottom",
	triggerClassName,
}: {
	readonly children: ReactNode;
	readonly align?: ComponentProps<typeof MenuContent>["align"];
	readonly side?: ComponentProps<typeof MenuContent>["side"];
	readonly triggerClassName?: string;
}) {
	return (
		<Menu>
			<MenuTrigger asChild>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Display Options"
					title="Display Options"
					className={triggerClassName ?? "data-open:bg-selection data-open:text-ink"}
				>
					<SlidersHorizontal aria-hidden />
				</Button>
			</MenuTrigger>
			<MenuContent align={align} side={side} className="min-w-44">
				{children}
			</MenuContent>
		</Menu>
	);
}
