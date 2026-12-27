import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyPatch } from "diff";
import { Effect, Layer } from "effect";
import * as SandboxMutation from "@codeworksh/plugin/sandbox/mutation";
import { describe, expect, it, vi } from "vite-plus/test";
import { SandboxFileSystem } from "../src/sandbox/fs/filesystem.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import { SandboxInstance } from "../src/sandbox/instance.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	generateDiffString,
	generateEditDiff,
	generateUnifiedPatch,
	normalizeToLF,
	type TextReplacement,
} from "../src/tool/diff.ts";
import * as Executor from "../src/tool/executor.ts";
import * as Tool from "../src/tool/tool.ts";
import { pendingCall } from "./tools.fixture.ts";

/** Small deterministic generator (mulberry32), using the high bits. */
const createRandom = (seed: number): ((max: number) => number) => {
	let state = seed;
	return (max) => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
	};
};

const applyLocalReplacements = (content: string, replacements: ReadonlyArray<TextReplacement>): string => {
	let result = "";
	let position = 0;
	for (const replacement of replacements) {
		result += content.slice(position, replacement.matchIndex) + replacement.newText;
		position = replacement.matchIndex + replacement.matchLength;
	}
	return result + content.slice(position);
};

/** Random content and sorted, disjoint, non-empty replacements; `distinct` makes every line unique. */
const randomCase = (random: (max: number) => number, distinct: boolean) => {
	const lineCount = random(400);
	const lines = Array.from({ length: lineCount }, (_, i) =>
		distinct ? `line ${i}` : ["a", "b", "", "}"][random(4)]!,
	);
	const content = lines.join("\n") + (random(2) === 0 ? "\n" : "");
	const replacements: Array<TextReplacement> = [];
	let position = 0;
	const count = 1 + random(4);
	for (let i = 0; i < count && position < content.length; i++) {
		const matchIndex = position + random(Math.min(content.length - position, 300));
		if (matchIndex >= content.length) break;
		const matchLength = 1 + random(Math.min(content.length - matchIndex, 120));
		const newLines = Array.from({ length: random(4) }, (_, j) => `new ${i} ${j}`);
		const newText = random(3) === 0 ? "" : newLines.join("\n") + (random(2) === 0 ? "\n" : "");
		replacements.push({ matchIndex, matchLength, newText });
		position = matchIndex + matchLength;
	}
	return { content, replacements, newContent: applyLocalReplacements(content, replacements) };
};

describe("applyReplacementsToOriginal", () => {
	it("does not merge an inserted CR line ending with a kept line feed after it", () => {
		// Only files without LF give inserted text CR line endings, so check the seam directly.
		const written = applyReplacementsToOriginal("a\rb\nc", [{ matchIndex: 2, matchLength: 1, newText: "\r" }]);
		expect(normalizeToLF(written)).toBe("a\n\n\nc");
	});

	it("writes content that normalizes to the diffed content for random mixed line endings", () => {
		let seed = 1;
		const random = (n: number): number => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			// Use the high bits: the low bits of this generator repeat with a short period.
			return Math.floor((seed / 0x80000000) * n);
		};
		const endings = ["\n", "\r\n", "\r", ""];
		for (let run = 0; run < 3000; run++) {
			let original = "";
			for (let line = random(12) + 1; line > 0; line--) {
				original += `w${random(100)}${random(5) === 0 ? "  " : ""}${endings[random(4)]}`;
			}
			const normalized = normalizeToLF(original);
			const start = random(normalized.length);
			const oldText = normalized.slice(start, start + 1 + random(12));
			const newText = ["", "\n", "X\n", "\nY", "\r", "Z"][random(6)]!;
			let applied: ReturnType<typeof applyEditsToNormalizedContent>;
			try {
				applied = applyEditsToNormalizedContent(normalized, [{ oldText, newText }], "f.txt");
			} catch {
				continue; // duplicate, not found or no change
			}

			expect(normalizeToLF(applyReplacementsToOriginal(original, applied.replacements))).toBe(applied.newContent);
		}
	});
});

describe("generateEditDiff", () => {
	it("matches the whole-file diff and patch when lines are distinct", () => {
		const random = createRandom(1);
		for (let run = 0; run < 2000; run++) {
			const { content, replacements, newContent } = randomCase(random, true);
			if (content === newContent) continue;
			const windowed = generateEditDiff("f.txt", content, newContent, replacements);
			const whole = generateDiffString(content, newContent);
			expect(windowed, `run ${run}`).toEqual({
				diff: whole.diff,
				patch: generateUnifiedPatch("f.txt", content, newContent),
				firstChangedLine: whole.firstChangedLine,
			});
		}
	});

	it("produces a patch that applies when lines repeat", () => {
		const random = createRandom(2);
		for (let run = 0; run < 2000; run++) {
			const { content, replacements, newContent } = randomCase(random, false);
			if (content === newContent) continue;
			const { patch } = generateEditDiff("f.txt", content, newContent, replacements);
			expect(applyPatch(content, patch), `run ${run}`).toBe(newContent);
		}
	});

	it("handles a replacement of many lines", () => {
		const newText = "x\n".repeat(150000);
		const replacements = [{ matchIndex: 0, matchLength: 2, newText }];
		const { patch } = generateEditDiff("f.txt", "a\nb\n", `${newText}b\n`, replacements);
		expect(applyPatch("a\nb\n", patch)).toBe(`${newText}b\n`);
	});

	it("diffs a small change in a 20 MB file with a 96 MB heap", () => {
		// A child process ensures a regression to diffing the whole file runs out of memory instead of passing.
		const diffUrl = pathToFileURL(resolve(import.meta.dirname, "../src/tool/diff.ts")).href;
		const script = `
			import { generateEditDiff } from ${JSON.stringify(diffUrl)};
			const filler = "x".repeat(99) + "\\n";
			const half = filler.repeat(100000);
			const base = half + "TARGET = 1\\n" + half;
			const replacement = { matchIndex: half.length, matchLength: 10, newText: "TARGET = 2" };
			const changed = half + "TARGET = 2\\n" + half;
			const { diff } = generateEditDiff("big.txt", base, changed, [replacement]);
			process.stdout.write(diff.split("\\n").filter((line) => /^[+-]/.test(line)).join("\\n"));
		`;
		const output = execFileSync(
			process.execPath,
			["--max-old-space-size=96", "--input-type=module", "--eval", script],
			{
				encoding: "utf-8",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		expect(output).toBe("-100001 TARGET = 1\n+100001 TARGET = 2");
	});
});

describe("edit tool diff before write", () => {
	it("computes the diff before writing so a diff failure leaves the file unchanged", async () => {
		vi.resetModules();
		vi.doMock("../src/tool/diff.ts", async (importOriginal) => {
			const original = await importOriginal<typeof import("../src/tool/diff.ts")>();
			return {
				...original,
				generateEditDiff: () => {
					throw new Error("diff failed");
				},
			};
		});
		try {
			const { editTool } = await import("../src/plugin/builtin/tool/edit.ts");
			let wrote = false;
			const filesystem = SandboxFileSystem.fromProvider({
				stat: async () => ({ isFile: true, isDirectory: false }),
				readFile: async () => "a\nb\n",
				readFileBuffer: async () => new Uint8Array(Buffer.from("a\nb\n")),
				readBytes: () => Promise.reject(new Error("unused")),
				writeFile: async () => {
					wrote = true;
				},
				exists: async () => true,
				mkdir: async () => {},
				readdir: async () => [],
				rm: async () => {},
				realpath: async (p) => p,
				scanLines: () => Promise.reject(new Error("unused")),
			});
			const executor = Executor.make([
				Tool.provide(
					editTool,
					Layer.merge(
						Layer.succeed(SandboxIO.FileSystem, filesystem),
						Layer.succeed(SandboxIO.Mutation, SandboxMutation.make(SandboxInstance.ID.local, "/", filesystem)),
					),
				),
			]);

			const result = await Effect.runPromise(
				executor.handle(
					pendingCall("edit", { path: "f.txt", edits: [{ oldText: "b", newText: "B" }] }, "diff-fail"),
				),
			);
			expect(result.status).toBe("error");
			expect(wrote).toBe(false);
		} finally {
			vi.doUnmock("../src/tool/diff.ts");
			vi.resetModules();
		}
	});
});
