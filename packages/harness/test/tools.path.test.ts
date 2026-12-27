import "./utils/env.ts";
import { Deferred, Effect, Fiber } from "effect";
import fs from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import * as ContextCodec from "../src/context/codec.ts";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import { SandboxFileSystem } from "../src/sandbox/fs/filesystem.ts";
import * as ToolPath from "../src/tool/path.ts";
import { toolTurn } from "./fixtures/llm.ts";
import { withSettings } from "./fixtures/settings.ts";
import { pendingCall } from "./tools.fixture.ts";

describe("unified tool path lookup across file tools", () => {
	it("preserves @ and Unicode spaces, tries exact match first, round-trips file URLs, and stops on entry errors", () =>
		withSettings(async ({ root, custom }) => {
			const work = join(root, "work");
			const realWork = await fs.mkdir(work).then(() => fs.realpath(work));

			// Exact vs fallback Unicode spaces
			await fs.writeFile(join(work, "exact\u00A0space.txt"), "exact-marker\n");
			await fs.writeFile(join(work, "exact space.txt"), "plain-marker\n");
			await fs.writeFile(join(work, "fallback space.txt"), "fallback-marker\n");

			// @-prefixed directory and file
			await fs.mkdir(join(work, "@types"));
			await fs.writeFile(join(work, "@types/global.d.ts"), "export type AtMarker = 1;\n");

			// File URL with percent/hash/tab + macOS AM/PM narrow no-break space variant
			const specialFile = join(work, "100% #a\t10\u202FAM.txt");
			await fs.writeFile(specialFile, "url-marker\n");
			const specialUrlInput = pathToFileURL(join(work, "100% #a\t10 AM.txt")).href;

			// Dangling symlink named as written must win over space-normalized fallback
			await fs.symlink("missing-target", join(work, "link\u00A0a.txt"));
			await fs.writeFile(join(work, "link a.txt"), "wrong-target\n");

			// File blocking directory path (ENOTDIR) must NOT fall back to space-normalized dir
			await fs.writeFile(join(work, "block\u00A0dir"), "not a directory\n");
			await fs.mkdir(join(work, "block dir"));
			await fs.writeFile(join(work, "block dir/child.txt"), "wrong-child\n");

			// Directory with Unicode space for ls/grep/find
			await fs.mkdir(join(work, "会議\u3000資料"));
			await fs.writeFile(join(work, "会議\u3000資料/note.txt"), "cjk-needle\n");

			await fs.writeFile(
				join(custom, "settings.jsonc"),
				JSON.stringify({
					plugins: [
						{ plugin: "codework.tool.ls", enabled: true },
						{ plugin: "codework.tool.grep", enabled: true },
						{ plugin: "codework.tool.find", enabled: true },
					],
				}),
			);

			const pending = [
				// write preserves leading @ and Unicode spaces verbatim
				pendingCall("write", { path: "@scoped/new.ts", content: "export const ok = true;\n" }, "write-at"),
				pendingCall("write", { path: "会議\u3000メモ.md", content: "memo\n" }, "write-cjk"),
				// read: @, exact Unicode space, fallback Unicode space, file URL round-trip, dangling link, ENOTDIR
				pendingCall("read", { path: "@types/global.d.ts" }, "read-at"),
				pendingCall("read", { path: "exact\u00A0space.txt" }, "read-unicode-exact"),
				pendingCall("read", { path: "fallback\u00A0space.txt" }, "read-unicode-fallback"),
				pendingCall("read", { path: specialUrlInput }, "read-file-url"),
				pendingCall("read", { path: "link\u00A0a.txt" }, "read-dangling-link"),
				pendingCall("read", { path: "block\u00A0dir/child.txt" }, "read-enotdir"),
				// edit: @, exact Unicode space, fallback Unicode space
				pendingCall(
					"edit",
					{ path: "@types/global.d.ts", edits: [{ oldText: "AtMarker = 1", newText: "AtMarker = 2" }] },
					"edit-at",
				),
				pendingCall(
					"edit",
					{ path: "exact\u00A0space.txt", edits: [{ oldText: "exact-marker", newText: "exact-edited" }] },
					"edit-unicode-exact",
				),
				pendingCall(
					"edit",
					{ path: "fallback\u00A0space.txt", edits: [{ oldText: "fallback-marker", newText: "fallback-edited" }] },
					"edit-unicode-fallback",
				),
				// ls, grep, find: @ dir, Unicode space dir, fallback space dir, ENOTDIR
				pendingCall("ls", { path: "@types" }, "ls-at"),
				pendingCall("ls", { path: "会議\u3000資料" }, "ls-cjk"),
				pendingCall("grep", { pattern: "AtMarker", path: "@types" }, "grep-at"),
				pendingCall("grep", { pattern: "cjk-needle", path: "会議\u3000資料" }, "grep-cjk"),
				pendingCall("grep", { pattern: "url-marker", path: specialUrlInput }, "grep-file-url"),
				pendingCall("grep", { pattern: "wrong", path: "block\u00A0dir/child.txt" }, "grep-enotdir"),
				pendingCall("find", { pattern: "*.d.ts", path: "@types" }, "find-at"),
				pendingCall("find", { pattern: "*.txt", path: "会議\u3000資料" }, "find-cjk"),
			];

			const calls = await Effect.gen(function* () {
				const { main: session } = yield* Session.create({
					directory: work,
					model: { provider: "openai", id: "gpt-5.6-luna" },
					tools: { execution: "sequential" },
				});
				yield* session.run("Exercise paths.");
				const history = yield* session.history();
				expect(history.every((entry) => entry.entry.state === "committed")).toBe(true);
				const messages = yield* Effect.forEach(history, ContextCodec.decodeMessage);
				return messages.flatMap((message) =>
					ContextCodec.parts(message).filter((part) => part.type === "toolCall"),
				);
			}).pipe(
				Effect.provide(
					Harness.layer({
						home: join(root, "home"),
						hostCwd: work,
						userConfigDir: custom,
						database: ":memory:",
						llm: toolTurn(...pending),
					}),
				),
				Effect.scoped,
				Effect.runPromise,
			);

			const results = Object.fromEntries(
				pending.map(({ callID }) => {
					const call = calls.find((part) => part.type === "toolCall" && part.callID === callID);
					if (call?.type !== "toolCall" || (call.status !== "completed" && call.status !== "error"))
						throw new Error(`${callID} was not settled`);
					return [callID, { status: call.status, content: call.result.content }];
				}),
			);

			const report = {
				results,
				disk: {
					atCreated: await fs.readFile(join(work, "@scoped/new.ts"), "utf8"),
					cjkCreated: await fs.readFile(join(work, "会議\u3000メモ.md"), "utf8"),
					exactAfter: await fs.readFile(join(work, "exact\u00A0space.txt"), "utf8"),
					plainUntouched: await fs.readFile(join(work, "exact space.txt"), "utf8"),
					fallbackAfter: await fs.readFile(join(work, "fallback space.txt"), "utf8"),
				},
			};

			const fileUrlRoot = pathToFileURL(realWork).href;
			const fileUrlWork = pathToFileURL(work).href;
			const json = JSON.stringify(report, null, "\t")
				.replaceAll(fileUrlRoot, "file://<root>")
				.replaceAll(fileUrlWork, "file://<root>")
				.replaceAll(realWork, "<root>")
				.replaceAll(work, "<root>");
			await expect(json + "\n").toMatchFileSnapshot("./__artifacts__/tools.path.json");
		}));

	it("never varies cwd, skips probing single-candidate paths, and stops probing when interrupted", () =>
		Effect.gen(function* () {
			// cwd with apostrophe, accent and AM/PM is never varied; single candidate skips probes.
			const cwd = "/tmp/O'Brien café 10 AM.d";
			expect(ToolPath.candidates("plan.md", cwd)).toEqual([{ spelling: "plan.md", path: `${cwd}/plan.md` }]);

			const unused = (): never => {
				throw new Error("should not be called");
			};
			const probed: Array<string> = [];
			const firstStarted = yield* Deferred.make<void>();
			const releaseFirst = yield* Deferred.make<void>();

			const mockFs: SandboxFileSystem.Interface = {
				readFile: unused,
				readFileBuffer: unused,
				readBytes: unused,
				writeFile: unused,
				stat: unused,
				readdir: unused,
				readdirWithFileTypes: unused,
				exists: unused,
				mkdir: unused,
				rm: unused,
				realpath: unused,
				scanLines: unused,
				lstat: (path) =>
					Effect.gen(function* () {
						probed.push(path);
						if (probed.length === 1) {
							yield* Deferred.succeed(firstStarted, undefined);
							yield* Deferred.await(releaseFirst);
						}
						return yield* new SandboxFileSystem.FileSystemError({
							method: "lstat",
							path,
							cause: Object.assign(new Error("missing"), { code: "ENOENT" }),
						});
					}),
			};

			// Single candidate: never calls lstat.
			const single = yield* ToolPath.lookup(mockFs, "plan.md", cwd);
			expect(single).toEqual({ kind: "unchecked", candidate: { spelling: "plan.md", path: `${cwd}/plan.md` } });
			expect(probed).toEqual([]);

			// Multi-candidate lookup stops on fiber interruption without probing remaining spellings.
			const fiber = yield* ToolPath.lookup(mockFs, "a\u00A0b.txt", "/work").pipe(Effect.forkChild);
			yield* Deferred.await(firstStarted);
			yield* Fiber.interrupt(fiber);
			expect(probed).toEqual(["/work/a\u00A0b.txt"]);
		}).pipe(Effect.runPromise));
});
