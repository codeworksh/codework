import { cn } from "@/lib/utils";

/** Two letters: the first and last word's initials (`codework-prompt-musk` → CM), else a word's first and last letter. */
function monogram(name: string) {
	const words = name.split(/[\s._-]+/).filter(Boolean);
	const first = words[0] ?? "?";
	const last = words.at(-1) ?? first;
	return (words.length > 1 ? `${first[0]}${last[0]}` : `${first[0]}${first.at(-1) ?? ""}`).toUpperCase();
}

/** A monochrome two-letter badge for a name; `large` suits a rail of buttons. */
export function Monogram({
	name,
	large = false,
	className,
}: {
	readonly id: string;
	readonly name: string;
	readonly large?: boolean;
	readonly className?: string;
}) {
	return (
		<span
			aria-hidden
			className={cn(
				"grid shrink-0 place-items-center bg-selection-strong font-mono font-semibold text-ink select-none",
				large ? "size-6 rounded-md text-3xs" : "size-4 rounded-sm text-4xs",
				className,
			)}
		>
			{monogram(name)}
		</span>
	);
}
