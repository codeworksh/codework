import type { Element, ElementContent, Root, RootContent } from "hast";
import { useAtomValue } from "@effect/atom-react";
import { WrapText } from "lucide-react";
import { createContext, createElement, Fragment, memo, type ReactNode, use, useEffect, useState } from "react";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import { resolvedThemeAtom, skinAtom } from "../../theme";
import { HighlightedCode, languageOf, useHighlight } from "./highlight";
import { createBlockSplitter, incrementalMarkdown } from "./incremental";
import { CopyButton } from "./message";

// Compiled once at module load instead of rebuilding a unified processor on every streaming frame.
// `allowDangerousHtml` is intentionally omitted so raw HTML in model output is dropped before HAST.
const defaultProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype).freeze();

const SAFE_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;
const VOID_ELEMENTS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"source",
	"track",
	"wbr",
]);
const ALLOWED_TAGS = new Set([
	"a",
	"blockquote",
	"br",
	"code",
	"del",
	"em",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"hr",
	"img",
	"input",
	"li",
	"ol",
	"p",
	"pre",
	"strong",
	"sub",
	"sup",
	"table",
	"tbody",
	"td",
	"th",
	"thead",
	"tr",
	"ul",
]);

function escapeText(value: string): string {
	return value.includes("&") || value.includes("<") || value.includes(">")
		? value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
		: value;
}

function escapeAttr(value: string): string {
	return value.includes("&") || value.includes('"') ? value.replace(/&/g, "&amp;").replace(/"/g, "&quot;") : value;
}

function safeUrl(raw: unknown, allowHash = false): string | undefined {
	if (typeof raw !== "string") return undefined;
	const value = raw.trim();
	if (value === "") return undefined;
	if (allowHash && value.startsWith("#")) return value;
	const colon = value.indexOf(":");
	if (colon === -1) return undefined;
	return SAFE_PROTOCOL.test(value.slice(0, colon)) ? value : undefined;
}

function hastText(node: ElementContent): string {
	if (node.type === "text") return node.value;
	if (node.type !== "element") return "";
	let out = "";
	for (const child of node.children) out += hastText(child);
	return out;
}

function extractFence(pre: Element): { readonly language: string | undefined; readonly code: string } | undefined {
	const child = pre.children.find(
		(candidate): candidate is Element => candidate.type === "element" && candidate.tagName === "code",
	);
	if (child === undefined) return undefined;
	const classes = child.properties?.className;
	const classList = Array.isArray(classes) ? classes.join(" ") : typeof classes === "string" ? classes : "";
	const language = /language-(\S+)/.exec(classList)?.[1];
	return { language, code: hastText(child).replace(/\n$/, "") };
}

function orderedListGutter(ol: Element): string | undefined {
	const rawStart = ol.properties?.start;
	const start = typeof rawStart === "number" && Number.isFinite(rawStart) ? rawStart : 1;
	let count = 0;
	for (const child of ol.children) {
		if (child.type === "element" && child.tagName === "li") count += 1;
	}
	const max = start + Math.max(0, count - 1);
	if (max < 10) return undefined;
	return `--list-gutter:${String(max).length + 1.3}ch`;
}

function serializeAttrs(node: Element): string {
	const props = node.properties;
	const tag = node.tagName;
	let out = "";
	if (tag === "a") {
		const href = safeUrl(props?.href, true);
		if (href !== undefined) out += ` href="${escapeAttr(href)}"`;
		out += ' target="_blank" rel="noreferrer"';
		if (typeof props?.title === "string" && props.title !== "") out += ` title="${escapeAttr(props.title)}"`;
		return out;
	}
	if (tag === "img") {
		const src = safeUrl(props?.src);
		if (src !== undefined) out += ` src="${escapeAttr(src)}"`;
		if (typeof props?.alt === "string") out += ` alt="${escapeAttr(props.alt)}"`;
		if (typeof props?.title === "string" && props.title !== "") out += ` title="${escapeAttr(props.title)}"`;
		out += ' loading="lazy" decoding="async"';
		return out;
	}
	if (tag === "input") {
		if (props?.type === "checkbox") {
			out += ' type="checkbox" disabled';
			if (props.checked === true) out += " checked";
		}
		return out;
	}
	if (tag === "ol") {
		if (typeof props?.start === "number" && props.start !== 1) out += ` start="${props.start}"`;
		const gutter = orderedListGutter(node);
		if (gutter !== undefined) out += ` style="${gutter}"`;
	}
	if (tag === "th" || tag === "td") {
		const align = props?.align;
		if (align === "left" || align === "center" || align === "right") out += ` style="text-align:${align}"`;
		if (typeof props?.colSpan === "number" && props.colSpan > 1) out += ` colspan="${props.colSpan}"`;
		if (typeof props?.rowSpan === "number" && props.rowSpan > 1) out += ` rowspan="${props.rowSpan}"`;
	}
	if (typeof props?.id === "string" && props.id !== "") out += ` id="${escapeAttr(props.id)}"`;
	const cls = props?.className;
	if (Array.isArray(cls) && cls.includes("task-list-item")) out += ' class="task-list-item"';
	if (Array.isArray(cls) && cls.includes("contains-task-list")) out += ' class="contains-task-list"';
	return out;
}

function serializeNode(node: ElementContent): string {
	if (node.type === "text") return escapeText(node.value);
	if (node.type !== "element") return "";
	const tag = node.tagName;
	if (!ALLOWED_TAGS.has(tag)) {
		let inner = "";
		for (const child of node.children) inner += serializeNode(child);
		return inner;
	}
	const attrs = serializeAttrs(node);
	if (VOID_ELEMENTS.has(tag)) return `<${tag}${attrs}>`;
	let inner = "";
	for (const child of node.children) inner += serializeNode(child);
	const html = `<${tag}${attrs}>${inner}</${tag}>`;
	return tag === "table" ? `<div class="cw-markdown-table">${html}</div>` : html;
}

function serializeChildren(node: Element): string {
	let html = "";
	for (const child of node.children) html += serializeNode(child);
	return html;
}

function reactPropsFor(node: Element, key: number): Record<string, unknown> {
	const props: Record<string, unknown> = { key };
	const src = node.properties;
	const tag = node.tagName;
	if (tag === "a") {
		const href = safeUrl(src?.href, true);
		if (href !== undefined) props.href = href;
		props.target = "_blank";
		props.rel = "noreferrer";
		if (typeof src?.title === "string" && src.title !== "") props.title = src.title;
	} else if (tag === "ol") {
		if (typeof src?.start === "number" && src.start !== 1) props.start = src.start;
		const gutter = orderedListGutter(node);
		if (gutter !== undefined) props.style = { "--list-gutter": gutter.slice("--list-gutter:".length) };
	} else if (tag === "input" && src?.type === "checkbox") {
		props.type = "checkbox";
		props.disabled = true;
		props.readOnly = true;
		props.checked = src.checked === true;
	}
	if (typeof src?.id === "string" && src.id !== "") props.id = src.id;
	const cls = src?.className;
	if (Array.isArray(cls) && cls.includes("task-list-item")) props.className = "task-list-item";
	else if (Array.isArray(cls) && cls.includes("contains-task-list")) props.className = "contains-task-list";
	return props;
}

/**
 * Renders HAST with React only for `<pre>` code-block islands (and their ancestor path).
 * Every static subtree serializes directly to HTML so React creates one fiber per top-level block
 * instead of one per span/emphasis/list-item/table-cell.
 */
function renderHastWithIslands(root: Root): ReactNode {
	const ancestors = new Set<Element>();
	const scan = (node: Root | Element): boolean => {
		let hasIsland = false;
		for (const child of node.children) {
			if (child.type !== "element") continue;
			if (child.tagName === "pre") {
				hasIsland = true;
				continue;
			}
			if (scan(child)) {
				ancestors.add(child);
				hasIsland = true;
			}
		}
		return hasIsland;
	};
	scan(root);

	const renderChild = (node: RootContent, key: number): ReactNode => {
		if (node.type === "text") return node.value === "\n" ? null : node.value;
		if (node.type !== "element") return null;
		const tag = node.tagName;
		if (tag === "pre") {
			const block = extractFence(node);
			if (block === undefined) {
				return createElement("pre", {
					key,
					className: preClass,
					dangerouslySetInnerHTML: { __html: serializeChildren(node) },
				});
			}
			return createElement(CodeBlock, { key, language: block.language, code: block.code });
		}
		if (!ALLOWED_TAGS.has(tag)) {
			return createElement(Fragment, { key }, ...node.children.map((child, index) => renderChild(child, index)));
		}
		if (ancestors.has(node)) {
			const el = createElement(
				tag,
				reactPropsFor(node, key),
				...node.children.map((child, index) => renderChild(child, index)),
			);
			return tag === "table" ? createElement("div", { key, className: "cw-markdown-table" }, el) : el;
		}
		const props = reactPropsFor(node, key);
		if (!VOID_ELEMENTS.has(tag) && node.children.length > 0) {
			props.dangerouslySetInnerHTML = { __html: serializeChildren(node) };
		}
		if (tag === "table") {
			const { key: _k, ...tableProps } = props;
			return createElement("div", { key, className: "cw-markdown-table" }, createElement("table", tableProps));
		}
		return createElement(tag, props);
	};

	const out: ReactNode[] = [];
	for (let i = 0; i < root.children.length; i++) {
		const rendered = renderChild(root.children[i]!, i);
		if (rendered !== null) out.push(rendered);
	}
	return out;
}

const preClass = "overflow-x-auto px-3.5 pt-2 pb-3 font-mono text-code leading-[1.55] text-ink";

/** Seamless fenced code block: language label, wrap toggle, copy button, and cached/incremental highlighting. */
const CodeBlock = memo(function CodeBlock({
	language: rawLanguage,
	code,
}: {
	readonly language: string | undefined;
	readonly code: string;
}) {
	const theme = useAtomValue(resolvedThemeAtom);
	const skin = useAtomValue(skinAtom);
	const [wrap, setWrap] = useState(false);
	const language = languageOf(rawLanguage);
	const highlighted = useHighlight(code, language, theme, skin, !use(Growing));
	const label = rawLanguage?.trim().toLowerCase() || "text";
	return (
		<div
			dir="ltr"
			data-language={label}
			data-wrap={wrap ? "true" : "false"}
			className="cw-markdown-codeblock my-[0.65rem] overflow-hidden rounded-lg border border-edge/80 bg-muted/65 text-start leading-snug first:mt-0 last:mb-0 dark:border-edge/50"
		>
			<div className="flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 font-mono text-2xs font-medium text-ink-muted select-none">
				<span className="truncate">{label}</span>
				<div className="flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						aria-label={wrap ? "Disable word wrap" : "Enable word wrap"}
						aria-pressed={wrap}
						title={wrap ? "Disable word wrap" : "Wrap lines"}
						onClick={() => setWrap((current) => !current)}
						className={`grid size-7 place-items-center rounded-md outline-none transition-[scale,background-color,color] duration-150 ease-out hover:bg-ink/8 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-[0.96] ${
							wrap ? "bg-ink/8 text-ink" : "text-ink-muted"
						}`}
					>
						<WrapText className="size-3.5" aria-hidden />
					</button>
					<CopyButton label="Copy code" text={code} />
				</div>
			</div>
			<pre className={preClass}>
				{highlighted === undefined ? <code>{code}</code> : <HighlightedCode result={highlighted} />}
			</pre>
		</div>
	);
});

function parseDefault(source: string): ReactNode {
	const mdast = defaultProcessor.parse(source);
	const hast = defaultProcessor.runSync(mdast) as Root;
	return renderHastWithIslands(hast);
}

// Byte-budgeted LRU cache for completed markdown blocks so virtualized remounts skip parsing and serialization.
const MAX_BLOCK_CACHE_CHARS = 500_000;
const BLOCK_ENTRY_OVERHEAD = 200;
const blockCache = new Map<string, { readonly node: ReactNode; readonly cost: number }>();
let blockCacheChars = 0;

function rememberBlock(source: string, node: ReactNode): void {
	const cost = source.length + BLOCK_ENTRY_OVERHEAD;
	if (cost > MAX_BLOCK_CACHE_CHARS / 4) return;
	const existing = blockCache.get(source);
	if (existing !== undefined) {
		blockCache.delete(source);
		blockCache.set(source, existing);
		return;
	}
	blockCache.set(source, { node, cost });
	blockCacheChars += cost;
	while (blockCacheChars > MAX_BLOCK_CACHE_CHARS) {
		const oldestKey = blockCache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = blockCache.get(oldestKey);
		blockCache.delete(oldestKey);
		if (oldest !== undefined) blockCacheChars -= oldest.cost;
	}
}

// Remembers streaming message ids already shown so remounting after a scroll or tab switch never replays fades.
const MAX_SHOWN_STREAM_IDS = 500;
const shownStreamingIds = new Set<string>();

function markStreamShown(id: string): void {
	if (shownStreamingIds.has(id)) return;
	shownStreamingIds.add(id);
	if (shownStreamingIds.size > MAX_SHOWN_STREAM_IDS) {
		const oldest = shownStreamingIds.values().next().value;
		if (oldest !== undefined) shownStreamingIds.delete(oldest);
	}
}

/** Whether a block is the one a streaming reply is still writing, so its code changes every delta. */
const Growing = createContext(false);

const Block = memo(function Block({
	source,
	growing = false,
	parse,
}: {
	readonly source: string;
	readonly growing?: boolean;
	readonly parse?: ((source: string) => ReactNode) | undefined;
}) {
	const useDefault = parse === undefined;
	const node = useDefault ? (blockCache.get(source)?.node ?? parseDefault(source)) : parse(source);
	useEffect(() => {
		if (useDefault && !growing) rememberBlock(source, node);
	}, [useDefault, growing, source, node]);
	return <Growing value={growing}>{node}</Growing>;
});

function createIncrementalParser(): (source: string) => ReactNode {
	const processor = unified().use(remarkParse).use(remarkGfm).use(incrementalMarkdown()).use(remarkRehype).freeze();
	return (source: string) => renderHastWithIslands(processor.runSync(processor.parse(source)) as Root);
}

/**
 * Markdown rendered through a single frozen unified processor and static HTML islands: only fenced
 * `<pre>` code blocks mount React fibers; prose, lists, headings, links, and tables render as cached HTML.
 */
export const Markdown = memo(function Markdown({
	text,
	streaming = false,
	streamId,
	className,
}: {
	readonly text: string;
	readonly streaming?: boolean;
	/** Stable id for a streaming message so remounting doesn't replay block entrance fades. */
	readonly streamId?: string | undefined;
	readonly className?: string | undefined;
}) {
	const [splitBlocks] = useState(createBlockSplitter);
	const [incrementalParse] = useState(createIncrementalParser);
	const [mount] = useState(() => ({
		remounted: streamId !== undefined && shownStreamingIds.has(streamId),
		textAtMount: text,
	}));

	useEffect(() => {
		if (streaming && streamId !== undefined) markStreamShown(streamId);
	}, [streaming, streamId]);

	const animateEnter = streaming && (!mount.remounted || text !== mount.textAtMount);
	const blocks = splitBlocks(text);
	const fencedFallback = blocks === null && streaming && /(?:^|\n) {0,3}(?:`{3}|~{3})/.test(text);

	return (
		<div
			data-streaming={animateEnter ? "" : undefined}
			className={`cw-markdown min-w-0 wrap-anywhere [word-break:break-word] ${className ?? ""}`}
		>
			{blocks === null ? (
				<Block key={0} source={text} growing={streaming} parse={fencedFallback ? incrementalParse : undefined} />
			) : (
				blocks.map((source, index) => (
					<Block key={index} source={source} growing={streaming && index === blocks.length - 1} />
				))
			)}
		</div>
	);
});
