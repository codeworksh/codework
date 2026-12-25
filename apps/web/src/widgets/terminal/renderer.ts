import { CELL_WIDE, STYLE_FLAG, type RgbColor, type VtCell, type VtFrame } from "@codeworksh/vt";
import type { TerminalSkinPalette } from "./palette";
import nerdFontUrl from "./fonts/SymbolsNerdFontMono-Regular.woff2?url";

export interface CellRange {
	readonly start: { readonly col: number; readonly row: number };
	readonly end: { readonly col: number; readonly row: number };
}

export interface RenderFrameOptions {
	readonly ctx: CanvasRenderingContext2D;
	readonly frame: VtFrame;
	readonly dpr: number;
	readonly cellWidth: number;
	readonly cellHeight: number;
	readonly baselineOffset: number;
	readonly paddingX: number;
	readonly paddingY: number;
	readonly fontSize: number;
	readonly fontFamily: string;
	readonly palette: TerminalSkinPalette;
	readonly full: boolean;
	readonly focused: boolean;
	readonly cursorBlinkOn: boolean;
	readonly hoveredLinkRange?: CellRange | null | undefined;
}

const DEVICE_PIXEL_EPSILON = 1e-6;
const POWERLINE_LINE_WIDTH = 1;
const NERD_FONT_FAMILY = '"CodeWork Nerd Symbols"';

let nerdFontLoadPromise: Promise<boolean> | undefined;

/** Lazily registers the vendored MIT symbols-only Nerd Font once per document. */
export function ensureNerdFontLoaded(): Promise<boolean> {
	if (nerdFontLoadPromise !== undefined) return nerdFontLoadPromise;
	if (typeof FontFace === "undefined" || typeof document === "undefined" || !("fonts" in document)) {
		nerdFontLoadPromise = Promise.resolve(false);
		return nerdFontLoadPromise;
	}
	const face = new FontFace("CodeWork Nerd Symbols", `url(${nerdFontUrl}) format("woff2")`, {
		style: "normal",
		weight: "400",
	});
	nerdFontLoadPromise = face
		.load()
		.then((loaded) => {
			document.fonts.add(loaded);
			return true;
		})
		.catch(() => false);
	return nerdFontLoadPromise;
}

export const withNerdFontFallback = (fontFamily: string): string =>
	fontFamily.includes("CodeWork Nerd Symbols") ? fontFamily : `${fontFamily}, ${NERD_FONT_FAMILY}`;

type CellPoint = readonly [x: number, y: number];
type CellRect = readonly [x0: number, y0: number, x1: number, y1: number];
type PowerlineShape =
	| { readonly kind: "fill"; readonly points: readonly CellPoint[] }
	| { readonly kind: "stroke"; readonly points: readonly CellPoint[] }
	| { readonly kind: "cap"; readonly flatEdge: "left" | "right"; readonly filled: boolean }
	| { readonly kind: "rects"; readonly rects: readonly CellRect[] };

const UPPER_LEFT: CellRect = [0, 0, 0.5, 0.5];
const UPPER_RIGHT: CellRect = [0.5, 0, 1, 0.5];
const LOWER_LEFT: CellRect = [0, 0.5, 0.5, 1];
const LOWER_RIGHT: CellRect = [0.5, 0.5, 1, 1];
const EIGHTHS = [1, 2, 3, 4, 5, 6, 7] as const;

// Box drawing (U+2500..U+257F): weight (0 none, 1 light, 2 heavy) for top, right, bottom, left arms.
const BOX_ARMS =
	"0101 0202 1010 2020 - - - - - - - - 0110 0210 0120 0220 0011 0012 0021 0022 1100 1200 2100 2200 1001 1002 2001 2002 1110 1210 2110 1120 2120 2210 1220 2220 1011 1012 2011 1021 2021 2012 1022 2022 0111 0112 0211 0212 0121 0122 0221 0222 1101 1102 1201 1202 2101 2102 2201 2202 1111 1112 1211 1212 2111 1121 2121 2112 2211 1122 1221 2212 1222 2122 2221 2222 - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - 0110 0011 1001 1100 - - - 0001 1000 0100 0010 0002 2000 0200 0020 0201 1020 0102 2010";

interface BoxGlyph {
	readonly arms: readonly number[];
	readonly rounded: boolean;
}

const BOX_GLYPHS = new Map<string, BoxGlyph>();
for (const [index, arms] of BOX_ARMS.split(" ").entries()) {
	if (arms !== "-") {
		BOX_GLYPHS.set(String.fromCharCode(0x2500 + index), {
			arms: arms.split("").map(Number),
			rounded: index >= 0x6d && index <= 0x70,
		});
	}
}

const POWERLINE_SHAPES: ReadonlyMap<string, PowerlineShape> = new Map<string, PowerlineShape>([
	[
		"\ue0b0",
		{
			kind: "fill",
			points: [
				[0, 0],
				[1, 0.5],
				[0, 1],
			],
		},
	],
	[
		"\ue0b1",
		{
			kind: "stroke",
			points: [
				[0, 0],
				[1, 0.5],
				[0, 1],
			],
		},
	],
	[
		"\ue0b2",
		{
			kind: "fill",
			points: [
				[1, 0],
				[0, 0.5],
				[1, 1],
			],
		},
	],
	[
		"\ue0b3",
		{
			kind: "stroke",
			points: [
				[1, 0],
				[0, 0.5],
				[1, 1],
			],
		},
	],
	["\ue0b4", { kind: "cap", flatEdge: "left", filled: true }],
	["\ue0b5", { kind: "cap", flatEdge: "left", filled: false }],
	["\ue0b6", { kind: "cap", flatEdge: "right", filled: true }],
	["\ue0b7", { kind: "cap", flatEdge: "right", filled: false }],
	[
		"\ue0b8",
		{
			kind: "fill",
			points: [
				[0, 0],
				[1, 1],
				[0, 1],
			],
		},
	],
	[
		"\ue0b9",
		{
			kind: "stroke",
			points: [
				[0, 0],
				[1, 1],
			],
		},
	],
	[
		"\ue0ba",
		{
			kind: "fill",
			points: [
				[1, 0],
				[1, 1],
				[0, 1],
			],
		},
	],
	[
		"\ue0bb",
		{
			kind: "stroke",
			points: [
				[1, 0],
				[0, 1],
			],
		},
	],
	[
		"\ue0bc",
		{
			kind: "fill",
			points: [
				[0, 0],
				[1, 0],
				[0, 1],
			],
		},
	],
	[
		"\ue0bd",
		{
			kind: "stroke",
			points: [
				[1, 0],
				[0, 1],
			],
		},
	],
	[
		"\ue0be",
		{
			kind: "fill",
			points: [
				[0, 0],
				[1, 0],
				[1, 1],
			],
		},
	],
	[
		"\ue0bf",
		{
			kind: "stroke",
			points: [
				[0, 0],
				[1, 1],
			],
		},
	],
	// Block elements (U+2580..U+259F excluding shades)
	["\u2580", { kind: "rects", rects: [[0, 0, 1, 0.5]] }],
	...EIGHTHS.map((n): [string, PowerlineShape] => [
		String.fromCharCode(0x2580 + n),
		{ kind: "rects", rects: [[0, 1 - n / 8, 1, 1]] },
	]),
	["\u2588", { kind: "rects", rects: [[0, 0, 1, 1]] }],
	...EIGHTHS.map((n): [string, PowerlineShape] => [
		String.fromCharCode(0x2590 - n),
		{ kind: "rects", rects: [[0, 0, n / 8, 1]] },
	]),
	["\u2590", { kind: "rects", rects: [[0.5, 0, 1, 1]] }],
	["\u2594", { kind: "rects", rects: [[0, 0, 1, 0.125]] }],
	["\u2595", { kind: "rects", rects: [[0.875, 0, 1, 1]] }],
	["\u2596", { kind: "rects", rects: [LOWER_LEFT] }],
	["\u2597", { kind: "rects", rects: [LOWER_RIGHT] }],
	["\u2598", { kind: "rects", rects: [UPPER_LEFT] }],
	["\u2599", { kind: "rects", rects: [UPPER_LEFT, LOWER_LEFT, LOWER_RIGHT] }],
	["\u259a", { kind: "rects", rects: [UPPER_LEFT, LOWER_RIGHT] }],
	["\u259b", { kind: "rects", rects: [UPPER_LEFT, UPPER_RIGHT, LOWER_LEFT] }],
	["\u259c", { kind: "rects", rects: [UPPER_LEFT, UPPER_RIGHT, LOWER_RIGHT] }],
	["\u259d", { kind: "rects", rects: [UPPER_RIGHT] }],
	["\u259e", { kind: "rects", rects: [UPPER_RIGHT, LOWER_LEFT] }],
	["\u259f", { kind: "rects", rects: [UPPER_RIGHT, LOWER_LEFT, LOWER_RIGHT] }],
]);

const rgbCss = (c: RgbColor): string => `rgb(${c.r},${c.g},${c.b})`;

const rgbEqual = (a: RgbColor | null, b: RgbColor | null): boolean =>
	a === b || (a !== null && b !== null && a.r === b.r && a.g === b.g && a.b === b.b);

const effectiveColors = (
	cell: VtCell,
	frame: VtFrame,
	palette: TerminalSkinPalette,
): { readonly fg: RgbColor; readonly bg: RgbColor | null } => {
	if (cell.selected) return { fg: frame.foreground, bg: palette.selection };
	if (cell.searchMatch === "active") return { fg: palette.searchMatchActiveFg, bg: palette.searchMatchActiveBg };
	if (cell.searchMatch === "match") return { fg: palette.searchMatchFg, bg: palette.searchMatchBg };
	if ((cell.flags & STYLE_FLAG.INVERSE) !== 0) {
		return { fg: cell.bg ?? frame.background, bg: cell.fg ?? frame.foreground };
	}
	// Keep ANSI black as a background, but lift black text on a dark default canvas.
	if (cell.bg === null && cell.fg && rgbEqual(cell.fg, palette.palette[0]!)) {
		return { fg: palette.blackText, bg: null };
	}
	return { fg: cell.fg ?? frame.foreground, bg: cell.bg };
};

const boxGlyphOf = (text: string): BoxGlyph | undefined => {
	if (text.length !== 1) return undefined;
	const code = text.charCodeAt(0);
	return code >= 0x2500 && code <= 0x257f ? BOX_GLYPHS.get(text) : undefined;
};

function drawPowerlineShape(
	ctx: CanvasRenderingContext2D,
	shape: PowerlineShape,
	color: string,
	left: number,
	top: number,
	width: number,
	height: number,
	seamOverlap: number,
): void {
	if (shape.kind === "rects") {
		const { a: scaleX, d: scaleY } = ctx.getTransform();
		const snapStart = (v: number, scale: number) => Math.floor(v * scale + DEVICE_PIXEL_EPSILON) / scale;
		const snapEnd = (v: number, scale: number) => Math.ceil(v * scale - DEVICE_PIXEL_EPSILON) / scale;
		ctx.fillStyle = color;
		for (const [x0, y0, x1, y1] of shape.rects) {
			const rl = snapStart(left + x0 * width, scaleX);
			const rt = snapStart(top + y0 * height, scaleY);
			ctx.fillRect(rl, rt, snapEnd(left + x1 * width, scaleX) - rl, snapEnd(top + y1 * height, scaleY) - rt);
		}
		return;
	}
	const filled = shape.kind === "fill" || (shape.kind === "cap" && shape.filled);
	ctx.save();
	if (!filled) {
		ctx.beginPath();
		ctx.rect(left, top, width, height);
		ctx.clip();
	}
	ctx.beginPath();
	if (shape.kind === "cap") {
		const inset = filled ? 0 : POWERLINE_LINE_WIDTH / 2;
		const [base, start] = shape.flatEdge === "left" ? [left, -Math.PI / 2] : [left + width, Math.PI / 2];
		ctx.ellipse(base, top + height / 2, width - inset, height / 2 - inset, 0, start, start + Math.PI);
		if (filled) {
			ctx.closePath();
			const inward = shape.flatEdge === "left" ? -1 : 1;
			ctx.rect(Math.min(base, base + inward * seamOverlap), top, seamOverlap, height);
		}
	} else {
		for (const [x, y] of shape.points) ctx.lineTo(left + x * width, top + y * height);
	}
	if (filled) {
		ctx.fillStyle = color;
		ctx.fill();
	} else {
		ctx.strokeStyle = color;
		ctx.lineWidth = POWERLINE_LINE_WIDTH;
		ctx.lineCap = "butt";
		ctx.stroke();
	}
	ctx.restore();
}

function drawBoxGlyph(
	ctx: CanvasRenderingContext2D,
	glyph: BoxGlyph,
	left: number,
	top: number,
	width: number,
	height: number,
	cellHeight: number,
	transform: DOMMatrix,
): void {
	const scaleX = transform.a;
	const scaleY = transform.d;
	const light = Math.max(1, Math.round(cellHeight / 16));
	const band = (center: number, weight: number, scale: number): readonly [number, number] => {
		const size = Math.max(1, Math.round(light * weight * scale));
		const start = Math.round(center * scale - size / 2);
		return [start / scale, (start + size) / scale];
	};
	const across = (w: number) => band(left + width / 2, w, scaleX);
	const along = (w: number) => band(top + height / 2, w, scaleY);
	const cellLeft = Math.floor(left * scaleX + DEVICE_PIXEL_EPSILON) / scaleX;
	const cellRight = Math.ceil((left + width) * scaleX - DEVICE_PIXEL_EPSILON) / scaleX;
	const [up = 0, right = 0, down = 0, leftArm = 0] = glyph.arms;
	if (glyph.rounded) {
		const [[x0, x1], [y0, y1]] = [across(1), along(1)];
		const [outerX, innerX] = right ? [x0, x1] : [x1, x0];
		const [outerY, innerY] = up ? [y1, y0] : [y0, y1];
		const [edge, end, radius] = [right ? cellRight : cellLeft, up ? top : top + height, width / 2];
		ctx.beginPath();
		ctx.moveTo(outerX, end);
		ctx.arcTo(outerX, outerY, edge, outerY, radius + (x1 - x0) / 2);
		ctx.lineTo(edge, outerY);
		ctx.lineTo(edge, innerY);
		ctx.arcTo(innerX, innerY, innerX, end, Math.max(0, radius - (x1 - x0) / 2));
		ctx.lineTo(innerX, end);
		ctx.fill();
		return;
	}
	const fill = ([x0, x1]: readonly [number, number], [y0, y1]: readonly [number, number]) =>
		ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
	const reach = Math.max(up, right, down, leftArm);
	const vertical = Math.max(up, down) || reach;
	const horizontal = Math.max(leftArm, right) || reach;
	if (up && up === down) fill(across(up), [top, top + height]);
	else {
		if (up) fill(across(up), [top, along(horizontal)[1]]);
		if (down) fill(across(down), [along(horizontal)[0], top + height]);
	}
	if (leftArm && leftArm === right) fill([cellLeft, cellRight], along(right));
	else {
		if (leftArm) fill([cellLeft, across(vertical)[1]], along(leftArm));
		if (right) fill([across(vertical)[0], cellRight], along(right));
	}
}

const fontForFlags = (flags: number, fontSize: number, fontFamily: string): string => {
	const italic = (flags & STYLE_FLAG.ITALIC) !== 0 ? "italic " : "";
	const bold = (flags & STYLE_FLAG.BOLD) !== 0 ? "600 " : "";
	return `${italic}${bold}${fontSize}px ${fontFamily}`;
};

const TEXT_STYLE_MASK = STYLE_FLAG.BOLD | STYLE_FLAG.ITALIC | STYLE_FLAG.FAINT | STYLE_FLAG.INVISIBLE;

function fillTextRun(
	ctx: CanvasRenderingContext2D,
	cells: ReadonlyArray<VtCell>,
	start: number,
	end: number,
	left: number,
	baseline: number,
	cellWidth: number,
): void {
	let seg = start;
	while (seg < end) {
		let segEnd = seg;
		while (segEnd < end && cells[segEnd]!.wide !== CELL_WIDE.WIDE) segEnd += 1;
		if (segEnd > seg) {
			let text = "";
			for (let i = seg; i < segEnd; i++) {
				const c = cells[i]!;
				if (c.wide === CELL_WIDE.SPACER_TAIL) continue;
				const t = c.text;
				text += t.length === 0 || boxGlyphOf(t) !== undefined ? " " : t;
			}
			if (text.trim().length > 0) {
				ctx.fillText(text, left + (seg - start) * cellWidth, baseline, (segEnd - seg) * cellWidth);
			}
		}
		if (segEnd === end) break;
		const wideCell = cells[segEnd]!;
		if (wideCell.text.length > 0) {
			ctx.textAlign = "center";
			ctx.fillText(wideCell.text, left + (segEnd - start + 1) * cellWidth, baseline, cellWidth * 2);
			ctx.textAlign = "start";
		}
		seg = segEnd + 2;
	}
}

function fillDecorations(
	ctx: CanvasRenderingContext2D,
	cell: VtCell,
	underline: boolean,
	left: number,
	top: number,
	width: number,
	cellHeight: number,
): void {
	if (underline) ctx.fillRect(left, top + cellHeight - 2, width, 1);
	if ((cell.flags & STYLE_FLAG.STRIKETHROUGH) !== 0) {
		ctx.fillRect(left, top + Math.round(cellHeight * 0.52), width, 1);
	}
	if ((cell.flags & STYLE_FLAG.OVERLINE) !== 0) {
		ctx.fillRect(left, top + 1, width, 1);
	}
}

/**
 * High-performance Canvas 2D renderer for `VtFrame`:
 * - Device-pixel-snapped rows (no hairline gaps on fractional DPRs)
 * - Batched background rects and same-style text runs
 * - Geometric box drawing, block elements, and powerline glyphs
 * - Crisp inverted solid block cursor (including wide characters & box/powerline glyphs)
 */
export function renderVtFrame(options: RenderFrameOptions): void {
	const {
		ctx,
		frame,
		dpr,
		cellWidth: cw,
		cellHeight: ch,
		baselineOffset,
		paddingX,
		paddingY,
		fontSize,
		fontFamily,
		palette,
		full,
		focused,
		cursorBlinkOn,
		hoveredLinkRange,
	} = options;

	const bgCss = rgbCss(frame.background);
	const fgCss = rgbCss(frame.foreground);
	const inHoveredLink = (row: number, col: number): boolean =>
		hoveredLinkRange !== null &&
		hoveredLinkRange !== undefined &&
		row >= hoveredLinkRange.start.row &&
		row <= hoveredLinkRange.end.row &&
		(row > hoveredLinkRange.start.row || col >= hoveredLinkRange.start.col) &&
		(row < hoveredLinkRange.end.row || col <= hoveredLinkRange.end.col);

	ctx.save();
	ctx.scale(dpr, dpr);
	ctx.textBaseline = "alphabetic";
	const transform = ctx.getTransform();
	const rowWidth = ctx.canvas.width / transform.a;
	const rowTop = (y: number) => Math.round((paddingY + y * ch) * transform.d) / transform.d;

	if (full) {
		ctx.save();
		ctx.resetTransform();
		ctx.fillStyle = bgCss;
		ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
		ctx.restore();
	}

	for (const row of frame.lines) {
		if (!full && !row.dirty) continue;
		const top = rowTop(row.y);
		const height = rowTop(row.y + 1) - top;
		ctx.fillStyle = bgCss;
		ctx.fillRect(0, top, rowWidth, height);

		const cells = row.cells;
		const len = cells.length;

		// 1. Batched background & selection runs
		let bgStart = 0;
		while (bgStart < len) {
			const first = cells[bgStart]!;
			const firstEff = effectiveColors(first, frame, palette);
			let bgEnd = bgStart + 1;
			while (bgEnd < len) {
				const next = cells[bgEnd]!;
				const nextEff = effectiveColors(next, frame, palette);
				if (!rgbEqual(nextEff.bg, firstEff.bg)) break;
				bgEnd += 1;
			}
			if (firstEff.bg !== null && !rgbEqual(firstEff.bg, frame.background)) {
				ctx.fillStyle = rgbCss(firstEff.bg);
				ctx.fillRect(paddingX + bgStart * cw, top, (bgEnd - bgStart) * cw + 0.5, height);
			}
			bgStart = bgEnd;
		}

		// 2. Batched text runs + geometric powerline/block/box glyphs
		let runStart = 0;
		while (runStart < len) {
			const first = cells[runStart]!;
			if (first.wide === CELL_WIDE.SPACER_TAIL || first.text.length === 0) {
				runStart += 1;
				continue;
			}
			const firstEff = effectiveColors(first, frame, palette);
			const invisible = (first.flags & STYLE_FLAG.INVISIBLE) !== 0;

			const powerline = POWERLINE_SHAPES.get(first.text);
			if (powerline !== undefined) {
				if (!invisible) {
					drawPowerlineShape(ctx, powerline, rgbCss(firstEff.fg), paddingX + runStart * cw, top, cw, height, 1);
				}
				runStart += 1;
				continue;
			}

			const firstStyle = first.flags & TEXT_STYLE_MASK;
			let runEnd = runStart + 1;
			while (runEnd < len) {
				const next = cells[runEnd]!;
				if (next.wide === CELL_WIDE.SPACER_TAIL) {
					runEnd += 1;
					continue;
				}
				if (next.text.length === 0 || POWERLINE_SHAPES.has(next.text)) break;
				const nextEff = effectiveColors(next, frame, palette);
				if ((next.flags & TEXT_STYLE_MASK) !== firstStyle || !rgbEqual(nextEff.fg, firstEff.fg)) break;
				runEnd += 1;
			}

			if (!invisible) {
				const faint = !first.searchMatch && !first.selected && (first.flags & STYLE_FLAG.FAINT) !== 0;
				const fgColor = rgbCss(firstEff.fg);
				ctx.save();
				ctx.beginPath();
				ctx.rect(paddingX + runStart * cw, top, (runEnd - runStart) * cw, height);
				ctx.clip();
				ctx.font = fontForFlags(first.flags, fontSize, fontFamily);
				ctx.fillStyle = fgColor;
				if (faint) ctx.globalAlpha = 0.55;
				fillTextRun(ctx, cells, runStart, runEnd, paddingX + runStart * cw, top + baselineOffset, cw);
				ctx.restore();

				// Overlay crisp geometric box-drawing glyphs in this run
				let boxColorSet = false;
				for (let i = runStart; i < runEnd; i++) {
					const glyph = cells[i]!.text;
					const box = boxGlyphOf(glyph);
					if (box === undefined) continue;
					const startCol = i;
					if (glyph === "\u2500" || glyph === "\u2501") {
						while (i + 1 < runEnd && cells[i + 1]!.text === glyph) i += 1;
					}
					if (!boxColorSet) {
						ctx.fillStyle = fgColor;
						if (faint) ctx.globalAlpha = 0.55;
						boxColorSet = true;
					}
					drawBoxGlyph(ctx, box, paddingX + startCol * cw, top, (i + 1 - startCol) * cw, height, ch, transform);
				}
				if (boxColorSet && faint) ctx.globalAlpha = 1;
			}

			runStart = runEnd;
		}

		// 3. Text decorations + hovered link underline
		for (let col = 0; col < len; col++) {
			const cell = cells[col]!;
			if ((cell.flags & STYLE_FLAG.INVISIBLE) !== 0) continue;
			const hovered = inHoveredLink(row.y, col);
			const hasUnderline = cell.underline > 0 || hovered;
			const hasStrike = (cell.flags & STYLE_FLAG.STRIKETHROUGH) !== 0;
			const hasOver = (cell.flags & STYLE_FLAG.OVERLINE) !== 0;
			if (!hasUnderline && !hasStrike && !hasOver) continue;
			const eff = effectiveColors(cell, frame, palette);
			ctx.fillStyle = rgbCss(eff.fg);
			fillDecorations(ctx, cell, hasUnderline, paddingX + col * cw, top, cw, height);
		}
	}

	// 4. Cursor: opaque block with inverted crisp glyph underneath, hollow when unfocused.
	const cursor = frame.cursor;
	const showCursor = cursor.visible && cursor.inViewport && (!focused || cursorBlinkOn);
	if (showCursor) {
		const row = frame.lines[cursor.y];
		const cell = row?.cells[cursor.x];
		const isWide = cell?.wide === CELL_WIDE.WIDE;
		const cx = paddingX + cursor.x * cw;
		const cy = rowTop(cursor.y);
		const height = rowTop(cursor.y + 1) - cy;
		const width = isWide ? cw * 2 : cw;
		const cursorCss = frame.cursorColor !== null ? rgbCss(frame.cursorColor) : fgCss;

		ctx.fillStyle = cursorCss;
		ctx.strokeStyle = cursorCss;
		if (!focused || cursor.style === "hollow") {
			ctx.lineWidth = 1;
			ctx.strokeRect(cx + 0.5, cy + 0.5, width - 1, height - 1);
		} else if (cursor.style === "bar") {
			ctx.fillRect(cx, cy + 1, 2, height - 2);
		} else if (cursor.style === "underline") {
			ctx.fillRect(cx, cy + height - 2, width, 2);
		} else {
			ctx.fillRect(cx, cy, width, height);
			if (cell !== undefined && (cell.flags & STYLE_FLAG.INVISIBLE) === 0 && cell.text.length > 0) {
				ctx.fillStyle = bgCss;
				const box = boxGlyphOf(cell.text);
				const powerline = POWERLINE_SHAPES.get(cell.text);
				if (box !== undefined) {
					drawBoxGlyph(ctx, box, cx, cy, cw, height, ch, transform);
				} else if (powerline !== undefined) {
					drawPowerlineShape(ctx, powerline, bgCss, cx, cy, cw, height, 0);
				} else {
					ctx.save();
					ctx.beginPath();
					ctx.rect(cx, cy, width, height);
					ctx.clip();
					ctx.font = fontForFlags(cell.flags, fontSize, fontFamily);
					ctx.textAlign = isWide ? "center" : "start";
					ctx.fillText(cell.text, isWide ? cx + cw : cx, cy + baselineOffset, width);
					ctx.restore();
				}
			}
			if (cell !== undefined && (cell.flags & STYLE_FLAG.INVISIBLE) === 0) {
				ctx.fillStyle = bgCss;
				fillDecorations(ctx, cell, cell.underline > 0 || inHoveredLink(cursor.y, cursor.x), cx, cy, width, height);
			}
		}
	}

	ctx.restore();
}
