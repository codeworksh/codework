/**
 * Low-level wasm32 C ABI definitions for `libghostty-vt` 1.1.0 (`ghostty-vt.wasm`).
 * Verified against `ghostty_type_json()` schema 1.
 */

export const RESULT = {
	SUCCESS: 0,
	OUT_OF_MEMORY: -1,
	INVALID_VALUE: -2,
	OUT_OF_SPACE: -3,
	NO_VALUE: -4,
	IO_ERROR: -5,
	LIMIT_EXCEEDED: -6,
	REJECTED: -7,
	UNSUPPORTED: -8,
} as const;

export const TERMINAL_OPT = {
	USERDATA: 1,
	WRITE_PTY: 2,
	BELL: 3,
	TITLE_CHANGED: 6,
	COLOR_FOREGROUND: 12,
	COLOR_BACKGROUND: 13,
	COLOR_CURSOR: 14,
	COLOR_PALETTE: 15,
	SELECTION: 22,
	DEFAULT_CURSOR_STYLE: 23,
	DEFAULT_CURSOR_BLINK: 24,
	PWD_CHANGED: 26,
	SCROLLBACK_MAX_BYTES: 28,
	SCROLLBACK_MAX_LINES: 29,
} as const;

export const TERMINAL_DATA = {
	COLS: 1,
	ROWS: 2,
	CURSOR_X: 3,
	CURSOR_Y: 4,
	ACTIVE_SCREEN: 6,
	CURSOR_VISIBLE: 7,
	KITTY_KEYBOARD_FLAGS: 8,
	SCROLLBAR: 9,
	MOUSE_TRACKING: 11,
	TITLE: 12,
	PWD: 13,
	TOTAL_ROWS: 14,
	SCROLLBACK_ROWS: 15,
	SELECTION: 31,
	MODE: 37,
} as const;

export const SCROLL_VIEWPORT_TAG = {
	TOP: 0,
	BOTTOM: 1,
	DELTA: 2,
	ROW: 3,
} as const;

export const FORMATTER_OPT = {
	EMIT: 1,
	UNWRAP: 2,
	TRIM: 3,
	SELECTION: 4,
	EXTRAS: 5,
} as const;

export const FORMATTER_FORMAT = {
	PLAIN: 0,
	VT: 1,
	HTML: 2,
} as const;

/** All VT extras EXCEPT palette (`1 << 0`), so reattach snapshots never clobber the active UI skin palette. */
export const FORMATTER_EXTRAS_REATTACH = 0xffe;

export const RENDER_STATE_DATA = {
	COLS: 1,
	ROWS: 2,
	DIRTY: 3,
	ROW_ITERATOR: 4,
	CURSOR: 18,
	COLORS: 19,
} as const;

export const RENDER_STATE_ROW_DATA = {
	DIRTY: 1,
	CELLS: 3,
	SELECTION: 4,
	VIEWPORT_Y: 6,
} as const;

export const RENDER_STATE_ROW_CELLS_DATA = {
	RAW: 1,
	STYLE: 2,
	GRAPHEMES_LEN: 3,
	BG_COLOR: 5,
	FG_COLOR: 6,
	SELECTED: 7,
	GRAPHEMES_UTF8: 9,
} as const;

export const CELL_DATA = {
	CODEPOINT: 1,
	WIDE: 3,
} as const;

export const CELL_WIDE = {
	NARROW: 0,
	WIDE: 1,
	SPACER_TAIL: 2,
	SPACER_HEAD: 3,
} as const;

export const STYLE_FLAG = {
	BOLD: 1 << 0,
	ITALIC: 1 << 1,
	FAINT: 1 << 2,
	BLINK: 1 << 3,
	INVERSE: 1 << 4,
	INVISIBLE: 1 << 5,
	STRIKETHROUGH: 1 << 6,
	OVERLINE: 1 << 7,
	UNDERLINE_SHIFT: 8,
	UNDERLINE_MASK: 0x7 << 8,
} as const;

export const KEY_ACTION = {
	RELEASE: 0,
	PRESS: 1,
	REPEAT: 2,
} as const;

export const MODS = {
	SHIFT: 1 << 0,
	CTRL: 1 << 1,
	ALT: 1 << 2,
	SUPER: 1 << 3,
	CAPS_LOCK: 1 << 4,
	NUM_LOCK: 1 << 5,
} as const;

export const MOUSE_ACTION = {
	PRESS: 0,
	RELEASE: 1,
	MOTION: 2,
} as const;

export const MOUSE_BUTTON = {
	UNKNOWN: 0,
	LEFT: 1,
	RIGHT: 2,
	MIDDLE: 3,
	FOUR: 4,
	FIVE: 5,
} as const;

export const MOUSE_ENCODER_OPT = {
	SIZE: 3,
	ANY_BUTTON_PRESSED: 4,
	TRACK_LAST_CELL: 5,
} as const;

export const POINT_TAG = {
	ACTIVE: 0,
	VIEWPORT: 1,
	SCREEN: 2,
	HISTORY: 3,
} as const;

/** DEC private mode 2004 (bracketed paste): `value | (ansi ? 0x8000 : 0)`. */
export const MODE_BRACKETED_PASTE = 2004;

export const STRUCT_SIZE = {
	STRING: 8,
	BUFFER: 12,
	GRID_REF: 8,
	POINT: 24,
	SELECTION: 20,
	SCROLLBAR: 24,
	SCROLL_VIEWPORT: 24,
	RENDER_CURSOR: 20,
	RENDER_COLORS: 784,
	RENDER_ROW_SELECTION: 8,
	STYLE: 16,
	MOUSE_POSITION: 8,
	MOUSE_ENCODER_SIZE: 36,
	MODE_CONFIG: 4,
} as const;

/** W3C `KeyboardEvent.code` -> `GhosttyKey` enum value. */
export const W3C_CODE_TO_KEY: Readonly<Record<string, number>> = {
	Backquote: 1,
	Backslash: 2,
	BracketLeft: 3,
	BracketRight: 4,
	Comma: 5,
	Digit0: 6,
	Digit1: 7,
	Digit2: 8,
	Digit3: 9,
	Digit4: 10,
	Digit5: 11,
	Digit6: 12,
	Digit7: 13,
	Digit8: 14,
	Digit9: 15,
	Equal: 16,
	IntlBackslash: 17,
	IntlRo: 18,
	IntlYen: 19,
	KeyA: 20,
	KeyB: 21,
	KeyC: 22,
	KeyD: 23,
	KeyE: 24,
	KeyF: 25,
	KeyG: 26,
	KeyH: 27,
	KeyI: 28,
	KeyJ: 29,
	KeyK: 30,
	KeyL: 31,
	KeyM: 32,
	KeyN: 33,
	KeyO: 34,
	KeyP: 35,
	KeyQ: 36,
	KeyR: 37,
	KeyS: 38,
	KeyT: 39,
	KeyU: 40,
	KeyV: 41,
	KeyW: 42,
	KeyX: 43,
	KeyY: 44,
	KeyZ: 45,
	Minus: 46,
	Period: 47,
	Quote: 48,
	Semicolon: 49,
	Slash: 50,
	AltLeft: 51,
	AltRight: 52,
	Backspace: 53,
	CapsLock: 54,
	ContextMenu: 55,
	ControlLeft: 56,
	ControlRight: 57,
	Enter: 58,
	MetaLeft: 59,
	MetaRight: 60,
	ShiftLeft: 61,
	ShiftRight: 62,
	Space: 63,
	Tab: 64,
	Delete: 68,
	End: 69,
	Help: 70,
	Home: 71,
	Insert: 72,
	PageDown: 73,
	PageUp: 74,
	ArrowDown: 75,
	ArrowLeft: 76,
	ArrowRight: 77,
	ArrowUp: 78,
	NumLock: 79,
	Numpad0: 80,
	Numpad1: 81,
	Numpad2: 82,
	Numpad3: 83,
	Numpad4: 84,
	Numpad5: 85,
	Numpad6: 86,
	Numpad7: 87,
	Numpad8: 88,
	Numpad9: 89,
	NumpadAdd: 90,
	NumpadComma: 94,
	NumpadDecimal: 95,
	NumpadDivide: 96,
	NumpadEnter: 97,
	NumpadEqual: 98,
	NumpadMultiply: 104,
	NumpadSubtract: 107,
	Escape: 120,
	F1: 121,
	F2: 122,
	F3: 123,
	F4: 124,
	F5: 125,
	F6: 126,
	F7: 127,
	F8: 128,
	F9: 129,
	F10: 130,
	F11: 131,
	F12: 132,
};

/**
 * Minimal standard WebAssembly 1.0 module that imports `env.cb(i32, i32, i32, i32) -> void`
 * and re-exports it as `"f"`, allowing us to place JS callbacks into `__indirect_function_table`
 * without requiring experimental `WebAssembly.Function`.
 */
export const WRITE_PTY_TRAMPOLINE_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x01, 0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x00, 0x02,
	0x0a, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x02, 0x63, 0x62, 0x00, 0x00, 0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
]);

export interface WasmMemory {
	readonly buffer: ArrayBuffer;
}

export interface WasmTable {
	grow: (delta: number) => number;
	set: (index: number, value: unknown) => void;
}

export interface GhosttyExports {
	readonly memory: WasmMemory;
	readonly __indirect_function_table: WasmTable;
	readonly ghostty_sized_init: (ptr: number, size: number) => void;
	readonly ghostty_free: (allocator: number, ptr: number, len: number) => void;
	readonly ghostty_wasm_alloc: (len: number) => number;
	readonly ghostty_wasm_free: (ptr: number, len: number) => void;
	readonly ghostty_wasm_alloc_opaque: () => number;
	readonly ghostty_wasm_free_opaque: (slot: number) => void;
	readonly ghostty_wasm_take_opaque: (slot: number) => number;

	readonly ghostty_terminal_new: (allocator: number, out: number, cols: number, rows: number) => number;
	readonly ghostty_terminal_free: (term: number) => void;
	readonly ghostty_terminal_reset: (term: number) => void;
	readonly ghostty_terminal_resize: (term: number, cols: number, rows: number, cellW: number, cellH: number) => number;
	readonly ghostty_terminal_set: (term: number, opt: number, val: number) => number;
	readonly ghostty_terminal_get: (term: number, data: number, out: number) => number;
	readonly ghostty_terminal_vt_write: (term: number, data: number, len: number) => void;
	readonly ghostty_terminal_scroll_viewport: (term: number, behaviorPtr: number) => number;
	readonly ghostty_terminal_grid_ref: (term: number, pointPtr: number, outRefPtr: number) => number;
	readonly ghostty_terminal_select_word: (term: number, optsPtr: number, outSelPtr: number) => number;
	readonly ghostty_terminal_select_line: (term: number, optsPtr: number, outSelPtr: number) => number;

	readonly ghostty_formatter_terminal_new: (allocator: number, out: number, term: number) => number;
	readonly ghostty_formatter_set: (fmt: number, opt: number, val: number) => number;
	readonly ghostty_formatter_format_alloc: (fmt: number, allocator: number, outPtr: number, outLen: number) => number;
	readonly ghostty_formatter_free: (fmt: number) => void;

	readonly ghostty_render_state_new: (allocator: number, out: number) => number;
	readonly ghostty_render_state_free: (state: number) => void;
	readonly ghostty_render_state_update: (state: number, term: number) => number;
	readonly ghostty_render_state_clean: (state: number) => void;
	readonly ghostty_render_state_get: (state: number, data: number, out: number) => number;
	readonly ghostty_render_state_row_iterator_new: (allocator: number, out: number) => number;
	readonly ghostty_render_state_row_iterator_free: (iter: number) => void;
	readonly ghostty_render_state_row_iterator_next: (iter: number) => number;
	readonly ghostty_render_state_row_get: (iter: number, data: number, out: number) => number;
	readonly ghostty_render_state_row_cells_new: (allocator: number, out: number) => number;
	readonly ghostty_render_state_row_cells_free: (cells: number) => void;
	readonly ghostty_render_state_row_cells_next: (cells: number) => number;
	readonly ghostty_render_state_row_cells_get: (cells: number, data: number, out: number) => number;
	readonly ghostty_cell_get: (cellLo: bigint, data: number, out: number) => number;

	readonly ghostty_key_event_new: (allocator: number, out: number) => number;
	readonly ghostty_key_event_free: (ev: number) => void;
	readonly ghostty_key_event_set_action: (ev: number, action: number) => void;
	readonly ghostty_key_event_set_key: (ev: number, key: number) => void;
	readonly ghostty_key_event_set_mods: (ev: number, mods: number) => void;
	readonly ghostty_key_event_set_consumed_mods: (ev: number, mods: number) => void;
	readonly ghostty_key_event_set_composing: (ev: number, composing: number) => void;
	readonly ghostty_key_event_set_utf8: (ev: number, ptr: number, len: number) => void;
	readonly ghostty_key_event_set_unshifted_codepoint: (ev: number, cp: number) => void;
	readonly ghostty_key_encoder_new: (allocator: number, out: number) => number;
	readonly ghostty_key_encoder_free: (enc: number) => void;
	readonly ghostty_key_encoder_set_from_terminal: (enc: number, term: number) => void;
	readonly ghostty_key_encoder_encode: (
		enc: number,
		ev: number,
		buf: number,
		len: number,
		outWritten: number,
	) => number;

	readonly ghostty_mouse_event_new: (allocator: number, out: number) => number;
	readonly ghostty_mouse_event_free: (ev: number) => void;
	readonly ghostty_mouse_event_set_action: (ev: number, action: number) => number;
	readonly ghostty_mouse_event_set_button: (ev: number, button: number) => number;
	readonly ghostty_mouse_event_clear_button: (ev: number) => number;
	readonly ghostty_mouse_event_set_mods: (ev: number, mods: number) => number;
	readonly ghostty_mouse_event_set_position: (ev: number, posPtr: number) => number;
	readonly ghostty_mouse_encoder_new: (allocator: number, out: number) => number;
	readonly ghostty_mouse_encoder_free: (enc: number) => void;
	readonly ghostty_mouse_encoder_set: (enc: number, opt: number, val: number) => number;
	readonly ghostty_mouse_encoder_set_from_terminal: (enc: number, term: number) => void;
	readonly ghostty_mouse_encoder_reset: (enc: number) => void;
	readonly ghostty_mouse_encoder_encode: (
		enc: number,
		ev: number,
		buf: number,
		len: number,
		outWritten: number,
	) => number;

	readonly ghostty_paste_encode: (
		data: number,
		dataLen: number,
		bracketed: number,
		buf: number,
		bufLen: number,
		outWritten: number,
	) => number;
}
