export const toolButton =
	"relative m-1.5 inline-flex size-7 shrink-0 touch-manipulation cursor-pointer items-center justify-center rounded-md text-ink-muted before:absolute before:-inset-1.5 hover:bg-selection hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ink-secondary aria-pressed:bg-selection aria-pressed:text-ink disabled:cursor-default disabled:bg-transparent disabled:text-ink-muted/40 motion-safe:transition-[scale,background-color,color] motion-safe:duration-150 motion-safe:ease-out motion-safe:enabled:active:scale-[0.96] pointer-coarse:size-8 @max-[264px]/tools:pointer-fine:mx-0.5 @max-[264px]/tools:pointer-fine:before:-inset-x-0.5";

export const pressable =
	"touch-manipulation cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary motion-safe:transition-[scale,background-color,color] motion-safe:duration-150 motion-safe:ease-out motion-safe:enabled:active:scale-[0.96]";

export const tabBar =
	"@container/tools flex shrink-0 items-center pane-divider ps-2 pe-1 text-xs tabular-nums select-none";
export const tabGroup =
	"group relative isolate flex h-10 max-w-full shrink-0 items-center before:pointer-events-none before:absolute before:inset-x-0 before:inset-y-2 before:-z-10 before:rounded-sm motion-safe:before:transition-colors motion-safe:before:duration-150 pointer-coarse:h-11 hover:text-ink";
export const tabButton = `${pressable} flex h-full min-w-0 items-center gap-1.5 rounded-md ps-2 font-medium @max-[540px]/tools:gap-1`;
/** What a key on a tab strip's tab asks for: another tab's index, `"close"`, or nothing. */
export function tabStripKey(
	event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey">,
	index: number,
	count: number,
): number | "close" | null {
	if (event.altKey || event.ctrlKey || event.metaKey) return null;
	switch (event.key) {
		case "ArrowLeft":
			return Math.max(0, index - 1);
		case "ArrowRight":
			return Math.min(count - 1, index + 1);
		case "Home":
			return 0;
		case "End":
			return count - 1;
		case "Delete":
			return "close";
		default:
			return null;
	}
}

export function focusTab(strip: HTMLElement | null, index: number): void {
	strip?.children[index]?.querySelector("button")?.focus({ preventScroll: true });
}

/** Before tab `index` closes, moves focus to a neighbour if it was inside the closing tab. */
export function handOffTabFocus(strip: HTMLElement | null, index: number): void {
	if (!strip?.children[index]?.contains(document.activeElement)) return;
	focusTab(strip, strip.children[index + 1] !== undefined ? index + 1 : index - 1);
}

export const tabClose = `${pressable} grid h-full w-7 shrink-0 place-items-center rounded-md text-ink-muted group-focus-within:opacity-100 group-hover:opacity-100 hover:text-ink pointer-coarse:w-11 pointer-fine:opacity-0 [&>svg]:rounded-sm hover:[&>svg]:bg-selection-strong`;
