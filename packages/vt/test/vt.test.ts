import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { loadVt } from "../src/index.ts";

const wasmBytes = readFileSync(fileURLToPath(new URL("../vendor/ghostty-vt.wasm", import.meta.url)));
const enc = new TextEncoder();
const dec = new TextDecoder();

describe("@codeworksh/vt (libghostty-vt 1.1.0 WASM)", () => {
	it("parses VT output, answers DSR queries via onPtyWrite, extracts title/pwd, and round-trips VT snapshots", async () => {
		const engine = await loadVt(wasmBytes);
		const replies: string[] = [];
		const term = engine.createTerminal({
			cols: 80,
			rows: 24,
			onPtyWrite: (bytes) => replies.push(dec.decode(bytes)),
		});

		term.write(
			enc.encode(
				"\x1b]2;vitest-run\x07\x1b]7;file://host/workspace/app\x07Hello \x1b[1;32mGhostty\x1b[0m\r\n\x1b[6n",
			),
		);
		expect(term.getTitle()).toBe("vitest-run");
		expect(term.getPwd()).toBe("file://host/workspace/app");
		expect(replies).toEqual(["\x1b[2;1R"]);

		const vtSnap = term.format("vt");
		const snapText = dec.decode(vtSnap);
		// Must not emit OSC 4 palette clobbers so UI skin palettes stay authoritative.
		expect(snapText).not.toContain("\x1b]4;0;");

		const replica = engine.createTerminal({ cols: 80, rows: 24 });
		replica.write(vtSnap);
		expect(dec.decode(replica.format("plain"))).toContain("Hello Ghostty");

		// Selection & copy via GhosttyFormatter
		expect(replica.selectRange(0, 0, 12, 0)).toBe(true);
		expect(replica.getSelectedText()).toBe("Hello Ghostty");
		replica.clearSelection();
		expect(replica.getSelectedText()).toBe("");

		// Render state dirty tracking and cell attributes
		const rs = replica.createRenderState();
		const frame1 = rs.update();
		expect(frame1.dirty).toBe("full");
		expect(frame1.cols).toBe(80);
		expect(frame1.rows).toBe(24);
		expect(
			frame1.lines[0]?.cells
				.slice(0, 5)
				.map((c) => c.text)
				.join(""),
		).toBe("Hello");
		rs.clean();
		const frame2 = rs.update();
		expect(frame2.dirty).toBe("none");

		// Key, mouse, and paste encoding (including printable UTF-8 after VT writes & Kitty keyboard mode)
		expect(dec.decode(term.encodeKey({ code: "ArrowUp" }))).toBe("\x1b[A");
		expect(dec.decode(term.encodeKey({ code: "KeyA", key: "a" }))).toBe("a");
		expect(dec.decode(term.encodeKey({ code: "KeyA", key: "A", shiftKey: true }))).toBe("A");
		term.write(enc.encode("\x1b[?1h"));
		expect(dec.decode(term.encodeKey({ code: "KeyA", key: "a" }))).toBe("a");
		expect(dec.decode(term.encodeKey({ code: "ArrowUp" }))).toBe("\x1bOA");
		term.write(enc.encode("\x1b[?2004h"));
		expect(term.isBracketedPaste()).toBe(true);
		expect(dec.decode(term.encodePaste("echo hi"))).toBe("\x1b[200~echo hi\x1b[201~");

		// Clear wipes visible content & scrollback while preserving bracketed paste mode
		term.clear();
		expect(dec.decode(term.format("plain")).trim()).toBe("");
		expect(term.isBracketedPaste()).toBe(true);

		rs.dispose();
		replica.dispose();
		term.dispose();
	});

	it("preserves exact cursor row on VT snapshot reattach after >24 lines (no trailing blank-row trim)", async () => {
		const engine = await loadVt(wasmBytes);

		const host = engine.createTerminal({ cols: 80, rows: 24, scrollbackLines: 500 });
		for (let i = 0; i < 40; i++) host.write(enc.encode(`line-${i}\r\n`));

		const snap = host.format("vt");
		const client = engine.createTerminal({ cols: 80, rows: 24, scrollbackLines: 500 });
		client.write(snap);

		host.write(enc.encode("alpha\r\n"));
		client.write(enc.encode("alpha\r\n"));

		const hostLines = dec
			.decode(host.format("plain", { trim: true }))
			.trim()
			.split("\n")
			.slice(-5);
		const clientLines = dec
			.decode(client.format("plain", { trim: true }))
			.trim()
			.split("\n")
			.slice(-5);
		expect(clientLines).toEqual(["line-36", "line-37", "line-38", "line-39", "alpha"]);
		expect(clientLines).toEqual(hostLines);

		client.dispose();
		host.dispose();
	});

	it("matches every GhosttyExports declaration against the WASM binary's actual export arity", async () => {
		const abiSource = readFileSync(fileURLToPath(new URL("../src/abi.ts", import.meta.url)), "utf8");
		const { instance } = await WebAssembly.instantiate(wasmBytes, {});
		const exports = instance.exports as Record<string, unknown>;
		const iface = abiSource.slice(abiSource.indexOf("export interface GhosttyExports"));
		const re = /readonly\s+(ghostty_\w+):\s*\(([^)]*)\)/g;
		const mismatches: Array<string> = [];
		let checked = 0;
		for (const match of iface.matchAll(re)) {
			const name = match[1]!;
			const params = match[2]!.trim();
			const declaredArity = params === "" ? 0 : params.split(",").filter((p) => p.trim() !== "").length;
			const fn = exports[name];
			if (typeof fn !== "function") {
				mismatches.push(`${name}: missing export`);
			} else if (fn.length !== declaredArity) {
				mismatches.push(`${name}: declared ${declaredArity}, wasm ${fn.length}`);
			}
			checked += 1;
		}
		expect(checked).toBeGreaterThan(30);
		expect(mismatches).toEqual([]);
	});

	it("is invariant to arbitrary chunk splits, answers split queries once, and survives malformed escapes", async () => {
		const engine = await loadVt(wasmBytes);
		const payload = enc.encode(
			"\x1b]2;chunk-test\x07Hello 世界 🚀 \x1b[38;2;255;128;0morange\x1b[0m\r\n" +
				"progress 50%\rprogress 100%\r\n" +
				"\x1b[1;34mblue\x1b[0m line\r\n",
		);

		const whole = engine.createTerminal({ cols: 80, rows: 24 });
		whole.write(payload);

		const chunked = engine.createTerminal({ cols: 80, rows: 24 });
		for (let i = 0; i < payload.byteLength;) {
			const step = (i % 3) + 1;
			chunked.write(payload.subarray(i, Math.min(payload.byteLength, i + step)));
			i += step;
		}

		expect(dec.decode(chunked.format("plain", { trim: true }))).toBe(
			dec.decode(whole.format("plain", { trim: true })),
		);
		expect(chunked.getTitle()).toBe("chunk-test");

		// Split DSR query (\x1b[6 + n) answers once; replaying VT snapshot into a 2nd viewer triggers 0 replies.
		const hostReplies: Array<string> = [];
		const queryTerm = engine.createTerminal({
			cols: 80,
			rows: 24,
			onPtyWrite: (bytes) => hostReplies.push(dec.decode(bytes)),
		});
		queryTerm.write(enc.encode("prompt> \x1b[6"));
		expect(hostReplies).toEqual([]);
		queryTerm.write(enc.encode("n"));
		expect(hostReplies).toEqual(["\x1b[1;9R"]);

		const viewerReplies: Array<string> = [];
		const viewer = engine.createTerminal({
			cols: 80,
			rows: 24,
			onPtyWrite: (bytes) => viewerReplies.push(dec.decode(bytes)),
		});
		viewer.write(queryTerm.format("vt"));
		expect(viewerReplies).toEqual([]);

		// Kitty keyboard protocol + printable/modifier matrix after VT writes never throws out-of-bounds.
		queryTerm.write(enc.encode("\x1b[>31u"));
		expect(queryTerm.encodeKey({ code: "KeyA", key: "a" }).byteLength).toBeGreaterThan(0);
		expect(queryTerm.encodeKey({ code: "KeyC", key: "c", ctrlKey: true }).byteLength).toBeGreaterThan(0);
		expect(dec.decode(queryTerm.encodeKey({ code: "Enter", key: "Enter" }))).toContain("13");
		expect(dec.decode(queryTerm.encodeKey({ code: "Escape", key: "Escape" }))).toContain("27");

		// Unterminated / adversarial OSC does not wedge subsequent output once cancelled by ST/BEL/CAN.
		const adv = engine.createTerminal({ cols: 80, rows: 24 });
		adv.write(enc.encode("\x1b]52;c;" + "A".repeat(4096)));
		adv.write(enc.encode("\x18after-cancel\r\n"));
		expect(dec.decode(adv.format("plain", { trim: true }))).toContain("after-cancel");

		// Partial render update with extraDirtyRow populates previous cursor row even when VT didn't mark it dirty.
		const rs = adv.createRenderState();
		rs.update(true);
		rs.clean();
		adv.write(enc.encode("\r\nnext-line"));
		const partial = rs.update(false, 0);
		expect(partial.lines[0]?.dirty).toBe(true);
		expect(partial.lines[0]?.cells.length).toBeGreaterThan(0);

		rs.dispose();
		adv.dispose();
		viewer.dispose();
		queryTerm.dispose();
		chunked.dispose();
		whole.dispose();
	});

	it("keeps wrapped search highlights independent of manual selection", async () => {
		const engine = await loadVt(wasmBytes);
		const term = engine.createTerminal({ cols: 10, rows: 5 });
		const rs = term.createRenderState();
		term.write(enc.encode("pick Hit\r\n012345678HIT"));
		term.selectRange(0, 0, 3, 0);
		const highlights = () =>
			rs
				.update(true)
				.lines.map((row) =>
					row.cells.map((cell) => (cell.searchMatch === "active" ? "A" : cell.searchMatch ? "M" : ".")).join(""),
				);
		expect(term.search("hit").total).toBe(2);
		expect(highlights().slice(0, 3)).toEqual([".....MMM..", ".........A", "AA........"]);
		term.search("hit");
		expect(highlights().slice(0, 3)).toEqual([".....AAA..", ".........M", "MM........"]);
		term.clearSearch();
		expect(highlights().join("")).toMatch(/^\.+$/);
		expect(term.getSelectedText()).toBe("pick");
		rs.dispose();
		term.dispose();
	});

	it("supports word/line/all selection, OSC 8 hyperlinks, DEC 1004 focus encoding, native scrollback search, and OS key remaps", async () => {
		const engine = await loadVt(wasmBytes);
		const term = engine.createTerminal({ cols: 80, rows: 10, scrollbackLines: 200 });

		// Word / line / all selection
		term.write(enc.encode("alpha beta_gamma delta\r\nsecond line\r\n"));
		expect(term.selectWord(7, 0)).toBe(true);
		expect(term.getSelectedText()).toBe("beta_gamma");
		expect(term.getSelection()).toMatchObject({
			text: "beta_gamma",
			startRow: 0,
			endRow: 0,
		});
		expect(term.selectLine(0, 1)).toBe(true);
		expect(term.getSelectedText()).toBe("second line");
		expect(term.getSelection()).toMatchObject({
			text: "second line",
			startRow: 1,
			endRow: 1,
		});
		expect(term.selectAll()).toBe(true);
		expect(term.getSelectedText()).toContain("alpha beta_gamma delta");
		term.clearSelection();
		expect(term.getSelection()).toBeNull();

		// OSC 8 hyperlink
		term.write(enc.encode("\x1b]8;;https://codework.sh\x07ClickHere\x1b]8;;\x07\r\n"));
		expect(term.hyperlinkAt(2, 2)).toBe("https://codework.sh");
		expect(term.hyperlinkAt(2, 0)).toBeNull();

		// DEC 1004 focus reporting
		expect(term.encodeFocus(true).byteLength).toBe(0);
		term.write(enc.encode("\x1b[?1004h"));
		expect(dec.decode(term.encodeFocus(true))).toBe("\x1b[I");
		expect(dec.decode(term.encodeFocus(false))).toBe("\x1b[O");

		// OS key remap (CapsLock -> Escape) + Numpad nav + application cursor check
		expect(dec.decode(term.encodeKey({ code: "CapsLock", key: "Escape" }))).toBe("\x1b");
		expect(term.isApplicationCursor()).toBe(false);
		term.write(enc.encode("\x1b[?1h"));
		expect(term.isApplicationCursor()).toBe(true);
		expect(dec.decode(term.encodeKey({ code: "Numpad8", key: "ArrowUp" }))).toBe("\x1bOA");

		// Native scrollback search
		for (let i = 0; i < 20; i++) term.write(enc.encode(`row-${i} ${i % 5 === 0 ? "NEEDLE_HIT" : "filler"}\r\n`));
		const first = term.search("NEEDLE_HIT", "next");
		expect(first.total).toBe(4);
		expect(first.selectedIndex).toBe(0);
		const second = term.search("NEEDLE_HIT", "next");
		expect(second.selectedIndex).toBe(1);
		const back = term.search("NEEDLE_HIT", "prev");
		expect(back.selectedIndex).toBe(0);
		term.clearSearch();

		// Verify rawRowCells fast path matches colored + plain text accurately
		const rs = term.createRenderState();
		const frame = rs.update(true);
		expect(frame.lines.length).toBe(10);
		const rendered = frame.lines
			.map((r) =>
				r.cells
					.map((c) => c.text || " ")
					.join("")
					.trimEnd(),
			)
			.join("\n");
		expect(rendered).toContain("row-19");

		rs.dispose();
		term.dispose();
	});

	it("reports accurate absolute screen selection coordinates across scrollback, backwards drags, and empty rows", async () => {
		const engine = await loadVt(wasmBytes);
		const term = engine.createTerminal({ cols: 40, rows: 6, scrollbackLines: 200 });

		// Write 15 lines (rows 0..14) so lines 1..10 scroll into scrollback.
		for (let i = 1; i <= 15; i++) {
			term.write(enc.encode(i === 6 || i === 10 ? "\r\n" : `line-${i}\r\n`));
		}

		// Scroll up to the top so viewport rows 0..5 show screen rows 0..5 (1-based lines 1..6).
		term.scrollViewport({ tag: "top" });
		expect(term.selectRange(0, 1, 6, 4)).toBe(true);
		const forward = term.getSelection();
		expect(forward).not.toBeNull();
		expect(forward!.startRow).toBe(1);
		expect(forward!.endRow).toBe(4);
		expect(forward!.text).toBe("line-2\nline-3\nline-4\nline-5");
		expect(forward!.rowsText).toBe("line-2\nline-3\nline-4\nline-5");

		// Backwards drag (bottom-right to top-left) returns normalized startRow <= endRow.
		expect(term.selectRange(6, 4, 0, 1)).toBe(true);
		const backward = term.getSelection();
		expect(backward).not.toBeNull();
		expect(backward!.startRow).toBe(1);
		expect(backward!.endRow).toBe(4);

		// Dragging over a trailing empty row (viewport row 5 = line 6 is empty) includes an empty trailing line in rowsText.
		expect(term.selectRange(0, 3, 5, 5)).toBe(true);
		const withEmpty = term.getSelection();
		expect(withEmpty).not.toBeNull();
		expect(withEmpty!.startRow).toBe(3);
		expect(withEmpty!.endRow).toBe(5);

		// Scroll down to row 7 (viewport row 0 = screen row 7 = line 8).
		term.scrollViewport({ tag: "row", row: 7 });
		expect(term.selectRange(0, 0, 6, 1)).toBe(true);
		const scrolled = term.getSelection();
		expect(scrolled).not.toBeNull();
		expect(scrolled!.startRow).toBe(7);
		expect(scrolled!.endRow).toBe(8);
		expect(scrolled!.text).toBe("line-8\nline-9");

		term.dispose();
	});
});
