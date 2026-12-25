import { isMac, type CommandWhen, type Region } from "@codeworksh/widget/view";
import { isEditableFocused, isImeComposing, isModalOrMenuOpen, isTerminalFocused } from "../lib/focus";

export interface ShortcutBinding {
	readonly id: string;
	readonly combo: string;
	/** Optional alternate combo (e.g. `alt+arrowleft` on Windows/Linux). */
	readonly altCombo?: string | undefined;
	readonly when?: CommandWhen;
	readonly allowInEditable?: boolean;
	/** Allow firing when focus is inside an interactive terminal surface (only explicit shell chords). */
	readonly allowInTerminal?: boolean;
	/** Allow firing even when a modal dialog/palette is open (e.g. Escape / palette toggle). */
	readonly allowInModal?: boolean;
	readonly run: (event: KeyboardEvent) => unknown;
}

export interface ShortcutContext {
	readonly region: Region;
	readonly editable: boolean;
	readonly hasSelection: boolean;
	readonly sessionActive: boolean;
}

interface ParsedCombo {
	readonly mod: boolean;
	readonly ctrl: boolean;
	readonly meta: boolean;
	readonly shift: boolean;
	readonly alt: boolean;
	readonly key: string;
}

const parsedCache = new Map<string, ParsedCombo>();

function parseCombo(combo: string): ParsedCombo {
	const cached = parsedCache.get(combo);
	if (cached !== undefined) return cached;
	const parts = combo.toLowerCase().split("+");
	let mod = false;
	let ctrl = false;
	let meta = false;
	let shift = false;
	let alt = false;
	let key = "";
	for (const part of parts) {
		if (part === "mod") mod = true;
		else if (part === "ctrl" || part === "control") ctrl = true;
		else if (part === "meta" || part === "cmd" || part === "command") meta = true;
		else if (part === "shift") shift = true;
		else if (part === "alt" || part === "option") alt = true;
		else key = part;
	}
	const parsed = { mod, ctrl, meta, shift, alt, key };
	parsedCache.set(combo, parsed);
	return parsed;
}

const CODE_FALLBACKS: Readonly<Record<string, string>> = {
	"\\": "Backslash",
	"`": "Backquote",
	",": "Comma",
	"[": "BracketLeft",
	"]": "BracketRight",
	tab: "Tab",
	enter: "Enter",
	escape: "Escape",
	arrowleft: "ArrowLeft",
	arrowright: "ArrowRight",
};

function matchesParsed(event: KeyboardEvent, parsed: ParsedCombo): boolean {
	const wantMeta = parsed.meta || (parsed.mod && isMac);
	const wantCtrl = parsed.ctrl || (parsed.mod && !isMac);
	if (event.metaKey !== wantMeta) return false;
	if (event.ctrlKey !== wantCtrl) return false;
	if (event.shiftKey !== parsed.shift) return false;
	if (event.altKey !== parsed.alt) return false;

	const eventKey = event.key.toLowerCase();
	if (eventKey === parsed.key) return true;
	if (parsed.key.length === 1 && parsed.key >= "a" && parsed.key <= "z") {
		return event.code === `Key${parsed.key.toUpperCase()}`;
	}
	if (parsed.key.length === 1 && parsed.key >= "0" && parsed.key <= "9") {
		return event.code === `Digit${parsed.key}`;
	}
	const fallbackCode = CODE_FALLBACKS[parsed.key];
	if (fallbackCode !== undefined) {
		return event.code === fallbackCode;
	}
	return false;
}

function matchesWhen(when: CommandWhen | undefined, ctx: ShortcutContext): boolean {
	if (when === undefined) return true;
	if (when.region !== undefined && when.region !== ctx.region) return false;
	if (when.editable !== undefined && when.editable !== ctx.editable) return false;
	if (when.hasSelection !== undefined && when.hasSelection !== ctx.hasSelection) return false;
	if (when.sessionActive !== undefined && when.sessionActive !== ctx.sessionActive) return false;
	return true;
}

/**
 * Single-listener LIFO Shortcut Dispatcher with:
 * - Pre-parsed combo cache (zero parsing per keystroke)
 * - Lazy context evaluation (readContext() runs ONLY when a combo matches!)
 * - IME composition guard, Shadow-DOM-aware editable focus check, and modal/dialog/menu isolation
 */
export class ShortcutDispatcher {
	private readonly bindings: Array<ShortcutBinding> = [];

	register(binding: ShortcutBinding): () => void {
		this.bindings.push(binding);
		return () => {
			const idx = this.bindings.lastIndexOf(binding);
			if (idx !== -1) this.bindings.splice(idx, 1);
		};
	}

	dispatch(
		event: KeyboardEvent,
		readContext: () => ShortcutContext,
		overrides: Readonly<Record<string, string>> = {},
	): boolean {
		if (isImeComposing(event)) return false;

		// Fast path: plain typing keys without modifiers (except Escape/F6) can never match shell bindings.
		const hasModifier = event.metaKey || event.ctrlKey || event.altKey;
		if (!hasModifier && event.key !== "Escape" && event.key !== "F6") return false;

		let modalOpen: boolean | undefined;
		let terminalFocused: boolean | undefined;
		let ctx: ShortcutContext | undefined;

		// LIFO order so the most specific / recently pushed scope wins.
		for (let i = this.bindings.length - 1; i >= 0; i--) {
			const binding = this.bindings[i]!;
			const effectiveCombo = overrides[binding.id] ?? binding.combo;
			if (!effectiveCombo) continue;

			const matched =
				matchesParsed(event, parseCombo(effectiveCombo)) ||
				(binding.altCombo !== undefined &&
					overrides[binding.id] === undefined &&
					matchesParsed(event, parseCombo(binding.altCombo)));
			if (!matched) continue;

			if (!binding.allowInTerminal) {
				terminalFocused ??= isTerminalFocused(event.target);
				if (terminalFocused) continue;
			}

			if (!binding.allowInModal) {
				modalOpen ??= isModalOrMenuOpen();
				if (modalOpen) return false;
			}

			ctx ??= readContext();
			if (!binding.allowInEditable && ctx.editable) continue;
			if (!matchesWhen(binding.when, ctx)) continue;

			event.preventDefault();
			event.stopPropagation();
			void binding.run(event);
			return true;
		}
		return false;
	}
}

export { isEditableFocused as isEditableTarget };

/** Formats a canonical shortcut (`mod+shift+t`) into platform glyphs (`⇧⌘T` / `Ctrl+Shift+T`). */
export function formatShortcut(combo: string): string {
	const parsed = parseCombo(combo);
	const keyMap: Record<string, string> = {
		enter: isMac ? "↩" : "Enter",
		escape: isMac ? "⎋" : "Esc",
		tab: isMac ? "⇥" : "Tab",
		arrowleft: "←",
		arrowright: "→",
		arrowup: "↑",
		arrowdown: "↓",
		backspace: isMac ? "⌫" : "Backspace",
		"\\": "\\",
		"`": "`",
		",": ",",
		"[": "[",
		"]": "]",
	};
	const keyLabel = keyMap[parsed.key] ?? parsed.key.toUpperCase();
	if (isMac) {
		const parts: Array<string> = [];
		if (parsed.ctrl) parts.push("⌃");
		if (parsed.alt) parts.push("⌥");
		if (parsed.shift) parts.push("⇧");
		if (parsed.meta || parsed.mod) parts.push("⌘");
		parts.push(keyLabel);
		return parts.join("");
	}
	const parts: Array<string> = [];
	if (parsed.ctrl || parsed.mod) parts.push("Ctrl");
	if (parsed.alt) parts.push("Alt");
	if (parsed.shift) parts.push("Shift");
	if (parsed.meta) parts.push("Super");
	parts.push(keyLabel);
	return parts.join("+");
}
