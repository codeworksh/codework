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

// Byte-budgeted LRU cache for completed code blocks (prevents unbounded heap growth on long sessions).
const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_CHARS = 1_500_000;
const tokenCache = new Map<string, { readonly lines: readonly TokenLine[]; readonly chars: number }>();
let cachedChars = 0;

function getCachedTokens(
	highlighter: DiffsHighlighter,
	code: string,
	lang: SupportedLanguages,
	theme: DiffsThemeNames,
): readonly TokenLine[] {
	const key = `${theme}|${lang}|${code}`;
	const hit = tokenCache.get(key);
	if (hit !== undefined) {
		tokenCache.delete(key);
		tokenCache.set(key, hit);
		return hit.lines;
	}
	const result = highlighter.codeToTokens(code, { lang, theme });
	const lines = result.tokens;
	const chars = code.length;
	tokenCache.set(key, { lines, chars });
	cachedChars += chars;
	while (tokenCache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHE_CHARS) {
		const oldestKey = tokenCache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = tokenCache.get(oldestKey);
		tokenCache.delete(oldestKey);
		if (oldest !== undefined) cachedChars -= oldest.chars;
	}
	return lines;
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
	if (state.key === key && state.lastCode === code && state.tokenizer !== undefined) {
		return state.lastLines;
	}

	if (state.tokenizer === undefined || state.key !== key || !code.startsWith(state.done)) {
		state.tokenizer?.dispose();
		state.key = key;
		state.done = "";
		state.stableLines = [];
		state.lastUnstableCount = 0;
		state.tokenizer = highlighter.createStreamTokenizer({ lang, theme });
	}

	const delta = code.slice(state.done.length);
	if (delta.length === 0) {
		return state.lastLines;
	}

	const enqueued = state.tokenizer.enqueue(delta);
	if (enqueued instanceof Promise || enqueued.recall > state.lastUnstableCount) {
		// Async backend or multi-line grammar recall past unstable tail: re-sync cleanly via codeToTokens.
		const fallback = highlighter.codeToTokens(code, { lang, theme }).tokens;
		state.tokenizer.dispose();
		state.tokenizer = undefined;
		state.done = code;
		state.lastUnstableCount = 0;
		state.lastCode = code;
		state.lastLines = fallback;
		return fallback;
	}

	state.done = code;
	state.lastUnstableCount = enqueued.unstable.length;
	if (enqueued.stable.length > 0) {
		const nextStable = [...state.stableLines];
		if (nextStable.length > 0) {
			nextStable[nextStable.length - 1] = [...nextStable[nextStable.length - 1]!];
		}
		appendStreamTokens(nextStable, enqueued.stable);
		state.stableLines = nextStable;
	}

	let combined: readonly TokenLine[] = state.stableLines;
	if (enqueued.unstable.length > 0) {
		const tailLines: ThemedToken[][] =
			state.stableLines.length > 0 ? [[...state.stableLines[state.stableLines.length - 1]!]] : [[]];
		appendStreamTokens(tailLines, enqueued.unstable);
		combined = [...state.stableLines.slice(0, Math.max(0, state.stableLines.length - 1)), ...tailLines];
	}

	state.lastCode = code;
	state.lastLines = combined;
	return combined;
}

function createIncrementalRunner() {
	const state = createIncrementalState();
	let streamed = false;
	return {
		run: (
			highlighter: DiffsHighlighter,
			code: string,
			lang: SupportedLanguages,
			theme: DiffsThemeNames,
			cached: boolean,
		): readonly TokenLine[] => {
			if (!cached) streamed = true;
			// If this block streamed earlier, keep its incremental line arrays when streaming finishes so
			// DOM nodes don't tear down and drop an active text selection!
			if (!cached || streamed) {
				return runIncremental(state, highlighter, code, lang, theme);
			}
			return getCachedTokens(highlighter, code, lang, theme);
		},
		dispose: () => {
			state.tokenizer?.dispose();
			state.tokenizer = undefined;
		},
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
): readonly TokenLine[] | undefined {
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

	if (lang === undefined || highlighter === undefined) return undefined;

	const code = rawCode.includes("\r") ? rawCode.replace(/\r\n?/g, "\n") : rawCode;
	return runner.run(highlighter, code, lang, targetTheme, cached);
}

const FONT_ITALIC = 1;
const FONT_BOLD = 2;
const FONT_UNDERLINE = 4;

/** A completed line keeps its exact array reference while code streams, so it renders once. */
const CodeLine = memo(function CodeLine({ tokens }: { readonly tokens: TokenLine }) {
	return (
		<span className="line">
			{tokens.map((token, idx) => {
				const fs = token.fontStyle ?? 0;
				const italic = (fs & FONT_ITALIC) !== 0;
				const bold = (fs & FONT_BOLD) !== 0;
				const underline = (fs & FONT_UNDERLINE) !== 0;
				if (token.color === undefined && !italic && !bold && !underline) {
					return <Fragment key={idx}>{token.content}</Fragment>;
				}
				return (
					<span
						key={idx}
						style={{
							...(token.color !== undefined ? { color: token.color } : {}),
							...(italic ? { fontStyle: "italic" } : {}),
							...(bold ? { fontWeight: 600 } : {}),
							...(underline ? { textDecoration: "underline" } : {}),
						}}
					>
						{token.content}
					</span>
				);
			})}
		</span>
	);
});

/** Highlighted lines inside a `<code>` element without extra HAST-to-JSX overhead. */
export const HighlightedCode = memo(function HighlightedCode({ lines }: { readonly lines: readonly TokenLine[] }) {
	return (
		<code>
			{lines.map((line, index) => (
				<Fragment key={index}>
					{index > 0 && "\n"}
					<CodeLine tokens={line} />
				</Fragment>
			))}
		</code>
	);
});
