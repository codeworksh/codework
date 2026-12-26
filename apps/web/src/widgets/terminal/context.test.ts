import { TerminalID } from "@codeworksh/contract";
import { toText } from "@codeworksh/ui";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { extractPrompt, isDraftEmpty } from "../../components/draft";
import {
	addTerminalContext,
	formatPromptWithTerminalContexts,
	formatTerminalContextLabel,
	formatTerminalLineRange,
	parsePromptTerminalContexts,
	resolveTerminalContexts,
	setTerminalContexts,
	splitTerminalContextMentions,
	terminalContextsAtom,
	terminalSelectionLineRange,
	terminalTabLabel,
	terminalTooltip,
} from "./context";

describe("terminal naming & selection ranges", () => {
	it("labels tabs as 1-based Terminal N while keeping full shell/process/cwd in the tooltip", () => {
		expect(terminalTabLabel(0)).toBe("Terminal 1");
		expect(terminalTabLabel(1)).toBe("Terminal 2");
		expect(terminalTabLabel(2)).toBe("Terminal 3");

		expect(
			terminalTooltip({
				shell: "/bin/zsh",
				cwd: "/repo/app",
				title: "vitest",
				process: "node",
				busy: true,
			}),
		).toBe("vitest\nnode\n/repo/app");
	});

	it("computes 1-based selection line ranges and trims leading/trailing empty rows", () => {
		expect(terminalSelectionLineRange(0, "hello")).toEqual({ lineStart: 1, lineEnd: 1 });
		expect(terminalSelectionLineRange(4, "a\nb\nc\nd\ne\nf\ng\nh\ni")).toEqual({ lineStart: 5, lineEnd: 13 });
		expect(terminalSelectionLineRange(3, "\n\nfirst\n\nlast\n\n")).toEqual({ lineStart: 6, lineEnd: 8 });
		expect(terminalSelectionLineRange(10, "\r\nline A\r\nline B\r\n")).toEqual({ lineStart: 12, lineEnd: 13 });
	});

	it("formats inline context labels and popover range labels for single, multi, and missing line numbers", () => {
		expect(formatTerminalContextLabel({ terminalLabel: "Terminal 1", lineStart: 5, lineEnd: 5 })).toBe(
			"Terminal 1 line 5",
		);
		expect(formatTerminalContextLabel({ terminalLabel: "Terminal 1", lineStart: 5, lineEnd: 13 })).toBe(
			"Terminal 1 lines 5-13",
		);
		expect(formatTerminalContextLabel({ terminalLabel: "Terminal 2" })).toBe("Terminal 2");

		expect(formatTerminalLineRange({ lineStart: 5, lineEnd: 5, lineCount: 1 })).toBe("Line 5");
		expect(formatTerminalLineRange({ lineStart: 5, lineEnd: 13, lineCount: 9 })).toBe("Lines 5–13");
		expect(formatTerminalLineRange({ lineCount: 1 })).toBe("1 line");
		expect(formatTerminalLineRange({ lineCount: 3 })).toBe("3 lines");
	});
});

describe("terminal context inline tokens & prompt formatting", () => {
	it("normalizes excerpts, deduplicates identical selections, resolves only tokens still in draft, and formats prompts", () => {
		const registry = AtomRegistry.make();
		const sessionKey = "sess-ctx-test";
		const termId = TerminalID.make("trm_ctx_1");

		expect(
			addTerminalContext(registry, sessionKey, { terminalId: termId, terminalLabel: "Terminal 1", text: "\n  \n" }),
		).not.toBeNull();
		expect(
			addTerminalContext(registry, sessionKey, {
				terminalId: termId,
				terminalLabel: "Terminal 1",
				text: "\r\n\r\n",
			}),
		).toBeNull();

		const first = addTerminalContext(registry, sessionKey, {
			terminalId: termId,
			terminalLabel: "Terminal 1",
			lineStart: 5,
			lineEnd: 6,
			text: "\r\nFAIL src/foo.test.ts\r\nExpected 1 to be 2\r\n",
		});
		expect(first).not.toBeNull();
		expect(first!.lineCount).toBe(2);
		expect(formatTerminalContextLabel(first!)).toBe("Terminal 1 lines 5-6");

		// Duplicate excerpt on the same terminal & line range returns existing item.
		const dup = addTerminalContext(registry, sessionKey, {
			terminalId: termId,
			terminalLabel: "Terminal 1",
			lineStart: 5,
			lineEnd: 6,
			text: "FAIL src/foo.test.ts\nExpected 1 to be 2",
		});
		expect(dup?.id).toBe(first!.id);

		const second = addTerminalContext(registry, sessionKey, {
			terminalId: termId,
			terminalLabel: "Terminal 2",
			lineStart: 12,
			lineEnd: 12,
			text: "exit code 1",
		});
		expect(second).not.toBeNull();

		// Draft containing ONLY a terminal token is NOT empty (send enabled immediately).
		const tokenOnlyDraft = toText([
			{ type: "terminal", value: first!.id, label: formatTerminalContextLabel(first!) },
			" ",
		]);
		expect(isDraftEmpty(tokenOnlyDraft)).toBe(false);
		const tokenOnlyExtracted = extractPrompt(tokenOnlyDraft);
		expect(tokenOnlyExtracted.terminalContextIds).toEqual([first!.id]);
		expect(tokenOnlyExtracted.hasNonTerminalContent).toBe(false);
		expect(tokenOnlyExtracted.text).toBe("Terminal 1 lines 5-6");

		// Inline prose + token keeps readable label inline and omits backspaced tokens (second is NOT in draft).
		const inlineDraft = toText([
			"can you check: ",
			{ type: "terminal", value: first!.id, label: formatTerminalContextLabel(first!) },
			" ",
		]);
		const inlineExtracted = extractPrompt(inlineDraft);
		expect(inlineExtracted.hasNonTerminalContent).toBe(true);
		expect(inlineExtracted.text).toBe("can you check: Terminal 1 lines 5-6");
		expect(inlineExtracted.terminalContextIds).toEqual([first!.id]);

		const stored = registry.get(terminalContextsAtom(sessionKey));
		const resolved = resolveTerminalContexts(inlineExtracted.terminalContextIds, stored);
		expect(resolved.map((c) => c.id)).toEqual([first!.id]);

		const formattedInline = formatPromptWithTerminalContexts(resolved, inlineExtracted.text);
		expect(formattedInline).toBe(
			"can you check: Terminal 1 lines 5-6\n\n<terminal_context>\n- Terminal 1 lines 5-6:\n  5 | FAIL src/foo.test.ts\n  6 | Expected 1 to be 2\n</terminal_context>",
		);

		const formattedTokenOnly = formatPromptWithTerminalContexts(resolved, "");
		expect(formattedTokenOnly).toBe(
			"<terminal_context>\n- Terminal 1 lines 5-6:\n  5 | FAIL src/foo.test.ts\n  6 | Expected 1 to be 2\n</terminal_context>",
		);

		// Round-trip parsing back into bubble prose + structured terminal context entries.
		const parsedInline = parsePromptTerminalContexts(formattedInline);
		expect(parsedInline.body).toBe("can you check: Terminal 1 lines 5-6");
		expect(parsedInline.entries).toEqual([
			{
				label: "Terminal 1 lines 5-6",
				terminalLabel: "Terminal 1",
				lineStart: 5,
				lineEnd: 6,
				lineCount: 2,
				text: "FAIL src/foo.test.ts\nExpected 1 to be 2",
			},
		]);

		const splitInline = splitTerminalContextMentions(parsedInline.body, parsedInline.entries);
		expect(splitInline.unmatched).toEqual([]);
		expect(splitInline.segments).toEqual([
			{ kind: "text", value: "can you check: " },
			{ kind: "terminal", entry: parsedInline.entries[0] },
		]);

		const parsedTokenOnly = parsePromptTerminalContexts(formattedTokenOnly);
		expect(parsedTokenOnly.body).toBe("");
		const splitTokenOnly = splitTerminalContextMentions(parsedTokenOnly.body, parsedTokenOnly.entries);
		expect(splitTokenOnly.segments).toEqual([]);
		expect(splitTokenOnly.unmatched).toEqual(parsedTokenOnly.entries);

		// Legacy fenced Terminal output blocks also parse cleanly for previously sent messages.
		const legacy =
			"What failed in Terminal 1 lines 1-2 ?\n\nTerminal output (Terminal 1 lines 1-2):\n```\nGET /api/health 200 OK\nTypeError: boom\n```";
		const parsedLegacy = parsePromptTerminalContexts(legacy);
		expect(parsedLegacy.body).toBe("What failed in Terminal 1 lines 1-2 ?");
		expect(parsedLegacy.entries).toEqual([
			{
				label: "Terminal 1 lines 1-2",
				terminalLabel: "Terminal 1",
				lineStart: 1,
				lineEnd: 2,
				lineCount: 2,
				text: "GET /api/health 200 OK\nTypeError: boom",
			},
		]);

		// Clearing after send removes stored contexts.
		setTerminalContexts(registry, sessionKey, []);
		expect(registry.get(terminalContextsAtom(sessionKey))).toEqual([]);
	});
});
