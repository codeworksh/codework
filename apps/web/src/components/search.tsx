import { Input } from "@codeworksh/ui";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useRef } from "react";

/** A list's search box: Escape or its own clear button empties it, in place of the browser's. */
export function SearchField({
	value,
	onChange,
	label,
	placeholder = "Search",
	sidebar = false,
	onKeyDown,
}: {
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly label: string;
	readonly placeholder?: string;
	readonly sidebar?: boolean;
	readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className="relative">
			<Search
				size={14}
				className="pointer-events-none absolute top-1/2 left-[9px] -translate-y-1/2 text-ink-muted"
				aria-hidden
			/>
			<Input
				ref={input}
				type="search"
				autoComplete="off"
				spellCheck={false}
				data-1p-ignore=""
				data-lpignore="true"
				aria-label={label}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && value !== "") {
						event.preventDefault();
						event.stopPropagation();
						onChange("");
						return;
					}
					onKeyDown?.(event);
				}}
				placeholder={placeholder}
				className={
					sidebar
						? "h-8 border-transparent bg-ink/5 pr-7 pl-8 text-ui shadow-none placeholder:text-ink/60 hover:border-ink/10 focus-visible:bg-frame-top"
						: "h-9 bg-frame-top pr-8 pl-8 sm:h-9"
				}
			/>
			{value !== "" && (
				<button
					type="button"
					aria-label="Clear search"
					title="Clear Search (Esc)"
					onClick={() => {
						onChange("");
						input.current?.focus();
					}}
					className="absolute top-1/2 right-0.5 grid size-6 -translate-y-1/2 place-items-center rounded-md text-ink-muted outline-none transition-[background-color,color,scale] duration-100 ease-(--ease-out) hover:bg-ink/8 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-[0.96] motion-reduce:transition-none"
				>
					<X size={12} aria-hidden />
				</button>
			)}
		</div>
	);
}
