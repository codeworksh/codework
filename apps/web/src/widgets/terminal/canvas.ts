import { isMac } from "@codeworksh/widget/view";
import {
	loadVt,
	type VtEngine,
	type VtFrame,
	type VtRenderState,
	type VtSearchResult,
	type VtTerminal,
} from "@codeworksh/vt";
import wasmUrl from "@codeworksh/vt/wasm?url";

import { observeIntersection, observeResize } from "../../lib/observers";
import { type TerminalSelection, terminalSelectionLineRange } from "./context";
import { findTerminalLinkAt, type TerminalLinkHit } from "./links";
import type { TerminalSkinPalette } from "./palette";
import { type CellRange, ensureNerdFontLoaded, renderVtFrame, withNerdFontFallback } from "./renderer";

const FONT_FAMILY = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const FONT_SIZE = 13;
const LINE_HEIGHT_MULT = 1.38;
const PADDING_X = 10;
const PADDING_Y = 8;
const CURSOR_BLINK_MS = 530;
const CURSOR_IDLE_MS = 10_000;
const MULTI_CLICK_MS = 420;
const MULTI_CLICK_DIST_PX = 6;
const SCROLLBAR_MIN_THUMB_PX = 24;
const AUTOSCROLL_INTERVAL_MS = 45;
const AUTOSCROLL_RAMP_PX = 50;
const AUTOSCROLL_MAX_ROWS = 15;
const MAX_PRESERVED_SELECTION_CHARS = 8_000;

let cachedEngine: Promise<VtEngine> | undefined;
let cachedLayoutMap: ReadonlyMap<string, string> | undefined;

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

function loadKeyboardLayoutMap(): void {
	if (cachedLayoutMap !== undefined || typeof navigator === "undefined") return;
	const kb = (
		navigator as unknown as { readonly keyboard?: { readonly getLayoutMap?: () => Promise<Map<string, string>> } }
	).keyboard;
	if (typeof kb?.getLayoutMap !== "function") return;
	void kb
		.getLayoutMap()
		.then((map) => {
			cachedLayoutMap = map;
		})
		.catch(() => undefined);
}

export interface TerminalCanvasOptions {
	readonly container: HTMLElement;
	readonly palette: TerminalSkinPalette;
	readonly onInput: (bytes: Uint8Array) => void;
	readonly onResize: (cols: number, rows: number) => void;
	readonly onReady?: ((size: { readonly cols: number; readonly rows: number }) => void) | undefined;
	readonly onSelectionChange?: ((selectedText: string) => void) | undefined;
	readonly onLinkActivate?: ((hit: TerminalLinkHit) => void) | undefined;
	readonly onSearchResult?: ((result: VtSearchResult) => void) | undefined;
	readonly onFindOpen?: (() => void) | undefined;
	readonly onScrolledUpChange?: ((scrolledUp: boolean) => void) | undefined;
	readonly onContextMenu?:
		| ((pos: { readonly x: number; readonly y: number }, fromKeyboard: boolean) => void)
		| undefined;
}

/**
 * Imperative Canvas 2D terminal surface backed by an isolated per-terminal `libghostty-vt` WASM instance.
 *
 * Keeps all per-frame VT rendering, dirty-row repaints, scrollbar, wheel accumulation, multi-click
 * selection, edge autoscroll, link hovering, focus reporting, and resize math outside React state.
 */
export class TerminalCanvasController {
	private readonly container: HTMLElement;
	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D;
	private readonly input: HTMLTextAreaElement;
	private readonly scrollTrack: HTMLDivElement;
	private readonly scrollThumb: HTMLDivElement;
	private readonly onInput: (bytes: Uint8Array) => void;
	private readonly onResize: (cols: number, rows: number) => void;
	private readonly onSelectionChange?: ((selectedText: string) => void) | undefined;
	private readonly onLinkActivate?: ((hit: TerminalLinkHit) => void) | undefined;
	private readonly onSearchResult?: ((result: VtSearchResult) => void) | undefined;
	private readonly onFindOpen?: (() => void) | undefined;
	private readonly onScrolledUpChange?: ((scrolledUp: boolean) => void) | undefined;
	private readonly onContextMenu?:
		| ((pos: { readonly x: number; readonly y: number }, fromKeyboard: boolean) => void)
		| undefined;
	private readonly reducedMotion: MediaQueryList | null;

	private palette: TerminalSkinPalette;
	private vt: VtTerminal | null = null;
	private renderState: VtRenderState | null = null;
	private lastFrame: VtFrame | null = null;
	private searchResult: VtSearchResult | undefined;
	private disposed = false;

	private cellWidth = 8;
	private cellHeight = 18;
	private baselineOffset = 14;
	private fontFamily = withNerdFontFallback(FONT_FAMILY);
	private cols = 80;
	private rows = 24;
	private dpr = 1;
	private targetPixelW = 1;
	private targetPixelH = 1;
	private prevCursorRow: number | null = null;

	private visible = true;
	private focused = false;
	private cursorBlinkOn = true;
	private cursorDirty = false;
	private lastActivity = 0;
	private blinkTimer: ReturnType<typeof setInterval> | null = null;
	private rafId: number | null = null;
	private resizeTimer: ReturnType<typeof setTimeout> | null = null;
	private forceFullPaint = true;

	private pendingChunks: Array<Uint8Array> = [];
	private wheelRemainder = 0;
	private selecting = false;
	private selAnchor: { col: number; row: number } | null = null;
	private lastClick: { count: number; time: number; x: number; y: number } | null = null;
	private lastSelectedText = "";
	private autoscrollTimer: ReturnType<typeof setInterval> | null = null;
	private dragClientX = 0;
	private dragClientY = 0;
	private anyMouseDown = false;
	private scrollDragging = false;
	private scrollDragOffsetY = 0;
	private lastScrolledUp = false;
	private dprCleanup: (() => void) | null = null;
	private hoveredLink: TerminalLinkHit | null = null;
	private cleanups: Array<() => void> = [];

	constructor(options: TerminalCanvasOptions) {
		this.container = options.container;
		this.palette = options.palette;
		this.onInput = options.onInput;
		this.onResize = options.onResize;
		this.onSelectionChange = options.onSelectionChange;
		this.onLinkActivate = options.onLinkActivate;
		this.onFindOpen = options.onFindOpen;
		this.onSearchResult = options.onSearchResult;
		this.onScrolledUpChange = options.onScrolledUpChange;
		this.onContextMenu = options.onContextMenu;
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

		// Thin overlay scrollbar driven directly by `vt.getScrollbar()` (zero React re-renders).
		this.scrollTrack = document.createElement("div");
		this.scrollTrack.className =
			"absolute top-1 right-1 bottom-1 z-10 w-2.5 cursor-pointer select-none opacity-0 transition-opacity duration-150 ease-out hover:opacity-100 motion-reduce:transition-none";
		this.scrollTrack.style.display = "none";

		this.scrollThumb = document.createElement("div");
		this.scrollThumb.className = "w-1.5 ml-auto rounded-full bg-terminal-scrollbar hover:bg-terminal-scrollbar-hover";
		this.scrollThumb.style.position = "absolute";
		this.scrollThumb.style.right = "0";
		this.scrollTrack.appendChild(this.scrollThumb);

		this.container.replaceChildren(this.canvas, this.input, this.scrollTrack);
		this.container.style.backgroundColor = this.palette.backgroundHex;

		loadKeyboardLayoutMap();
		this.measureFont();
		this.syncGeometry(false);
		this.bindEvents();

		void ensureNerdFontLoaded().then((loaded) => {
			if (!loaded || this.disposed) return;
			this.forceFullPaint = true;
			this.schedulePaint();
		});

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
		if (this.resolvedFontFamily() !== this.fontFamily) {
			this.measureFont();
			this.syncGeometry(true);
		}
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	write(bytes: Uint8Array): void {
		if (this.disposed || bytes.byteLength === 0) return;
		if (this.vt === null) {
			this.pendingChunks.push(bytes);
			return;
		}
		// Preserve user selection across output unless incoming output actually mutates it.
		const priorSel =
			this.lastSelectedText.length > 0 && this.lastSelectedText.length <= MAX_PRESERVED_SELECTION_CHARS
				? this.vt.getSelectedText()
				: "";
		this.vt.write(bytes);
		if (priorSel.length > 0 && this.vt.getSelectedText() !== priorSel) {
			this.vt.clearSelection();
			this.notifySelection("");
		}
		this.wakeBlink();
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
		if (this.cols !== this.vt.cols || this.rows !== this.vt.rows) {
			this.vt.resize(this.cols, this.rows, this.cellWidth, this.cellHeight);
			this.onResize(this.cols, this.rows);
		}
		this.notifySelection("");
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	clear(): void {
		if (this.disposed) return;
		this.pendingChunks = [];
		this.vt?.clear();
		this.notifySelection("");
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	private reportSearch(result: VtSearchResult): void {
		if (result.total === this.searchResult?.total && result.selectedIndex === this.searchResult.selectedIndex) return;
		this.searchResult = result;
		this.onSearchResult?.(result);
	}

	search(needle: string, direction: "next" | "prev" = "next"): void {
		if (this.disposed || this.vt === null) return;
		this.reportSearch(this.vt.search(needle, direction));
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	clearSearch(): void {
		if (this.disposed || this.vt === null) return;
		this.vt.clearSearch();
		this.searchResult = undefined;
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	getSelectedText(): string {
		return this.vt?.getSelectedText() ?? "";
	}

	getSelection(): TerminalSelection | null {
		const sel = this.vt?.getSelection();
		if (sel === null || sel === undefined) return null;
		const { lineStart, lineEnd } = terminalSelectionLineRange(sel.startRow, sel.rowsText);
		return { text: sel.text, lineStart, lineEnd };
	}

	clearSelection(): void {
		if (this.vt === null) return;
		this.vt.clearSelection();
		this.notifySelection("");
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	selectAll(): void {
		if (this.vt === null) return;
		if (this.vt.selectAll()) {
			this.notifySelection(this.vt.getSelectedText());
			this.forceFullPaint = true;
			this.schedulePaint();
		}
	}

	scrollToBottom(): void {
		if (this.vt === null) return;
		this.vt.scrollViewport({ tag: "bottom" });
		this.forceFullPaint = true;
		this.schedulePaint();
	}

	pasteText(text: string): void {
		this.sendPaste(text);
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
		this.stopAutoscroll();
		this.dprCleanup?.();
		this.dprCleanup = null;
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
		this.lastFrame = null;
		this.container.replaceChildren();
	}

	private notifySelection(next: string): void {
		if (next === this.lastSelectedText) return;
		this.lastSelectedText = next;
		this.onSelectionChange?.(next);
	}

	private resolvedFontFamily(): string {
		const computed = getComputedStyle(this.container).getPropertyValue("--font-mono").trim();
		const base = computed.length > 0 && !computed.includes("var(") ? computed : FONT_FAMILY;
		return withNerdFontFallback(base);
	}

	private measureFont(): void {
		const family = this.resolvedFontFamily();
		this.fontFamily = family;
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

	private cellFromClient(clientX: number, clientY: number): { col: number; row: number; x: number; y: number } {
		const rect = this.canvas.getBoundingClientRect();
		const x = Math.max(0, clientX - rect.left - PADDING_X);
		const y = Math.max(0, clientY - rect.top - PADDING_Y);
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
			// An idle cursor settles solid so a focused, quiet terminal stops repainting.
			if (performance.now() - this.lastActivity > CURSOR_IDLE_MS) {
				this.stopBlink();
				if (this.cursorBlinkOn) return;
				this.cursorBlinkOn = true;
			} else {
				this.cursorBlinkOn = !this.cursorBlinkOn;
			}
			this.cursorDirty = true;
			this.schedulePaint();
		}, CURSOR_BLINK_MS);
	}

	private wakeBlink(): void {
		this.lastActivity = performance.now();
		if (this.blinkTimer === null) this.updateBlink();
	}

	private resetBlink(): void {
		this.stopBlink();
		this.cursorBlinkOn = true;
		this.lastActivity = performance.now();
		this.updateBlink();
	}

	private stopBlink(): void {
		if (this.blinkTimer !== null) {
			clearInterval(this.blinkTimer);
			this.blinkTimer = null;
		}
	}

	private updateScrollbar(): void {
		if (this.vt === null) return;
		const sb = this.vt.getScrollbar();
		const maxOffset = Math.max(0, sb.total - sb.len);
		const scrolledUp = maxOffset > 0 && sb.offset < maxOffset;
		if (scrolledUp !== this.lastScrolledUp) {
			this.lastScrolledUp = scrolledUp;
			this.onScrolledUpChange?.(scrolledUp);
		}
		if (maxOffset === 0 || sb.len <= 0) {
			this.scrollTrack.style.display = "none";
			return;
		}
		this.scrollTrack.style.display = "block";
		const trackHeight = this.scrollTrack.clientHeight || Math.max(1, this.container.clientHeight - 8);
		const thumbHeight = Math.min(trackHeight, Math.max(SCROLLBAR_MIN_THUMB_PX, (trackHeight * sb.len) / sb.total));
		const travel = Math.max(0, trackHeight - thumbHeight);
		const thumbTop = travel * (Math.min(sb.offset, maxOffset) / maxOffset);
		this.scrollThumb.style.height = `${Math.round(thumbHeight)}px`;
		this.scrollThumb.style.transform = `translateY(${Math.round(thumbTop)}px)`;
		this.scrollTrack.style.opacity = scrolledUp || this.scrollDragging ? "0.9" : "";
	}

	private watchDpr(): void {
		this.dprCleanup?.();
		this.dprCleanup = null;
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
		const onChange = () => {
			if (this.disposed) return;
			this.measureFont();
			this.syncGeometry(true);
			this.watchDpr();
		};
		mq.addEventListener("change", onChange, { once: true });
		this.dprCleanup = () => mq.removeEventListener("change", onChange);
	}

	private startAutoscroll(): void {
		if (this.autoscrollTimer !== null) return;
		this.autoscrollTimer = setInterval(() => {
			if (!this.selecting || this.selAnchor === null || this.vt === null) {
				this.stopAutoscroll();
				return;
			}
			const rect = this.canvas.getBoundingClientRect();
			const dist =
				this.dragClientY < rect.top
					? this.dragClientY - rect.top
					: this.dragClientY > rect.bottom
						? this.dragClientY - rect.bottom
						: 0;
			if (dist === 0) return;
			const ramp = Math.max(-1, Math.min(1, dist / AUTOSCROLL_RAMP_PX));
			const rows = Math.sign(ramp) + Math.round(ramp * (AUTOSCROLL_MAX_ROWS - 1));
			this.vt.scrollViewport({ tag: "delta", delta: rows });
			const pos = this.cellFromClient(this.dragClientX, this.dragClientY);
			this.vt.selectRange(this.selAnchor.col, this.selAnchor.row, pos.col, pos.row);
			this.notifySelection(this.vt.getSelectedText());
			this.forceFullPaint = true;
			this.schedulePaint();
		}, AUTOSCROLL_INTERVAL_MS);
	}

	private stopAutoscroll(): void {
		if (this.autoscrollTimer !== null) {
			clearInterval(this.autoscrollTimer);
			this.autoscrollTimer = null;
		}
	}

	private updateHoveredLink(event: MouseEvent): void {
		const modHeld = isMac ? event.metaKey : event.ctrlKey;
		if (!modHeld || this.vt === null || this.lastFrame === null) {
			if (this.hoveredLink !== null) {
				this.hoveredLink = null;
				this.canvas.style.cursor = "";
				this.forceFullPaint = true;
				this.schedulePaint();
			}
			return;
		}
		const pos = this.cellFromClient(event.clientX, event.clientY);
		const osc8 = this.vt.hyperlinkAt(pos.col, pos.row);
		const hit = findTerminalLinkAt(this.lastFrame.lines, pos.col, pos.row, osc8);
		const same =
			hit?.target === this.hoveredLink?.target &&
			hit?.range.start.row === this.hoveredLink?.range.start.row &&
			hit?.range.start.col === this.hoveredLink?.range.start.col;
		if (same) return;
		this.hoveredLink = hit;
		this.canvas.style.cursor = hit !== null ? "pointer" : "";
		this.forceFullPaint = true;
		this.schedulePaint();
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
		this.watchDpr();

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

		const motion = this.reducedMotion;
		if (motion !== null) {
			const onMotion = () => {
				this.updateBlink();
				this.cursorDirty = true;
				this.schedulePaint();
			};
			motion.addEventListener("change", onMotion);
			this.cleanups.push(() => motion.removeEventListener("change", onMotion));
		}

		on(this.input, "focus", () => {
			this.focused = true;
			this.cursorBlinkOn = true;
			this.lastActivity = performance.now();
			this.updateBlink();
			if (this.vt !== null) {
				const report = this.vt.encodeFocus(true);
				if (report.byteLength > 0) this.onInput(report);
			}
			this.forceFullPaint = true;
			this.schedulePaint();
		});
		on(this.input, "blur", () => {
			this.focused = false;
			this.stopBlink();
			this.cursorBlinkOn = true;
			if (this.vt !== null) {
				const report = this.vt.encodeFocus(false);
				if (report.byteLength > 0) this.onInput(report);
			}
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
			if (event.isComposing || event.keyCode === 229 || event.key === "Process" || this.vt === null) return;

			// Find shortcut: Cmd+F on macOS, Ctrl+Shift+F on Linux/Windows.
			const isFind = isMac
				? event.metaKey && !event.ctrlKey && !event.altKey && event.code === "KeyF"
				: event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.code === "KeyF";
			if (isFind && this.onFindOpen !== undefined) {
				event.preventDefault();
				event.stopPropagation();
				this.onFindOpen();
				return;
			}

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
					this.notifySelection("");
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

			// Keyboard context menu: the Menu key, or Shift+F10 outside full-screen apps that may bind it.
			if (
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey &&
				(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10" && !this.vt.isAlternateScreen()))
			) {
				if (this.openKeyboardContextMenu()) {
					event.preventDefault();
					event.stopPropagation();
					return;
				}
			}

			// Select all: Cmd+A on macOS
			if (isMac && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyA") {
				event.preventDefault();
				if (this.vt.selectAll()) {
					this.notifySelection(this.vt.getSelectedText());
					this.forceFullPaint = true;
					this.schedulePaint();
				}
				return;
			}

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

			// AltGraph international text (European keyboards): send UTF-8 text directly.
			if (event.getModifierState("AltGraph") && event.key.length === 1) {
				event.preventDefault();
				event.stopPropagation();
				this.vt.scrollViewport({ tag: "bottom" });
				this.resetBlink();
				this.onInput(new TextEncoder().encode(event.key));
				return;
			}

			// Native shell prompt navigation & line-delete shortcuts (disabled in alt-screen apps like vim).
			if (!this.vt.isAlternateScreen() && !event.shiftKey) {
				let promptSeq: string | null = null;
				if (isMac && event.metaKey && !event.ctrlKey && !event.altKey) {
					if (event.key === "ArrowLeft") promptSeq = "\x01"; // Ctrl+A (line start)
					else if (event.key === "ArrowRight") promptSeq = "\x05"; // Ctrl+E (line end)
					else if (event.key === "Backspace") promptSeq = "\x15"; // Ctrl+U (delete to line start)
				} else if (isMac && event.altKey && !event.ctrlKey && !event.metaKey) {
					if (event.key === "ArrowLeft") promptSeq = "\x1bb"; // Meta-b (word back)
					else if (event.key === "ArrowRight") promptSeq = "\x1bf"; // Meta-f (word forward)
				} else if (!isMac && event.ctrlKey && !event.altKey && !event.metaKey) {
					if (event.key === "ArrowLeft") promptSeq = "\x1bb";
					else if (event.key === "ArrowRight") promptSeq = "\x1bf";
				}
				if (promptSeq !== null) {
					event.preventDefault();
					event.stopPropagation();
					this.vt.scrollViewport({ tag: "bottom" });
					this.vt.clearSelection();
					this.notifySelection("");
					this.resetBlink();
					this.onInput(new TextEncoder().encode(promptSeq));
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
				isMac,
				layoutKey: cachedLayoutMap?.get(event.code),
			});
			if (encoded.byteLength > 0) {
				event.preventDefault();
				event.stopPropagation();
				this.vt.scrollViewport({ tag: "bottom" });
				this.vt.clearSelection();
				this.notifySelection("");
				this.resetBlink();
				this.onInput(encoded);
			}
		});

		// Scrollbar click & drag
		on(this.scrollTrack, "mousedown", (event) => {
			if (this.vt === null || event.button !== 0) return;
			event.preventDefault();
			event.stopPropagation();
			const sb = this.vt.getScrollbar();
			const maxOffset = Math.max(0, sb.total - sb.len);
			if (maxOffset === 0) return;
			const trackRect = this.scrollTrack.getBoundingClientRect();
			const thumbRect = this.scrollThumb.getBoundingClientRect();
			this.scrollDragging = true;
			if (event.clientY >= thumbRect.top && event.clientY <= thumbRect.bottom) {
				this.scrollDragOffsetY = event.clientY - thumbRect.top;
			} else {
				this.scrollDragOffsetY = thumbRect.height / 2;
				const travel = Math.max(1, trackRect.height - thumbRect.height);
				const top = Math.max(0, Math.min(event.clientY - trackRect.top - this.scrollDragOffsetY, travel));
				this.vt.scrollViewport({ tag: "row", row: Math.round((top / travel) * maxOffset) });
				this.forceFullPaint = true;
				this.schedulePaint();
			}
		});

		on(this.canvas, "contextmenu", (event) => {
			if (this.vt === null || this.onContextMenu === undefined) return;
			if (this.vt.isMouseTracking() && !event.shiftKey) return;
			event.preventDefault();
			this.onContextMenu({ x: event.clientX, y: event.clientY }, false);
		});

		// Platforms that turn the Menu key into a `contextmenu` on the focused element.
		on(this.input, "contextmenu", (event) => {
			if (this.openKeyboardContextMenu()) event.preventDefault();
		});

		on(this.canvas, "mousedown", (event) => {
			this.focus();
			if (this.vt === null) return;
			// Ignore macOS Ctrl-click (context menu).
			if (event.button === 0 && isMac && event.ctrlKey) return;
			const pos = this.cellFromClient(event.clientX, event.clientY);

			// Cmd/Ctrl-click link activation
			if (event.button === 0 && (isMac ? event.metaKey : event.ctrlKey) && this.onLinkActivate !== undefined) {
				const osc8 = this.vt.hyperlinkAt(pos.col, pos.row);
				const hit =
					this.lastFrame !== null ? findTerminalLinkAt(this.lastFrame.lines, pos.col, pos.row, osc8) : null;
				if (hit !== null) {
					event.preventDefault();
					this.onLinkActivate(hit);
					return;
				}
			}

			if (this.vt.isMouseTracking() && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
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
				event.preventDefault();
				const now = event.timeStamp;
				const prev = this.lastClick;
				const repeats =
					prev !== null &&
					now - prev.time <= MULTI_CLICK_MS &&
					Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= MULTI_CLICK_DIST_PX;
				const count = repeats ? (prev.count >= 3 ? 1 : prev.count + 1) : 1;
				this.lastClick = { count, time: now, x: event.clientX, y: event.clientY };

				if (count === 2) {
					this.selecting = false;
					this.selAnchor = null;
					this.vt.selectWord(pos.col, pos.row);
					this.notifySelection(this.vt.getSelectedText());
					this.forceFullPaint = true;
					this.schedulePaint();
					return;
				}
				if (count === 3) {
					this.selecting = false;
					this.selAnchor = null;
					this.vt.selectLine(pos.col, pos.row);
					this.notifySelection(this.vt.getSelectedText());
					this.forceFullPaint = true;
					this.schedulePaint();
					return;
				}

				this.selecting = true;
				this.selAnchor = { col: pos.col, row: pos.row };
				this.dragClientX = event.clientX;
				this.dragClientY = event.clientY;
				this.vt.clearSelection();
				this.notifySelection("");
				this.forceFullPaint = true;
				this.schedulePaint();
			}
		});

		const onMouseMove = (event: MouseEvent) => {
			if (this.vt === null) return;
			if (this.scrollDragging) {
				const sb = this.vt.getScrollbar();
				const maxOffset = Math.max(0, sb.total - sb.len);
				if (maxOffset > 0) {
					const trackRect = this.scrollTrack.getBoundingClientRect();
					const thumbHeight = this.scrollThumb.getBoundingClientRect().height;
					const travel = Math.max(1, trackRect.height - thumbHeight);
					const top = Math.max(0, Math.min(event.clientY - trackRect.top - this.scrollDragOffsetY, travel));
					this.vt.scrollViewport({ tag: "row", row: Math.round((top / travel) * maxOffset) });
					this.forceFullPaint = true;
					this.schedulePaint();
				}
				return;
			}
			if (this.selecting && this.selAnchor !== null) {
				this.dragClientX = event.clientX;
				this.dragClientY = event.clientY;
				const rect = this.canvas.getBoundingClientRect();
				if (event.clientY < rect.top || event.clientY > rect.bottom) {
					this.startAutoscroll();
				} else {
					this.stopAutoscroll();
				}
				const pos = this.cellFromClient(event.clientX, event.clientY);
				this.vt.selectRange(this.selAnchor.col, this.selAnchor.row, pos.col, pos.row);
				this.notifySelection(this.vt.getSelectedText());
				this.forceFullPaint = true;
				this.schedulePaint();
				return;
			}
			if (this.vt.isMouseTracking() && !event.shiftKey) {
				const pos = this.cellFromClient(event.clientX, event.clientY);
				const bytes = this.vt.encodeMouse({
					action: "motion",
					button: this.anyMouseDown ? "left" : "none",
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
					anyButtonPressed: this.anyMouseDown,
				});
				if (bytes.byteLength > 0) this.onInput(bytes);
				return;
			}
			this.updateHoveredLink(event);
		};
		window.addEventListener("mousemove", onMouseMove);
		this.cleanups.push(() => window.removeEventListener("mousemove", onMouseMove));

		const onMouseUp = (event: MouseEvent) => {
			if (this.scrollDragging) {
				this.scrollDragging = false;
				this.updateScrollbar();
				return;
			}
			if (this.selecting) {
				this.selecting = false;
				this.selAnchor = null;
				this.stopAutoscroll();
				if (this.vt !== null) this.notifySelection(this.vt.getSelectedText());
				return;
			}
			if (this.anyMouseDown && this.vt !== null) {
				this.anyMouseDown = false;
				if (this.vt.isMouseTracking()) {
					const pos = this.cellFromClient(event.clientX, event.clientY);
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
			}
		};
		window.addEventListener("mouseup", onMouseUp);
		this.cleanups.push(() => window.removeEventListener("mouseup", onMouseUp));

		on(
			this.canvas,
			"wheel",
			(event) => {
				if (this.vt === null) return;
				event.preventDefault();
				if (this.vt.isMouseTracking() && !event.shiftKey) {
					const pos = this.cellFromClient(event.clientX, event.clientY);
					const bytes = this.vt.encodeMouse({
						action: "press",
						button: event.deltaY < 0 ? "wheelUp" : "wheelDown",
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

				// Accumulate fractional trackpad wheel pixels for buttery scrolling.
				const pixels =
					event.deltaMode === 1
						? event.deltaY * this.cellHeight
						: event.deltaMode === 2
							? event.deltaY * this.rows * this.cellHeight
							: event.deltaY;
				const total = this.wheelRemainder + pixels / this.cellHeight;
				const deltaRows = Math.trunc(total);
				this.wheelRemainder = total - deltaRows;
				if (deltaRows === 0) return;

				// Alternate screen without mouse tracking (less, man, htop, vim): translate wheel into Up/Down arrows.
				if (this.vt.isAlternateScreen()) {
					const appCursor = this.vt.isApplicationCursor();
					const seq = deltaRows < 0 ? (appCursor ? "\x1bOA" : "\x1b[A") : appCursor ? "\x1bOB" : "\x1b[B";
					this.onInput(new TextEncoder().encode(seq.repeat(Math.min(10, Math.abs(deltaRows)))));
					return;
				}

				this.vt.scrollViewport({ tag: "delta", delta: deltaRows });
				this.forceFullPaint = true;
				this.schedulePaint();
			},
			{ passive: false },
		);
	}

	private openKeyboardContextMenu(): boolean {
		if (this.vt === null || this.onContextMenu === undefined) return false;
		const rect = this.canvas.getBoundingClientRect();
		const cursor = this.lastFrame?.cursor;
		const col = cursor?.inViewport ? cursor.x : 0;
		const row = cursor?.inViewport ? cursor.y + 1 : 0;
		this.onContextMenu(
			{
				x: Math.min(rect.right, rect.left + PADDING_X + col * this.cellWidth),
				y: Math.min(rect.bottom, rect.top + PADDING_Y + row * this.cellHeight),
			},
			true,
		);
		return true;
	}

	private schedulePaint(): void {
		if (this.disposed || this.rafId !== null || !this.visible || document.hidden) return;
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
		const frame = this.renderState.update(this.forceFullPaint, this.prevCursorRow, this.cursorDirty);
		this.cursorDirty = false;
		const full = this.forceFullPaint || frame.dirty === "full";
		if (!full && frame.dirty === "none") return;
		this.forceFullPaint = false;
		if (frame.searchResult) this.reportSearch(frame.searchResult);
		// Partial frames only carry dirty rows; keep the rest from the last frame for link hit-testing.
		const previous = this.lastFrame;
		this.lastFrame =
			full || previous === null || previous.lines.length !== frame.lines.length
				? frame
				: { ...frame, lines: frame.lines.map((line, i) => (line.dirty ? line : (previous.lines[i] ?? line))) };

		const cursorRow = frame.cursor.visible && frame.cursor.inViewport ? frame.cursor.y : null;
		this.prevCursorRow = cursorRow;

		const hoveredRange: CellRange | null = this.hoveredLink?.range ?? null;
		renderVtFrame({
			ctx: this.ctx,
			frame,
			dpr: this.dpr,
			cellWidth: this.cellWidth,
			cellHeight: this.cellHeight,
			baselineOffset: this.baselineOffset,
			paddingX: PADDING_X,
			paddingY: PADDING_Y,
			fontSize: FONT_SIZE,
			fontFamily: this.fontFamily,
			palette: this.palette,
			full,
			focused: this.focused,
			cursorBlinkOn: this.cursorBlinkOn,
			hoveredLinkRange: hoveredRange,
		});

		this.renderState.clean();
		this.updateScrollbar();
	}
}
