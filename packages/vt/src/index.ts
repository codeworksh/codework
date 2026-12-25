import {
	CELL_DATA,
	CELL_WIDE,
	FORMATTER_EXTRAS_REATTACH,
	FORMATTER_FORMAT,
	FORMATTER_OPT,
	type GhosttyExports,
	KEY_ACTION,
	MODE_BRACKETED_PASTE,
	MODS,
	MOUSE_ACTION,
	MOUSE_BUTTON,
	MOUSE_ENCODER_OPT,
	POINT_TAG,
	RENDER_STATE_DATA,
	RENDER_STATE_ROW_CELLS_DATA,
	RENDER_STATE_ROW_DATA,
	RESULT,
	SCROLL_VIEWPORT_TAG,
	STRUCT_SIZE,
	STYLE_FLAG,
	TERMINAL_DATA,
	TERMINAL_OPT,
	W3C_CODE_TO_KEY,
	WRITE_PTY_TRAMPOLINE_WASM,
} from "./abi.ts";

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
}

export interface VtRow {
	readonly y: number;
	readonly dirty: boolean;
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

export interface VtRenderState {
	readonly update: (forceAll?: boolean, extraDirtyRow?: number | null) => VtFrame;
	readonly clean: () => void;
	readonly dispose: () => void;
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
	readonly clearSelection: () => void;
	readonly getSelectedText: () => string;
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
	readonly instantiate: (
		bytes: WasmBytes,
		imports?: Record<string, Record<string, unknown>>,
	) => Promise<{ readonly instance: WasmInstance }>;
}

const getWasm = (): WasmNamespace => (globalThis as unknown as { readonly WebAssembly: WasmNamespace }).WebAssembly;

let cachedTrampolineModule: WasmModule | undefined;

/**
 * Instantiate a `libghostty-vt` 1.1.0 WASM engine from raw bytes.
 * Works identically in Node.js (host/harness/SEA) and browsers/Electron (`apps/web`).
 */
export async function loadVt(wasmBytes: Uint8Array | ArrayBuffer): Promise<VtEngine> {
	const wasm = getWasm();
	const buffer = wasmBytes instanceof ArrayBuffer ? wasmBytes : wasmBytes.slice().buffer;
	const { instance } = await wasm.instantiate(buffer, {});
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

	// One shared callback dispatcher table entry for all terminals in this WASM instance,
	// routed by `termHandle` so `__indirect_function_table` grows at most once!
	const writePtyHandlers = new Map<number, (bytes: Uint8Array) => void>();
	cachedTrampolineModule ??= new wasm.Module(WRITE_PTY_TRAMPOLINE_WASM);
	const trampoline = new wasm.Instance(cachedTrampolineModule, {
		env: {
			cb(termHandle: number, _userdata: number, ptr: number, len: number) {
				const handler = writePtyHandlers.get(termHandle);
				if (handler === undefined || len === 0) return;
				const copy = mem().u8.slice(ptr, ptr + len);
				handler(copy);
			},
		},
	});
	const writePtyFnIdx = ex.__indirect_function_table.grow(1);
	ex.__indirect_function_table.set(writePtyFnIdx, trampoline.exports.f as CallableFunction);

	const readString = (term: number, dataKey: number): string => {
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

	const createTerminal = (options: VtCreateOptions): VtTerminal => {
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
				writePtyHandlers.set(term, options.onPtyWrite);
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
			writePtyHandlers.delete(term);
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

		const write = (bytes: Uint8Array) => {
			assertLive();
			if (bytes.byteLength === 0) return;
			const ptr = alloc(bytes.byteLength);
			try {
				mem().u8.set(bytes, ptr);
				ex.ghostty_terminal_vt_write(term, ptr, bytes.byteLength);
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

		const isBracketedPaste = (): boolean => {
			assertLive();
			const cfg = alloc(STRUCT_SIZE.MODE_CONFIG);
			try {
				const { dv, u8 } = mem();
				dv.setUint16(cfg, MODE_BRACKETED_PASTE, true);
				u8[cfg + 2] = 0;
				const res = ex.ghostty_terminal_get(term, TERMINAL_DATA.MODE, cfg);
				if (res !== RESULT.SUCCESS) return false;
				return mem().u8[cfg + 2] !== 0;
			} finally {
				ex.ghostty_wasm_free(cfg, STRUCT_SIZE.MODE_CONFIG);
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
					// Read existing 256-entry palette first so indices 16..255 stay intact when overriding 0..15.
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

		const selectRange = (startCol: number, startRow: number, endCol: number, endRow: number): boolean => {
			assertLive();
			const ptPtr = alloc(STRUCT_SIZE.POINT);
			const selPtr = alloc(STRUCT_SIZE.SELECTION);
			try {
				const fillPoint = (col: number, row: number) => {
					const { u8, dv } = mem();
					u8.fill(0, ptPtr, ptPtr + STRUCT_SIZE.POINT);
					dv.setInt32(ptPtr, POINT_TAG.VIEWPORT, true);
					dv.setUint16(ptPtr + 8, Math.max(0, Math.min(curCols - 1, col)), true);
					dv.setUint32(ptPtr + 12, Math.max(0, Math.min(curRows - 1, row)), true);
				};
				fillPoint(startCol, startRow);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, selPtr) !== RESULT.SUCCESS) return false;
				fillPoint(endCol, endRow);
				if (ex.ghostty_terminal_grid_ref(term, ptPtr, selPtr + STRUCT_SIZE.GRID_REF) !== RESULT.SUCCESS)
					return false;
				mem().u8[selPtr + 16] = 0;
				return ex.ghostty_terminal_set(term, TERMINAL_OPT.SELECTION, selPtr) === RESULT.SUCCESS;
			} finally {
				ex.ghostty_wasm_free(ptPtr, STRUCT_SIZE.POINT);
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
			ex.ghostty_key_event_set_key(keyEvent, W3C_CODE_TO_KEY[input.code] ?? 0);
			const mods = modsFrom(input);
			ex.ghostty_key_event_set_mods(keyEvent, mods);
			ex.ghostty_key_event_set_consumed_mods(keyEvent, input.shiftKey && input.key?.length === 1 ? MODS.SHIFT : 0);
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
					ex.ghostty_key_event_set_unshifted_codepoint(keyEvent, input.key.toLowerCase().codePointAt(0) ?? 0);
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
				const m2 = mem();
				const n = m2.dv.getUint32(writtenPtr, true);
				return n === 0 ? EMPTY_BYTES : m2.u8.slice(bufPtr, bufPtr + n);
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
			const bracketed = isBracketedPaste() ? 1 : 0;
			const dataPtr = alloc(src.byteLength);
			const writtenPtr = alloc(4);
			try {
				mem().u8.set(src, dataPtr);
				const probe = ex.ghostty_paste_encode(dataPtr, src.byteLength, bracketed, 0, 0, writtenPtr);
				if (probe === RESULT.SUCCESS) return EMPTY_BYTES;
				if (probe !== RESULT.OUT_OF_SPACE) return src;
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
			const scratchPtr = alloc(8);
			let rsDisposed = false;

			const readRgbAt = (u8: Uint8Array, offset: number): RgbColor => ({
				r: u8[offset]!,
				g: u8[offset + 1]!,
				b: u8[offset + 2]!,
			});

			const update = (forceAll = false, extraDirtyRow: number | null = null): VtFrame => {
				if (rsDisposed || disposed) throw new Error("VtRenderState has been disposed");
				check(ex.ghostty_render_state_update(rs, term), "render_state_update");

				check(ex.ghostty_render_state_get(rs, RENDER_STATE_DATA.DIRTY, scratchPtr), "render_state_get(DIRTY)");
				const dirtyRaw = mem().dv.getInt32(scratchPtr, true);
				const dirty: VtFrame["dirty"] = forceAll || dirtyRaw === 2 ? "full" : dirtyRaw === 1 ? "partial" : "none";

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
							mem().u8[scratchPtr] !== 0;
						const cells: Array<VtCell> = [];
						if (rowDirty) {
							mem().dv.setUint32(scratchPtr, rowCells, true);
							check(
								ex.ghostty_render_state_row_get(rowIter, RENDER_STATE_ROW_DATA.CELLS, scratchPtr),
								"row_get(CELLS)",
							);
							let col = 0;
							while (ex.ghostty_render_state_row_cells_next(rowCells) !== 0) {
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

								const fgRes = ex.ghostty_render_state_row_cells_get(
									rowCells,
									RENDER_STATE_ROW_CELLS_DATA.FG_COLOR,
									rgbPtr,
								);
								const fg = fgRes === RESULT.SUCCESS ? readRgbAt(mem().u8, rgbPtr) : null;

								const bgRes = ex.ghostty_render_state_row_cells_get(
									rowCells,
									RENDER_STATE_ROW_CELLS_DATA.BG_COLOR,
									rgbPtr,
								);
								const bg = bgRes === RESULT.SUCCESS ? readRgbAt(mem().u8, rgbPtr) : null;

								ex.ghostty_render_state_row_cells_get(
									rowCells,
									RENDER_STATE_ROW_CELLS_DATA.SELECTED,
									scratchPtr,
								);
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

								cells.push({ col, text, wide, fg, bg, flags, underline, selected });
								col += 1;
							}
						}
						lines.push({ y: rowIdx, dirty: rowDirty, cells });
						rowIdx += 1;
					}
				}

				return { dirty, cols, rows, background, foreground, cursorColor, cursor, lines };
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
				ex.ghostty_wasm_free(scratchPtr, 8);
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
			},
			format: (emit, opts) => format(emit, opts),
			getTitle: () => {
				assertLive();
				return readString(term, TERMINAL_DATA.TITLE);
			},
			getPwd: () => {
				assertLive();
				return readString(term, TERMINAL_DATA.PWD);
			},
			getScrollbar,
			isAlternateScreen: () => getBool(TERMINAL_DATA.ACTIVE_SCREEN),
			isMouseTracking: () => getBool(TERMINAL_DATA.MOUSE_TRACKING),
			isBracketedPaste,
			scrollViewport,
			setColors,
			selectRange,
			clearSelection,
			getSelectedText,
			encodeKey,
			encodeMouse,
			encodePaste,
			createRenderState,
			dispose: () => {
				if (disposed) return;
				disposed = true;
				writePtyHandlers.delete(term);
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
