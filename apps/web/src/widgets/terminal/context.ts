import type { TerminalID, TerminalInfo } from "@codeworksh/contract";
import { Atom, type AtomRegistry } from "effect/reactivity";

export interface TerminalContextChip {
	readonly id: string;
	readonly terminalId: TerminalID;
	readonly terminalLabel: string;
	readonly tooltip?: string;
	readonly command?: string;
	readonly lineCount: number;
	readonly text: string;
}

export function terminalSource(info: TerminalInfo) {
	const shell = info.shell.split(/[/\\]/).pop()?.trim() || "terminal";
	const process = info.process?.trim();
	const command = info.busy && process ? process : undefined;
	const terminalLabel = info.title?.trim() || command || shell;
	return {
		terminalLabel,
		tooltip: [terminalLabel, process !== terminalLabel && process, info.cwd].filter(Boolean).join("\n"),
		...(command && { command }),
	};
}

export function terminalDisplayLabel({
	terminalLabel,
	command,
}: Pick<TerminalContextChip, "terminalLabel" | "command">) {
	const title = command || terminalLabel.trim();
	const path = title.replace(/^[^@\s/]+@[^:\s]+:\s*/, "");
	if (!/^(?:~|[a-z]:)?[/\\]/i.test(path)) return path || "terminal";
	return path.split(/[/\\]/).filter(Boolean).at(-1) ?? "/";
}

export const terminalLineCount = (count: number) => (count === 1 ? "1 line" : `${count} lines`);

const storageKey = (sessionKey: string) => `codework:termctx:${sessionKey}`;

function readPersistedContexts(sessionKey: string): ReadonlyArray<TerminalContextChip> {
	if (sessionKey.length === 0 || typeof localStorage === "undefined") return [];
	try {
		const raw = localStorage.getItem(storageKey(sessionKey));
		if (raw === null) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is TerminalContextChip =>
				typeof item === "object" &&
				item !== null &&
				typeof (item as Record<string, unknown>).id === "string" &&
				typeof (item as Record<string, unknown>).terminalId === "string" &&
				typeof (item as Record<string, unknown>).terminalLabel === "string" &&
				(!("command" in item) || typeof item.command === "string") &&
				(!("tooltip" in item) || typeof item.tooltip === "string") &&
				typeof (item as Record<string, unknown>).lineCount === "number" &&
				typeof (item as Record<string, unknown>).text === "string" &&
				((item as Record<string, unknown>).text as string).length > 0,
		);
	} catch {
		return [];
	}
}

function writePersistedContexts(sessionKey: string, items: ReadonlyArray<TerminalContextChip>): void {
	if (sessionKey.length === 0 || typeof localStorage === "undefined") return;
	try {
		if (items.length === 0) localStorage.removeItem(storageKey(sessionKey));
		else localStorage.setItem(storageKey(sessionKey), JSON.stringify(items));
	} catch {
		// Ignore quota/storage errors.
	}
}

/** Pending terminal excerpts attached to a thread/session composer, rendered as removable popover chips. */
export const terminalContextsAtom = Atom.family((sessionKey: string) =>
	Atom.make<ReadonlyArray<TerminalContextChip>>(readPersistedContexts(sessionKey)).pipe(Atom.keepAlive),
);

const normalizeExcerpt = (raw: string): string => raw.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");

export const formatTerminalChipLabel = (chip: Pick<TerminalContextChip, "terminalLabel" | "lineCount">): string =>
	`${chip.terminalLabel} · ${terminalLineCount(chip.lineCount)}`;

export function setTerminalContexts(
	registry: AtomRegistry.AtomRegistry,
	sessionKey: string,
	items: ReadonlyArray<TerminalContextChip>,
): void {
	registry.set(terminalContextsAtom(sessionKey), items);
	writePersistedContexts(sessionKey, items);
}

export function addTerminalContext(
	registry: AtomRegistry.AtomRegistry,
	sessionKey: string,
	input: Omit<TerminalContextChip, "id" | "lineCount">,
): TerminalContextChip | null {
	const text = normalizeExcerpt(input.text);
	if (text.length === 0) return null;
	const lineCount = text.split("\n").length;
	const existing = registry.get(terminalContextsAtom(sessionKey));
	const dup = existing.find((c) => c.terminalId === input.terminalId && c.text === text);
	if (dup !== undefined) return dup;
	const chip: TerminalContextChip = {
		id: crypto.randomUUID(),
		...input,
		lineCount,
		text,
	};
	setTerminalContexts(registry, sessionKey, [...existing, chip]);
	return chip;
}

export function removeTerminalContext(registry: AtomRegistry.AtomRegistry, sessionKey: string, id: string): void {
	const next = registry.get(terminalContextsAtom(sessionKey)).filter((c) => c.id !== id);
	setTerminalContexts(registry, sessionKey, next);
}

export function formatPromptWithTerminalContexts(
	contexts: ReadonlyArray<TerminalContextChip>,
	userPrompt: string,
): string {
	if (contexts.length === 0) return userPrompt;
	const blocks = contexts
		.map((chip) => {
			const header = formatTerminalChipLabel(chip);
			return `Terminal output (${header}):\n\`\`\`\n${chip.text}\n\`\`\``;
		})
		.join("\n\n");
	return userPrompt.trim().length === 0 ? blocks : `${blocks}\n\n${userPrompt}`;
}
