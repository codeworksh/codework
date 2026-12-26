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

export interface ParsedTerminalContext {
	readonly label: string;
	readonly terminalLabel: string;
	readonly lineStart?: number;
	readonly lineEnd?: number;
	readonly lineCount: number;
	readonly text: string;
}

export type TerminalContextSegment =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "terminal"; readonly entry: ParsedTerminalContext };

const TRAILING_TERMINAL_CONTEXT = /\n*<terminal_context>\n([\s\S]*?)\n<\/terminal_context>\s*$/;
const TERMINAL_HEADER_LINE = /^(.*?) (?:line (\d+)|lines (\d+)-(\d+))$/;
const FENCED_TERMINAL_BLOCK = /(?:^|\n\n)Terminal output \(([^\n)]+)\):\n```\n([\s\S]*?)\n```(?=$|\n\n)/g;

function parseHeaderMeta(header: string): {
	readonly terminalLabel: string;
	readonly lineStart?: number;
	readonly lineEnd?: number;
} {
	const trimmed = header.trim();
	const match = TERMINAL_HEADER_LINE.exec(trimmed);
	if (!match) return { terminalLabel: trimmed };
	const terminalLabel = match[1]!.trim();
	if (terminalLabel.length === 0) return { terminalLabel: trimmed };
	if (match[2] !== undefined) {
		const n = Number(match[2]);
		return { terminalLabel, lineStart: n, lineEnd: n };
	}
	return { terminalLabel, lineStart: Number(match[3]), lineEnd: Number(match[4]) };
}

function parseTerminalContextBlock(block: string): ReadonlyArray<ParsedTerminalContext> | null {
	const rawEntries: Array<{ readonly header: string; readonly lines: Array<string> }> = [];
	let current: { readonly header: string; readonly lines: Array<string> } | null = null;
	for (const line of block.split("\n")) {
		const headerMatch = /^- (.+):$/.exec(line);
		if (headerMatch) {
			current = { header: headerMatch[1]!.trim(), lines: [] };
			rawEntries.push(current);
			continue;
		}
		if (current !== null && line.startsWith("  ")) {
			current.lines.push(line.slice(2));
		} else if (current !== null && line.length === 0) {
			current.lines.push("");
		} else if (line.trim().length > 0) {
			return null;
		}
	}
	if (rawEntries.length === 0) return null;
	return rawEntries.map((entry) => {
		const meta = parseHeaderMeta(entry.header);
		const stripNumbers = meta.lineStart !== undefined;
		const text = entry.lines
			.map((line) => (stripNumbers ? line.replace(/^\d+ \| ?/, "") : line))
			.join("\n")
			.replace(/\n+$/, "");
		return {
			label: entry.header,
			terminalLabel: meta.terminalLabel,
			...(meta.lineStart !== undefined ? { lineStart: meta.lineStart } : {}),
			...(meta.lineEnd !== undefined ? { lineEnd: meta.lineEnd } : {}),
			lineCount: text.length === 0 ? 0 : text.split("\n").length,
			text,
		};
	});
}

function parseLegacyFencedTerminalContexts(text: string): {
	readonly body: string;
	readonly entries: ReadonlyArray<ParsedTerminalContext>;
} | null {
	if (!text.includes("Terminal output (")) return null;
	const matches = Array.from(text.matchAll(FENCED_TERMINAL_BLOCK));
	if (matches.length === 0) return null;
	const last = matches[matches.length - 1]!;
	if ((last.index ?? 0) + last[0].length !== text.trimEnd().length) return null;
	// Verify all trailing matches are contiguous from the first matched block to the end.
	let trailingStart = matches[matches.length - 1]!.index ?? 0;
	let firstTrailingIndex = matches.length - 1;
	for (let i = matches.length - 2; i >= 0; i--) {
		const m = matches[i]!;
		const end = (m.index ?? 0) + m[0].length;
		if (end === trailingStart) {
			trailingStart = m.index ?? 0;
			firstTrailingIndex = i;
		} else {
			break;
		}
	}
	const trailing = matches.slice(firstTrailingIndex);
	const body = text.slice(0, trailingStart).trimEnd();
	const entries: Array<ParsedTerminalContext> = trailing.map((m) => {
		const header = m[1]!.trim();
		const excerpt = m[2]!;
		const meta = parseHeaderMeta(header);
		return {
			label: header,
			terminalLabel: meta.terminalLabel,
			...(meta.lineStart !== undefined ? { lineStart: meta.lineStart } : {}),
			...(meta.lineEnd !== undefined ? { lineEnd: meta.lineEnd } : {}),
			lineCount: excerpt.length === 0 ? 0 : excerpt.split("\n").length,
			text: excerpt,
		};
	});
	return { body, entries };
}

/**
 * Extracts our internal trailing `<terminal_context>` block (or legacy fenced terminal output blocks)
 * from a sent user prompt so the chat bubble renders clean inline chips while the LLM keeps full context.
 */
export function parsePromptTerminalContexts(text: string): {
	readonly body: string;
	readonly entries: ReadonlyArray<ParsedTerminalContext>;
} {
	const match = TRAILING_TERMINAL_CONTEXT.exec(text);
	if (match !== null) {
		const entries = parseTerminalContextBlock(match[1]!);
		if (entries !== null) {
			return {
				body: text.slice(0, match.index).trimEnd(),
				entries,
			};
		}
	}
	const legacy = parseLegacyFencedTerminalContexts(text);
	if (legacy !== null) return legacy;
	return { body: text, entries: [] };
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits prompt body prose on exact terminal context labels so each renders as an interactive inline chip. */
export function splitTerminalContextMentions(
	body: string,
	entries: ReadonlyArray<ParsedTerminalContext>,
): {
	readonly segments: ReadonlyArray<TerminalContextSegment>;
	readonly unmatched: ReadonlyArray<ParsedTerminalContext>;
} {
	if (entries.length === 0) {
		return { segments: body === "" ? [] : [{ kind: "text", value: body }], unmatched: [] };
	}
	if (body === "") return { segments: [], unmatched: entries };
	const byLabel = new Map<string, ParsedTerminalContext>();
	for (const entry of entries) {
		if (!byLabel.has(entry.label)) byLabel.set(entry.label, entry);
	}
	const labels = Array.from(byLabel.keys()).sort((a, b) => b.length - a.length);
	const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_-])(${labels.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}_-])`, "gu");
	const segments: Array<TerminalContextSegment> = [];
	const matched = new Set<string>();
	let cursor = 0;
	for (const match of body.matchAll(pattern)) {
		const index = match.index ?? 0;
		const prefix = match[1] ?? "";
		const label = match[2]!;
		const entry = byLabel.get(label);
		if (entry === undefined) continue;
		const start = index + prefix.length;
		if (start > cursor) segments.push({ kind: "text", value: body.slice(cursor, start) });
		segments.push({ kind: "terminal", entry });
		matched.add(label);
		cursor = index + match[0].length;
	}
	if (cursor < body.length) segments.push({ kind: "text", value: body.slice(cursor) });
	const unmatched = entries.filter((entry) => !matched.has(entry.label));
	return { segments, unmatched };
}

export function formatPromptWithTerminalContexts(
	contexts: ReadonlyArray<TerminalContextItem>,
	userPrompt: string,
): string {
	const trimmed = userPrompt.trim();
	if (contexts.length === 0) return trimmed;
	const entries = contexts
		.map((item) => {
			const header = formatTerminalContextLabel(item);
			const safeText = item.text.replaceAll("</terminal_context>", "<\\/terminal_context>");
			const lines = safeText.split("\n").map((line, index) => {
				if (item.lineStart !== undefined) return `  ${item.lineStart + index} | ${line}`;
				return `  ${line}`;
			});
			return `- ${header}:\n${lines.join("\n")}`;
		})
		.join("\n\n");
	const block = `<terminal_context>\n${entries}\n</terminal_context>`;
	return trimmed.length === 0 ? block : `${trimmed}\n\n${block}`;
}
