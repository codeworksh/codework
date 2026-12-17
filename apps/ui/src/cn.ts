import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Register the workspace's custom font sizes so `cn("text-ui text-ink-muted")` keeps `text-ui`
// instead of treating it as a conflicting text color.
const twMerge = extendTailwindMerge({
	extend: {
		theme: { text: ["4xs", "3xs", "2xs", "ui", "body", "code", "section"] },
	},
});

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}
