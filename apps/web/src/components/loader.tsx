import { useEffect, useRef } from "react";

import { observeVisibleAnimation } from "../lib/observers";

const pixels = [
	[0, 0],
	[6, 0],
	[12, 0],
	[12, 6],
	[12, 12],
	[6, 12],
	[0, 12],
	[0, 6],
] as const;

export function PixelLoader() {
	const ref = useRef<SVGSVGElement>(null);
	useEffect(() => {
		const el = ref.current;
		if (el === null) return;
		return observeVisibleAnimation(el);
	}, []);
	return (
		<svg
			ref={ref}
			viewBox="0 0 16 16"
			className="cw-visible-anim size-3 animate-pulse"
			fill="currentColor"
			shapeRendering="crispEdges"
			aria-hidden
		>
			{pixels.map(([x, y], index) => (
				<rect key={`${x},${y}`} x={x} y={y} width="4" height="4" style={{ opacity: 1 - index / 10 }} />
			))}
		</svg>
	);
}
