import { useAtomValue } from "@effect/atom-react";
import { type VirtualFileMetrics, Virtualizer } from "@pierre/diffs";
import { VirtualizerContext, WorkerPoolContext } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useState } from "react";

import { SKIN_CODE_THEMES, skinAtom, type SkinId } from "../theme";

type CodeThemePair = (typeof SKIN_CODE_THEMES)[SkinId];

/**
 * Past this many characters on a side, a file or diff gets no word diff and no highlighting:
 * both would hold up its workers for seconds.
 */
export const PIERRE_LARGE = 500_000;

/** Past this many lines a view draws only the rows near the viewport: below, drawing them all costs less. */
export const PIERRE_VIRTUAL = 200;

/** A code/diff line's height, in pixels. */
export const PIERRE_LINE = 19;

export const PIERRE_PLAIN_OPTIONS = {
	lineDiffType: "none",
	maxLineDiffLength: 0,
	tokenizeMaxLineLength: 1,
} as const;

export const PIERRE_METRICS: VirtualFileMetrics = {
	hunkLineCount: 50,
	lineHeight: PIERRE_LINE,
	diffHeaderHeight: 0,
	spacing: 8,
};

export const PIERRE_UNSAFE_CSS = `
:host {
	--diffs-light-bg: var(--cw-frame);
	--diffs-dark-bg: var(--cw-frame);
	--diffs-bg: var(--cw-frame);
	--diffs-fg-number-override: var(--cw-ink-muted);
	--diffs-selection-base: var(--cw-ring);
	--diffs-bg-selection-override: var(--cw-selection-strong);
	--diffs-bg-selection-number-override: var(--cw-selection-strong);
	--diffs-bg-hover-override: var(--cw-selection-subtle);
	--diffs-addition-color-override: var(--cw-success-foreground);
	--diffs-deletion-color-override: var(--cw-danger-foreground);
	--diffs-modified-color-override: var(--cw-info-foreground);
	--diffs-font-family: var(--font-mono);
	--diffs-header-font-family: var(--font-sans);
	--diffs-font-size: 12px;
	--diffs-line-height: ${PIERRE_LINE}px;
}
/* Keep syntax hues when a skin's canvas differs from the theme's original background. */
[data-code] span[style*="--diffs-token-"] {
	color: light-dark(
		oklab(from var(--diffs-token-light, var(--cw-ink)) min(l, 0.515) a b),
		oklab(from var(--diffs-token-dark, var(--cw-ink)) max(l, 0.68) a b)
	);
}
[data-code] {
	font-variant-numeric: tabular-nums;
	scrollbar-width: thin;
	scrollbar-color: color-mix(in oklch, var(--cw-ink) 36%, transparent) transparent;
}
`;

const POOL_IDLE_TTL_MS = 120_000;

export interface SharedPierrePools {
	readonly highlighted: WorkerPoolManager;
	readonly plain: WorkerPoolManager;
}

const makePool = (plain: boolean, theme: CodeThemePair) => {
	const pool = new WorkerPoolManager(
		{
			workerFactory: () => new DiffsWorker(),
			poolSize: plain ? 1 : 2,
			totalASTLRUCacheSize: 240,
			mainThreadMaxCharacters: plain ? 0 : 6_000,
		},
		{
			theme,
			preferredHighlighter: "highlights",
			lineDiffType: "word-line",
			tokenizeMaxLineLength: 1000,
			...(plain ? PIERRE_PLAIN_OPTIONS : {}),
		},
	);
	void pool.initialize();
	return pool;
};

let pools: SharedPierrePools | undefined;
let poolTheme: CodeThemePair | undefined;
let poolUsers = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function acquirePierrePools(theme: CodeThemePair): SharedPierrePools {
	if (idleTimer !== undefined) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
	poolUsers += 1;
	if (pools === undefined) {
		poolTheme = theme;
		pools = { highlighted: makePool(false, theme), plain: makePool(true, theme) };
	}
	return pools;
}

function releasePierrePools(): void {
	poolUsers = Math.max(0, poolUsers - 1);
	if (poolUsers > 0 || pools === undefined || idleTimer !== undefined) return;
	idleTimer = setTimeout(() => {
		idleTimer = undefined;
		if (poolUsers > 0 || pools === undefined) return;
		const dead = pools;
		pools = undefined;
		poolTheme = undefined;
		dead.highlighted.terminate();
		dead.plain.terminate();
	}, POOL_IDLE_TTL_MS);
}

export function getPlainPierrePool(): WorkerPoolManager | undefined {
	return pools?.plain;
}

/** Deterministic FNV-1a cache key for `@pierre/diffs` worker pool entries. */
export function pierreCacheKey(namespace: string, text: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
	return `${namespace}:${text.length}:${(hash >>> 0).toString(36)}`;
}

/**
 * Shared off-main-thread `@pierre/diffs` worker pool + scroll virtualizer provider, shared by
 * Changes and Files so both reuse one ref-counted pool (120s idle TTL).
 */
export function PierrePool({
	scroller,
	children,
}: {
	readonly scroller: RefObject<HTMLElement | null>;
	readonly children: ReactNode;
}) {
	const skin = useAtomValue(skinAtom);
	const codeThemes = SKIN_CODE_THEMES[skin];
	const [pool] = useState<SharedPierrePools>(() => acquirePierrePools(codeThemes));
	const [virtualizer] = useState(() => new Virtualizer());

	useEffect(() => () => releasePierrePools(), []);

	useEffect(() => {
		if (poolTheme === codeThemes) return;
		poolTheme = codeThemes;
		void pool.highlighted.setRenderOptions({ theme: codeThemes });
		void pool.plain.setRenderOptions({ theme: codeThemes });
	}, [pool, codeThemes]);

	useLayoutEffect(() => {
		const list = scroller.current;
		if (list === null) return;
		virtualizer.setup(list);
		return () => virtualizer.cleanUp();
	}, [scroller, virtualizer]);

	return (
		<WorkerPoolContext.Provider value={pool.highlighted}>
			<VirtualizerContext.Provider value={virtualizer}>{children}</VirtualizerContext.Provider>
		</WorkerPoolContext.Provider>
	);
}
