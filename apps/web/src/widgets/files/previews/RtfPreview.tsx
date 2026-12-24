import type { FilesReadOutput } from "@codeworksh/contract";
import { type ReactNode, useMemo, useState } from "react";

import { cn } from "../../../lib/utils";
import { formatBytes } from "../data";
import { previewChoiceButton } from "../previewKind";

interface RtfRun {
	readonly text: string;
	readonly bold: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
}

const SKIP_GROUPS = new Set([
	"fonttbl",
	"colortbl",
	"stylesheet",
	"info",
	"pict",
	"object",
	"header",
	"footer",
	"headerl",
	"headerr",
	"headerf",
	"footerl",
	"footerr",
	"footerf",
	"listtable",
	"listoverridetable",
	"revtbl",
	"rsidtbl",
	"generator",
	"themedata",
	"colorschememapping",
	"datastore",
	"xmlnstbl",
]);

/** Lightweight pure-JS RTF parser extracting paragraphs and basic inline styling (bold/italic/underline). */
function parseRtf(source: string): ReadonlyArray<ReadonlyArray<RtfRun>> {
	interface Frame {
		bold: boolean;
		italic: boolean;
		underline: boolean;
		skip: boolean;
		uc: number;
	}
	const stack: Frame[] = [{ bold: false, italic: false, underline: false, skip: false, uc: 1 }];
	const paragraphs: RtfRun[][] = [[]];
	let cur = (): Frame => stack[stack.length - 1]!;

	const pushText = (text: string) => {
		const frame = cur();
		if (frame.skip || text === "") return;
		const para = paragraphs[paragraphs.length - 1]!;
		const prev = para[para.length - 1];
		if (
			prev !== undefined &&
			prev.bold === frame.bold &&
			prev.italic === frame.italic &&
			prev.underline === frame.underline
		) {
			para[para.length - 1] = { ...prev, text: prev.text + text };
		} else {
			para.push({ text, bold: frame.bold, italic: frame.italic, underline: frame.underline });
		}
	};

	const newPara = () => {
		if (!cur().skip) paragraphs.push([]);
	};

	let i = 0;
	while (i < source.length) {
		const ch = source[i]!;
		if (ch === "{") {
			stack.push({ ...cur() });
			i++;
			continue;
		}
		if (ch === "}") {
			if (stack.length > 1) stack.pop();
			i++;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			i++;
			continue;
		}
		if (ch !== "\\") {
			pushText(ch);
			i++;
			continue;
		}
		i++;
		if (i >= source.length) break;
		const next = source[i]!;
		if (next === "\\" || next === "{" || next === "}") {
			pushText(next);
			i++;
			continue;
		}
		if (next === "*") {
			cur().skip = true;
			i++;
			continue;
		}
		if (next === "~") {
			pushText("\u00a0");
			i++;
			continue;
		}
		if (next === "_") {
			pushText("-");
			i++;
			continue;
		}
		if (next === "\r" || next === "\n") {
			newPara();
			i++;
			continue;
		}
		if (next === "'") {
			const hex = source.slice(i + 1, i + 3);
			if (/^[0-9a-fA-F]{2}$/.test(hex)) {
				pushText(String.fromCharCode(Number.parseInt(hex, 16)));
				i += 3;
				continue;
			}
			i++;
			continue;
		}
		let word = "";
		while (i < source.length && /[a-zA-Z]/.test(source[i]!)) {
			word += source[i]!;
			i++;
		}
		let paramStr = "";
		if (i < source.length && (source[i] === "-" || /[0-9]/.test(source[i]!))) {
			paramStr += source[i]!;
			i++;
			while (i < source.length && /[0-9]/.test(source[i]!)) {
				paramStr += source[i]!;
				i++;
			}
		}
		if (i < source.length && source[i] === " ") i++;
		const param = paramStr === "" ? undefined : Number.parseInt(paramStr, 10);

		if (SKIP_GROUPS.has(word)) {
			cur().skip = true;
			continue;
		}
		if (cur().skip) continue;

		switch (word) {
			case "par":
			case "page":
				newPara();
				break;
			case "line":
				pushText("\n");
				break;
			case "tab":
				pushText("\t");
				break;
			case "b":
				cur().bold = param !== 0;
				break;
			case "i":
				cur().italic = param !== 0;
				break;
			case "ul":
				cur().underline = param !== 0;
				break;
			case "ulnone":
				cur().underline = false;
				break;
			case "plain":
				cur().bold = false;
				cur().italic = false;
				cur().underline = false;
				break;
			case "uc":
				if (param !== undefined && param >= 0) cur().uc = param;
				break;
			case "u": {
				if (param !== undefined) {
					const codePoint = param < 0 ? param + 65536 : param;
					pushText(String.fromCharCode(codePoint));
					// Skip fallback characters per RTF \ucN rule.
					let toSkip = cur().uc;
					while (toSkip > 0 && i < source.length) {
						if (source[i] === "\\" && source[i + 1] === "'") i += 4;
						else i += 1;
						toSkip--;
					}
				}
				break;
			}
			case "emdash":
				pushText("—");
				break;
			case "endash":
				pushText("–");
				break;
			case "lquote":
				pushText("‘");
				break;
			case "rquote":
				pushText("’");
				break;
			case "ldblquote":
				pushText("“");
				break;
			case "rdblquote":
				pushText("”");
				break;
			case "bullet":
				pushText("• ");
				break;
		}
	}

	return paragraphs.filter((p) => p.some((run) => run.text.trim() !== ""));
}

export function RtfPreview({
	data,
	renderSource,
}: {
	readonly data: FilesReadOutput;
	readonly renderSource: (content: string) => ReactNode;
}) {
	const [source, setSource] = useState(false);
	const paragraphs = useMemo(() => (source ? [] : parseRtf(data.content)), [data.content, source]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-edge/60 px-1.5 text-xs text-ink-muted tabular-nums select-none">
				<div role="group" aria-label="RTF view" className="flex shrink-0 items-center">
					{(["Preview", "Source"] as const).map((label, idx) => {
						const active = source === (idx === 1);
						return (
							<button
								key={label}
								type="button"
								aria-pressed={active}
								className={previewChoiceButton}
								onClick={() => setSource(idx === 1)}
							>
								<span className={cn("rounded-sm px-1.5 py-1", active && "bg-selection")}>{label}</span>
							</button>
						);
					})}
				</div>
				<span className="truncate px-1.5 whitespace-nowrap">
					RTF · {formatBytes(data.size ?? data.content.length)}
				</span>
			</div>
			{source ? (
				renderSource(data.content)
			) : (
				<div className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-5 [scrollbar-color:var(--cw-scrollbar)_transparent]">
					<div className="mx-auto max-w-3xl space-y-3 text-sm leading-relaxed text-ink">
						{paragraphs.length === 0 ? (
							<p className="text-xs text-ink-muted">No readable text in RTF document.</p>
						) : (
							paragraphs.map((runs, pIdx) => (
								<p key={pIdx} className="whitespace-pre-wrap">
									{runs.map((run, rIdx) => (
										<span
											key={rIdx}
											className={cn(
												run.bold && "font-semibold",
												run.italic && "italic",
												run.underline && "underline",
											)}
										>
											{run.text}
										</span>
									))}
								</p>
							))
						)}
					</div>
				</div>
			)}
		</div>
	);
}
