import { cn } from "@codeworksh/ui";
import { Cause, Option } from "effect";

export { cn };

/**
 * A failure's message for showing it: the error's own, else the value as text. An Effect cause (an atom's
 * failure) shows its typed error, else what it squashes to.
 */
export const messageOf = (cause: unknown): string => {
	if (Cause.isCause(cause))
		return messageOf(Option.getOrElse(Cause.findErrorOption(cause), () => Cause.squash(cause)));
	return typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string"
		? cause.message
		: String(cause);
};

export const capitalized = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
