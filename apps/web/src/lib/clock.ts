import { useEffect, useLayoutEffect, useRef } from "react";

export interface SharedClock {
	readonly subscribe: (listener: (now: number) => void) => () => void;
	readonly getSnapshot: () => number;
}

/**
 * Wall-clock-aligned shared timer: one timeout for all subscribers, firing on exact period boundaries
 * and pausing cleanly when zero listeners are attached.
 */
function createWallClock(periodMs: number): SharedClock {
	const read = () => Math.floor(Date.now() / periodMs) * periodMs;
	let value = read();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const listeners = new Set<(now: number) => void>();

	const schedule = () => {
		const delay = Math.max(16, periodMs - (Date.now() % periodMs));
		timer = setTimeout(() => {
			timer = undefined;
			const next = read();
			if (next !== value) {
				value = next;
				for (const listener of listeners) listener(value);
			}
			if (listeners.size > 0 && timer === undefined) schedule();
		}, delay);
	};

	return {
		subscribe: (listener) => {
			if (listeners.size === 0) {
				value = read();
				schedule();
			}
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0 && timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
			};
		},
		getSnapshot: () => {
			if (timer === undefined) value = read();
			return value;
		},
	};
}

export const secondClock = createWallClock(1_000);
export const minuteClock = createWallClock(60_000);

/**
 * Imperative DOM text updater backed by a shared wall-clock timer:
 * writes `el.textContent` directly on each tick with ZERO React re-renders.
 */
export function useTickText<T extends HTMLElement = HTMLSpanElement>(
	format: (now: number) => string,
	live: boolean,
	clock: SharedClock,
) {
	const ref = useRef<T>(null);
	const formatRef = useRef(format);
	useLayoutEffect(() => {
		formatRef.current = format;
		const el = ref.current;
		if (el !== null) {
			const next = format(clock.getSnapshot());
			if (el.textContent !== next) el.textContent = next;
		}
	});

	useEffect(() => {
		const el = ref.current;
		if (el === null) return;
		const update = (now: number) => {
			const next = formatRef.current(now);
			if (el.textContent !== next) el.textContent = next;
		};
		update(clock.getSnapshot());
		if (!live) return;
		return clock.subscribe(update);
	}, [live, clock]);

	return ref;
}
