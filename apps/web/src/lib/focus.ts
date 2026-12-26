import { useLayoutEffect } from "react";

const EDITABLE_SELECTOR =
	'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"]';

/** Pierces open Shadow DOM (needed for @pierre/diffs and custom elements) to find the true focused element. */
function deepActiveElement(root: Document | ShadowRoot = document): Element | null {
	let active = root.activeElement;
	while (active?.shadowRoot?.activeElement) {
		active = active.shadowRoot.activeElement;
	}
	return active;
}

/** Whether focus (or an event target) is inside an editable input, including inside Shadow DOM. */
export function isEditableFocused(target?: EventTarget | null): boolean {
	const candidate = target instanceof Element ? target : deepActiveElement();
	if (candidate === null) return false;
	if (candidate instanceof HTMLElement && candidate.isContentEditable) return true;
	return candidate.closest(EDITABLE_SELECTOR) !== null;
}

/** Whether focus (or an event target) is inside an interactive terminal surface. */
export function isTerminalFocused(target?: EventTarget | null): boolean {
	const candidate = target instanceof Element ? target : deepActiveElement();
	if (candidate === null) return false;
	return candidate.closest('[data-terminal-surface="true"]') !== null;
}

/** Whether a keyboard event is part of an active IME composition session. */
export function isImeComposing(event: KeyboardEvent): boolean {
	return event.isComposing || event.keyCode === 229;
}

let mountedModals = 0;

/** Ref-counts open modal overlays so global shortcut guards avoid per-keystroke DOM queries. */
export function useModalPresence(open: boolean): void {
	useLayoutEffect(() => {
		if (!open) return;
		mountedModals += 1;
		return () => {
			mountedModals = Math.max(0, mountedModals - 1);
		};
	}, [open]);
}

/** True when any modal dialog, alertdialog, command palette, or open popover menu should own keyboard input. */
export function isModalOrMenuOpen(): boolean {
	if (mountedModals > 0) return true;
	if (typeof document === "undefined") return false;
	return (
		document.querySelector(
			'dialog[open], [role="alertdialog"], [role="dialog"][data-open], [data-slot="menu-content"]:popover-open',
		) !== null
	);
}

/** Snapshots the currently focused HTMLElement before an overlay marks the underlying shell `inert`. */
export function captureFocusTarget(): HTMLElement | null {
	const active = deepActiveElement();
	return active instanceof HTMLElement && active !== document.body ? active : null;
}

/** Restores focus only if the target is still connected, visible, and won't yank an outer scroller. */
export function restoreFocusTarget(target: HTMLElement | null): boolean {
	if (target === null || !target.isConnected) return false;
	if (target.closest("[hidden], [inert]") !== null) return false;
	const rect = target.getBoundingClientRect();
	if (rect.width === 0 && rect.height === 0) return false;
	target.focus({ preventScroll: true });
	return deepActiveElement() === target;
}

/** Cycles keyboard focus across visible top-level workspace regions (`lp`, `mp`, `rp`, `bp`) via F6 / Shift+F6. */
export function cycleWorkspaceRegion(delta: 1 | -1): string | undefined {
	if (typeof document === "undefined") return undefined;
	const regions = [...document.querySelectorAll<HTMLElement>("[data-workspace-region]")].filter((el) => {
		if (el.closest("[hidden], [inert]") !== null) return false;
		const rect = el.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	});
	if (regions.length === 0) return undefined;
	const active = deepActiveElement();
	const currentIdx = active instanceof Element ? regions.findIndex((el) => el.contains(active)) : -1;
	const nextIdx =
		currentIdx === -1
			? delta === 1
				? 0
				: regions.length - 1
			: (currentIdx + delta + regions.length) % regions.length;
	const target = regions[nextIdx]!;
	const focusable =
		target.querySelector<HTMLElement>(
			'textarea:not([disabled]), input:not([disabled]), [role="tab"][aria-selected="true"], button:not([disabled]), [tabindex="0"]',
		) ?? target;
	if (!focusable.hasAttribute("tabindex") && focusable === target) {
		target.setAttribute("tabindex", "-1");
	}
	focusable.focus({ preventScroll: true });
	return target.dataset.workspaceRegion;
}

/** Roving ArrowLeft/ArrowRight/Home/End keyboard navigation for horizontal `[role="tablist"]` bars. */
export function handleTablistKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
	const key = event.key;
	if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
	const tablist = event.currentTarget.closest('[role="tablist"]');
	if (tablist === null) return;
	const tabs = [...tablist.querySelectorAll<HTMLElement>('[role="tab"]:not([aria-disabled="true"])')];
	if (tabs.length <= 1) return;
	const currentIdx = tabs.indexOf(event.currentTarget);
	if (currentIdx === -1) return;
	event.preventDefault();
	const nextIdx =
		key === "Home"
			? 0
			: key === "End"
				? tabs.length - 1
				: key === "ArrowRight"
					? (currentIdx + 1) % tabs.length
					: (currentIdx - 1 + tabs.length) % tabs.length;
	const next = tabs[nextIdx];
	if (next !== undefined) {
		next.focus();
		next.click();
	}
}
