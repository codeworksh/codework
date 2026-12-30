import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import fs from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { findTool } from "../src/plugin/builtin/tool/find.ts";
import { grepTool } from "../src/plugin/builtin/tool/grep.ts";
import { lsTool } from "../src/plugin/builtin/tool/ls.ts";
import { SandboxFileSystem } from "../src/sandbox/fs/filesystem.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import * as Sandbox from "../src/sandbox/sandbox.ts";
import { Shell } from "../src/sandbox/shell/shell.ts";
import * as Binary from "../src/tool/binary.ts";
import * as Executor from "../src/tool/executor.ts";
import * as Tool from "../src/tool/tool.ts";
import { sliceHead, sliceTail, truncateLine } from "../src/tool/truncate.ts";
import { comparableGrep, normalize, runAll, VARIANCE } from "./fixtures/search.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { pendingCall } from "./tools.fixture.ts";

type Cases = Record<string, Record<string, unknown>>;

const settle = (outcome: Executor.ToolOutcome) => {
	const part = outcome.result.content[0];
	return {
		status: outcome.status,
		text: part?.type === "text" ? part.text : undefined,
		...(outcome.result.details === undefined ? {} : { details: outcome.result.details }),
	};
};

const runTools = <E>(
	mount: SandboxIO.Layer<E>,
	bin: string,
	tree: Record<string, string>,
	calls: { grep?: Cases; ls?: Cases; find?: Cases },
) =>
	Effect.gen(function* () {
		const sandbox = yield* SandboxIO.FileSystem;
		const shell = yield* SandboxIO.Shell;
		for (const [path, content] of Object.entries(tree)) yield* sandbox.writeFile(path, content);

		const services = Layer.mergeAll(
			Layer.succeed(SandboxIO.FileSystem, sandbox),
			Layer.succeed(SandboxIO.Shell, shell),
			Layer.succeed(SandboxIO.Current, yield* SandboxIO.Current),
			Layer.succeed(Binary.HostBin, bin),
		);
		const executor = Executor.make([
			Tool.provide(grepTool, services),
			Tool.provide(findTool, services),
			Tool.provide(lsTool, services),
		]);
		const execCases = (tool: string, cases?: Cases) =>
			Effect.gen(function* () {
				const results: Record<string, ReturnType<typeof settle>> = {};
				for (const [name, args] of Object.entries(cases ?? {})) {
					results[name] = settle(yield* executor.handle(pendingCall(tool, args, `${tool}-${name}`)));
				}
				return results;
			});
		return {
			grep: yield* execCases("grep", calls.grep),
			ls: yield* execCases("ls", calls.ls),
			find: yield* execCases("find", calls.find),
		};
	}).pipe(Effect.provide(mount), Effect.runPromise);

const hasLoneSurrogate = (text: string): boolean => {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
};

/**
 * grep, find and ls on the host (real rg and fd) and on a memory sandbox
 * (just-bash's rg, no fd), over the same tree. grep and ls must answer the same on
 * both; find runs on the host and reports fd missing on memory.
 */
describe("search tools across sandboxes", () => {
	it("answer the same on the host and in memory", async () => {
		await using temp = await tmpdir();
		const root = await fs.realpath(temp.path);
		const host = normalize(
			await runAll(Sandbox.services(Sandbox.EnvNodeJSDefault.layer(), SandboxIO.host(root)), `${root}/home/bin`),
			root,
		);
		const memory = normalize(
			await runAll(
				Sandbox.EnvBash.services(
					Sandbox.EnvInMemory.layer({ cwd: "/work" }),
					SandboxIO.virtual({ driver: "memory", defaultCwd: "/work" }),
				),
				`${root}/home/bin`,
			),
			"/work",
		);

		expect(host.injected).toBe(false);
		expect(memory.injected).toBe(false);
		expect(comparableGrep(memory)).toEqual(comparableGrep(host));
		expect(memory.ls).toEqual(host.ls);
		// No fd in memory: every find call on an existing path says so, the same way.
		const { missing, ...found } = memory.find;
		expect(missing).toEqual(host.find["missing"]);
		for (const result of Object.values(found)) expect(result).toEqual(memory.find["basename"]);

		const artifact = {
			grep: { ...comparableGrep(host), [VARIANCE]: { host: host.grep[VARIANCE], memory: memory.grep[VARIANCE] } },
			ls: host.ls,
			find: { host: host.find, memory: memory.find["basename"] },
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/tools.search.json",
		);
	}, 60_000);

	it("report limit reached only when strictly exceeded and clamp limits < 1 on host and memory", async () => {
		await using temp = await tmpdir();
		const root = await fs.realpath(temp.path);
		const tree: Record<string, string> = {
			"items/a.txt": "hit one\n",
			"items/b.txt": "hit two\n",
			"items/c.txt": "hit three\n",
			// Two-file dir so fd --max-results 2 always returns both files deterministically.
			"pair/a.txt": "pair one\n",
			"pair/b.txt": "pair two\n",
			"ctx/pair.txt": ["before", "hit alpha", "middle", "hit beta", "after"].join("\n") + "\n",
		};
		const calls = {
			grep: {
				exact: { pattern: "hit", path: "items", limit: 3 },
				exceeded: { pattern: "hit", path: "items", limit: 2 },
				"limit-zero": { pattern: "hit", path: "items", limit: 0 },
				"limit-negative": { pattern: "hit", path: "items", limit: -5 },
				"limit-fractional-low": { pattern: "hit", path: "items", limit: 0.5 },
				"limit-fractional-high": { pattern: "hit", path: "items", limit: 1.9 },
				"context-exact": { pattern: "hit", path: "ctx/pair.txt", context: 1, limit: 2 },
				"context-exceeded": { pattern: "hit", path: "ctx/pair.txt", context: 1, limit: 1 },
			},
			ls: {
				exact: { path: "items", limit: 3 },
				exceeded: { path: "items", limit: 2 },
				"limit-zero": { path: "items", limit: 0 },
				"limit-negative": { path: "items", limit: -5 },
				"limit-fractional-low": { path: "items", limit: 0.5 },
				"limit-fractional-high": { path: "items", limit: 1.9 },
			},
			find: {
				exact: { pattern: "*.txt", path: "items", limit: 3 },
				exceeded: { pattern: "*.txt", path: "items", limit: 2 },
				"limit-zero": { pattern: "*.txt", path: "pair", limit: 0 },
				"limit-negative": { pattern: "*.txt", path: "pair", limit: -5 },
				"limit-fractional-low": { pattern: "*.txt", path: "pair", limit: 0.5 },
				"limit-fractional-high": { pattern: "*.txt", path: "pair", limit: 1.9 },
			},
		};

		const host = await runTools(
			Sandbox.services(Sandbox.EnvNodeJSDefault.layer(), SandboxIO.host(root)),
			`${root}/home/bin`,
			tree,
			calls,
		);
		const memory = await runTools(
			Sandbox.EnvBash.services(
				Sandbox.EnvInMemory.layer({ cwd: "/work" }),
				SandboxIO.virtual({ driver: "memory", defaultCwd: "/work" }),
			),
			`${root}/home/bin`,
			tree,
			calls,
		);

		expect(memory.grep).toEqual(host.grep);
		expect(memory.ls).toEqual(host.ls);
		for (const result of Object.values(memory.find)) expect(result).toEqual(memory.find["exact"]);

		const artifact = {
			grep: host.grep,
			ls: host.ls,
			find: { host: host.find, memory: memory.find["exact"] },
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/tools.search.limits.json",
		);
	}, 60_000);

	it("anchors grep globs and find path patterns at searchPath and strips leading ./", async () => {
		await using temp = await tmpdir();
		const root = await fs.realpath(temp.path);
		const tree: Record<string, string> = {
			"repo/migrations/main/a.js": "hello\n",
			"repo/migrations/main/ctx.js": "before\nhello\nafter\n",
			"repo/nested/migrations/main/b.js": "hello\n",
			"src/app/src/a.ts": "export const a = 1;\n",
			"src/app/src/Upper.ts": "export const u = 1;\n",
			"src/app/pkg/src/b.ts": "export const b = 1;\n",
			"src/app/lib/c.ts": "export const c = 1;\n",
			"src/app/package.json": "{}\n",
			"src/app/src/sub.json": "{}\n",
			"UpperRoot/w[1]{x,y}/src/item.ts": "export const meta = 1;\n",
			"UpperRoot/w[1]{x,y}/pkg/src/other.ts": "export const other = 1;\n",
		};
		const grepCalls: Cases = {
			anchored: { pattern: "hello", path: "repo", glob: "migrations/main/*.js" },
			"any-depth": { pattern: "hello", path: "repo", glob: "**/migrations/main/*.js" },
			"dot-slash": { pattern: "hello", path: "repo", glob: "./migrations/main/*.js" },
			"negated-dot-slash": { pattern: "hello", path: "repo", glob: "!./migrations/**" },
			"subdir-context": { pattern: "hello", path: "repo", glob: "migrations/main/ctx.js", context: 1 },
			"single-file": { pattern: "hello", path: "repo/migrations/main/a.js", glob: "*.nonexistent" },
		};
		const findCalls: Cases = {
			"anchored-globstar": { pattern: "src/**/*.ts", path: "src/app" },
			"anchored-direct": { pattern: "src/*.ts", path: "src/app" },
			"any-depth": { pattern: "**/src/*.ts", path: "src/app" },
			"dot-slash": { pattern: "./src/*.ts", path: "src/app" },
			"double-dot-slash": { pattern: "././src/**/*.ts", path: "src/app" },
			"dot-slash-basename": { pattern: "./*.json", path: "src/app" },
			"smart-case-lower": { pattern: "src/upper.ts", path: "src/app" },
			"smart-case-upper": { pattern: "src/Upper.ts", path: "src/app" },
			"smart-case-mismatch": { pattern: "src/UPPER.ts", path: "src/app" },
			"meta-root-anchored": { pattern: "src/*.ts", path: "UpperRoot/w[1]{x,y}" },
		};

		const hostMount = Sandbox.services(Sandbox.EnvNodeJSDefault.layer(), SandboxIO.host(root));
		const host = await runTools(hostMount, `${root}/home/bin`, tree, { grep: grepCalls, find: findCalls });

		// Symlinked searchPath on the host must anchor identically.
		await fs.symlink(`${root}/repo`, `${root}/repo-link`);
		await fs.symlink(`${root}/src/app`, `${root}/app-link`);
		const symlinkCalls = {
			grep: Object.fromEntries(
				Object.entries(grepCalls)
					.filter(([name]) => name !== "single-file")
					.map(([name, args]) => [name, { ...args, path: "repo-link" }]),
			),
			find: Object.fromEntries(
				Object.entries(findCalls)
					.filter(([name]) => name !== "meta-root-anchored")
					.map(([name, args]) => [name, { ...args, path: "app-link" }]),
			),
		};
		const hostSymlink = await runTools(hostMount, `${root}/home/bin`, {}, symlinkCalls);
		for (const [name, result] of Object.entries(hostSymlink.grep)) expect(result).toEqual(host.grep[name]);
		for (const [name, result] of Object.entries(hostSymlink.find)) expect(result).toEqual(host.find[name]);

		const memory = await runTools(
			Sandbox.EnvBash.services(
				Sandbox.EnvInMemory.layer({ cwd: "/work" }),
				SandboxIO.virtual({ driver: "memory", defaultCwd: "/work" }),
			),
			`${root}/home/bin`,
			tree,
			{ grep: grepCalls, find: findCalls },
		);

		// just-bash's globstar ("**/") requires at least one leading directory, whereas real rg
		// matches zero or more; every other glob case must agree identically.
		const { "any-depth": hostAnyDepth, ...hostComparableGrep } = host.grep;
		const { "any-depth": memoryAnyDepth, ...memoryComparableGrep } = memory.grep;
		expect(memoryComparableGrep).toEqual(hostComparableGrep);
		for (const result of Object.values(memory.find)) expect(result).toEqual(memory.find["anchored-direct"]);

		const artifact = {
			grep: {
				...hostComparableGrep,
				"any-depth": { host: hostAnyDepth, memory: memoryAnyDepth },
			},
			find: { host: host.find, memory: memory.find["anchored-direct"] },
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/tools.search.anchoring.json",
		);
	}, 60_000);

	it("skips entries removed during ls enumeration on host and memory and does not spawn fd if find is aborted", async () => {
		await using temp = await tmpdir();
		const root = await fs.realpath(temp.path);

		const runLsRace = <E>(mount: SandboxIO.Layer<E>) =>
			Effect.gen(function* () {
				const realFs = yield* SandboxIO.FileSystem;
				yield* realFs.writeFile("race/a.txt", "a\n");
				yield* realFs.writeFile("race/b.txt", "b\n");
				yield* realFs.writeFile("race/vanished.txt", "gone\n");

				// Simulate an entry disappearing between readdir and stat (ENOENT race).
				const racingFs: SandboxFileSystem.Interface = {
					...realFs,
					stat: (path) =>
						path.endsWith("/vanished.txt")
							? realFs.rm(path, { force: true }).pipe(
									Effect.ignore,
									Effect.andThen(
										Effect.fail(
											new SandboxFileSystem.FileSystemError({
												method: "stat",
												path,
												cause: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
											}),
										),
									),
								)
							: realFs.stat(path),
				};

				const services = Layer.merge(
					Layer.succeed(SandboxIO.FileSystem, racingFs),
					Layer.succeed(SandboxIO.Current, yield* SandboxIO.Current),
				);
				const executor = Executor.make([Tool.provide(lsTool, services)]);
				const skipVanished = settle(yield* executor.handle(pendingCall("ls", { path: "race" }, "ls-skip")));
				const exactAtLimit = settle(
					yield* executor.handle(pendingCall("ls", { path: "race", limit: 2 }, "ls-exact-limit")),
				);
				return { skipVanished, exactAtLimit };
			}).pipe(Effect.provide(mount), Effect.runPromise);

		const hostMount = Sandbox.services(Sandbox.EnvNodeJSDefault.layer(), SandboxIO.host(root));
		const hostRace = await runLsRace(hostMount);
		const memoryRace = await runLsRace(
			Sandbox.EnvBash.services(
				Sandbox.EnvInMemory.layer({ cwd: "/work" }),
				SandboxIO.virtual({ driver: "memory", defaultCwd: "/work" }),
			),
		);
		expect(memoryRace).toEqual(hostRace);

		// Abort find while it is checking for .git: fd must never be spawned.
		let shellExecCalls = 0;
		const abortedResult = await Effect.gen(function* () {
			const realFs = yield* SandboxIO.FileSystem;
			const realShell = yield* SandboxIO.Shell;
			const enteredGitCheck = yield* Deferred.make<void>();
			const neverResume = yield* Deferred.make<never>();

			const gatedFs: SandboxFileSystem.Interface = {
				...realFs,
				exists: (path) =>
					path.endsWith("/.git")
						? Deferred.succeed(enteredGitCheck, undefined).pipe(Effect.andThen(Deferred.await(neverResume)))
						: realFs.exists(path),
			};
			const countingShell = Shell.of({
				...realShell,
				exec: (cmd, opts) => {
					shellExecCalls++;
					return realShell.exec(cmd, opts);
				},
			});

			const services = Layer.mergeAll(
				Layer.succeed(SandboxIO.FileSystem, gatedFs),
				Layer.succeed(SandboxIO.Shell, countingShell),
				Layer.succeed(SandboxIO.Current, yield* SandboxIO.Current),
				Layer.succeed(Binary.HostBin, `${root}/home/bin`),
			);
			const executor = Executor.make([Tool.provide(findTool, services)]);
			const fiber = yield* Effect.forkChild(
				executor.handle(pendingCall("find", { pattern: "*.txt", path: "race" }, "find-abort")),
			);
			yield* Deferred.await(enteredGitCheck);
			yield* Fiber.interrupt(fiber);
			const exit = yield* Fiber.await(fiber);
			return { interrupted: Exit.hasInterrupts(exit), shellExecCalls };
		}).pipe(Effect.provide(hostMount), Effect.runPromise);

		expect(abortedResult).toEqual({ interrupted: true, shellExecCalls: 0 });

		const artifact = { lsRace: hostRace, findAbort: abortedResult };
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/tools.search.races.json",
		);
	}, 60_000);

	it("truncates lines without splitting UTF-16 surrogate pairs on host and memory", async () => {
		await using temp = await tmpdir();
		const root = await fs.realpath(temp.path);
		// 499 ASCII chars + "😀" (length 2) => straddles the 500-unit boundary.
		// 498 ASCII chars + "😀" + "tail" => emoji ends cleanly at unit 500.
		const tree: Record<string, string> = {
			"split.txt": `${"a".repeat(499)}😀tail\n`,
			"exact.txt": `${"a".repeat(498)}😀tail\n`,
		};
		const grepCalls: Cases = {
			"straddling-surrogate": { pattern: "aaa", path: "split.txt" },
			"boundary-surrogate": { pattern: "aaa", path: "exact.txt" },
		};

		const host = await runTools(
			Sandbox.services(Sandbox.EnvNodeJSDefault.layer(), SandboxIO.host(root)),
			`${root}/home/bin`,
			tree,
			{ grep: grepCalls },
		);
		const memory = await runTools(
			Sandbox.EnvBash.services(
				Sandbox.EnvInMemory.layer({ cwd: "/work" }),
				SandboxIO.virtual({ driver: "memory", defaultCwd: "/work" }),
			),
			`${root}/home/bin`,
			tree,
			{ grep: grepCalls },
		);

		expect(memory.grep).toEqual(host.grep);
		for (const result of Object.values(host.grep)) {
			expect(hasLoneSurrogate(result.text ?? "")).toBe(false);
		}

		// Direct coverage for sliceHead, sliceTail, and truncateLine across surrogate boundaries.
		const sample = "a😀b𠀀c";
		for (let n = -1; n <= sample.length + 2; n++) {
			expect(hasLoneSurrogate(sliceHead(sample, n))).toBe(false);
			expect(hasLoneSurrogate(sliceTail(sample, n))).toBe(false);
		}
		const ascii = "abcdef";
		for (let n = 0; n <= ascii.length + 1; n++) {
			expect(sliceHead(ascii, n)).toBe(ascii.slice(0, n));
			expect(sliceTail(ascii, n)).toBe(n === 0 ? "" : ascii.slice(-n));
		}
		expect(sliceHead(ascii, Number.NaN)).toBe("");
		expect(sliceTail(ascii, Number.NaN)).toBe("");

		const helpers = {
			truncateSplit: truncateLine("a".repeat(9) + "😀z", 10),
			truncateExact: truncateLine("a".repeat(8) + "😀z", 10),
			truncateFits: truncateLine("a".repeat(8) + "😀", 10),
			sliceHeadCases: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => ({ n, value: sliceHead(sample, n) })),
			sliceTailCases: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => ({ n, value: sliceTail(sample, n) })),
		};

		const artifact = { grep: host.grep, helpers };
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/tools.truncate.surrogates.json",
		);
	}, 60_000);
});
