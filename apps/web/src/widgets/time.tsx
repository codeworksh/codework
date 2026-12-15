import { memo } from "react";
import { minuteClock, useTickText } from "../lib/clock";

const units = [
	{ unit: "d", ms: 24 * 60 * 60 * 1000 },
	{ unit: "h", ms: 60 * 60 * 1000 },
	{ unit: "m", ms: 60 * 1000 },
] as const;

/** Compact relative time: "5h", "3d", "now". */
export function ago(time: number, now = Date.now()) {
	const elapsed = now - time;
	const match = units.find(({ ms }) => elapsed >= ms);
	return match === undefined ? "now" : `${Math.floor(elapsed / match.ms)}${match.unit}`;
}

/**
 * `ago(time)` updated directly in DOM `textContent` by the shared minute clock —
 * zero React re-renders across sidebar rows, thread lists, and diffs.
 */
export const Ago = memo(function Ago({ time }: { readonly time: number }) {
	const ref = useTickText<HTMLSpanElement>((now) => ago(time, now), true, minuteClock);
	return <span ref={ref}>{ago(time)}</span>;
});
