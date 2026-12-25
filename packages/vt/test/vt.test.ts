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

		// Key, mouse, and paste encoding
		expect(dec.decode(term.encodeKey({ code: "ArrowUp" }))).toBe("\x1b[A");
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
});
