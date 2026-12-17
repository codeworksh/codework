import { ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

export function TabStrip({
	label,
	active,
	children,
}: {
	readonly label: string;
	readonly active: string | null | undefined;
	readonly children: ReactNode;
}) {
	const viewport = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const [left, setLeft] = useState(false);
	const [right, setRight] = useState(false);

	useLayoutEffect(() => {
		const box = viewport.current;
		const tabs = list.current;
		if (!box || !tabs) return;
		const update = () => {
			setLeft(box.scrollLeft > 0.5);
			setRight(box.scrollWidth - box.clientWidth - box.scrollLeft > 0.5);
		};
		const reveal = () => {
			if (active != null)
				tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
			update();
		};
		const observer = new ResizeObserver(reveal);
		observer.observe(box);
		observer.observe(tabs);
		box.addEventListener("scroll", update);
		return () => {
			observer.disconnect();
			box.removeEventListener("scroll", update);
		};
	}, [active]);

	const arrow = (direction: "left" | "right") => {
		const Icon = direction === "left" ? ChevronLeft : ChevronRight;
		return (
			<button
				type="button"
				aria-label={`Scroll ${label.toLowerCase()} ${direction}`}
				onClick={(event) => {
					const box = viewport.current;
					if (!box) return;
					const step = Math.max(1, box.clientWidth * 0.75);
					box.scrollBy({
						left: direction === "left" ? -step : step,
						behavior:
							event.detail > 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant",
					});
				}}
				className={`cw-tab-scroll absolute inset-y-0 z-10 grid w-8 place-items-center text-ink-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${direction === "left" ? "left-0 before:left-0" : "right-0 before:right-0 before:-scale-x-100"}`}
			>
				<Icon className="relative size-4" aria-hidden />
			</button>
		);
	};

	return (
		<div data-drag-region-clipped-no-drag="" className="relative isolate h-full min-w-0 [-webkit-app-region:no-drag]">
			{left && arrow("left")}
			<div ref={viewport} className="h-full overflow-x-auto scroll-px-16 [scrollbar-width:none]">
				<div ref={list} role="tablist" aria-label={label} className="flex h-full w-max items-stretch">
					{children}
				</div>
			</div>
			{right && arrow("right")}
		</div>
	);
}
