import { useEffect, useRef } from "react";

import { cn } from "@codeworksh/ui";
import { observeVisibleAnimation } from "../lib/observers";

const BARS = Array.from({ length: 12 }, (_, index) => ({
	angle: index * 30,
	// Tail fades behind the leading 0° bar so rotating clockwise sweeps the bright edge forward.
	opacity: index === 0 ? 1 : Number((0.15 + ((index - 1) / 10) * 0.77).toFixed(2)),
}));

/**
 * 12-bar radial activity spinner using a single stepped rotation (`10fps`, compositor-only)
 * paused automatically when offscreen via `observeVisibleAnimation`.
 */
export function BarsSpinner({ size = 16, className }: { readonly size?: number; readonly className?: string }) {
	const ref = useRef<SVGSVGElement>(null);
	useEffect(() => {
		const el = ref.current;
		if (el === null) return;
		return observeVisibleAnimation(el);
	}, []);
	return (
		<svg
			ref={ref}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="currentColor"
			className={cn("cw-bars-spinner cw-visible-anim shrink-0", className)}
			aria-hidden
		>
			{BARS.map(({ angle, opacity }) => (
				<rect
					key={angle}
					x="10.75"
					y="1.75"
					width="2.5"
					height="6"
					rx="1.25"
					opacity={opacity}
					transform={angle === 0 ? undefined : `rotate(${angle} 12 12)`}
				/>
			))}
		</svg>
	);
}
