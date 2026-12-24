import { useAtomValue } from "@effect/atom-react";
import { parsePatchFiles } from "@pierre/diffs";
import { FileDiff, useVirtualizer, VirtualizerContext, WorkerPoolContext } from "@pierre/diffs/react";
import { Atom } from "effect/reactivity";
import { memo, useMemo } from "react";

import {
	getPlainPierrePool,
	PIERRE_LARGE,
	PIERRE_LINE,
	PIERRE_METRICS,
	PIERRE_PLAIN_OPTIONS,
	PIERRE_UNSAFE_CSS,
	PIERRE_VIRTUAL,
	pierreCacheKey,
	PierrePool,
} from "../../lib/pierre";
import { resolvedThemeAtom, SKIN_CODE_THEMES, skinAtom } from "../../theme";

export type DiffStyle = "unified" | "split";

const STYLE_KEY = "codework-diff-style";

function savedStyle(): DiffStyle {
	try {
		return localStorage.getItem(STYLE_KEY) === "unified" ? "unified" : "split";
	} catch {
		return "split";
	}
}

/** Inline or split, saved per device. */
export const diffStyleAtom = Atom.writable<DiffStyle, DiffStyle>(savedStyle, (ctx, style) => {
	try {
		localStorage.setItem(STYLE_KEY, style);
	} catch {
		// The choice still applies for this run.
	}
	ctx.setSelf(style);
}).pipe(Atom.keepAlive);

/** A diff line's height, in pixels. */
export const LINE = PIERRE_LINE;

export const DiffPool = PierrePool;

/** One file's patch; the file header is the caller's. */
export const Diff = memo(function Diff({ patch, style }: { readonly patch: string; readonly style: DiffStyle }) {
	const theme = useAtomValue(resolvedThemeAtom);
	const skin = useAtomValue(skinAtom);
	const codeThemes = SKIN_CODE_THEMES[skin];
	const virtualizer = useVirtualizer();
	const fileDiff = useMemo(() => parsePatchFiles(patch, pierreCacheKey("changes", patch))[0]?.files[0], [patch]);
	const large = useMemo(
		() =>
			fileDiff !== undefined &&
			Math.max(fileDiff.deletionLines.join("").length, fileDiff.additionLines.join("").length) > PIERRE_LARGE,
		[fileDiff],
	);
	const virtual =
		fileDiff !== undefined && fileDiff.additionLines.length + fileDiff.deletionLines.length > PIERRE_VIRTUAL;
	const options = useMemo(
		() =>
			({
				theme: codeThemes,
				themeType: theme,
				diffStyle: style,
				diffIndicators: "bars",
				lineDiffType: "word-line",
				overflow: "scroll",
				disableFileHeader: true,
				hunkSeparators: "line-info-basic",
				unsafeCSS: PIERRE_UNSAFE_CSS,
				...(large ? PIERRE_PLAIN_OPTIONS : {}),
			}) as const,
		[codeThemes, theme, style, large],
	);
	if (fileDiff === undefined || fileDiff.hunks.length === 0)
		return <p className="px-4 py-3 text-xs text-ink-muted">No Text Changes</p>;
	const diff = <FileDiff key={String(virtual)} fileDiff={fileDiff} options={options} metrics={PIERRE_METRICS} />;
	return (
		<VirtualizerContext.Provider value={virtual ? virtualizer : undefined}>
			{large ? <WorkerPoolContext.Provider value={getPlainPierrePool()}>{diff}</WorkerPoolContext.Provider> : diff}
		</VirtualizerContext.Provider>
	);
});
