import { type CommandWhen, isMac, type Region } from "@codeworksh/widget/view";

export interface ShortcutContext {
	readonly region: Region;
	readonly editable: boolean;
	readonly hasSelection: boolean;
	readonly sessionActive: boolean;
}

export interface ShortcutBinding {
	readonly id: string;
	readonly combo: string;
	readonly when?: CommandWhen;
	readonly allowInEditable?: boolean;
	readonly run: (event: KeyboardEvent) => void;
}

interface ParsedCombo {
	readonly mod: boolean;
	readonly alt: boolean;
	readonly shift: boolean;
	readonly key: string;
}

function parseCombo(combo: string): ParsedCombo {
	const parts = combo
		.toLowerCase()
		.split("+")
		.map((p) => p.trim())
		.filter(Boolean);
	let mod = false;
	let alt = false;
	let shift = false;
	let key = "";
	for (const part of parts) {
		if (part === "mod" || part === "cmd" || part === "ctrl" || part === "cmdorctrl") mod = true;
		else if (part === "alt" || part === "opt" || part === "option") alt = true;
		else if (part === "shift") shift = true;
		else key = part;
	}
	return { mod, alt, shift, key };
}

function matchesEvent(parsed: ParsedCombo, event: KeyboardEvent): boolean {
	const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
	if (mod !== parsed.mod) return false;
	if (event.altKey !== parsed.alt) return false;
	if (event.shiftKey !== parsed.shift) return false;
	const eventKey = event.key.toLowerCase();
	if (eventKey === parsed.key) return true;
	// Handle shifted punctuation or macOS Option-modified keys (e.g. Option+Cmd+B produces "∫") via `event.code`.
	if (parsed.key.length === 1 && /^[a-z]$/.test(parsed.key)) {
		return event.code === `Key${parsed.key.toUpperCase()}`;
	}
	if (parsed.key.length === 1 && /^[0-9]$/.test(parsed.key)) {
		return event.code === `Digit${parsed.key}`;
	}
	if (parsed.key === "\\") return event.code === "Backslash";
	if (parsed.key === ",") return event.code === "Comma";
	if (parsed.key === "enter") return eventKey === "enter";
	return false;
}

export function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable) return true;
	const tag = target.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function matchesWhen(when: CommandWhen | undefined, ctx: ShortcutContext, allowInEditable: boolean): boolean {
	if (ctx.editable && !allowInEditable && when?.editable !== true) return false;
	if (when === undefined) return true;
	if (when.region !== undefined && when.region !== ctx.region) return false;
	if (when.editable !== undefined && when.editable !== ctx.editable) return false;
	if (when.hasSelection !== undefined && when.hasSelection !== ctx.hasSelection) return false;
	if (when.sessionActive !== undefined && when.sessionActive !== ctx.sessionActive) return false;
	return true;
}

export function formatShortcut(combo: string): string {
	const parsed = parseCombo(combo);
	const keyLabel =
		parsed.key === "enter" ? "↵" : parsed.key === "\\" ? "\\" : parsed.key === "," ? "," : parsed.key.toUpperCase();
	if (isMac) {
		return `${parsed.alt ? "⌥" : ""}${parsed.shift ? "⇧" : ""}${parsed.mod ? "⌘" : ""}${keyLabel}`;
	}
	const parts: Array<string> = [];
	if (parsed.mod) parts.push("Ctrl");
	if (parsed.alt) parts.push("Alt");
	if (parsed.shift) parts.push("Shift");
	parts.push(keyLabel);
	return parts.join("+");
}

/** Scoped LIFO keyboard shortcut dispatcher. Later registrations take priority. */
export class ShortcutDispatcher {
	private stack: Array<ShortcutBinding> = [];

	register(binding: ShortcutBinding): () => void {
		this.stack.push(binding);
		return () => {
			this.stack = this.stack.filter((b) => b !== binding);
		};
	}

	dispatch(event: KeyboardEvent, context: ShortcutContext, overrides?: Readonly<Record<string, string>>): boolean {
		for (let i = this.stack.length - 1; i >= 0; i--) {
			const binding = this.stack[i]!;
			const effectiveCombo = overrides?.[binding.id] ?? binding.combo;
			if (!effectiveCombo) continue;
			const parsed = parseCombo(effectiveCombo);
			if (!matchesEvent(parsed, event)) continue;
			if (!matchesWhen(binding.when, context, binding.allowInEditable === true)) continue;
			event.preventDefault();
			event.stopPropagation();
			binding.run(event);
			return true;
		}
		return false;
	}
}
