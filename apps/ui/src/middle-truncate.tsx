import { type ClipboardEvent, type ComponentProps, useLayoutEffect, useRef } from "react";
import { cn } from "./cn.ts";

export interface MiddleTruncateProps extends Omit<ComponentProps<"span">, "children"> {
	readonly value: string;
	readonly tail?: number | undefined;
	readonly showTitle?: boolean | undefined;
}

/**
 * Truncates long paths or identifiers in the middle on word/grapheme boundaries.
 * Batches DOM reads and writes into one microtask per resize/commit and keeps the ellipsis
 * flush via `clip-path`, while stripping the synthetic newline Chromium copies between flex spans.
 */
export function MiddleTruncate({ value, tail, showTitle = true, className, ...props }: MiddleTruncateProps) {
	const raw = isRtl(value) ? null : splitForMiddleTruncate(value, tail);
	const split = raw === null ? null : collapseSegments(raw);
	const headRef = useRef<HTMLSpanElement>(null);
	const head = split?.head;

	useLayoutEffect(() => {
		const element = headRef.current;
		if (element === null || head === undefined) return;
		scheduleFit(element);
		return observeResize(element, () => scheduleFit(element));
	}, [head]);

	return (
		<span
			data-slot="middle-truncate"
			onCopy={copyWithoutSegmentBreak}
			title={showTitle ? value : undefined}
			{...props}
			className={cn("inline-flex max-w-full min-w-0 overflow-hidden whitespace-nowrap", className)}
		>
			{split !== null ? (
				<>
					<span ref={headRef} className="peer min-w-0 overflow-hidden whitespace-pre">
						{split.head}
					</span>
					<span className="shrink-0 whitespace-pre peer-data-overflow:before:content-['…']">{split.tail}</span>
				</>
			) : (
				<span key="whole" className="min-w-0 truncate" dir="auto">
					{value}
				</span>
			)}
		</span>
	);
}

const RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const isRtl = (value: string) => RTL_CHAR.test(value);

let sharedObserver: ResizeObserver | undefined;
const resizeCallbacks = new WeakMap<Element, () => void>();

function observeResize(element: Element, onResize: () => void): () => void {
	sharedObserver ??= new ResizeObserver((entries) => {
		for (const entry of entries) {
			resizeCallbacks.get(entry.target)?.();
		}
	});
	resizeCallbacks.set(element, onResize);
	sharedObserver.observe(element);
	return () => {
		resizeCallbacks.delete(element);
		sharedObserver?.unobserve(element);
	};
}

function copyWithoutSegmentBreak(event: ClipboardEvent<HTMLElement>) {
	const selection = event.currentTarget.ownerDocument.getSelection();
	if (selection === null || selection.rangeCount !== 1) return;
	const range = selection.getRangeAt(0);
	if (!event.currentTarget.contains(range.commonAncestorContainer)) return;
	const text = range.toString();
	if (text === "") return;
	event.clipboardData.setData("text/plain", text);
	event.preventDefault();
}

const pendingFits = new Set<HTMLElement>();

function scheduleFit(head: HTMLElement) {
	if (pendingFits.size === 0) queueMicrotask(fitPendingHeads);
	pendingFits.add(head);
}

function fitPendingHeads() {
	const heads = [...pendingFits].filter((head) => head.isConnected);
	pendingFits.clear();
	for (const head of heads) head.removeAttribute("data-overflow");
	const overflowing = heads.map((head) => head.scrollWidth > head.clientWidth && head.firstChild instanceof Text);
	heads.forEach((head, index) => head.toggleAttribute("data-overflow", overflowing[index] ?? false));
	const slacks = heads.map((head, index) => (overflowing[index] ? measureSlack(head) : 0));
	heads.forEach((head, index) => {
		const slack = slacks[index] ?? 0;
		head.style.clipPath = slack > 0 ? `inset(-0.25em ${slack}px -0.25em 0)` : "";
		const tail = head.nextElementSibling;
		if (tail instanceof HTMLElement) tail.style.translate = slack > 0 ? `-${slack}px 0` : "";
	});
}

function measureSlack(head: HTMLElement): number {
	const text = head.firstChild;
	if (!(text instanceof Text) || head.clientWidth === 0) return 0;
	const range = document.createRange();
	const { left, width } = head.getBoundingClientRect();
	const scale = width / head.clientWidth;
	if (!(scale > 0)) return 0;
	const widthTo = (end: number) => {
		range.setStart(text, 0);
		range.setEnd(text, end);
		return range.getBoundingClientRect().right - left;
	};
	let fits = 0;
	let over = text.length;
	while (over - fits > 1) {
		const mid = (fits + over) >> 1;
		if (widthTo(mid) <= width) fits = mid;
		else over = mid;
	}
	fits = snapToGraphemeStart(text.data, fits);
	return Math.max(0, width - widthTo(fits)) / scale;
}

function collapseSegments(split: { readonly head: string; readonly tail: string }) {
	const collapse = (text: string) => text.replace(/[ \t\n\r\f]+/g, " ");
	const head = collapse(split.head).replace(/^ /, "");
	const tail = collapse(split.tail).replace(/ $/, "");
	return { head, tail: head.endsWith(" ") ? tail.replace(/^ /, "") : tail };
}

const DEFAULT_TAIL = 10;
const MAX_SEGMENT_TAIL = 16;
const MIN_WORD_TAIL = 4;
const WORD_BREAK = /[-_./]/;
let graphemes: Intl.Segmenter | undefined;

export function splitForMiddleTruncate(
	value: string,
	tail?: number,
): { readonly head: string; readonly tail: string } | null {
	const chars = Array.from(value);
	let keep = tail ?? DEFAULT_TAIL;
	if (tail === undefined) {
		const slash = chars.lastIndexOf("/");
		if (slash > 0 && slash < chars.length - 1) {
			const segment = chars.length - slash - 1;
			keep = segment <= MAX_SEGMENT_TAIL ? segment : DEFAULT_TAIL;
		}
	}
	if (keep <= 0 || chars.length <= keep + 4) return null;
	let cut = chars.length - keep;
	const prev = chars[cut - 1];
	if (tail === undefined && prev !== undefined && !WORD_BREAK.test(prev)) {
		const startsWord = (index: number) => {
			const ch = chars[index - 1];
			return ch !== undefined && WORD_BREAK.test(ch);
		};
		let snapped = -1;
		for (let index = cut + 1; index <= chars.length - MIN_WORD_TAIL; index++) {
			if (startsWord(index)) {
				snapped = index;
				break;
			}
		}
		for (let index = cut - 1; snapped < 0 && index >= chars.length - MAX_SEGMENT_TAIL && index > 4; index--) {
			if (startsWord(index)) snapped = index;
		}
		if (snapped > 0) cut = snapped;
	}
	const boundary = snapToGraphemeStart(value, chars.slice(0, cut).join("").length);
	if (boundary === 0) return null;
	return { head: value.slice(0, boundary), tail: value.slice(boundary) };
}

function snapToGraphemeStart(text: string, index: number): number {
	if (!/[^\x20-\x7E]/.test(text)) return index;
	graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
	const segments = graphemes.segment(text);
	const found = segments.containing(index);
	let boundary = found?.index ?? index;
	while (boundary > 0 && /^\p{M}/u.test(text.slice(boundary, boundary + 2))) {
		boundary = segments.containing(boundary - 1)?.index ?? 0;
	}
	return boundary;
}
