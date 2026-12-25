import type { TerminalID, TerminalInfo } from "@codeworksh/contract";
import { Atom, type AtomRegistry } from "effect/reactivity";

export interface TerminalSelection {
	readonly text: string;
	readonly lineStart?: number;
	readonly lineEnd?: number;
}

export interface TerminalContextItem {
	readonly id: string;
	readonly terminalId: TerminalID;
	readonly terminalLabel: string;
	readonly tooltip?: string;
	readonly lineStart?: number;
	readonly lineEnd?: number;
	readonly lineCount: number;
	readonly text: string;
}

export const terminalTabLabel = (index: number): string => `Terminal ${index + 1}`;

export function terminalTooltip(
	info: Pick<TerminalInfo, "shell" | "title" | "process" | "busy"> & { readonly cwd: string },
): string {
	const shell = info.shell.split(/[/\\]/).pop()?.trim() || "terminal";
	const process = info.process?.trim();
	const command = info.busy && process ? process : undefined;
	const title = info.title?.trim() || command || shell;
	return [title, process !== title && process, info.cwd].filter(Boolean).join("\n");
}

/** 1-based screen row range of a selection, trimming leading/trailing empty rows dragged over. */
export function terminalSelectionLineRange(
	startRow: number,
	rowsText: string,
): { readonly lineStart: number; readonly lineEnd: number } {
	const lines = rowsText.replace(/\r\n/g, "\n").split("\n");
	const first = lines.findIndex((line) => line.length > 0);
	const last = lines.findLastIndex((line) => line.length > 0);
	return {
		lineStart: startRow + 1 + Math.max(0, first),
		lineEnd: startRow + 1 + Math.max(0, last),
	};
}

export function formatTerminalContextLabel(
	item: Pick<TerminalContextItem, "terminalLabel" | "lineStart" | "lineEnd">,
): string {
	if (item.lineStart !== undefined && item.lineEnd !== undefined) {
		const range =
			item.lineStart === item.lineEnd ? `line ${item.lineStart}` : `lines ${item.lineStart}-${item.lineEnd}`;
		return `${item.terminalLabel} ${range}`;
	}
	return item.terminalLabel;
}

export function formatTerminalLineRange(
	item: Pick<TerminalContextItem, "lineStart" | "lineEnd" | "lineCount">,
): string {
	if (item.lineStart !== undefined && item.lineEnd !== undefined) {
		return item.lineStart === item.lineEnd ? `Line ${item.lineStart}` : `Lines ${item.lineStart}–${item.lineEnd}`;
	}
	return item.lineCount === 1 ? "1 line" : `${item.lineCount} lines`;
}

const storageKey = (sessionKey: string) => `codework:termctx:${sessionKey}`;

const isPositiveInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value > 0;

function readPersistedContexts(sessionKey: string): ReadonlyArray<TerminalContextItem> {
	if (sessionKey.length === 0 || typeof localStorage === "undefined") return [];
	try {
		const raw = localStorage.getItem(storageKey(sessionKey));
		if (raw === null) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is TerminalContextItem =>
				typeof item === "object" &&
				item !== null &&
				typeof (item as Record<string, unknown>).id === "string" &&
				typeof (item as Record<string, unknown>).terminalId === "string" &&
				typeof (item as Record<string, unknown>).terminalLabel === "string" &&
				(!("tooltip" in item) || typeof item.tooltip === "string") &&
				(!("lineStart" in item) || isPositiveInt(item.lineStart)) &&
				(!("lineEnd" in item) || isPositiveInt(item.lineEnd)) &&
				typeof (item as Record<string, unknown>).lineCount === "number" &&
				typeof (item as Record<string, unknown>).text === "string" &&
				((item as Record<string, unknown>).text as string).length > 0,
		);
	} catch {
		return [];
	}
}

function writePersistedContexts(sessionKey: string, items: ReadonlyArray<TerminalContextItem>): void {
	if (sessionKey.length === 0 || typeof localStorage === "undefined") return;
	try {
		if (items.length === 0) localStorage.removeItem(storageKey(sessionKey));
		else localStorage.setItem(storageKey(sessionKey), JSON.stringify(items));
	} catch {
		// Ignore quota/storage errors.
	}
}

/** Terminal excerpts captured while drafting in a thread/session composer, kept across undo until send. */
export const terminalContextsAtom = Atom.family((sessionKey: string) =>
	Atom.make<ReadonlyArray<TerminalContextItem>>(readPersistedContexts(sessionKey)).pipe(Atom.keepAlive),
);

const normalizeExcerpt = (raw: string): string => raw.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");

export function setTerminalContexts(
	registry: AtomRegistry.AtomRegistry,
	sessionKey: string,
	items: ReadonlyArray<TerminalContextItem>,
): void {
	registry.set(terminalContextsAtom(sessionKey), items);
	writePersistedContexts(sessionKey, items);
}

export function addTerminalContext(
	registry: AtomRegistry.AtomRegistry,
	sessionKey: string,
	input: Omit<TerminalContextItem, "id" | "lineCount">,
): TerminalContextItem | null {
	const text = normalizeExcerpt(input.text);
	if (text.length === 0) return null;
	const lineCount = text.split("\n").length;
	const existing = registry.get(terminalContextsAtom(sessionKey));
	const dup = existing.find(
		(c) =>
			c.terminalId === input.terminalId &&
			c.terminalLabel === input.terminalLabel &&
			c.lineStart === input.lineStart &&
			c.lineEnd === input.lineEnd &&
			c.text === text,
	);
	if (dup !== undefined) return dup;
	const item: TerminalContextItem = {
		id: crypto.randomUUID(),
		...input,
		lineCount,
		text,
	};
	setTerminalContexts(registry, sessionKey, [...existing, item]);
	return item;
}

export function resolveTerminalContexts(
	ids: ReadonlyArray<string>,
	contexts: ReadonlyArray<TerminalContextItem>,
): ReadonlyArray<TerminalContextItem> {
	if (ids.length === 0 || contexts.length === 0) return [];
	const byId = new Map(contexts.map((item) => [item.id, item] as const));
	const resolved: Array<TerminalContextItem> = [];
	for (const id of ids) {
		const item = byId.get(id);
		if (item !== undefined) resolved.push(item);
	}
	return resolved;
}

export function formatPromptWithTerminalContexts(
	contexts: ReadonlyArray<TerminalContextItem>,
	userPrompt: string,
): string {
	const trimmed = userPrompt.trim();
	if (contexts.length === 0) return trimmed;
	const blocks = contexts
		.map((item) => {
			const header = formatTerminalContextLabel(item);
			return `Terminal output (${header}):\n\`\`\`\n${item.text}\n\`\`\``;
		})
		.join("\n\n");
	return trimmed.length === 0 ? blocks : `${trimmed}\n\n${blocks}`;
}
