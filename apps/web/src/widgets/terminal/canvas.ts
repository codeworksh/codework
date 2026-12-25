import { isMac } from "@codeworksh/widget/view";
import {
	CELL_WIDE,
	loadVt,
	STYLE_FLAG,
	type RgbColor,
	type VtEngine,
	type VtRenderState,
	type VtTerminal,
} from "@codeworksh/vt";
import wasmUrl from "@codeworksh/vt/wasm?url";

import { observeIntersection, observeResize } from "../../lib/observers";
import type { TerminalSkinPalette } from "./palette";

const FONT_FAMILY = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const FONT_SIZE = 13;
const LINE_HEIGHT_MULT = 1.38;
const PADDING_X = 10;
const PADDING_Y = 8;
const CURSOR_BLINK_MS = 530;

let cachedEngine: Promise<VtEngine> | undefined;

function loadWebVt(): Promise<VtEngine> {
	if (cachedEngine === undefined) {
		cachedEngine = fetch(wasmUrl)
			.then((res) => {
				if (!res.ok) throw new Error(`Failed to load ghostty-vt.wasm (${res.status})`);
				return res.arrayBuffer();
			})
			.then((buf) => loadVt(buf));
	}
	return cachedEngine;
}

const rgbCss = (c: RgbColor): string => `rgb(${c.r},${c.g},${c.b})`;

export interface TerminalCanvasOptions {
	readonly container: HTMLElement;
	readonly palette: TerminalSkinPalette;
	readonly onInput: (bytes: Uint8Array) => void;
	readonly onResize: (cols: number, rows: number) => void;
	readonly onReady?: ((size: { readonly cols: number; readonly rows: number }) => void) | undefined;
}

/**
 * Imperative Canvas 2D terminal surface backed by client-side `libghostty-vt` WASM.
 *
 * Keeps all per-frame VT rendering, dirty-row repaints, focus/IME, selection, and resize math
 * outside React state so high-throughput output never triggers React re-renders.
 */
export class TerminalCanvasController {
	private readonly container: HTMLElement;
	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D;
	private readonly input: HTMLTextAreaElement;
	private readonly onInput: (bytes: Uint8Array) => void;
	private readonly onResize: (cols: number, rows: number) => void;
	private readonly reducedMotion: MediaQueryList | null;

	private palette: TerminalSkinPalette;
	private vt: VtTerminal | null = null;
	private renderState: VtRenderState | null = null;
	private disposed = false;

	private cellWidth = 8;
	private cellHeight = 18;
	private baselineOffset = 14;
	private cols = 80;
	private rows = 24;
	private dpr = 1;
	private targetPixelW = 1;
	private targetPixelH = 1;
	private prevCursorRow: number | null = null;

	private visible = true;
	private focused = false;
	private cursorBlinkOn = true;
	private blinkTimer: ReturnType<typeof setInterval> | null = null;
	private rafId: number | null = null;
	private resizeTimer: ReturnType<typeof setTimeout> | null = null;
	private forceFullPaint = true;

	private pendingChunks: Array<Uint8Array> = [];
	private selecting = false;
	private selAnchor: { col: number; row: number } | null = null;
	private anyMouseDown = false;
	private cleanups: Array<() => void> = [];

	constructor(options: TerminalCanvasOptions) {
		this.container = options.container;
		this.palette = options.palette;
		this.onInput = options.onInput;
		this.onResize = options.onResize;
		this.reducedMotion =
			typeof window !== "undefined" && typeof window.matchMedia === "function"
				? window.matchMedia("(prefers-reduced-motion: reduce)")
				: null;

		this.canvas = document.createElement("canvas");
		this.canvas.className = "block h-full w-full select-none";
		this.canvas.setAttribute("aria-hidden", "true");

		// Keep alpha enabled so resizing never flashes an uninitialized opaque-black backing store;
		// the container background (`palette.backgroundHex`) fills behind the canvas seamlessly.
		const ctx = this.canvas.getContext("2d");
		if (ctx === null) throw new Error("Canvas 2D context unavailable");
		this.ctx = ctx;

		this.input = document.createElement("textarea");
		this.input.setAttribute("aria-label", "Terminal input");
		this.input.setAttribute("autocapitalize", "off");
		this.input.setAttribute("autocomplete", "off");
		this.input.setAttribute("autocorrect", "off");
		this.input.setAttribute("spellcheck", "false");
		this.input.rows = 1;
		this.input.className =
			"pointer-events-none absolute top-0 left-0 h-px w-px resize-none border-0 bg-transparent p-0 opacity-0 outline-none";

		this.container.replaceChildren(this.canvas, this.input);
		this.container.style.backgroundColor = this.palette.backgroundHex;

		this.measureFont();
		this.syncGeometry(false);
		this.bindEvents();

		void loadWebVt().then((engine) => {
			if (this.disposed) return;
			const vt = engine.createTerminal({
				cols: this.cols,
				rows: this.rows,
				scrollbackLines: 5000,
			});
			vt.setColors(this.palette);
			this.vt = vt;
			this.renderState = vt.createRenderState();
			if (this.pendingChunks.length > 0) {
				for (const chunk of this.pendingChunks) vt.write(chunk);
				this.pendingChunks = [];
			}
			this.forceFullPaint = true;
			this.schedulePaint();
			options.onReady?.({ cols: this.cols, rows: this.rows });
		});
	}

	getSize(): { readonly cols: number; readonly rows: number } {
		return { cols: this.cols, rows: this.rows };
	}

	focus(): void {
		if (this.disposed) return;
		this.input.focus({ preventScroll: true });
	}

	setPalette(palette: TerminalSkinPalette): void {
		this.palette = palette;
		this.container.style.backgroundColor = palette.backgroundHex;
		this.vt?.setColors(palette);
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	write(bytes: Uint8Array): void {
		if (this.disposed || bytes.byteLength === 0) return;
		if (this.vt === null) {
			this.pendingChunks.push(bytes);
			return;
		}
		this.vt.write(bytes);
		this.schedulePaint();
	}

	applySnapshot(bytes: Uint8Array, cols?: number, rows?: number): void {
		if (this.disposed) return;
		if (this.vt === null) {
			this.pendingChunks = bytes.byteLength > 0 ? [bytes] : [];
			return;
		}
		this.vt.reset();
		this.vt.setColors(this.palette);
		const targetCols = cols ?? this.cols;
		const targetRows = rows ?? this.rows;
		if (targetCols !== this.vt.cols || targetRows !== this.vt.rows) {
			this.vt.resize(targetCols, targetRows, this.cellWidth, this.cellHeight);
		}
		if (bytes.byteLength > 0) this.vt.write(bytes);
		// Re-align to local viewport size if different from host snapshot dimensions.
		if (this.cols !== this.vt.cols || this.rows !== this.vt.rows) {
			this.vt.resize(this.cols, this.rows, this.cellWidth, this.cellHeight);
			this.onResize(this.cols, this.rows);
		}
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	clear(): void {
		if (this.disposed) return;
		this.pendingChunks = [];
		this.vt?.clear();
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	/** Plain text dump for accessibility / E2E inspection without breaking Canvas rendering. */
	readPlainText(): string {
		if (this.vt === null) return "";
		return new TextDecoder().decode(this.vt.format("plain", { trim: true }));
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopBlink();
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		if (this.resizeTimer !== null) {
			clearTimeout(this.resizeTimer);
			this.resizeTimer = null;
		}
		for (const fn of this.cleanups) fn();
		this.cleanups = [];
		this.renderState?.dispose();
		this.renderState = null;
		this.vt?.dispose();
		this.vt = null;
		this.container.replaceChildren();
	}

	private resolvedFontFamily(): string {
		const computed = getComputedStyle(this.container).getPropertyValue("--font-mono").trim();
		return computed.length > 0 && !computed.includes("var(") ? computed : FONT_FAMILY;
	}

	private measureFont(): void {
		const family = this.resolvedFontFamily();
		this.ctx.font = `${FONT_SIZE}px ${family}`;
		const metrics = this.ctx.measureText("MMMMMMMMMM");
		this.cellWidth = Math.max(6, metrics.width / 10);
		this.cellHeight = Math.max(12, Math.ceil(FONT_SIZE * LINE_HEIGHT_MULT));
		const ascent = metrics.fontBoundingBoxAscent || FONT_SIZE * 0.82;
		const descent = metrics.fontBoundingBoxDescent || FONT_SIZE * 0.22;
		const extra = Math.max(0, this.cellHeight - (ascent + descent));
		this.baselineOffset = Math.round(ascent + extra / 2);
	}

	private syncGeometry(notifyHost: boolean): void {
		const rect = this.container.getBoundingClientRect();
		const width = Math.max(1, rect.width);
		const height = Math.max(1, rect.height);
		const dpr = Math.min(3, window.devicePixelRatio || 1);
		this.dpr = dpr;

		const pixelW = Math.max(1, Math.round(width * dpr));
		const pixelH = Math.max(1, Math.round(height * dpr));
		let sizeChanged = false;
		if (this.targetPixelW !== pixelW || this.targetPixelH !== pixelH) {
			this.targetPixelW = pixelW;
			this.targetPixelH = pixelH;
			this.forceFullPaint = true;
			sizeChanged = true;
		}

		const usableW = Math.max(this.cellWidth * 2, width - PADDING_X * 2);
		const usableH = Math.max(this.cellHeight, height - PADDING_Y * 2);
		const nextCols = Math.max(2, Math.min(500, Math.floor(usableW / this.cellWidth)));
		const nextRows = Math.max(1, Math.min(200, Math.floor(usableH / this.cellHeight)));

		if (nextCols !== this.cols || nextRows !== this.rows) {
			this.cols = nextCols;
			this.rows = nextRows;
			this.vt?.resize(nextCols, nextRows, this.cellWidth, this.cellHeight);
			this.forceFullPaint = true;
			sizeChanged = true;
			if (notifyHost) {
				if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
				this.resizeTimer = setTimeout(() => {
					this.resizeTimer = null;
					if (!this.disposed) this.onResize(this.cols, this.rows);
				}, 60);
			}
		}

		// Repaint synchronously inside ResizeObserver so canvas backing-store resize and redraw
		// happen in the same compositor frame (zero blank/black flash while dragging splits).
		if (sizeChanged && this.renderState !== null && this.visible && !document.hidden) {
			if (this.rafId !== null) {
				cancelAnimationFrame(this.rafId);
				this.rafId = null;
			}
			this.paint();
		} else {
			this.schedulePaint();
		}
	}

	private cellFromEvent(event: MouseEvent): { col: number; row: number; x: number; y: number } {
		const rect = this.canvas.getBoundingClientRect();
		const x = Math.max(0, event.clientX - rect.left - PADDING_X);
		const y = Math.max(0, event.clientY - rect.top - PADDING_Y);
		const col = Math.max(0, Math.min(this.cols - 1, Math.floor(x / this.cellWidth)));
		const row = Math.max(0, Math.min(this.rows - 1, Math.floor(y / this.cellHeight)));
		return { col, row, x, y };
	}

	private sendPaste(text: string): void {
		if (this.vt === null || text.length === 0) return;
		this.resetBlink();
		this.onInput(this.vt.encodePaste(text));
	}

	private updateBlink(): void {
		const allowBlink = this.focused && this.visible && !document.hidden && !(this.reducedMotion?.matches ?? false);
		if (!allowBlink) {
			this.stopBlink();
			this.cursorBlinkOn = true;
			return;
		}
		if (this.blinkTimer !== null) return;
		this.cursorBlinkOn = true;
		this.blinkTimer = setInterval(() => {
			if (this.disposed || !this.focused || !this.visible || document.hidden) {
				this.stopBlink();
				return;
			}
			this.cursorBlinkOn = !this.cursorBlinkOn;
			this.forceFullPaint = true;
			this.schedulePaint();
		}, CURSOR_BLINK_MS);
	}

	private resetBlink(): void {
		this.stopBlink();
		this.cursorBlinkOn = true;
		this.updateBlink();
	}

	private stopBlink(): void {
		if (this.blinkTimer !== null) {
			clearInterval(this.blinkTimer);
			this.blinkTimer = null;
		}
	}

	private bindEvents(): void {
		const on = <K extends keyof HTMLElementEventMap>(
			target: HTMLElement,
			type: K,
			handler: (e: HTMLElementEventMap[K]) => void,
			options?: AddEventListenerOptions,
		) => {
			target.addEventListener(type, handler, options);
			this.cleanups.push(() => target.removeEventListener(type, handler, options));
		};

		const stopResize = observeResize(this.container, () => this.syncGeometry(true));
		this.cleanups.push(stopResize);

		const stopIntersect = observeIntersection(
			this.container,
			(entry) => {
				const next = entry.isIntersecting;
				if (this.visible === next) return;
				this.visible = next;
				this.updateBlink();
				if (next) {
					this.forceFullPaint = true;
					this.schedulePaint();
				}
			},
			{ threshold: 0 },
		);
		this.cleanups.push(stopIntersect);

		const onVisibility = () => {
			this.updateBlink();
			if (!document.hidden && this.visible) {
				this.forceFullPaint = true;
				this.schedulePaint();
			}
		};
		document.addEventListener("visibilitychange", onVisibility);
		this.cleanups.push(() => document.removeEventListener("visibilitychange", onVisibility));

		on(this.input, "focus", () => {
			this.focused = true;
			this.cursorBlinkOn = true;
			this.updateBlink();
			this.forceFullPaint = true;
			this.schedulePaint();
		});
		on(this.input, "blur", () => {
			this.focused = false;
			this.stopBlink();
			this.cursorBlinkOn = true;
			this.forceFullPaint = true;
			this.schedulePaint();
		});

		on(this.input, "compositionend", (event) => {
			const text = event.data;
			this.input.value = "";
			if (text.length > 0 && this.vt !== null) {
				this.resetBlink();
				this.onInput(new TextEncoder().encode(text));
			}
		});

		on(this.input, "input", () => {
			if (this.input.value.length === 0) return;
			// Non-IME fallback for mobile/autofill input events.
			const text = this.input.value;
			this.input.value = "";
			this.resetBlink();
			this.onInput(new TextEncoder().encode(text));
		});

		on(this.input, "paste", (event) => {
			event.preventDefault();
			const text = event.clipboardData?.getData("text/plain") ?? "";
			this.sendPaste(text);
		});

		on(this.input, "keydown", (event) => {
			if (event.isComposing || event.keyCode === 229 || this.vt === null) return;

			// Copy shortcut: Cmd+C on macOS, Ctrl+Shift+C on Linux/Windows.
			const isCopy = isMac
				? event.metaKey && !event.ctrlKey && !event.altKey && event.code === "KeyC"
				: event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.code === "KeyC";
			if (isCopy) {
				const selected = this.vt.getSelectedText();
				if (selected.length > 0) {
					event.preventDefault();
					void navigator.clipboard?.writeText(selected).catch(() => undefined);
					this.vt.clearSelection();
					this.forceFullPaint = true;
					this.schedulePaint();
				}
				return;
			}

			// Paste shortcut: let browser/Electron fire `paste` event cleanly on the textarea.
			const isPaste = isMac
				? event.metaKey && !event.ctrlKey && !event.altKey && event.code === "KeyV"
				: event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.code === "KeyV";
			if (isPaste) return;

			// Local scrollback navigation via Shift+PageUp/PageDown/Home/End.
			if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
				if (event.key === "PageUp") {
					event.preventDefault();
					this.vt.scrollViewport({ tag: "delta", delta: -Math.max(1, this.rows - 1) });
					this.forceFullPaint = true;
					this.schedulePaint();
					return;
				}
				if (event.key === "PageDown") {
					event.preventDefault();
					this.vt.scrollViewport({ tag: "delta", delta: Math.max(1, this.rows - 1) });
					this.forceFullPaint = true;
					this.schedulePaint();
					return;
				}
				if (event.key === "Home") {
					event.preventDefault();
					this.vt.scrollViewport({ tag: "top" });
					this.forceFullPaint = true;
					this.schedulePaint();
					return;
				}
				if (event.key === "End") {
					event.preventDefault();
					this.vt.scrollViewport({ tag: "bottom" });
					this.forceFullPaint = true;
					this.schedulePaint();
					return;
				}
			}

			// Ignore bare modifier keys and macOS Cmd shortcuts not handled above.
			if (
				event.key === "Shift" ||
				event.key === "Control" ||
				event.key === "Alt" ||
				event.key === "Meta" ||
				(isMac && event.metaKey)
			) {
				return;
			}

			const encoded = this.vt.encodeKey({
				action: event.repeat ? "repeat" : "press",
				code: event.code,
				key: event.key,
				ctrlKey: event.ctrlKey,
				shiftKey: event.shiftKey,
				altKey: event.altKey,
				metaKey: event.metaKey,
			});
			if (encoded.byteLength > 0) {
				event.preventDefault();
				event.stopPropagation();
				this.vt.scrollViewport({ tag: "bottom" });
				this.vt.clearSelection();
				this.resetBlink();
				this.onInput(encoded);
			}
		});

		on(this.canvas, "mousedown", (event) => {
			this.focus();
			if (this.vt === null) return;
			const pos = this.cellFromEvent(event);
			if (this.vt.isMouseTracking() && !event.shiftKey) {
				event.preventDefault();
				this.anyMouseDown = true;
				const button =
					event.button === 0 ? "left" : event.button === 1 ? "middle" : event.button === 2 ? "right" : "none";
				const bytes = this.vt.encodeMouse({
					action: "press",
					button,
					x: pos.x,
					y: pos.y,
					screenWidth: this.cols * this.cellWidth,
					screenHeight: this.rows * this.cellHeight,
					cellWidth: this.cellWidth,
					cellHeight: this.cellHeight,
					ctrlKey: event.ctrlKey,
					shiftKey: event.shiftKey,
					altKey: event.altKey,
					metaKey: event.metaKey,
					anyButtonPressed: true,
				});
				if (bytes.byteLength > 0) this.onInput(bytes);
				return;
			}
			if (event.button === 0) {
				this.selecting = true;
				this.selAnchor = { col: pos.col, row: pos.row };
				this.vt.clearSelection();
				this.forceFullPaint = true;
				this.schedulePaint();
			}
		});

		const onMouseMove = (event: MouseEvent) => {
			if (this.vt === null) return;
			const pos = this.cellFromEvent(event);
			if (this.anyMouseDown && this.vt.isMouseTracking() && !event.shiftKey) {
				const bytes = this.vt.encodeMouse({
					action: "motion",
					button: "left",
					x: pos.x,
					y: pos.y,
					screenWidth: this.cols * this.cellWidth,
					screenHeight: this.rows * this.cellHeight,
					cellWidth: this.cellWidth,
					cellHeight: this.cellHeight,
					ctrlKey: event.ctrlKey,
					shiftKey: event.shiftKey,
					altKey: event.altKey,
					metaKey: event.metaKey,
					anyButtonPressed: true,
				});
				if (bytes.byteLength > 0) this.onInput(bytes);
				return;
			}
			if (this.selecting && this.selAnchor !== null) {
				this.vt.selectRange(this.selAnchor.col, this.selAnchor.row, pos.col, pos.row);
				this.forceFullPaint = true;
				this.schedulePaint();
			}
		};

		const onMouseUp = (event: MouseEvent) => {
			if (this.vt === null) return;
			if (this.anyMouseDown) {
				this.anyMouseDown = false;
				const pos = this.cellFromEvent(event);
				const button =
					event.button === 0 ? "left" : event.button === 1 ? "middle" : event.button === 2 ? "right" : "none";
				const bytes = this.vt.encodeMouse({
					action: "release",
					button,
					x: pos.x,
					y: pos.y,
					screenWidth: this.cols * this.cellWidth,
					screenHeight: this.rows * this.cellHeight,
					cellWidth: this.cellWidth,
					cellHeight: this.cellHeight,
					ctrlKey: event.ctrlKey,
					shiftKey: event.shiftKey,
					altKey: event.altKey,
					metaKey: event.metaKey,
					anyButtonPressed: false,
				});
				if (bytes.byteLength > 0) this.onInput(bytes);
			}
			this.selecting = false;
		};

		window.addEventListener("mousemove", onMouseMove);
		window.addEventListener("mouseup", onMouseUp);
		this.cleanups.push(() => {
			window.removeEventListener("mousemove", onMouseMove);
			window.removeEventListener("mouseup", onMouseUp);
		});

		on(
			this.canvas,
			"wheel",
			(event) => {
				if (this.vt === null) return;
				event.preventDefault();
				const lines = Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / 40));
				if (this.vt.isMouseTracking() && !event.shiftKey) {
					const pos = this.cellFromEvent(event);
					const bytes = this.vt.encodeMouse({
						action: "press",
						button: lines < 0 ? "wheelUp" : "wheelDown",
						x: pos.x,
						y: pos.y,
						screenWidth: this.cols * this.cellWidth,
						screenHeight: this.rows * this.cellHeight,
						cellWidth: this.cellWidth,
						cellHeight: this.cellHeight,
						ctrlKey: event.ctrlKey,
						shiftKey: event.shiftKey,
						altKey: event.altKey,
						metaKey: event.metaKey,
					});
					if (bytes.byteLength > 0) this.onInput(bytes);
					return;
				}
				this.vt.scrollViewport({ tag: "delta", delta: lines });
				this.forceFullPaint = true;
				this.schedulePaint();
			},
			{ passive: false },
		);
	}

	private schedulePaint(): void {
		if (this.disposed || !this.visible || document.hidden) return;
		if (this.rafId !== null) return;
		this.rafId = requestAnimationFrame(() => {
			this.rafId = null;
			this.paint();
		});
	}

	private paint(): void {
		if (this.disposed || this.renderState === null || !this.visible || document.hidden) return;
		const resizingBackingStore = this.canvas.width !== this.targetPixelW || this.canvas.height !== this.targetPixelH;
		if (resizingBackingStore) {
			this.canvas.width = this.targetPixelW;
			this.canvas.height = this.targetPixelH;
			this.forceFullPaint = true;
		}
		const frame = this.renderState.update(this.forceFullPaint, this.prevCursorRow);
		const full = this.forceFullPaint || frame.dirty === "full";
		if (!full && frame.dirty === "none") return;
		this.forceFullPaint = false;

		const ctx = this.ctx;
		const dpr = this.dpr;
		const cw = this.cellWidth;
		const ch = this.cellHeight;
		const family = this.resolvedFontFamily();
		const bgCss = rgbCss(frame.background);
		const fgCss = rgbCss(frame.foreground);
		const cursorRow = frame.cursor.visible && frame.cursor.inViewport ? frame.cursor.y : null;

		ctx.save();
		ctx.scale(dpr, dpr);
		ctx.textBaseline = "alphabetic";

		if (full) {
			ctx.fillStyle = bgCss;
			ctx.fillRect(0, 0, this.canvas.width / dpr, this.canvas.height / dpr);
		}

		for (const row of frame.lines) {
			if (!full && !row.dirty) continue;
			const yTop = PADDING_Y + row.y * ch;
			ctx.fillStyle = bgCss;
			ctx.fillRect(0, yTop, this.canvas.width / dpr, ch);

			for (const cell of row.cells) {
				if (cell.wide === CELL_WIDE.SPACER_TAIL) continue;
				const span = cell.wide === CELL_WIDE.WIDE ? 2 : 1;
				const xLeft = PADDING_X + cell.col * cw;
				const width = span * cw;
				const inverse = (cell.flags & STYLE_FLAG.INVERSE) !== 0;

				let fg = cell.fg !== null ? rgbCss(cell.fg) : fgCss;
				let bg = cell.bg !== null ? rgbCss(cell.bg) : null;
				if (inverse) {
					const origFg = fg;
					fg = bg ?? bgCss;
					bg = origFg;
				}

				if (bg !== null) {
					ctx.fillStyle = bg;
					ctx.fillRect(xLeft, yTop, Math.ceil(width), ch);
				}

				if (cell.selected) {
					ctx.fillStyle = this.palette.selectionRgba;
					ctx.fillRect(xLeft, yTop, Math.ceil(width), ch);
				}

				const invisible = (cell.flags & STYLE_FLAG.INVISIBLE) !== 0;
				if (!invisible && cell.text.length > 0 && cell.text !== " ") {
					const bold = (cell.flags & STYLE_FLAG.BOLD) !== 0;
					const italic = (cell.flags & STYLE_FLAG.ITALIC) !== 0;
					const faint = (cell.flags & STYLE_FLAG.FAINT) !== 0;
					ctx.font = `${italic ? "italic " : ""}${bold ? "600 " : ""}${FONT_SIZE}px ${family}`;
					ctx.fillStyle = fg;
					if (faint) ctx.globalAlpha = 0.55;
					ctx.fillText(cell.text, xLeft, yTop + this.baselineOffset);
					if (faint) ctx.globalAlpha = 1;
				}

				if (cell.underline > 0) {
					ctx.fillStyle = fg;
					ctx.fillRect(xLeft, yTop + ch - 2, width, 1);
				}
				if ((cell.flags & STYLE_FLAG.STRIKETHROUGH) !== 0) {
					ctx.fillStyle = fg;
					ctx.fillRect(xLeft, yTop + Math.round(ch * 0.52), width, 1);
				}
			}
		}

		// Cursor: blinks at 530ms while focused (unless reduced motion), stays hollow when unfocused.
		const cursor = frame.cursor;
		const showCursor = cursor.visible && cursor.inViewport && (!this.focused || this.cursorBlinkOn);
		this.prevCursorRow = cursorRow;
		if (showCursor) {
			const cx = PADDING_X + cursor.x * cw;
			const cy = PADDING_Y + cursor.y * ch;
			const cursorCss = frame.cursorColor !== null ? rgbCss(frame.cursorColor) : fgCss;
			ctx.fillStyle = cursorCss;
			ctx.strokeStyle = cursorCss;
			if (!this.focused || cursor.style === "hollow") {
				ctx.lineWidth = 1;
				ctx.strokeRect(cx + 0.5, cy + 0.5, cw - 1, ch - 1);
			} else if (cursor.style === "bar") {
				ctx.fillRect(cx, cy + 1, 2, ch - 2);
			} else if (cursor.style === "underline") {
				ctx.fillRect(cx, cy + ch - 2, cw, 2);
			} else {
				ctx.globalAlpha = 0.72;
				ctx.fillRect(cx, cy, cw, ch);
				ctx.globalAlpha = 1;
			}
		}

		ctx.restore();
		this.renderState.clean();
	}
}
