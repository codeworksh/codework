import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef } from "react";

export interface ResizeDragSession {
	readonly startX: number;
	readonly startY: number;
	/** Called inside a single requestAnimationFrame per frame; mutate leaf DOM style directly (never `:root` CSS vars). */
	readonly onFrame: (dx: number, dy: number) => void;
	/** Called once on pointerup/cancel/blur BEFORE `setResizing(false)` flushes persisted state. */
	readonly onCommit: () => void;
	/** Optional callback to sync shell resizing flag (suppresses debounced RPC writes mid-drag). */
	readonly onResizingChange?: (active: boolean) => void;
}

/**
 * 120fps pointer-capture resize drag hook modeled after t3code's `useResizeDrag`:
 * - Captures pointer on the handle, coalesces `pointermove` to 1 rAF per frame
 * - Cleans up reliably on `pointerup`, `pointercancel`, `window.blur`, and component unmount
 * - Commits persisted state BEFORE clearing `resizing` so debounced flush fires with the final size
 */
export function useResizeDrag() {
	const cleanupRef = useRef<(() => void) | null>(null);

	useEffect(() => {
		return () => {
			cleanupRef.current?.();
		};
	}, []);

	return useCallback((event: ReactPointerEvent<HTMLElement>, session: ResizeDragSession) => {
		if (event.button !== 0) return;
		event.preventDefault();
		cleanupRef.current?.();

		const handle = event.currentTarget;
		const pointerId = event.pointerId;
		try {
			handle.setPointerCapture(pointerId);
		} catch {
			// Synthetic or detached pointer events may not support capture.
		}

		let raf = 0;
		let latestDx = 0;
		let latestDy = 0;
		let dirty = false;
		let finished = false;

		document.documentElement.setAttribute("data-resizing", "true");
		session.onResizingChange?.(true);

		const finish = () => {
			if (finished) return;
			finished = true;
			if (raf !== 0) {
				cancelAnimationFrame(raf);
				raf = 0;
			}
			if (dirty) {
				session.onFrame(latestDx, latestDy);
				dirty = false;
			}
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			window.removeEventListener("blur", onUp);
			try {
				if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
			} catch {
				// Ignore if element unmounted.
			}
			document.documentElement.removeAttribute("data-resizing");
			cleanupRef.current = null;
			// Commit final dimensions BEFORE toggling resizing off so flushPending() captures the new value.
			session.onCommit();
			session.onResizingChange?.(false);
		};

		const onMove = (move: PointerEvent) => {
			latestDx = move.clientX - session.startX;
			latestDy = move.clientY - session.startY;
			dirty = true;
			if (raf === 0) {
				raf = requestAnimationFrame(() => {
					raf = 0;
					if (!dirty) return;
					dirty = false;
					session.onFrame(latestDx, latestDy);
				});
			}
		};

		const onUp = () => finish();

		cleanupRef.current = finish;
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		window.addEventListener("blur", onUp);
	}, []);
}
