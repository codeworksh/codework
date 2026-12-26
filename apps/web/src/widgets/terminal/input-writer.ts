const INPUT_CHUNK_BYTES = 16 * 1024;

const BRACKETED_START = new Uint8Array([0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e]); // \x1b[200~
const BRACKETED_END = new Uint8Array([0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e]); // \x1b[201~
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const KITTY_INTERRUPT_BODY = /^(?:99|100)(?::[\d:]*)?;(\d+)(?::1)?(?:;[\d:]*)?u$/;

const startsWithBytes = (haystack: Uint8Array, prefix: Uint8Array): boolean => {
	if (haystack.byteLength < prefix.byteLength) return false;
	for (let i = 0; i < prefix.byteLength; i++) {
		if (haystack[i] !== prefix[i]) return false;
	}
	return true;
};

const endsWithBytes = (haystack: Uint8Array, suffix: Uint8Array): boolean => {
	if (haystack.byteLength < suffix.byteLength) return false;
	const offset = haystack.byteLength - suffix.byteLength;
	for (let i = 0; i < suffix.byteLength; i++) {
		if (haystack[offset + i] !== suffix[i]) return false;
	}
	return true;
};

/** Detects Ctrl+C (`0x03`) or Ctrl+D (`0x04`), raw or Kitty keyboard protocol (ignoring lock keys). */
export const isInterruptBytes = (bytes: Uint8Array): boolean => {
	for (let i = 0; i < bytes.byteLength; i++) {
		const b = bytes[i]!;
		if (b === 0x03 || b === 0x04) return true;
	}
	if (bytes.byteLength >= 7 && bytes[0] === 0x1b && bytes[1] === 0x5b) {
		const match = KITTY_INTERRUPT_BODY.exec(utf8Decoder.decode(bytes.subarray(2)));
		if (match !== null) {
			const mods = Number(match[1]);
			if (((mods - 1) & ~(64 | 128)) === 4) return true;
		}
	}
	return false;
};

/** Splits an input buffer into chunks bounded by `maxBytes` without splitting UTF-8 code points when possible. */
export const chunkInputBytes = (bytes: Uint8Array, maxBytes = INPUT_CHUNK_BYTES): ReadonlyArray<Uint8Array> => {
	if (bytes.byteLength <= maxBytes) return [bytes];
	const chunks: Array<Uint8Array> = [];
	let offset = 0;
	while (offset < bytes.byteLength) {
		let end = Math.min(bytes.byteLength, offset + maxBytes);
		// Avoid splitting in the middle of a multi-byte UTF-8 sequence (continuation bytes 10xxxxxx).
		if (end < bytes.byteLength) {
			let back = end;
			while (back > offset && (bytes[back]! & 0xc0) === 0x80 && end - back < 4) {
				back -= 1;
			}
			if (back > offset) end = back;
		}
		chunks.push(bytes.subarray(offset, end));
		offset = end;
	}
	return chunks;
};

export interface TerminalInputWriter {
	readonly write: (bytes: Uint8Array) => Promise<void>;
	/** Drop any in-flight/queued split chunks immediately (call on tab switch, restart, close, or unmount). */
	readonly cancel: () => void;
}

/**
 * Serializes oversized writes (such as bracketed pastes) one chunk per RPC round trip while
 * allowing small keystrokes to dispatch immediately when idle.
 *
 * - Normal writes arriving while a split paste is in flight wait behind it so bytes never reorder.
 * - Ctrl+C / Ctrl+D cancels queued paste chunks, closes an open bracketed paste with `ESC[201~`,
 *   and sends the interrupt without waiting for the rest of the paste.
 * - `cancel()` drops queued chunks on terminal switch/restart/close so stale bytes never land
 *   in a replacement shell.
 */
export function createTerminalInputWriter(
	send: (bytes: Uint8Array) => Promise<boolean>,
	maxChunkBytes = INPUT_CHUNK_BYTES,
): TerminalInputWriter {
	let pending: Promise<void> | null = null;
	const immediate = new Set<Promise<void>>();
	let interruptGen = 0;
	let cancelGen = 0;
	let needsBracketedClose = false;

	const sendWithRecovery = async (
		raw: Uint8Array,
		chunks: ReadonlyArray<Uint8Array>,
		startInterruptGen: number,
		startCancelGen: number,
		isInterrupt: boolean,
	): Promise<void> => {
		const isHardCancelled = () => cancelGen !== startCancelGen;
		const isInterrupted = () => interruptGen !== startInterruptGen;

		if (isHardCancelled()) return;

		// If a previous split bracketed paste on this same shell was aborted or interrupted, close it first.
		if (needsBracketedClose) {
			needsBracketedClose = false;
			if (!(await send(BRACKETED_END))) {
				if (!isInterrupt || isHardCancelled()) return;
			}
		}

		const split = chunks.length > 1;
		const bracketed = split && startsWithBytes(raw, BRACKETED_START) && endsWithBytes(raw, BRACKETED_END);
		let opened = false;

		for (const chunk of chunks) {
			if (isHardCancelled()) return;
			if (isInterrupted()) {
				if (opened && bracketed) needsBracketedClose = true;
				return;
			}
			const ok = await send(chunk);
			if (isHardCancelled()) return;
			if (!ok) {
				if (opened && bracketed) needsBracketedClose = true;
				return;
			}
			if (split) opened = true;
		}
	};

	const write = (bytes: Uint8Array): Promise<void> => {
		if (bytes.byteLength === 0) return Promise.resolve();
		const chunks = chunkInputBytes(bytes, maxChunkBytes);
		const interrupt = chunks.length === 1 && isInterruptBytes(bytes);

		if (interrupt) {
			interruptGen += 1;
		}
		const startInterruptGen = interruptGen;
		const startCancelGen = cancelGen;
		const run = () => sendWithRecovery(bytes, chunks, startInterruptGen, startCancelGen, interrupt);

		// Fast path: single-chunk keystroke while no split write is active.
		if (chunks.length === 1 && pending === null && !needsBracketedClose) {
			const current = run();
			immediate.add(current);
			void current.finally(() => {
				immediate.delete(current);
			});
			return current;
		}

		// Interrupt skips any queued paste chunks; wait only for the single in-flight RPC chunk if needed.
		if (interrupt && pending !== null) {
			const previous = pending;
			const current = previous.then(run, run);
			pending = current;
			void current.finally(() => {
				if (pending === current) pending = null;
			});
			return current;
		}

		// Serialize behind any active split paste or in-flight immediate keystrokes.
		const previous = pending ?? (immediate.size > 0 ? Promise.allSettled(immediate).then(() => undefined) : null);
		const current = previous === null ? run() : previous.then(run, run);
		pending = current;
		void current.finally(() => {
			if (pending === current) pending = null;
		});
		return current;
	};

	const cancel = (): void => {
		cancelGen += 1;
		needsBracketedClose = false;
	};

	return { write, cancel };
}
