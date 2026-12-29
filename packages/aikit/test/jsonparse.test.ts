import { describe, expect, it } from "vite-plus/test";
import { parseStreamingJson } from "../src/utils/jsonparse.ts";

describe("parseStreamingJson", () => {
	describe("invalid string content repair", () => {
		it("repairs raw newlines inside string values", () => {
			expect(parseStreamingJson('{"text": "line1\nline2"}')).toEqual({ text: "line1\nline2" });
		});

		it("repairs raw tabs and carriage returns inside string values", () => {
			expect(parseStreamingJson('{"text": "a\tb\rc"}')).toEqual({ text: "a\tb\rc" });
		});

		it("repairs invalid escape sequences", () => {
			// A literal `\x` in the JSON text is not a valid escape; it should
			// be preserved as a literal backslash + x after repair.
			expect(parseStreamingJson('{"path": "C:\\xfoo"}')).toEqual({ path: "C:\\xfoo" });
		});

		it("keeps valid escapes intact while repairing raw control characters", () => {
			expect(parseStreamingJson('{"text": "tab\\there\nnewline"}')).toEqual({
				text: "tab\there\nnewline",
			});
		});

		it("repairs raw newlines in incomplete (streaming) strings", () => {
			expect(parseStreamingJson('{"text": "line1\nline2')).toEqual({ text: "line1\nline2" });
		});
	});

	describe("unparseable input", () => {
		it("returns an empty object for garbage input", () => {
			expect(parseStreamingJson("certainly not json")).toEqual({});
		});

		it("repairs a trailing backslash in a streaming string", () => {
			expect(parseStreamingJson('{"a": "foo\\')).toEqual({ a: "foo\\" });
		});
	});
});
