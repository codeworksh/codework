import { fromText, toText, type Token, type TokenInputValue } from "@codeworksh/ui";

const isToken = (segment: string | Token): segment is Token => typeof segment !== "string";

export function isDraftEmpty(draft: string): boolean {
	if (draft.trim() === "") return true;
	const value = fromText(draft);
	return value.every((segment) => typeof segment === "string" && segment.trim() === "");
}

/**
 * Extracts plain prompt text (`$name` for skills, inline labels for other tokens), unique attached
 * skill names, unique inline terminal context IDs (in order of appearance), and whether the draft
 * carries any non-terminal content (prose or non-terminal tokens).
 */
export function extractPrompt(draft: string): {
	readonly text: string;
	readonly skills: ReadonlyArray<string>;
	readonly terminalContextIds: ReadonlyArray<string>;
	readonly hasNonTerminalContent: boolean;
} {
	const value = fromText(draft);
	let text = "";
	const skills: string[] = [];
	const seenSkills = new Set<string>();
	const terminalContextIds: string[] = [];
	const seenTerminals = new Set<string>();
	let hasNonTerminalContent = false;
	for (const segment of value) {
		if (isToken(segment)) {
			if (segment.type === "skill") {
				hasNonTerminalContent = true;
				text += `$${segment.value}`;
				if (!seenSkills.has(segment.value)) {
					seenSkills.add(segment.value);
					skills.push(segment.value);
				}
			} else if (segment.type === "terminal") {
				text += segment.label;
				if (!seenTerminals.has(segment.value)) {
					seenTerminals.add(segment.value);
					terminalContextIds.push(segment.value);
				}
			} else {
				hasNonTerminalContent = true;
				text += segment.label;
			}
		} else {
			if (segment.trim().length > 0) hasNonTerminalContent = true;
			text += segment;
		}
	}
	return { text: text.trim(), skills, terminalContextIds, hasNonTerminalContent };
}

type SkillSegment =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "skill"; readonly name: string };

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Splits `text` on exact `$name` references belonging to `skillNames` (at word boundaries),
 * leaving literal shell variables like `$PATH` as plain text. Also returns attached skills that
 * did not appear inline in `text` (e.g. from CLI `--skill`).
 */
export function splitSkillMentions(
	text: string,
	skillNames: ReadonlyArray<string>,
): { readonly segments: ReadonlyArray<SkillSegment>; readonly unmatched: ReadonlyArray<string> } {
	if (skillNames.length === 0) return { segments: text === "" ? [] : [{ kind: "text", value: text }], unmatched: [] };
	const unique = Array.from(new Set(skillNames));
	// Longest names first so `$foo-bar` matches before `$foo`.
	const sorted = [...unique].sort((a, b) => b.length - a.length);
	const pattern = new RegExp(
		`(^|[^\\p{L}\\p{N}_-])\\$(${sorted.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}_-])`,
		"gu",
	);
	const segments: SkillSegment[] = [];
	const matched = new Set<string>();
	let cursor = 0;
	for (const match of text.matchAll(pattern)) {
		const index = match.index ?? 0;
		const prefix = match[1] ?? "";
		const name = match[2]!;
		const tokenStart = index + prefix.length;
		if (tokenStart > cursor) segments.push({ kind: "text", value: text.slice(cursor, tokenStart) });
		segments.push({ kind: "skill", name });
		matched.add(name);
		cursor = index + match[0].length;
	}
	if (cursor < text.length) segments.push({ kind: "text", value: text.slice(cursor) });
	const unmatched = unique.filter((name) => !matched.has(name));
	return { segments, unmatched };
}

/** Converts a plain prompt and its attached skill names back into a `TokenInput` codec draft. */
export function draftFromPrompt(text: string, skills: ReadonlyArray<string> | undefined): string {
	if (skills === undefined || skills.length === 0) return text;
	const { segments } = splitSkillMentions(text, skills);
	const value: TokenInputValue = segments.map((segment) =>
		segment.kind === "text" ? segment.value : { type: "skill", value: segment.name, label: segment.name },
	);
	return toText(value);
}
