import {
	CELL_DATA,
	CELL_WIDE,
	FOCUS_EVENT,
	FORMATTER_EXTRAS_REATTACH,
	FORMATTER_FORMAT,
	FORMATTER_OPT,
	type GhosttyExports,
	KEY_ACTION,
	MODE_APP_CURSOR,
	MODE_BRACKETED_PASTE,
	MODE_FOCUS_REPORTING,
	MODS,
	MOUSE_ACTION,
	MOUSE_BUTTON,
	MOUSE_ENCODER_OPT,
	POINT_TAG,
	RENDER_STATE_DATA,
	RENDER_STATE_ROW_CELLS_DATA,
	RENDER_STATE_ROW_DATA,
	RESULT,
	ROW_DATA,
	SCROLL_VIEWPORT_TAG,
	SEARCH_DATA,
	SEARCH_OPT,
	STRUCT_SIZE,
	STYLE_FLAG,
	TERMINAL_DATA,
	TERMINAL_OPT,
	WRITE_PTY_TRAMPOLINE_WASM,
} from "./abi.ts";
import { computeConsumedMods, computeUnshiftedCodepoint, resolveGhosttyKey } from "./keycodes.ts";

export { CELL_WIDE, STYLE_FLAG };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

export interface RgbColor {
	readonly r: number;
	readonly g: number;
	readonly b: number;
}

export interface VtPaletteConfig {
	readonly foreground: RgbColor;
	readonly background: RgbColor;
	readonly cursor?: RgbColor | undefined;
	/** ANSI 0..15 (or full 0..255) colors overriding Ghostty defaults. */
	readonly palette?: ReadonlyArray<RgbColor> | undefined;
}

export interface VtScrollbar {
	readonly total: number;
	readonly offset: number;
	readonly len: number;
}

export interface VtCursor {
	readonly visible: boolean;
	readonly blinking: boolean;
	readonly inViewport: boolean;
	readonly x: number;
	readonly y: number;
	readonly wideTail: boolean;
	readonly style: "bar" | "block" | "underline" | "hollow";
}

export interface VtCell {
	readonly col: number;
	readonly text: string;
	readonly wide: 0 | 1 | 2 | 3;
	readonly fg: RgbColor | null;
	readonly bg: RgbColor | null;
	readonly flags: number;
	readonly underline: number;
	readonly selected: boolean;
	readonly searchMatch?: "match" | "active";
}

export interface VtRow {
	readonly y: number;
	readonly dirty: boolean;
	readonly wrapsToNext: boolean;
	readonly isWrapContinuation: boolean;
	readonly cells: ReadonlyArray<VtCell>;
}

export interface VtFrame {
	readonly dirty: "none" | "partial" | "full";
	readonly cols: number;
	readonly rows: number;
	readonly background: RgbColor;
	readonly foreground: RgbColor;
	readonly cursorColor: RgbColor | null;
	readonly cursor: VtCursor;
	readonly lines: ReadonlyArray<VtRow>;
	readonly searchResult?: VtSearchResult | undefined;
}

export interface VtKeyInput {
	readonly action?: "press" | "repeat" | "release" | undefined;
	readonly code: string;
	readonly key?: string | undefined;
	readonly ctrlKey?: boolean | undefined;
	readonly shiftKey?: boolean | undefined;
	readonly altKey?: boolean | undefined;
	readonly metaKey?: boolean | undefined;
	readonly composing?: boolean | undefined;
	readonly isMac?: boolean | undefined;
	/** Unshifted key reported by `navigator.keyboard.getLayoutMap().get(code)` when available. */
	readonly layoutKey?: string | undefined;
}

export interface VtMouseInput {
	readonly action: "press" | "release" | "motion";
	readonly button: "none" | "left" | "right" | "middle" | "wheelUp" | "wheelDown";
	readonly x: number;
	readonly y: number;
	readonly screenWidth: number;
	readonly screenHeight: number;
	readonly cellWidth: number;
	readonly cellHeight: number;
	readonly ctrlKey?: boolean | undefined;
	readonly shiftKey?: boolean | undefined;
	readonly altKey?: boolean | undefined;
	readonly metaKey?: boolean | undefined;
	readonly anyButtonPressed?: boolean | undefined;
}

export interface VtCreateOptions {
	readonly cols: number;
	readonly rows: number;
	/** Max scrollback lines (default: 10,000). */
	readonly scrollbackLines?: number | undefined;
	/** Called when the VT engine emits a PTY reply (e.g. DSR 6n / DA1 / OSC color query). */
	readonly onPtyWrite?: ((bytes: Uint8Array) => void) | undefined;
}

export interface VtSearchResult {
	readonly total: number;
	readonly selectedIndex: number | null;
}

export interface VtRenderState {
	/** `cursorDirty` repaints the cursor row (e.g. a blink) without forcing a full frame. */
	readonly update: (forceAll?: boolean, extraDirtyRow?: number | null, cursorDirty?: boolean) => VtFrame;
	readonly clean: () => void;
	readonly dispose: () => void;
}

export interface VtSelection {
	readonly text: string;
	readonly rowsText: string;
	readonly startCol: number;
	readonly startRow: number;
	readonly endCol: number;
	readonly endRow: number;
}

export interface VtTerminal {
	readonly cols: number;
	readonly rows: number;
	readonly write: (bytes: Uint8Array) => void;
	readonly resize: (cols: number, rows: number, cellWidthPx?: number, cellHeightPx?: number) => void;
	/** Clears scrollback + visible screen while preserving active terminal modes. */
	readonly clear: () => void;
	/** Hard-resets terminal state, modes, and screen. */
	readonly reset: () => void;
	/** Serializes authoritative screen + scrollback (`"vt"` preserves modes/cursor without clobbering palette). */
	readonly format: (
		emit: "vt" | "plain",
		options?: { readonly unwrap?: boolean; readonly trim?: boolean },
	) => Uint8Array;
	readonly getTitle: () => string;
	readonly getPwd: () => string;
	readonly getScrollbar: () => VtScrollbar;
	readonly isAlternateScreen: () => boolean;
	readonly isApplicationCursor: () => boolean;
	readonly isMouseTracking: () => boolean;
	readonly isBracketedPaste: () => boolean;
	readonly scrollViewport: (
		target:
			| { readonly tag: "top" }
			| { readonly tag: "bottom" }
			| { readonly tag: "delta"; readonly delta: number }
			| { readonly tag: "row"; readonly row: number },
	) => void;
	readonly setColors: (colors: VtPaletteConfig) => void;
	readonly selectRange: (startCol: number, startRow: number, endCol: number, endRow: number) => boolean;
	readonly selectWord: (col: number, row: number) => boolean;
	readonly selectLine: (col: number, row: number) => boolean;
	readonly selectAll: () => boolean;
	readonly clearSelection: () => void;
	readonly getSelectedText: () => string;
	readonly getSelection: () => VtSelection | null;
	readonly hyperlinkAt: (col: number, row: number) => string | null;
	readonly search: (needle: string, direction?: "next" | "prev") => VtSearchResult;
	readonly clearSearch: () => void;
	readonly encodeFocus: (focused: boolean) => Uint8Array;
	readonly encodeKey: (input: VtKeyInput) => Uint8Array;
	readonly encodeMouse: (input: VtMouseInput) => Uint8Array;
	readonly encodePaste: (text: string) => Uint8Array;
	readonly createRenderState: () => VtRenderState;
	readonly dispose: () => void;
}

export interface VtEngine {
	readonly createTerminal: (options: VtCreateOptions) => VtTerminal;
}

const CLEAR_SEQ = utf8Encoder.encode("\x1b[3J\x1b[2J\x1b[H");
const EMPTY_BYTES = new Uint8Array(0);

const check = (result: number, op: string): void => {
	if (result !== RESULT.SUCCESS) {
		throw new Error(`libghostty-vt ${op} failed with code ${result}`);
	}
};

const cursorStyleFrom = (raw: number): VtCursor["style"] => {
	switch (raw) {
		case 0:
			return "bar";
		case 2:
			return "underline";
		case 3:
			return "hollow";
		default:
			return "block";
	}
};

const modsFrom = (input: {
	readonly ctrlKey?: boolean | undefined;
	readonly shiftKey?: boolean | undefined;
	readonly altKey?: boolean | undefined;
	readonly metaKey?: boolean | undefined;
}): number =>
	(input.shiftKey ? MODS.SHIFT : 0) |
	(input.ctrlKey ? MODS.CTRL : 0) |
	(input.altKey ? MODS.ALT : 0) |
	(input.metaKey ? MODS.SUPER : 0);

const mouseButtonFrom = (button: VtMouseInput["button"]): number => {
	switch (button) {
		case "left":
			return MOUSE_BUTTON.LEFT;
		case "right":
			return MOUSE_BUTTON.RIGHT;
		case "middle":
			return MOUSE_BUTTON.MIDDLE;
		case "wheelUp":
			return MOUSE_BUTTON.FOUR;
		case "wheelDown":
			return MOUSE_BUTTON.FIVE;
		default:
			return MOUSE_BUTTON.UNKNOWN;
	}
};

interface WasmModule {}
interface WasmInstance {
	readonly exports: Record<string, unknown>;
}
type WasmBytes = Uint8Array | ArrayBuffer;

interface WasmNamespace {
	readonly Module: new (bytes: WasmBytes) => WasmModule;
	readonly Instance: new (module: WasmModule, imports?: Record<string, Record<string, unknown>>) => WasmInstance;
	readonly compile: (bytes: WasmBytes) => Promise<WasmModule>;
}

const getWasm = (): WasmNamespace => (globalThis as unknown as { readonly WebAssembly: WasmNamespace }).WebAssembly;

let cachedTrampolineModule: WasmModule | undefined;

/**
 * Compile `libghostty-vt` 1.1.0 WASM once and return an engine that gives every terminal its own
 * isolated `WebAssembly.Instance`. Because WASM linear memory never shrinks, per-terminal
 * instances ensure closing a terminal allows GC to reclaim 100% of its scrollback memory.
 */
export async function loadVt(wasmBytes: Uint8Array | ArrayBuffer): Promise<VtEngine> {
	const wasm = getWasm();
	const buffer = wasmBytes instanceof ArrayBuffer ? wasmBytes : wasmBytes.slice().buffer;
	const compiledModule = await wasm.compile(buffer);
	cachedTrampolineModule ??= new wasm.Module(WRITE_PTY_TRAMPOLINE_WASM);

	const createTerminal = (options: VtCreateOptions): VtTerminal => {
		const instance = new wasm.Instance(compiledModule, {});
		const ex = instance.exports as unknown as GhosttyExports;

		let cachedBuf: ArrayBuffer | null = null;
		let cachedLen = 0;
		let cachedU8 = new Uint8Array(0);
		let cachedDv = new DataView(new ArrayBuffer(0));

		const mem = () => {
			const b = ex.memory.buffer;
			if (b !== cachedBuf || b.byteLength !== cachedLen) {
				cachedBuf = b;
				cachedLen = b.byteLength;
				cachedU8 = new Uint8Array(b);
				cachedDv = new DataView(b);
			}
			return { u8: cachedU8, dv: cachedDv };
		};

		const alloc = (len: number): number => {
			const ptr = ex.ghostty_wasm_alloc(len);
			if (ptr === 0 && len > 0) throw new Error(`libghostty-vt out of memory (${len} bytes)`);
			return ptr;
		};

		let curCols = Math.max(2, Math.min(65535, Math.floor(options.cols)));
		let curRows = Math.max(1, Math.min(65535, Math.floor(options.rows)));
		let disposed = false;

		const slot = ex.ghostty_wasm_alloc_opaque();
		if (slot === 0) throw new Error("libghostty-vt out of memory allocating opaque slot");

		let term = 0;
		let keyEncoder = 0;
		let keyEvent = 0;
		let mouseEncoder = 0;
		let mouseEvent = 0;
		let searchHandle = 0;
		let lastSearchNeedle = "";
		let highlights: { marks: Uint8Array; result: VtSearchResult } | undefined;

		try {
			check(ex.ghostty_terminal_new(0, slot, curCols, curRows), "terminal_new");
			term = ex.ghostty_wasm_take_opaque(slot);

			const scrollLines = options.scrollbackLines ?? 10_000;
			const u32Ptr = alloc(4);
			try {
				mem().dv.setUint32(u32Ptr, scrollLines, true);
				ex.ghostty_terminal_set(term, TERMINAL_OPT.SCROLLBACK_MAX_LINES, u32Ptr);
			} finally {
				ex.ghostty_wasm_free(u32Ptr, 4);
			}

			if (options.onPtyWrite !== undefined) {
				const onPtyWrite = options.onPtyWrite;
				const trampoline = new wasm.Instance(cachedTrampolineModule!, {
					env: {
						cb(_termHandle: number, _userdata: number, ptr: number, len: number) {
							if (disposed || len === 0) return;
							onPtyWrite(mem().u8.slice(ptr, ptr + len));
						},
					},
				});
				const writePtyFnIdx = ex.__indirect_function_table.grow(1);
				ex.__indirect_function_table.set(writePtyFnIdx, trampoline.exports.f as CallableFunction);
				check(ex.ghostty_terminal_set(term, TERMINAL_OPT.WRITE_PTY, writePtyFnIdx), "terminal_set(WRITE_PTY)");
			}

			check(ex.ghostty_key_encoder_new(0, slot), "key_encoder_new");
			keyEncoder = ex.ghostty_wasm_take_opaque(slot);
			check(ex.ghostty_key_event_new(0, slot), "key_event_new");
			keyEvent = ex.ghostty_wasm_take_opaque(slot);
			check(ex.ghostty_mouse_encoder_new(0, slot), "mouse_encoder_new");
			mouseEncoder = ex.ghostty_wasm_take_opaque(slot);
			check(ex.ghostty_mouse_event_new(0, slot), "mouse_event_new");
			mouseEvent = ex.ghostty_wasm_take_opaque(slot);

			const boolPtr = alloc(1);
			try {
				mem().u8[boolPtr] = 1;
				ex.ghostty_mouse_encoder_set(mouseEncoder, MOUSE_ENCODER_OPT.TRACK_LAST_CELL, boolPtr);
			} finally {
				ex.ghostty_wasm_free(boolPtr, 1);
			}
		} catch (error) {
			if (mouseEvent !== 0) ex.ghostty_mouse_event_free(mouseEvent);
			if (mouseEncoder !== 0) ex.ghostty_mouse_encoder_free(mouseEncoder);
			if (keyEvent !== 0) ex.ghostty_key_event_free(keyEvent);
			if (keyEncoder !== 0) ex.ghostty_key_encoder_free(keyEncoder);
			if (term !== 0) ex.ghostty_terminal_free(term);
			ex.ghostty_wasm_free_opaque(slot);
			throw error;
		}

		const assertLive = () => {
			if (disposed) throw new Error("VtTerminal has been disposed");
		};

		const readString = (dataKey: number): string => {
			const out = alloc(STRUCT_SIZE.STRING);
			try {
				const res = ex.ghostty_terminal_get(term, dataKey, out);
				if (res === RESULT.NO_VALUE) return "";
				check(res, `terminal_get(${dataKey})`);
				const { u8, dv } = mem();
				const ptr = dv.getUint32(out, true);
				const len = dv.getUint32(out + 4, true);
				return len === 0 ? "" : utf8Decoder.decode(u8.subarray(ptr, ptr + len));
			} finally {
				ex.ghostty_wasm_free(out, STRUCT_SIZE.STRING);
			}
		};

		const isModeEnabled = (mode: number): boolean => {
			assertLive();
			const cfg = alloc(STRUCT_SIZE.MODE_CONFIG);
			try {
				const { dv, u8 } = mem();
				dv.setUint16(cfg, mode, true);
				u8[cfg + 2] = 0;
				const res = ex.ghostty_terminal_get(term, TERMINAL_DATA.MODE, cfg);
				if (res !== RESULT.SUCCESS) return false;
				return mem().u8[cfg + 2] !== 0;
			} finally {
				ex.ghostty_wasm_free(cfg, STRUCT_SIZE.MODE_CONFIG);
			}
		};

		const write = (bytes: Uint8Array) => {
			assertLive();
			if (bytes.byteLength === 0) return;
			const ptr = alloc(bytes.byteLength);
			try {
				mem().u8.set(bytes, ptr);
				ex.ghostty_terminal_vt_write(term, ptr, bytes.byteLength);
				highlights = undefined;
			} finally {
				ex.ghostty_wasm_free(ptr, bytes.byteLength);
			}
		};

		const resize = (cols: number, rows: number, cellWidthPx = 8, cellHeightPx = 16) => {
			assertLive();
			const nextCols = Math.max(2, Math.min(65535, Math.floor(cols)));
			const nextRows = Math.max(1, Math.min(65535, Math.floor(rows)));
			check(
				ex.ghostty_terminal_resize(
					term,
					nextCols,
					nextRows,
					Math.max(1, Math.round(cellWidthPx)),
					Math.max(1, Math.round(cellHeightPx)),
				),
				"terminal_resize",
			);
			curCols = nextCols;
			curRows = nextRows;
			highlights = undefined;
		};

		const format = (
			emit: "vt" | "plain",
			fmtOptions?: { readonly unwrap?: boolean; readonly trim?: boolean; readonly selectionPtr?: number },
		): Uint8Array => {
			assertLive();
			check(ex.ghostty_formatter_terminal_new(0, slot, term), "formatter_terminal_new");
			const fmt = ex.ghostty_wasm_take_opaque(slot);
			const valPtr = alloc(4);
			const outPtr = alloc(4);
			const outLen = alloc(4);
			try {
				mem().dv.setInt32(valPtr, emit === "vt" ? FORMATTER_FORMAT.VT : FORMATTER_FORMAT.PLAIN, true);
				check(ex.ghostty_formatter_set(fmt, FORMATTER_OPT.EMIT, valPtr), "formatter_set(EMIT)");
				if (emit === "vt") {
					mem().dv.setUint32(valPtr, FORMATTER_EXTRAS_REATTACH, true);
					check(ex.ghostty_formatter_set(fmt, FORMATTER_OPT.EXTRAS, valPtr), "formatter_set(EXTRAS)");
					// Preserve trailing empty viewport rows so CSI cursor positioning lands on the exact row on reattach.
					if (fmtOptions?.trim === undefined) {
						mem().u8[valPtr] = 0;
						check(ex.ghostty_formatter_set(fmt, FORMATTER_OPT.TRIM, valPtr), "formatter_set(TRIM)");
					}
				}
				if (fmtOptions?.unwrap !== undefined) {
					mem().u8[valPtr] = fmtOptions.unwrap ? 1 : 0;
					check(ex.ghostty_formatter_set(fmt, FORMATTER_OPT.UNWRAP, valPtr), "formatter_set(UNWRAP)");
				}
				if (fmtOptions?.trim !== undefined) {
					mem().u8[valPtr] = fmtOptions.trim ? 1 : 0;
					check(ex.ghostty_formatter_set(fmt, FORMATTER_OPT.TRIM, valPtr), "formatter_set(TRIM)");
				}
				if (fmtOptions?.selectionPtr !== undefined) {
					check(
						ex.ghostty_formatter_set(fmt, FORMATTER_OPT.SELECTION, fmtOptions.selectionPtr),
						"formatter_set(SELECTION)",
					);
				}
				check(ex.ghostty_formatter_format_alloc(fmt, 0, outPtr, outLen), "formatter_format_alloc");
				const { u8, dv } = mem();
				const ptr = dv.getUint32(outPtr, true);
				const len = dv.getUint32(outLen, true);
				if (ptr === 0 || len === 0) return EMPTY_BYTES;
				const copy = u8.slice(ptr, ptr + len);
				ex.ghostty_free(0, ptr, len);
				return copy;
			} finally {
				ex.ghostty_wasm_free(valPtr, 4);
				ex.ghostty_wasm_free(outPtr, 4);
				ex.ghostty_wasm_free(outLen, 4);
				ex.ghostty_formatter_free(fmt);
			}
		};

		const getBool = (key: number): boolean => {
			assertLive();
			const out = alloc(1);
			try {
				check(ex.ghostty_terminal_get(term, key, out), `terminal_get(${key})`);
				return mem().u8[out] !== 0;
			} finally {
				ex.ghostty_wasm_free(out, 1);
			}
		};

		const getScrollbar = (): VtScrollbar => {
			assertLive();
			const out = alloc(STRUCT_SIZE.SCROLLBAR);
			try {
				check(ex.ghostty_terminal_get(term, TERMINAL_DATA.SCROLLBAR, out), "terminal_get(SCROLLBAR)");
				const { dv } = mem();
				return {
					total: Number(dv.getBigUint64(out, true)),
					offset: Number(dv.getBigUint64(out + 8, true)),
					len: Number(dv.getBigUint64(out + 16, true)),
				};
			} finally {
				ex.ghostty_wasm_free(out, STRUCT_SIZE.SCROLLBAR);
			}
		};

		const scrollViewport: VtTerminal["scrollViewport"] = (target) => {
			assertLive();
			const ptr = alloc(STRUCT_SIZE.SCROLL_VIEWPORT);
			try {
				const { u8, dv } = mem();
				u8.fill(0, ptr, ptr + STRUCT_SIZE.SCROLL_VIEWPORT);
				if (target.tag === "top") {
					dv.setInt32(ptr, SCROLL_VIEWPORT_TAG.TOP, true);
				} else if (target.tag === "bottom") {
					dv.setInt32(ptr, SCROLL_VIEWPORT_TAG.BOTTOM, true);
				} else if (target.tag === "delta") {
					dv.setInt32(ptr, SCROLL_VIEWPORT_TAG.DELTA, true);
					dv.setInt32(ptr + 8, Math.trunc(target.delta), true);
				} else {
					dv.setInt32(ptr, SCROLL_VIEWPORT_TAG.ROW, true);
					dv.setUint32(ptr + 8, Math.max(0, Math.trunc(target.row)), true);
				}
				ex.ghostty_terminal_scroll_viewport(term, ptr);
				highlights = undefined;
			} finally {
				ex.ghostty_wasm_free(ptr, STRUCT_SIZE.SCROLL_VIEWPORT);
			}
		};

		const setColors = (colors: VtPaletteConfig) => {
			assertLive();
			const rgb = alloc(3);
			try {
				const writeRgb = (opt: number, c: RgbColor) => {
					const { u8 } = mem();
					u8[rgb] = c.r;
					u8[rgb + 1] = c.g;
					u8[rgb + 2] = c.b;
					check(ex.ghostty_terminal_set(term, opt, rgb), `terminal_set(${opt})`);
				};
				writeRgb(TERMINAL_OPT.COLOR_FOREGROUND, colors.foreground);
				writeRgb(TERMINAL_OPT.COLOR_BACKGROUND, colors.background);
				if (colors.cursor !== undefined) {
					writeRgb(TERMINAL_OPT.COLOR_CURSOR, colors.cursor);
				}
			} finally {
				ex.ghostty_wasm_free(rgb, 3);
			}

			if (colors.palette !== undefined && colors.palette.length > 0) {
				const palPtr = alloc(256 * 3);
				try {
					check(ex.ghostty_terminal_get(term, 21 /* COLOR_PALETTE */, palPtr), "terminal_get(COLOR_PALETTE)");
					const { u8 } = mem();
					const limit = Math.min(256, colors.palette.length);
					for (let i = 0; i < limit; i++) {
						const c = colors.palette[i]!;
						u8[palPtr + i * 3] = c.r;
						u8[palPtr + i * 3 + 1] = c.g;
						u8[palPtr + i * 3 + 2] = c.b;
					}
					check(ex.ghostty_terminal_set(term, TERMINAL_OPT.COLOR_PALETTE, palPtr), "terminal_set(COLOR_PALETTE)");
				} finally {
					ex.ghostty_wasm_free(palPtr, 256 * 3);
				}
			}
		};

		const fillViewportPoint = (ptPtr: number, col: number, row: number) => {
			const { u8, dv } = mem();
			u8.fill(0, ptPtr, ptPtr + STRUCT_SIZE.POINT);
			dv.setInt32(ptPtr, POINT_TAG.VIEWPORT, true);
			dv.setUint16(ptPtr + 8, Math.max(0, Math.min(curCols - 1, col)), true);
			dv.setUint32(ptPtr + 12, Math.max(0, Math.min(curRows - 1, row)), true);
		};

		const selectRange = (startCol: number, startRow: number, endCol: number, endRow: number): boolean => {
			assertLive();
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			try {
				fillViewportPoint(ptPtr, startCol, startRow);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, selPtr) !== RESULT.SUCCESS) return false;
				fillViewportPoint(ptPtr, endCol, endRow);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, selPtr + STRUCT_SIZE.GRID_REF) !== RESULT.SUCCESS)
					return false;
				mem().u8[selPtr + 16] = 0;
				return ex.ghostty_terminal_set(term, TERMINAL_OPT.SELECTION, selPtr) === RESULT.SUCCESS;
			} finally {
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
			}
		};

		const selectWord = (col: number, row: number): boolean => {
			assertLive();
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			const optsPtr = alloc(STRUCT_SIZE.SELECT_WORD_OPTIONS);
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			try {
				mem().u8.fill(0, optsPtr, optsPtr + STRUCT_SIZE.SELECT_WORD_OPTIONS);
				ex.ghostty_sized_init(optsPtr, STRUCT_SIZE.SELECT_WORD_OPTIONS);
				fillViewportPoint(ptPtr, col, row);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, optsPtr + 4) !== RESULT.SUCCESS) return false;
				if (ex.ghostty_terminal_select_word(term, optsPtr, selPtr) !== RESULT.SUCCESS) return false;
				return ex.ghostty_terminal_set(term, TERMINAL_OPT.SELECTION, selPtr) === RESULT.SUCCESS;
			} finally {
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
				ex.ghostty_wasm_free(optsPtr, STRUCT_SIZE.SELECT_WORD_OPTIONS);
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
			}
		};

		const selectLine = (col: number, row: number): boolean => {
			assertLive();
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			const optsPtr = alloc(STRUCT_SIZE.SELECT_LINE_OPTIONS);
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			try {
				mem().u8.fill(0, optsPtr, optsPtr + STRUCT_SIZE.SELECT_LINE_OPTIONS);
				ex.ghostty_sized_init(optsPtr, STRUCT_SIZE.SELECT_LINE_OPTIONS);
				fillViewportPoint(ptPtr, col, row);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, optsPtr + 4) !== RESULT.SUCCESS) return false;
				if (ex.ghostty_terminal_select_line(term, optsPtr, selPtr) !== RESULT.SUCCESS) return false;
				return ex.ghostty_terminal_set(term, TERMINAL_OPT.SELECTION, selPtr) === RESULT.SUCCESS;
			} finally {
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
				ex.ghostty_wasm_free(optsPtr, STRUCT_SIZE.SELECT_LINE_OPTIONS);
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
			}
		};

		const selectAll = (): boolean => {
			assertLive();
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			try {
				if (ex.ghostty_terminal_select_all(term, selPtr) !== RESULT.SUCCESS) return false;
				return ex.ghostty_terminal_set(term, TERMINAL_OPT.SELECTION, selPtr) === RESULT.SUCCESS;
			} finally {
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
			}
		};

		const clearSelection = () => {
			assertLive();
			ex.ghostty_terminal_set(term, TERMINAL_OPT.SELECTION, 0);
		};

		const getSelectedText = (): string => {
			assertLive();
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			try {
				const res = ex.ghostty_terminal_get(term, TERMINAL_DATA.SELECTION, selPtr);
				if (res !== RESULT.SUCCESS) return "";
				const bytes = format("plain", { unwrap: true, trim: true, selectionPtr: selPtr });
				return bytes.byteLength === 0 ? "" : utf8Decoder.decode(bytes);
			} finally {
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
			}
		};

		const getSelection = (): VtSelection | null => {
			assertLive();
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			try {
				if (ex.ghostty_terminal_get(term, TERMINAL_DATA.SELECTION, selPtr) !== RESULT.SUCCESS) return null;
				const bytes = format("plain", { unwrap: true, trim: true, selectionPtr: selPtr });
				const text = bytes.byteLength === 0 ? "" : utf8Decoder.decode(bytes);
				if (text.length === 0) return null;
				const rowBytes = format("plain", { unwrap: false, trim: false, selectionPtr: selPtr });
				const rowsText = rowBytes.byteLength === 0 ? "" : utf8Decoder.decode(rowBytes);
				if (ex.ghostty_terminal_point_from_grid_ref(term, selPtr, POINT_TAG.SCREEN, ptPtr) !== RESULT.SUCCESS) {
					return null;
				}
				const aCol = mem().dv.getUint16(ptPtr, true);
				const aRow = mem().dv.getUint32(ptPtr + 4, true);
				if (
					ex.ghostty_terminal_point_from_grid_ref(term, selPtr + STRUCT_SIZE.GRID_REF, POINT_TAG.SCREEN, ptPtr) !==
					RESULT.SUCCESS
				) {
					return null;
				}
				const bCol = mem().dv.getUint16(ptPtr, true);
				const bRow = mem().dv.getUint32(ptPtr + 4, true);
				const ordered = aRow < bRow || (aRow === bRow && aCol <= bCol);
				return {
					text,
					rowsText,
					startCol: ordered ? aCol : bCol,
					startRow: ordered ? aRow : bRow,
					endCol: ordered ? bCol : aCol,
					endRow: ordered ? bRow : aRow,
				};
			} finally {
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
			}
		};

		const hyperlinkAt = (col: number, row: number): string | null => {
			assertLive();
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			const refPtr = alloc(STRUCT_SIZE.GRID_REF);
			const writtenPtr = alloc(4);
			try {
				fillViewportPoint(ptPtr, col, row);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, refPtr) !== RESULT.SUCCESS) return null;
				const sizeRes = ex.ghostty_grid_ref_hyperlink_uri(refPtr, 0, 0, writtenPtr);
				const needed = mem().dv.getUint32(writtenPtr, true);
				if (sizeRes !== RESULT.OUT_OF_SPACE || needed === 0) return null;
				const bufPtr = alloc(needed);
				try {
					if (ex.ghostty_grid_ref_hyperlink_uri(refPtr, bufPtr, needed, writtenPtr) !== RESULT.SUCCESS) {
						return null;
					}
					const { u8, dv } = mem();
					const len = dv.getUint32(writtenPtr, true);
					return len === 0 ? null : utf8Decoder.decode(u8.subarray(bufPtr, bufPtr + len));
				} finally {
					ex.ghostty_wasm_free(bufPtr, needed);
				}
			} finally {
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
				ex.ghostty_wasm_free(refPtr, STRUCT_SIZE.GRID_REF);
				ex.ghostty_wasm_free(writtenPtr, 4);
			}
		};

		const clearSearch = () => {
			assertLive();
			if (searchHandle !== 0) {
				ex.ghostty_search_free(searchHandle);
				searchHandle = 0;
			}
			lastSearchNeedle = "";
			highlights = undefined;
		};

		const searchNumber = (key: number, ptr: number) =>
			ex.ghostty_search_get(searchHandle, key, ptr) === RESULT.SUCCESS ? mem().dv.getUint32(ptr, true) : null;

		const search = (needle: string, direction: "next" | "prev" = "next"): VtSearchResult => {
			assertLive();
			if (needle.length === 0) {
				clearSearch();
				return { total: 0, selectedIndex: null };
			}
			highlights = undefined;
			const needReinit = searchHandle === 0 || needle !== lastSearchNeedle;
			if (needReinit) {
				if (searchHandle !== 0) {
					ex.ghostty_search_free(searchHandle);
					searchHandle = 0;
				}
				check(ex.ghostty_search_new(0, slot, term), "search_new");
				searchHandle = ex.ghostty_wasm_take_opaque(slot);
				const encoded = utf8Encoder.encode(needle);
				const strData = alloc(encoded.byteLength);
				const strStruct = alloc(STRUCT_SIZE.STRING);
				try {
					const { u8, dv } = mem();
					u8.set(encoded, strData);
					dv.setUint32(strStruct, strData, true);
					dv.setUint32(strStruct + 4, encoded.byteLength, true);
					check(ex.ghostty_search_set(searchHandle, SEARCH_OPT.NEEDLE, strStruct), "search_set(NEEDLE)");
				} finally {
					ex.ghostty_wasm_free(strData, encoded.byteLength);
					ex.ghostty_wasm_free(strStruct, STRUCT_SIZE.STRING);
				}
				ex.ghostty_search_run(searchHandle);
				lastSearchNeedle = needle;
			}

			const outU32 = alloc(4);
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			try {
				const total = searchNumber(SEARCH_DATA.TOTAL_MATCHES, outU32) ?? 0;
				if (total === 0) {
					return { total: 0, selectedIndex: null };
				}
				if (direction === "prev") {
					ex.ghostty_search_select_prev(searchHandle);
				} else {
					ex.ghostty_search_select_next(searchHandle);
				}
				const selectedIndex = searchNumber(SEARCH_DATA.SELECTED_INDEX, outU32);

				// Keep the active match in view without overwriting a user selection.
				if (ex.ghostty_search_get(searchHandle, SEARCH_DATA.SELECTED_MATCH, selPtr) === RESULT.SUCCESS) {
					if (ex.ghostty_terminal_point_from_grid_ref(term, selPtr, POINT_TAG.SCREEN, ptPtr) === RESULT.SUCCESS) {
						const screenRow = mem().dv.getUint32(ptPtr + 4, true);
						const targetRow = Math.max(0, screenRow - Math.floor(curRows / 3));
						scrollViewport({ tag: "row", row: targetRow });
					}
				}
				return { total, selectedIndex };
			} finally {
				ex.ghostty_wasm_free(outU32, 4);
				ex.ghostty_wasm_free(selPtr, STRUCT_SIZE.SELECTION);
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
			}
		};

		// Viewport results include neighboring rows from the same scrollback page.
		// Clip in screen coordinates so a wrapped hit can straddle either viewport edge.
		const readHighlights = () => {
			const marks = new Uint8Array(curCols * curRows);
			check(ex.ghostty_search_feed(searchHandle), "search_feed");
			const top = getScrollbar().offset;
			const buffer = alloc(STRUCT_SIZE.BUFFER);
			const point = alloc(STRUCT_SIZE.POINT);
			const active = alloc(STRUCT_SIZE.SELECTION);
			let data = 0;
			let size = 0;
			try {
				const offset = (ref: number) => {
					if (ex.ghostty_terminal_point_from_grid_ref(term, ref, POINT_TAG.SCREEN, point) !== RESULT.SUCCESS)
						return null;
					const { dv } = mem();
					return (dv.getUint32(point + 4, true) - top) * curCols + dv.getUint16(point, true);
				};
				const mark = (ptr: number, value: number) => {
					const start = offset(ptr);
					const end = offset(ptr + STRUCT_SIZE.GRID_REF);
					if (start !== null && end !== null && end >= 0 && start < marks.length) {
						marks.fill(value, Math.max(0, start), end + 1);
					}
				};
				mem().u8.fill(0, buffer, buffer + STRUCT_SIZE.BUFFER);
				const read = () => ex.ghostty_search_get(searchHandle, SEARCH_DATA.VIEWPORT_MATCHES, buffer);
				const result = read();
				if (result === RESULT.OUT_OF_SPACE) {
					const count = mem().dv.getUint32(buffer + 8, true);
					size = count * STRUCT_SIZE.SELECTION;
					data = alloc(size);
					mem().dv.setUint32(buffer, data, true);
					mem().dv.setUint32(buffer + 4, count, true);
					check(read(), "search_get(VIEWPORT_MATCHES)");
					for (let i = 0; i < count; i++) mark(data + i * STRUCT_SIZE.SELECTION, 1);
				} else check(result, "search_get(VIEWPORT_MATCHES)");
				if (ex.ghostty_search_get(searchHandle, SEARCH_DATA.SELECTED_MATCH, active) === RESULT.SUCCESS)
					mark(active, 2);
				const total = searchNumber(SEARCH_DATA.TOTAL_MATCHES, point) ?? 0;
				const selectedIndex = searchNumber(SEARCH_DATA.SELECTED_INDEX, point);
				return { marks, result: { total, selectedIndex } };
			} finally {
				if (data) ex.ghostty_wasm_free(data, size);
				ex.ghostty_wasm_free(active, STRUCT_SIZE.SELECTION);
				ex.ghostty_wasm_free(point, STRUCT_SIZE.POINT);
				ex.ghostty_wasm_free(buffer, STRUCT_SIZE.BUFFER);
			}
		};

		const encodeFocus = (focused: boolean): Uint8Array => {
			assertLive();
			if (!isModeEnabled(MODE_FOCUS_REPORTING)) return EMPTY_BYTES;
			const bufPtr = alloc(16);
			const writtenPtr = alloc(4);
			try {
				const res = ex.ghostty_focus_encode(
					focused ? FOCUS_EVENT.GAINED : FOCUS_EVENT.LOST,
					bufPtr,
					16,
					writtenPtr,
				);
				if (res !== RESULT.SUCCESS) return EMPTY_BYTES;
				const { u8, dv } = mem();
				const n = dv.getUint32(writtenPtr, true);
				return n === 0 ? EMPTY_BYTES : u8.slice(bufPtr, bufPtr + n);
			} finally {
				ex.ghostty_wasm_free(bufPtr, 16);
				ex.ghostty_wasm_free(writtenPtr, 4);
			}
		};

		const encodeKey = (input: VtKeyInput): Uint8Array => {
			assertLive();
			ex.ghostty_key_encoder_set_from_terminal(keyEncoder, term);
			const action =
				input.action === "release"
					? KEY_ACTION.RELEASE
					: input.action === "repeat"
						? KEY_ACTION.REPEAT
						: KEY_ACTION.PRESS;
			ex.ghostty_key_event_set_action(keyEvent, action);
			ex.ghostty_key_event_set_key(keyEvent, resolveGhosttyKey(input.code, input.key));
			ex.ghostty_key_event_set_mods(keyEvent, modsFrom(input));
			ex.ghostty_key_event_set_consumed_mods(keyEvent, computeConsumedMods(input));
			ex.ghostty_key_event_set_composing(keyEvent, input.composing ? 1 : 0);

			let utf8Ptr = 0;
			let utf8Len = 0;
			const utf8StrPtr = alloc(STRUCT_SIZE.STRING);
			const bufLen = 128;
			const bufPtr = alloc(bufLen);
			const writtenPtr = alloc(4);
			try {
				const printable =
					input.key !== undefined &&
					input.key.length > 0 &&
					input.key.length <= 4 &&
					!/^(Shift|Control|Alt|Meta|Enter|Backspace|Tab|Escape|Arrow|Home|End|Page|Insert|Delete|F\d+|CapsLock|NumLock|Dead|Unidentified)/.test(
						input.key,
					);
				if (printable && input.key !== undefined) {
					const encoded = utf8Encoder.encode(input.key);
					utf8Len = encoded.byteLength;
					utf8Ptr = alloc(utf8Len);
					const { u8, dv } = mem();
					u8.set(encoded, utf8Ptr);
					dv.setUint32(utf8StrPtr, utf8Ptr, true);
					dv.setUint32(utf8StrPtr + 4, utf8Len, true);
					ex.ghostty_key_event_set_utf8(keyEvent, utf8StrPtr);
					ex.ghostty_key_event_set_unshifted_codepoint(keyEvent, computeUnshiftedCodepoint(input));
				} else {
					const { dv } = mem();
					dv.setUint32(utf8StrPtr, 0, true);
					dv.setUint32(utf8StrPtr + 4, 0, true);
					ex.ghostty_key_event_set_utf8(keyEvent, utf8StrPtr);
					ex.ghostty_key_event_set_unshifted_codepoint(keyEvent, 0);
				}

				const res = ex.ghostty_key_encoder_encode(keyEncoder, keyEvent, bufPtr, bufLen, writtenPtr);
				if (res !== RESULT.SUCCESS) return EMPTY_BYTES;
				const { u8, dv } = mem();
				const n = dv.getUint32(writtenPtr, true);
				return n === 0 ? EMPTY_BYTES : u8.slice(bufPtr, bufPtr + n);
			} finally {
				if (utf8Ptr !== 0) ex.ghostty_wasm_free(utf8Ptr, utf8Len);
				ex.ghostty_wasm_free(utf8StrPtr, STRUCT_SIZE.STRING);
				ex.ghostty_wasm_free(bufPtr, bufLen);
				ex.ghostty_wasm_free(writtenPtr, 4);
			}
		};

		const encodeMouse = (input: VtMouseInput): Uint8Array => {
			assertLive();
			ex.ghostty_mouse_encoder_set_from_terminal(mouseEncoder, term);

			const sizePtr = alloc(STRUCT_SIZE.MOUSE_ENCODER_SIZE);
			const posPtr = alloc(STRUCT_SIZE.MOUSE_POSITION);
			const anyBtnPtr = alloc(1);
			const bufLen = 64;
			const bufPtr = alloc(bufLen);
			const writtenPtr = alloc(4);
			try {
				ex.ghostty_sized_init(sizePtr, STRUCT_SIZE.MOUSE_ENCODER_SIZE);
				const { u8, dv } = mem();
				dv.setUint32(sizePtr + 4, Math.max(1, Math.round(input.screenWidth)), true);
				dv.setUint32(sizePtr + 8, Math.max(1, Math.round(input.screenHeight)), true);
				dv.setUint32(sizePtr + 12, Math.max(1, Math.round(input.cellWidth)), true);
				dv.setUint32(sizePtr + 16, Math.max(1, Math.round(input.cellHeight)), true);
				ex.ghostty_mouse_encoder_set(mouseEncoder, MOUSE_ENCODER_OPT.SIZE, sizePtr);

				u8[anyBtnPtr] = input.anyButtonPressed ? 1 : 0;
				ex.ghostty_mouse_encoder_set(mouseEncoder, MOUSE_ENCODER_OPT.ANY_BUTTON_PRESSED, anyBtnPtr);

				const action =
					input.action === "release"
						? MOUSE_ACTION.RELEASE
						: input.action === "motion"
							? MOUSE_ACTION.MOTION
							: MOUSE_ACTION.PRESS;
				ex.ghostty_mouse_event_set_action(mouseEvent, action);
				if (input.button === "none") {
					ex.ghostty_mouse_event_clear_button(mouseEvent);
				} else {
					ex.ghostty_mouse_event_set_button(mouseEvent, mouseButtonFrom(input.button));
				}
				ex.ghostty_mouse_event_set_mods(mouseEvent, modsFrom(input));
				dv.setFloat32(posPtr, input.x, true);
				dv.setFloat32(posPtr + 4, input.y, true);
				ex.ghostty_mouse_event_set_position(mouseEvent, posPtr);

				const res = ex.ghostty_mouse_encoder_encode(mouseEncoder, mouseEvent, bufPtr, bufLen, writtenPtr);
				if (res !== RESULT.SUCCESS) return EMPTY_BYTES;
				const m = mem();
				const n = m.dv.getUint32(writtenPtr, true);
				return n === 0 ? EMPTY_BYTES : m.u8.slice(bufPtr, bufPtr + n);
			} finally {
				ex.ghostty_wasm_free(sizePtr, STRUCT_SIZE.MOUSE_ENCODER_SIZE);
				ex.ghostty_wasm_free(posPtr, STRUCT_SIZE.MOUSE_POSITION);
				ex.ghostty_wasm_free(anyBtnPtr, 1);
				ex.ghostty_wasm_free(bufPtr, bufLen);
				ex.ghostty_wasm_free(writtenPtr, 4);
			}
		};

		const encodePaste = (text: string): Uint8Array => {
			assertLive();
			if (text.length === 0) return EMPTY_BYTES;
			const src = utf8Encoder.encode(text);
			const bracketed = isModeEnabled(MODE_BRACKETED_PASTE) ? 1 : 0;
			const dataPtr = alloc(src.byteLength);
			const writtenPtr = alloc(4);
			try {
				mem().u8.set(src, dataPtr);
				const probeRes = ex.ghostty_paste_encode(dataPtr, src.byteLength, bracketed, 0, 0, writtenPtr);
				if (probeRes !== RESULT.OUT_OF_SPACE && probeRes !== RESULT.SUCCESS) return src;
				const needed = mem().dv.getUint32(writtenPtr, true);
				if (needed === 0) return EMPTY_BYTES;
				const outPtr = alloc(needed);
				try {
					check(
						ex.ghostty_paste_encode(dataPtr, src.byteLength, bracketed, outPtr, needed, writtenPtr),
						"paste_encode",
					);
					const { u8, dv } = mem();
					const n = dv.getUint32(writtenPtr, true);
					return u8.slice(outPtr, outPtr + n);
				} finally {
					ex.ghostty_wasm_free(outPtr, needed);
				}
			} finally {
				ex.ghostty_wasm_free(dataPtr, src.byteLength);
				ex.ghostty_wasm_free(writtenPtr, 4);
			}
		};

		const createRenderState = (): VtRenderState => {
			assertLive();
			check(ex.ghostty_render_state_new(0, slot), "render_state_new");
			const rs = ex.ghostty_wasm_take_opaque(slot);
			check(ex.ghostty_render_state_row_iterator_new(0, slot), "row_iterator_new");
			const rowIter = ex.ghostty_wasm_take_opaque(slot);
			check(ex.ghostty_render_state_row_cells_new(0, slot), "row_cells_new");
			const rowCells = ex.ghostty_wasm_take_opaque(slot);

			const colorsPtr = alloc(STRUCT_SIZE.RENDER_COLORS);
			const cursorPtr = alloc(STRUCT_SIZE.RENDER_CURSOR);
			const stylePtr = alloc(STRUCT_SIZE.STYLE);
			const rgbPtr = alloc(3);
			const cellRawPtr = alloc(8);
			const bufStructPtr = alloc(STRUCT_SIZE.BUFFER);
			const utf8ScratchLen = 64;
			const utf8ScratchPtr = alloc(utf8ScratchLen);
			const scratchPtr = alloc(16);
			let rsDisposed = false;
			let lastHighlights: typeof highlights;
			const highlightsChanged = (row: number, cols: number) => {
				if (lastHighlights === highlights) return false;
				for (let i = row * cols; i < (row + 1) * cols; i++) {
					if (lastHighlights?.marks[i] !== highlights?.marks[i]) return true;
				}
				return false;
			};

			const readRgbAt = (u8: Uint8Array, offset: number): RgbColor => ({
				r: u8[offset]!,
				g: u8[offset + 1]!,
				b: u8[offset + 2]!,
			});

			const readCellFromIterator = (col: number): VtCell => {
				check(
					ex.ghostty_render_state_row_cells_get(rowCells, RENDER_STATE_ROW_CELLS_DATA.RAW, cellRawPtr),
					"cells_get(RAW)",
				);
				const cellRaw = mem().dv.getBigUint64(cellRawPtr, true);
				ex.ghostty_cell_get(cellRaw, CELL_DATA.WIDE, scratchPtr);
				const wide = mem().dv.getInt32(scratchPtr, true) as 0 | 1 | 2 | 3;

				check(
					ex.ghostty_render_state_row_cells_get(rowCells, RENDER_STATE_ROW_CELLS_DATA.STYLE, stylePtr),
					"cells_get(STYLE)",
				);
				const flags = mem().dv.getUint16(stylePtr + 12, true);
				const underline = (flags & STYLE_FLAG.UNDERLINE_MASK) >> STYLE_FLAG.UNDERLINE_SHIFT;

				const fgRes = ex.ghostty_render_state_row_cells_get(rowCells, RENDER_STATE_ROW_CELLS_DATA.FG_COLOR, rgbPtr);
				const fg = fgRes === RESULT.SUCCESS ? readRgbAt(mem().u8, rgbPtr) : null;

				const bgRes = ex.ghostty_render_state_row_cells_get(rowCells, RENDER_STATE_ROW_CELLS_DATA.BG_COLOR, rgbPtr);
				const bg = bgRes === RESULT.SUCCESS ? readRgbAt(mem().u8, rgbPtr) : null;

				ex.ghostty_render_state_row_cells_get(rowCells, RENDER_STATE_ROW_CELLS_DATA.SELECTED, scratchPtr);
				const selected = mem().u8[scratchPtr] !== 0;

				let text = "";
				if (wide !== CELL_WIDE.SPACER_TAIL) {
					const mBuf = mem();
					mBuf.dv.setUint32(bufStructPtr, utf8ScratchPtr, true);
					mBuf.dv.setUint32(bufStructPtr + 4, utf8ScratchLen, true);
					mBuf.dv.setUint32(bufStructPtr + 8, 0, true);
					const gRes = ex.ghostty_render_state_row_cells_get(
						rowCells,
						RENDER_STATE_ROW_CELLS_DATA.GRAPHEMES_UTF8,
						bufStructPtr,
					);
					if (gRes === RESULT.SUCCESS) {
						const mAfter = mem();
						const gLen = mAfter.dv.getUint32(bufStructPtr + 8, true);
						if (gLen > 0) {
							text = utf8Decoder.decode(mAfter.u8.subarray(utf8ScratchPtr, utf8ScratchPtr + gLen));
						}
					} else if (gRes === RESULT.OUT_OF_SPACE) {
						const needed = mem().dv.getUint32(bufStructPtr + 8, true);
						const bigPtr = alloc(needed);
						try {
							const mBig = mem();
							mBig.dv.setUint32(bufStructPtr, bigPtr, true);
							mBig.dv.setUint32(bufStructPtr + 4, needed, true);
							mBig.dv.setUint32(bufStructPtr + 8, 0, true);
							if (
								ex.ghostty_render_state_row_cells_get(
									rowCells,
									RENDER_STATE_ROW_CELLS_DATA.GRAPHEMES_UTF8,
									bufStructPtr,
								) === RESULT.SUCCESS
							) {
								const mRead = mem();
								const gLen = mRead.dv.getUint32(bufStructPtr + 8, true);
								text = utf8Decoder.decode(mRead.u8.subarray(bigPtr, bigPtr + gLen));
							}
						} finally {
							ex.ghostty_wasm_free(bigPtr, needed);
						}
					}
				}
				return { col, text, wide, fg, bg, flags, underline, selected };
			};

			const rawRowCellsPtr = (cols: number): number => {
				// Rows with active selection must go through the iterator so `selected` flags are read.
				mem().dv.setUint32(scratchPtr, STRUCT_SIZE.RENDER_ROW_SELECTION, true);
				if (
					ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.SELECTION, scratchPtr) !== RESULT.NO_VALUE
				) {
					return 0;
				}
				if (
					ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.CELLS_RAW, scratchPtr) !== RESULT.SUCCESS
				) {
					return 0;
				}
				const dv = mem().dv;
				return dv.getUint32(scratchPtr + 4, true) === cols ? dv.getUint32(scratchPtr, true) : 0;
			};

			const update = (forceAll = false, extraDirtyRow: number | null = null, cursorDirty = false): VtFrame => {
				if (rsDisposed || disposed) throw new Error("VtRenderState has been disposed");
				check(ex.ghostty_render_state_update(rs, term), "render_state_update");

				check(ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.DIRTY, scratchPtr), "render_state_get(DIRTY)");
				const dirtyRaw = mem().dv.getInt32(scratchPtr, true);
				if (searchHandle !== 0) highlights ??= readHighlights();
				const dirty: VtFrame["dirty"] =
					forceAll || dirtyRaw === 2
						? "full"
						: dirtyRaw === 1 || highlights !== lastHighlights || cursorDirty
							? "partial"
							: "none";

				check(ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.COLS, scratchPtr), "render_state_get(COLS)");
				const cols = mem().dv.getUint16(scratchPtr, true);
				check(ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.ROWS, scratchPtr), "render_state_get(ROWS)");
				const rows = mem().dv.getUint16(scratchPtr, true);

				ex.ghostty_sized_init(colorsPtr, STRUCT_SIZE.RENDER_COLORS);
				check(ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.COLORS, colorsPtr), "render_state_get(COLORS)");
				const mColors = mem();
				const background = readRgbAt(mColors.u8, colorsPtr + 4);
				const foreground = readRgbAt(mColors.u8, colorsPtr + 7);
				const cursorHasVal = mColors.u8[colorsPtr + 13] !== 0;
				const cursorColor = cursorHasVal ? readRgbAt(mColors.u8, colorsPtr + 10) : null;

				ex.ghostty_sized_init(cursorPtr, STRUCT_SIZE.RENDER_CURSOR);
				check(ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.CURSOR, cursorPtr), "render_state_get(CURSOR)");
				const mCursor = mem();
				const cursor: VtCursor = {
					inViewport: mCursor.u8[cursorPtr + 4] !== 0,
					x: mCursor.dv.getUint16(cursorPtr + 6, true),
					y: mCursor.dv.getUint16(cursorPtr + 8, true),
					wideTail: mCursor.u8[cursorPtr + 10] !== 0,
					visible: mCursor.u8[cursorPtr + 11] !== 0,
					blinking: mCursor.u8[cursorPtr + 12] !== 0,
					style: cursorStyleFrom(mCursor.dv.getInt32(cursorPtr + 16, true)),
				};

				const lines: Array<VtRow> = [];
				if (dirty !== "none") {
					mem().dv.setUint32(scratchPtr, rowIter, true);
					check(
						ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.ROW_ITERATOR, scratchPtr),
						"render_state_get(ROW_ITERATOR)",
					);

					let rowIdx = 0;
					while (ex.ghostty_render_state_row_iterator_next(rowIter) !== 0) {
						check(
							ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.DIRTY, scratchPtr),
							"row_get(DIRTY)",
						);
						const rowDirty =
							dirty === "full" ||
							(extraDirtyRow !== null && rowIdx === extraDirtyRow) ||
							(cursor.visible && cursor.inViewport && rowIdx === cursor.y) ||
							mem().u8[scratchPtr] !== 0 ||
							highlightsChanged(rowIdx, cols);

						let wrapsToNext = false;
						let isWrapContinuation = false;
						const cells: Array<VtCell> = [];
						if (rowDirty) {
							if (
								ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.RAW, scratchPtr) ===
								RESULT.SUCCESS
							) {
								const rawRow = mem().dv.getBigUint64(scratchPtr, true);
								mem().u8[scratchPtr + 8] = 0;
								if (ex.ghostty_row_get(rawRow, ROW_DATA.WRAP, scratchPtr + 8) === RESULT.SUCCESS) {
									wrapsToNext = mem().u8[scratchPtr + 8] !== 0;
								}
								mem().u8[scratchPtr + 8] = 0;
								if (ex.ghostty_row_get(rawRow, ROW_DATA.WRAP_CONTINUATION, scratchPtr + 8) === RESULT.SUCCESS) {
									isWrapContinuation = mem().u8[scratchPtr + 8] !== 0;
								}
							}

							// Fast path: bulk-decode packed GhosttyCell u64s directly from WASM memory.
							const rawPtr = rawRowCellsPtr(cols);
							if (rawPtr !== 0) {
								let iterReady = false;
								const ensureIter = () => {
									if (iterReady) return;
									mem().dv.setUint32(scratchPtr, rowCells, true);
									check(
										ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.CELLS, scratchPtr),
										"row_get(CELLS)",
									);
									iterReady = true;
								};
								let runLow = 0;
								let runHigh = 0;
								let runCell: VtCell | null = null;
								for (let col = 0; col < cols; col++) {
									const dv = mem().dv;
									const low = dv.getUint32(rawPtr + col * 8, true);
									const high = dv.getUint32(rawPtr + col * 8 + 4, true);
									const tag = low & 3;
									const codepoint = tag === 0 ? (low >>> 2) & 0xffffff : 0;
									const asciiPrintable = codepoint >= 0x20 && codepoint < 0x7f;
									// Narrow cell with no extra metadata above style_id (high >>> 10 === 0).
									if (high >>> 10 === 0 && (tag === 0 ? asciiPrintable || codepoint === 0 : tag !== 1)) {
										if (tag === 0 && low >>> 26 === 0 && high === 0) {
											runCell = null;
											cells.push({
												col,
												text: codepoint === 0 ? "" : String.fromCharCode(codepoint),
												wide: CELL_WIDE.NARROW,
												fg: null,
												bg: null,
												flags: 0,
												underline: 0,
												selected: false,
											});
											continue;
										}
										const keyLow = tag === 0 ? low & 0xfc000003 : low;
										const text = asciiPrintable ? String.fromCharCode(codepoint) : "";
										if (runCell !== null && keyLow === runLow && high === runHigh) {
											cells.push({ ...runCell, col, text });
											continue;
										}
										ensureIter();
										check(ex.ghostty_render_state_row_cells_select(rowCells, col), "cells_select");
										const decoded = readCellFromIterator(col);
										cells.push(decoded);
										runLow = keyLow;
										runHigh = high;
										runCell = decoded;
										continue;
									}
									runCell = null;
									ensureIter();
									check(ex.ghostty_render_state_row_cells_select(rowCells, col), "cells_select");
									cells.push(readCellFromIterator(col));
								}
							} else {
								mem().dv.setUint32(scratchPtr, rowCells, true);
								check(
									ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.CELLS, scratchPtr),
									"row_get(CELLS)",
								);
								let col = 0;
								while (ex.ghostty_render_state_row_cells_next(rowCells) !== 0) {
									cells.push(readCellFromIterator(col));
									col += 1;
								}
							}
						}
						if (highlights && rowDirty) {
							for (let col = 0; col < cells.length; col++) {
								const offset = rowIdx * cols + col;
								const mark = highlights.marks[cells[col]!.wide === CELL_WIDE.SPACER_TAIL ? offset - 1 : offset];
								if (mark) cells[col] = { ...cells[col]!, searchMatch: mark === 2 ? "active" : "match" };
							}
						}
						lines.push({ y: rowIdx, dirty: rowDirty, wrapsToNext, isWrapContinuation, cells });
						rowIdx += 1;
					}
				}

				lastHighlights = highlights;
				return {
					dirty,
					cols,
					rows,
					background,
					foreground,
					cursorColor,
					cursor,
					lines,
					searchResult: highlights?.result,
				};
			};

			const clean = () => {
				if (!rsDisposed && !disposed) ex.ghostty_render_state_clean(rs);
			};

			const dispose = () => {
				if (rsDisposed) return;
				rsDisposed = true;
				ex.ghostty_wasm_free(colorsPtr, STRUCT_SIZE.RENDER_COLORS);
				ex.ghostty_wasm_free(cursorPtr, STRUCT_SIZE.RENDER_CURSOR);
				ex.ghostty_wasm_free(stylePtr, STRUCT_SIZE.STYLE);
				ex.ghostty_wasm_free(rgbPtr, 3);
				ex.ghostty_wasm_free(cellRawPtr, 8);
				ex.ghostty_wasm_free(bufStructPtr, STRUCT_SIZE.BUFFER);
				ex.ghostty_wasm_free(utf8ScratchPtr, utf8ScratchLen);
				ex.ghostty_wasm_free(scratchPtr, 16);
				ex.ghostty_render_state_row_cells_free(rowCells);
				ex.ghostty_render_state_row_iterator_free(rowIter);
				ex.ghostty_render_state_free(rs);
			};

			return { update, clean, dispose };
		};

		return {
			get cols() {
				return curCols;
			},
			get rows() {
				return curRows;
			},
			write,
			resize,
			clear: () => write(CLEAR_SEQ),
			reset: () => {
				assertLive();
				ex.ghostty_terminal_reset(term);
				highlights = undefined;
			},
			format: (emit, opts) => format(emit, opts),
			getTitle: () => {
				assertLive();
				return readString(TERMINAL_DATA.TITLE);
			},
			getPwd: () => {
				assertLive();
				return readString(TERMINAL_DATA.PWD);
			},
			getScrollbar,
			isAlternateScreen: () => getBool(TERMINAL_DATA.ACTIVE_SCREEN),
			isApplicationCursor: () => isModeEnabled(MODE_APP_CURSOR),
			isMouseTracking: () => getBool(TERMINAL_DATA.MOUSE_TRACKING),
			isBracketedPaste: () => isModeEnabled(MODE_BRACKETED_PASTE),
			scrollViewport,
			setColors,
			selectRange,
			selectWord,
			selectLine,
			selectAll,
			clearSelection,
			getSelectedText,
			getSelection,
			hyperlinkAt,
			search,
			clearSearch,
			encodeFocus,
			encodeKey,
			encodeMouse,
			encodePaste,
			createRenderState,
			dispose: () => {
				if (disposed) return;
				disposed = true;
				if (searchHandle !== 0) {
					ex.ghostty_search_free(searchHandle);
					searchHandle = 0;
				}
				ex.ghostty_mouse_event_free(mouseEvent);
				ex.ghostty_mouse_encoder_free(mouseEncoder);
				ex.ghostty_key_event_free(keyEvent);
				ex.ghostty_key_encoder_free(keyEncoder);
				ex.ghostty_terminal_free(term);
				ex.ghostty_wasm_free_opaque(slot);
			},
		};
	};

	return { createTerminal };
}
