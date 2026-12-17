import type {
	DiffsHighlighter,
	DiffsStreamTokenizer,
	DiffsThemeNames,
	SupportedLanguages,
	ThemedToken,
} from "@pierre/diffs";
import { Fragment, memo, useEffect, useReducer, useState } from "react";

import type { ResolvedThemeId } from "../../theme";

/** Syntax colors follow the app's light or dark appearance via @pierre/diffs's bundled themes. */
const HIGHLIGHT_THEMES: Record<ResolvedThemeId, DiffsThemeNames> = {
	light: "github-light",
	dark: "github-dark-default",
};

const ALL_THEMES: DiffsThemeNames[] = ["github-light", "github-dark-default"];

/** Common fence aliases mapped to @pierre/diffs supported language names. */
const LANG_ALIASES: Readonly<Record<string, SupportedLanguages>> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	py: "python",
	rb: "ruby",
	rs: "rust",
	sh: "bash",
	zsh: "bash",
	shell: "bash",
	yml: "yaml",
	md: "markdown",
	cs: "csharp",
	"c++": "cpp",
	"c#": "csharp",
	dockerfile: "docker",
	plaintext: "text",
	txt: "text",
};

export function languageOf(name: string | undefined): SupportedLanguages | undefined {
	const raw = name?.trim().toLowerCase();
	if (!raw || raw === "text" || raw === "plaintext" || raw === "txt") return undefined;
	return (LANG_ALIASES[raw] ?? raw) as SupportedLanguages;
}

type TokenLine = readonly ThemedToken[];

// Per-language subscriber registry so loading `rust` never wakes `typescript` code blocks.
const langListeners = new Map<string, Set<() => void>>();
const loadingKeys = new Set<string>();
const failedLangs = new Set<string>();

function subscribeLang(lang: string, listener: () => void): () => void {
	let set = langListeners.get(lang);
	if (set === undefined) {
		set = new Set();
		langListeners.set(lang, set);
	}
	set.add(listener);
	return () => {
		const current = langListeners.get(lang);
		if (current === undefined) return;
		current.delete(listener);
		if (current.size === 0) langListeners.delete(lang);
	};
}

function notifyLang(lang: string): void {
	const set = langListeners.get(lang);
	if (set === undefined) return;
	for (const listener of set) listener();
}

let diffsModule: typeof import("@pierre/diffs") | undefined;
let diffsLoading: Promise<typeof import("@pierre/diffs")> | undefined;

function loadDiffsModule(): Promise<typeof import("@pierre/diffs")> {
	if (diffsModule !== undefined) return Promise.resolve(diffsModule);
	diffsLoading ??= import("@pierre/diffs").then((mod) => {
		diffsModule = mod;
		return mod;
	});
	return diffsLoading;
}

function requestLoad(lang: SupportedLanguages, theme: DiffsThemeNames): void {
	if (failedLangs.has(lang)) return;
	const key = `${theme}:${lang}`;
	if (loadingKeys.has(key)) return;
	loadingKeys.add(key);
	void loadDiffsModule()
		.then((mod) =>
			mod.getSharedHighlighter({
				themes: ALL_THEMES,
				langs: [lang],
				preferredHighlighter: "highlights",
			}),
		)
		.then(() => {
			loadingKeys.delete(key);
			notifyLang(lang);
		})
		.catch(() => {
			loadingKeys.delete(key);
			failedLangs.add(lang);
		});
}

const SAFE_COLOR = /^#[0-9a-fA-F]{3,8}$|^(?:rgb|hsl|oklch|oklab)a?\([^;<>"]+\)$/;
const FONT_ITALIC = 1;
const FONT_BOLD = 2;
const FONT_UNDERLINE = 4;

function escapeHtml(value: string): string {
	return value.includes("&") || value.includes("<") || value.includes(">")
		? value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
		: value;
}

const lineHtmlCache = new WeakMap<TokenLine, string>();

/** Serializes one tokenized line to HTML, cached by `TokenLine` identity so completed streaming lines serialize once. */
function lineToHtml(tokens: TokenLine): string {
	const cached = lineHtmlCache.get(tokens);
	if (cached !== undefined) return cached;
	let html = "";
	for (const token of tokens) {
		const content = escapeHtml(token.content);
		const fs = token.fontStyle ?? 0;
		const italic = (fs & FONT_ITALIC) !== 0;
		const bold = (fs & FONT_BOLD) !== 0;
		const underline = (fs & FONT_UNDERLINE) !== 0;
		const color = token.color !== undefined && SAFE_COLOR.test(token.color) ? token.color : undefined;
		if (color === undefined && !italic && !bold && !underline) {
			html += content;
			continue;
		}
		let style = color === undefined ? "" : `color:${color};`;
		if (italic) style += "font-style:italic;";
		if (bold) style += "font-weight:600;";
		if (underline) style += "text-decoration:underline;";
		html += `<span style="${style}">${content}</span>`;
	}
	lineHtmlCache.set(tokens, html);
	return html;
}

function linesToHtml(lines: readonly TokenLine[]): string {
	let html = "";
	for (let i = 0; i < lines.length; i++) {
		if (i > 0) html += "\n";
		html += `<span class="line">${lineToHtml(lines[i]!)}</span>`;
	}
	return html;
}

export type HighlightResult =
	| { readonly kind: "html"; readonly html: string }
	| { readonly kind: "lines"; readonly lines: readonly TokenLine[] };

// Byte-budgeted LRU cache of pre-serialized HTML for completed code blocks (1 fiber per block on mount).
const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_CHARS = 1_500_000;
const htmlCache = new Map<string, { readonly html: string; readonly chars: number }>();
let cachedChars = 0;

function getCachedHtml(
	highlighter: DiffsHighlighter,
	code: string,
	lang: SupportedLanguages,
	theme: DiffsThemeNames,
): string {
	const key = `${theme}|${lang}|${code}`;
	const hit = htmlCache.get(key);
	if (hit !== undefined) {
		htmlCache.delete(key);
		htmlCache.set(key, hit);
		return hit.html;
	}
	const html = linesToHtml(highlighter.codeToTokens(code, { lang, theme }).tokens);
	const chars = code.length;
	// Never let one huge block evict the entire cache.
	if (chars > MAX_CACHE_CHARS / 4) return html;
	htmlCache.set(key, { html, chars });
	cachedChars += chars;
	while (htmlCache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHE_CHARS) {
		const oldestKey = htmlCache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = htmlCache.get(oldestKey);
		htmlCache.delete(oldestKey);
		if (oldest !== undefined) cachedChars -= oldest.chars;
	}
	return html;
}

/** Splits a flat stream of `ThemedToken`s (which may contain embedded `\n` tokens) into line arrays. */
function appendStreamTokens(target: ThemedToken[][], tokens: readonly ThemedToken[]): void {
	if (target.length === 0) target.push([]);
	for (const token of tokens) {
		if (!token.content.includes("\n")) {
			if (token.content.length > 0) target[target.length - 1]!.push(token);
			continue;
		}
		const parts = token.content.split("\n");
		for (let i = 0; i < parts.length; i++) {
			if (i > 0) target.push([]);
			const part = parts[i]!;
			if (part.length > 0) {
				target[target.length - 1]!.push({ ...token, content: part });
			}
		}
	}
}

interface IncrementalState {
	key: string;
	done: string;
	stableLines: ThemedToken[][];
	lastUnstableCount: number;
	tokenizer: DiffsStreamTokenizer | undefined;
	/** Set when a grammar recall exceeds the unstable tail so we stop thrashing create/dispose per delta. */
	bailed: boolean;
	hasResult: boolean;
	/** Snapshot returned on the last render when `code` hasn't changed. */
	lastCode: string;
	lastLines: readonly TokenLine[];
}

function createIncrementalState(): IncrementalState {
	return {
		key: "",
		done: "",
		stableLines: [],
		lastUnstableCount: 0,
		tokenizer: undefined,
		bailed: false,
		hasResult: false,
		lastCode: "",
		lastLines: [],
	};
}

/**
 * Incrementally tokenizes streaming code using @pierre/diffs's `createStreamTokenizer`
 * (backed by the `"highlights"` WASM engine). Completed lines keep identical array references
 * so memoized `<CodeLine>` rows render once.
 */
function runIncremental(
	state: IncrementalState,
	highlighter: DiffsHighlighter,
	code: string,
	lang: SupportedLanguages,
	theme: DiffsThemeNames,
): readonly TokenLine[] {
	const key = `${theme}|${lang}`;
	if (state.key === key && state.lastCode === code && state.hasResult) {
		return state.lastLines;
	}

	// If a streaming fence ends in `\n`, hold the newline out of the committed tokenizer and preview it via clone().
	const hasTrailingNewline = code.endsWith("\n");
	const input = hasTrailingNewline ? code.slice(0, -1) : code;

	const canContinue = state.key === key && input.startsWith(state.done);
	if (canContinue && state.bailed) {
		const fallback = highlighter.codeToTokens(code, { lang, theme }).tokens;
		state.done = input;
		state.lastCode = code;
		state.lastLines = fallback;
		state.hasResult = true;
		return fallback;
	}

	if (state.tokenizer === undefined || !canContinue) {
		state.tokenizer?.dispose();
		state.key = key;
		state.done = "";
		state.stableLines = [];
		state.lastUnstableCount = 0;
		state.bailed = false;
		state.tokenizer = highlighter.createStreamTokenizer({ lang, theme });
	}

	const delta = input.slice(state.done.length);
	let unstable: readonly ThemedToken[] = [];
	if (delta.length > 0) {
		const enqueued = state.tokenizer.enqueue(delta);
		if (enqueued instanceof Promise || enqueued.recall > state.lastUnstableCount) {
			// Async backend or multi-line grammar recall past unstable tail: fall back to codeToTokens without thrashing.
			if (enqueued instanceof Promise) void enqueued.catch(() => {});
			const fallback = highlighter.codeToTokens(code, { lang, theme }).tokens;
			state.tokenizer.dispose();
			state.tokenizer = undefined;
			state.bailed = true;
			state.done = input;
			state.lastUnstableCount = 0;
			state.lastCode = code;
			state.lastLines = fallback;
			state.hasResult = true;
			return fallback;
		}
		state.done = input;
		state.lastUnstableCount = enqueued.unstable.length;
		unstable = enqueued.unstable;
		if (enqueued.stable.length > 0) {
			const nextStable = [...state.stableLines];
			if (nextStable.length > 0) {
				nextStable[nextStable.length - 1] = [...nextStable[nextStable.length - 1]!];
			}
			appendStreamTokens(nextStable, enqueued.stable);
			state.stableLines = nextStable;
		}
	}

	let combined: readonly TokenLine[] = state.stableLines;
	if (hasTrailingNewline && typeof state.tokenizer.clone === "function") {
		const preview = state.tokenizer.clone();
		const end = preview.enqueue("\n");
		preview.dispose();
		if (end instanceof Promise) {
			void end.catch(() => {});
			const fallback = highlighter.codeToTokens(code, { lang, theme }).tokens;
			state.lastCode = code;
			state.lastLines = fallback;
			state.hasResult = true;
			return fallback;
		}
		const tailLines: ThemedToken[][] =
			state.stableLines.length > 0 ? [[...state.stableLines[state.stableLines.length - 1]!]] : [[]];
		appendStreamTokens(tailLines, end.stable);
		appendStreamTokens(tailLines, end.unstable);
		combined = [...state.stableLines.slice(0, Math.max(0, state.stableLines.length - 1)), ...tailLines];
	} else if (unstable.length > 0 || hasTrailingNewline) {
		const tailLines: ThemedToken[][] =
			state.stableLines.length > 0 ? [[...state.stableLines[state.stableLines.length - 1]!]] : [[]];
		if (unstable.length > 0) appendStreamTokens(tailLines, unstable);
		if (hasTrailingNewline) tailLines.push([]);
		combined = [...state.stableLines.slice(0, Math.max(0, state.stableLines.length - 1)), ...tailLines];
	}

	state.lastCode = code;
	state.lastLines = combined;
	state.hasResult = true;
	return combined;
}

function createIncrementalRunner() {
	const state = createIncrementalState();
	let streamed = false;
	const releaseTokenizer = () => {
		state.tokenizer?.dispose();
		state.tokenizer = undefined;
	};
	return {
		run: (
			highlighter: DiffsHighlighter,
			rawCode: string,
			lang: SupportedLanguages,
			theme: DiffsThemeNames,
			cached: boolean,
		): HighlightResult => {
			if (!cached) streamed = true;
			const code =
				streamed && rawCode.startsWith(state.done)
					? rawCode.indexOf("\r", state.done.length) === -1
						? rawCode
						: rawCode.replace(/\r\n?/g, "\n")
					: rawCode.includes("\r")
						? rawCode.replace(/\r\n?/g, "\n")
						: rawCode;
			// If this block streamed earlier, keep its incremental line arrays when streaming finishes so
			// DOM nodes don't tear down and drop an active text selection!
			if (!cached || streamed) {
				return { kind: "lines", lines: runIncremental(state, highlighter, code, lang, theme) };
			}
			return { kind: "html", html: getCachedHtml(highlighter, code, lang, theme) };
		},
		releaseTokenizer,
		dispose: releaseTokenizer,
	};
}

/**
 * Highlights `code` synchronously via @pierre/diffs's shared `"highlights"` WASM engine once
 * the language & theme are loaded; triggers lazy load and notifies ONLY blocks of that language.
 */
export function useHighlight(
	rawCode: string,
	lang: SupportedLanguages | undefined,
	theme: ResolvedThemeId,
	cached: boolean,
): HighlightResult | undefined {
	const [, rerender] = useReducer((n: number) => n + 1, 0);
	const [runner] = useState(createIncrementalRunner);

	const targetTheme = HIGHLIGHT_THEMES[theme];
	const highlighter =
		lang === undefined ? undefined : diffsModule?.getHighlighterIfLoaded({ theme: targetTheme, lang });

	useEffect(() => {
		if (lang === undefined) return;
		const unsubscribe = subscribeLang(lang, rerender);
		if (diffsModule?.getHighlighterIfLoaded({ theme: targetTheme, lang }) !== undefined) {
			if (highlighter === undefined) rerender();
		} else {
			requestLoad(lang, targetTheme);
		}
		return unsubscribe;
	}, [lang, targetTheme, highlighter]);

	useEffect(() => () => runner.dispose(), [runner]);
	// Free the WASM stream tokenizer once streaming finishes while keeping `lastLines` intact.
	useEffect(() => {
		if (cached) runner.releaseTokenizer();
	}, [cached, runner]);

	if (lang === undefined || highlighter === undefined) return undefined;

	return runner.run(highlighter, rawCode, lang, targetTheme, cached);
}

/** A completed line keeps its exact array reference while code streams, rendering 1 fiber instead of 1 per token. */
const CodeLine = memo(function CodeLine({ tokens }: { readonly tokens: TokenLine }) {
	return <span className="line" dangerouslySetInnerHTML={{ __html: lineToHtml(tokens) }} />;
});

/** Static blocks mount as 1 HTML fiber; streamed blocks mount 1 memoized line fiber to preserve active selection. */
export const HighlightedCode = memo(function HighlightedCode({ result }: { readonly result: HighlightResult }) {
	if (result.kind === "html") {
		return <code dangerouslySetInnerHTML={{ __html: result.html }} />;
	}
	return (
		<code>
			{result.lines.map((line, index) => (
				<Fragment key={index}>
					{index > 0 && "\n"}
					<CodeLine tokens={line} />
				</Fragment>
			))}
		</code>
	);
});
