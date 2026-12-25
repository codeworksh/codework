import { CELL_WIDE, type VtRow } from "@codeworksh/vt";
import { describe, expect, it } from "vite-plus/test";
import { findTerminalLinkAt } from "./links";

const makeRow = (y: number, text: string, wrapsToNext = false, isWrapContinuation = false): VtRow => ({
	y,
	dirty: false,
	wrapsToNext,
	isWrapContinuation,
	cells: text.split("").map((ch, col) => ({
		col,
		text: ch === " " ? "" : ch,
		wide: CELL_WIDE.NARROW,
		fg: null,
		bg: null,
		flags: 0,
		underline: 0,
		selected: false,
	})),
});

describe("findTerminalLinkAt", () => {
	it("extracts URLs, file paths with line/col, OSC 8 hyperlinks, and soft-wrapped paths", () => {
		const rows: ReadonlyArray<VtRow> = [
			makeRow(0, "Visit https://codework.sh/docs. "),
			makeRow(1, "Error at src/widgets/terminal/view.tsx:42:7 failed"),
			makeRow(2, "Check packages/harness/src/", true, false),
			makeRow(3, "terminal/manager.ts:108", false, true),
		];

		const url = findTerminalLinkAt(rows, 10, 0);
		expect(url).toMatchObject({ kind: "url", target: "https://codework.sh/docs" });

		const file = findTerminalLinkAt(rows, 15, 1);
		expect(file).toMatchObject({ kind: "path", target: "src/widgets/terminal/view.tsx", line: 42, column: 7 });

		// Soft-wrapped file path spanning rows 2 and 3
		const wrapped = findTerminalLinkAt(rows, 5, 3);
		expect(wrapped).toMatchObject({
			kind: "path",
			target: "packages/harness/src/terminal/manager.ts",
			line: 108,
			range: { start: { row: 2, col: 6 }, end: { row: 3, col: 22 } },
		});

		// Explicit OSC 8 hyperlink takes precedence
		const osc8 = findTerminalLinkAt(rows, 0, 0, "https://example.com/custom");
		expect(osc8).toMatchObject({ kind: "url", target: "https://example.com/custom" });
	});
});
