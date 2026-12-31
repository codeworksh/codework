import type { ReactNode } from "react";

import folderIcon from "@/assets/folder.svg";

/** The folder is a one-colour alpha mask, so a theme token paints it in light and dark. */
const FOLDER_ICON = {
	maskImage: `url("${folderIcon}")`,
	maskSize: "contain",
	maskRepeat: "no-repeat",
	maskPosition: "center",
} as const;

/** The sidebar's message when it has nothing to list: an illustration, a quiet label, and what to do next. */
export function Empty({ children }: { children: ReactNode }) {
	return (
		<div className="flex w-full min-w-0 flex-col items-center gap-3 px-6 py-8 text-center text-body leading-relaxed text-ink-muted">
			<span aria-hidden className="size-18 bg-ink-muted/60 select-none" style={FOLDER_ICON} />
			<div className="flex flex-col items-center gap-2.5">{children}</div>
		</div>
	);
}

/** The one thing to do from an empty sidebar, as a small outlined button. */
export function EmptyAction({
	icon,
	disabled = false,
	onClick,
	children,
}: {
	icon?: ReactNode;
	disabled?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onClick}
			className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-ink/10 bg-frame-top px-2.5 py-1 text-xs font-medium text-ink motion-safe:transition-colors outline-none hover:bg-ink/5 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
		>
			{icon}
			{children}
		</button>
	);
}
