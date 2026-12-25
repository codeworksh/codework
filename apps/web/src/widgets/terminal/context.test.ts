import { TerminalID } from "@codeworksh/contract";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import {
	addTerminalContext,
	formatPromptWithTerminalContexts,
	formatTerminalChipLabel,
	removeTerminalContext,
	terminalContextsAtom,
} from "./context";

describe("terminal context chips", () => {
	it("normalizes CRLF/blank edges, deduplicates identical excerpts, removes cleanly, and formats outgoing prompts", () => {
		const registry = AtomRegistry.make();
		const sessionKey = "sess-ctx-test";
		const termId = TerminalID.make("trm_ctx_1");

		expect(
			addTerminalContext(registry, sessionKey, { terminalId: termId, terminalLabel: "zsh", text: "\n  \n" }),
		).not.toBeNull();
		expect(
			addTerminalContext(registry, sessionKey, { terminalId: termId, terminalLabel: "zsh", text: "\r\n\r\n" }),
		).toBeNull();

		const first = addTerminalContext(registry, sessionKey, {
			terminalId: termId,
			terminalLabel: "vitest",
			text: "\r\nFAIL src/foo.test.ts\r\nExpected 1 to be 2\r\n",
		});
		expect(first).not.toBeNull();
		expect(first!.lineCount).toBe(2);
		expect(formatTerminalChipLabel(first!)).toBe("vitest · 2 lines");

		// Duplicate excerpt on the same terminal returns existing chip without adding a second copy.
		const dup = addTerminalContext(registry, sessionKey, {
			terminalId: termId,
			terminalLabel: "vitest",
			text: "FAIL src/foo.test.ts\nExpected 1 to be 2",
		});
		expect(dup?.id).toBe(first!.id);

		const all = registry.get(terminalContextsAtom(sessionKey));
		expect(all.length).toBe(2);

		const formatted = formatPromptWithTerminalContexts([first!], "Fix this test");
		expect(formatted).toContain("Terminal output (vitest · 2 lines):");
		expect(formatted).toContain("Expected 1 to be 2");
		expect(formatted).toContain("Fix this test");

		removeTerminalContext(registry, sessionKey, first!.id);
		expect(registry.get(terminalContextsAtom(sessionKey)).some((c) => c.id === first!.id)).toBe(false);
	});
});
