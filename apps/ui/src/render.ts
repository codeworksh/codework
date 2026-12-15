import { isValidElement, type ReactElement, type ReactNode } from "react";

/** Converts legacy Radix `asChild` + single element child into `@ui-sdk/react`'s `render` prop. */
export function resolveAsChild(
	asChild: boolean | undefined,
	children: ReactNode,
): { readonly render?: ReactElement; readonly children?: ReactNode } {
	if (asChild && isValidElement(children)) {
		return { render: children };
	}
	return children === undefined ? {} : { children };
}
