/**
 * Official W3C `KeyboardEvent.code` -> `GhosttyKey` enum table (mirrors `ghostty/vt/key/event.h`),
 * plus OS remap resolution (e.g. CapsLock -> Escape), Numpad navigation variants, consumed-modifier
 * calculation, and unshifted codepoint lookup for Kitty keyboard protocol alternate keys.
 */

const GHOSTTY_KEYBOARD_CODES = [
	"Unidentified",
	"Backquote",
	"Backslash",
	"BracketLeft",
	"BracketRight",
	"Comma",
	"Digit0",
	"Digit1",
	"Digit2",
	"Digit3",
	"Digit4",
	"Digit5",
	"Digit6",
	"Digit7",
	"Digit8",
	"Digit9",
	"Equal",
	"IntlBackslash",
	"IntlRo",
	"IntlYen",
	"KeyA",
	"KeyB",
	"KeyC",
	"KeyD",
	"KeyE",
	"KeyF",
	"KeyG",
	"KeyH",
	"KeyI",
	"KeyJ",
	"KeyK",
	"KeyL",
	"KeyM",
	"KeyN",
	"KeyO",
	"KeyP",
	"KeyQ",
	"KeyR",
	"KeyS",
	"KeyT",
	"KeyU",
	"KeyV",
	"KeyW",
	"KeyX",
	"KeyY",
	"KeyZ",
	"Minus",
	"Period",
	"Quote",
	"Semicolon",
	"Slash",
	"AltLeft",
	"AltRight",
	"Backspace",
	"CapsLock",
	"ContextMenu",
	"ControlLeft",
	"ControlRight",
	"Enter",
	"MetaLeft",
	"MetaRight",
	"ShiftLeft",
	"ShiftRight",
	"Space",
	"Tab",
	"Convert",
	"KanaMode",
	"NonConvert",
	"Delete",
	"End",
	"Help",
	"Home",
	"Insert",
	"PageDown",
	"PageUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
	"ArrowUp",
	"NumLock",
	"Numpad0",
	"Numpad1",
	"Numpad2",
	"Numpad3",
	"Numpad4",
	"Numpad5",
	"Numpad6",
	"Numpad7",
	"Numpad8",
	"Numpad9",
	"NumpadAdd",
	"NumpadBackspace",
	"NumpadClear",
	"NumpadClearEntry",
	"NumpadComma",
	"NumpadDecimal",
	"NumpadDivide",
	"NumpadEnter",
	"NumpadEqual",
	"NumpadMemoryAdd",
	"NumpadMemoryClear",
	"NumpadMemoryRecall",
	"NumpadMemoryStore",
	"NumpadMemorySubtract",
	"NumpadMultiply",
	"NumpadParenLeft",
	"NumpadParenRight",
	"NumpadSubtract",
	"NumpadSeparator",
	"NumpadArrowUp",
	"NumpadArrowDown",
	"NumpadArrowRight",
	"NumpadArrowLeft",
	"NumpadBegin",
	"NumpadHome",
	"NumpadEnd",
	"NumpadInsert",
	"NumpadDelete",
	"NumpadPageUp",
	"NumpadPageDown",
	"Escape",
	"F1",
	"F2",
	"F3",
	"F4",
	"F5",
	"F6",
	"F7",
	"F8",
	"F9",
	"F10",
	"F11",
	"F12",
	"F13",
	"F14",
	"F15",
	"F16",
	"F17",
	"F18",
	"F19",
	"F20",
	"F21",
	"F22",
	"F23",
	"F24",
	"F25",
	"Fn",
	"FnLock",
	"PrintScreen",
	"ScrollLock",
	"Pause",
	"BrowserBack",
	"BrowserFavorites",
	"BrowserForward",
	"BrowserHome",
	"BrowserRefresh",
	"BrowserSearch",
	"BrowserStop",
	"Eject",
	"LaunchApp1",
	"LaunchApp2",
	"LaunchMail",
	"MediaPlayPause",
	"MediaSelect",
	"MediaStop",
	"MediaTrackNext",
	"MediaTrackPrevious",
	"Power",
	"Sleep",
	"AudioVolumeDown",
	"AudioVolumeMute",
	"AudioVolumeUp",
	"WakeUp",
	"Copy",
	"Cut",
	"Paste",
] as const;

const CODE_TO_KEY = new Map<string, number>(GHOSTTY_KEYBOARD_CODES.map((code, index) => [code, index]));

const NUMPAD_NAV_KEYS = new Map<string, number>(
	(
		[
			["ArrowDown", "NumpadArrowDown"],
			["ArrowLeft", "NumpadArrowLeft"],
			["ArrowRight", "NumpadArrowRight"],
			["ArrowUp", "NumpadArrowUp"],
			["Clear", "NumpadBegin"],
			["Delete", "NumpadDelete"],
			["End", "NumpadEnd"],
			["Home", "NumpadHome"],
			["Insert", "NumpadInsert"],
			["PageDown", "NumpadPageDown"],
			["PageUp", "NumpadPageUp"],
		] as const
	).map(([key, code]) => [key, CODE_TO_KEY.get(code) ?? 0]),
);

const US_SHIFTED_TO_UNSHIFTED = new Map<string, string>([
	["~", "`"],
	["!", "1"],
	["@", "2"],
	["#", "3"],
	["$", "4"],
	["%", "5"],
	["^", "6"],
	["&", "7"],
	["*", "8"],
	["(", "9"],
	[")", "0"],
	["_", "-"],
	["+", "="],
	["{", "["],
	["}", "]"],
	["|", "\\"],
	[":", ";"],
	['"', "'"],
	["<", ","],
	[">", "."],
	["?", "/"],
]);

const isSingleCodePoint = (s: string): boolean => {
	if (s.length === 0 || s.length > 2) return false;
	const cp = s.codePointAt(0);
	if (cp === undefined) return false;
	return s.length === (cp > 0xffff ? 2 : 1);
};

/** Resolves `GhosttyKey` honoring OS remaps (e.g. CapsLock -> Escape) and NumLock-off keypad nav keys. */
export function resolveGhosttyKey(code: string, key?: string): number {
	if (key !== undefined && key.length > 0) {
		if (code.startsWith("Numpad")) {
			const nav = NUMPAD_NAV_KEYS.get(key);
			if (nav !== undefined && nav !== 0) return nav;
		} else {
			const mapped = CODE_TO_KEY.get(key);
			if (mapped !== undefined && mapped !== 0) return mapped;
		}
	}
	return CODE_TO_KEY.get(code) ?? 0;
}

/** Computes modifiers consumed in producing a character (macOS Option composes characters too). */
export function computeConsumedMods(input: {
	readonly key?: string | undefined;
	readonly ctrlKey?: boolean | undefined;
	readonly metaKey?: boolean | undefined;
	readonly shiftKey?: boolean | undefined;
	readonly altKey?: boolean | undefined;
	readonly isMac?: boolean | undefined;
}): number {
	if (input.ctrlKey || input.metaKey || input.key === undefined || !isSingleCodePoint(input.key)) return 0;
	if (input.altKey && !input.isMac) return 0;
	return (input.shiftKey ? 1 : 0) | (input.altKey ? 1 << 2 : 0);
}

/** Computes the unshifted codepoint for Kitty keyboard protocol alternate-key reporting. */
export function computeUnshiftedCodepoint(input: {
	readonly key?: string | undefined;
	readonly shiftKey?: boolean | undefined;
	readonly layoutKey?: string | undefined;
}): number {
	if (input.key === undefined || !isSingleCodePoint(input.key)) return 0;
	if (input.layoutKey !== undefined && isSingleCodePoint(input.layoutKey)) {
		return input.layoutKey.codePointAt(0) ?? 0;
	}
	if (/^[A-Z]$/.test(input.key)) return input.key.charCodeAt(0) + 32;
	if (input.shiftKey) {
		const unshifted = US_SHIFTED_TO_UNSHIFTED.get(input.key);
		if (unshifted !== undefined) return unshifted.codePointAt(0) ?? 0;
		const lower = input.key.toLowerCase();
		if (lower !== input.key && isSingleCodePoint(lower)) return lower.codePointAt(0) ?? 0;
		return 0;
	}
	return input.key.codePointAt(0) ?? 0;
}
