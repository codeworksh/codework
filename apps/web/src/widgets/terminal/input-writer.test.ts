import { describe, expect, it } from "vite-plus/test";
import { chunkInputBytes, createTerminalInputWriter, isInterruptBytes } from "./input-writer";

const enc = new TextEncoder();
const dec = new TextDecoder();

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

describe("createTerminalInputWriter", () => {
	it("splits oversized writes on UTF-8 boundaries, sends serially, and holds later input behind a split paste", async () => {
		// Verify UTF-8 boundary preservation with 3-byte CJK chars ("世" = 3 bytes)
		const utf8Chunks = chunkInputBytes(enc.encode("世界世界世界"), 7);
		expect(utf8Chunks.every((c) => c.byteLength <= 7)).toBe(true);
		expect(utf8Chunks.map((c) => dec.decode(c)).join("")).toBe("世界世界世界");

		const sent: Array<string> = [];
		const gates: Array<ReturnType<typeof deferred<boolean>>> = [];
		const writer = createTerminalInputWriter(async (bytes) => {
			sent.push(dec.decode(bytes));
			const gate = deferred<boolean>();
			gates.push(gate);
			return gate.promise;
		}, 10);

		const paste = writer.write(enc.encode("\x1b[200~abcdefghijkl\x1b[201~"));
		const followUp = writer.write(enc.encode("x"));

		await Promise.resolve();
		// Only the first 10-byte chunk is dispatched until acknowledged.
		expect(sent).toEqual(["\x1b[200~abcd"]);

		gates[0]!.resolve(true);
		await new Promise((r) => setTimeout(r, 0));
		expect(sent).toEqual(["\x1b[200~abcd", "efghijkl\x1b["]);

		gates[1]!.resolve(true);
		await new Promise((r) => setTimeout(r, 0));
		expect(sent).toEqual(["\x1b[200~abcd", "efghijkl\x1b[", "201~"]);

		gates[2]!.resolve(true);
		await paste;
		await new Promise((r) => setTimeout(r, 0));
		expect(sent).toEqual(["\x1b[200~abcd", "efghijkl\x1b[", "201~", "x"]);

		gates[3]!.resolve(true);
		await followUp;
	});

	it("dispatches small keystrokes immediately when idle and queues a paste behind them", async () => {
		const sent: Array<string> = [];
		const gates: Array<ReturnType<typeof deferred<boolean>>> = [];
		const writer = createTerminalInputWriter(async (bytes) => {
			sent.push(dec.decode(bytes));
			const gate = deferred<boolean>();
			gates.push(gate);
			return gate.promise;
		}, 8);

		const k1 = writer.write(enc.encode("a"));
		const k2 = writer.write(enc.encode("b"));
		const paste = writer.write(enc.encode("0123456789abcdef"));

		await Promise.resolve();
		expect(sent).toEqual(["a", "b"]);

		gates[0]!.resolve(true);
		gates[1]!.resolve(true);
		await Promise.all([k1, k2]);
		await new Promise((r) => setTimeout(r, 0));
		expect(sent).toEqual(["a", "b", "01234567"]);

		gates[2]!.resolve(true);
		await new Promise((r) => setTimeout(r, 0));
		expect(sent).toEqual(["a", "b", "01234567", "89abcdef"]);
		gates[3]!.resolve(true);
		await paste;
	});

	it("cancels a queued bracketed paste on Ctrl+C (raw or Kitty), closes paste mode, and sends the interrupt", async () => {
		expect(isInterruptBytes(enc.encode("\x03"))).toBe(true);
		expect(isInterruptBytes(enc.encode("\x04"))).toBe(true);
		expect(isInterruptBytes(enc.encode("\x1b[99;5u"))).toBe(true);
		expect(isInterruptBytes(enc.encode("\x1b[99;69u"))).toBe(true); // Ctrl+C with CapsLock
		expect(isInterruptBytes(enc.encode("a"))).toBe(false);

		const sent: Array<string> = [];
		const firstGate = deferred<boolean>();
		const writer = createTerminalInputWriter(async (bytes) => {
			sent.push(dec.decode(bytes));
			if (sent.length === 1) return firstGate.promise;
			return true;
		}, 10);

		const paste = writer.write(enc.encode("\x1b[200~01234567890123456789\x1b[201~"));
		await Promise.resolve();
		expect(sent).toEqual(["\x1b[200~0123"]);

		const interrupt = writer.write(enc.encode("\x03"));
		firstGate.resolve(true);
		await Promise.all([paste, interrupt]);

		// Remaining paste chunks dropped; ESC[201~ sent before Ctrl+C so shell exits bracketed paste mode.
		expect(sent).toEqual(["\x1b[200~0123", "\x1b[201~", "\x03"]);
	});

	it("drops the rest of a split paste on failure, closes bracketed paste mode, and accepts later input", async () => {
		const sent: Array<string> = [];
		const writer = createTerminalInputWriter(async (bytes) => {
			const text = dec.decode(bytes);
			sent.push(text);
			return sent.length !== 2;
		}, 10);

		await writer.write(enc.encode("\x1b[200~01234567890123456789\x1b[201~"));
		await writer.write(enc.encode("ok"));

		expect(sent).toEqual(["\x1b[200~0123", "4567890123", "\x1b[201~", "ok"]);
	});

	it("drops queued paste chunks on cancel() without leaking ESC[201~ into a restarted or switched terminal", async () => {
		const sent: Array<string> = [];
		const firstGate = deferred<boolean>();
		const writer = createTerminalInputWriter(async (bytes) => {
			sent.push(dec.decode(bytes));
			if (sent.length === 1) return firstGate.promise;
			return true;
		}, 10);

		const paste = writer.write(enc.encode("\x1b[200~01234567890123456789\x1b[201~"));
		await Promise.resolve();
		expect(sent).toEqual(["\x1b[200~0123"]);

		// Simulate terminal switch / restart
		writer.cancel();
		firstGate.resolve(true);
		await paste;

		await writer.write(enc.encode("fresh"));
		expect(sent).toEqual(["\x1b[200~0123", "fresh"]);
	});
});
