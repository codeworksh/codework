import { useCallback, useEffect, useState } from "react";

/** Observes an element's content box size via native ResizeObserver. */
export function useElementSize<T extends Element>() {
	const [element, setElement] = useState<T | null>(null);
	const [size, setSize] = useState({ width: 0, height: 0 });
	const ref = useCallback((node: T | null) => setElement(node), []);
	useEffect(() => {
		if (element === null) return;
		const measure = () => {
			const rect = element.getBoundingClientRect();
			setSize((prev) =>
				prev.width === rect.width && prev.height === rect.height
					? prev
					: { width: rect.width, height: rect.height },
			);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [element]);
	return [ref, size] as const;
}
