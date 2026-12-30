import { Effect, Fiber, Layer, Stream } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { basename } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { bashTool } from "../src/plugin/builtin/tool/bash.ts";
import * as EnvNodeJSDefault from "../src/sandbox/fs/nodejs.ts";
import * as Local from "../src/sandbox/fs/vfs.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import * as Sandbox from "../src/sandbox/sandbox.ts";
import * as HostExe from "../src/sandbox/shell/host.ts";
import { quote, Shell } from "../src/sandbox/shell/shell.ts";
import { Accumulator } from "../src/tool/accumulator.ts";
import * as Output from "../src/tool/output.ts";
import * as Executor from "../src/tool/executor.ts";
import { fromSandboxShell, ToolShell } from "../src/tool/shell.ts";
import * as Tool from "../src/tool/tool.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { BASH_SYNTAX, pendingCall } from "./tools.fixture.ts";

/**
 * The bash tool end to end over two real backends — the host shell, which
 * streams, and just-bash, which returns output at the end — with its output file
 * written inside the sandbox. Ways it could go wrong, each a case below:
 *   - small output leaves a file behind, or large output keeps none
 *   - the kept file is not the complete output, or is readable by others
 *   - the shown tail or its line numbers are wrong once the start was skipped
 *   - the wrapper changes the command: its exit code, `exit`, a `)` in a comment
 *   - output produced before a deadline is lost, or the deadline leaves files behind
 *   - background jobs still writing when the command returns lose their output
 *   - a huge final line shows as nothing
 *   - output that decodes larger than it is (invalid UTF-8) is cut without saying so
 *   - a trailing NUL makes the sandbox and the harness count lines differently
 *   - a child that outlives its parent survives the deadline
 *   - a backend that cannot cut a command short leaves it running after the deadline
 *   - a backend that hands text rather than bytes reports a file the sandbox removed,
 *     or numbers the shown lines wrongly
 *   - bash-only syntax fails where `sh` is not bash, or breaks the wrapper itself
 *   - a sandbox without bash fails the command without saying it ran under `sh`
 */

interface Details {
	readonly _tag?: string;
	readonly output: string;
	readonly truncated: boolean;
	readonly fullOutputPath?: string;
	readonly fullOutputError?: string;
	readonly exitCode?: number;
	readonly timeoutSeconds?: number;
	readonly exited?: { readonly exitCode: number; readonly afterMs?: number };
}

const utf8 = new TextEncoder();

// The host shell without `stream`: the buffered wrapper under a real `sh`, which
// unlike just-bash runs background jobs and writes raw bytes. Like a remote exec
// API, interrupting the call abandons the command rather than killing it.
const buffered = Layer.effect(
	Shell,
	Effect.map(Shell, (shell) =>
		Shell.of({
			exec: (command, opts) =>
				Effect.promise(() => Effect.runPromiseExit(shell.exec(command, opts))).pipe(Effect.flatMap((exit) => exit)),
			execArgv: shell.execArgv,
		}),
	),
).pipe(Layer.provide(HostExe.layer()));

// A streaming backend whose SDK hands decoded text, not bytes (Vercel): invalid UTF-8 grows on the way.
const reencoded = Layer.effect(
	Shell,
	Effect.map(Shell, (shell) =>
		Shell.of({
			exec: shell.exec,
			execArgv: shell.execArgv,
			stream: (command, opts) =>
				shell.stream!(command, opts).pipe(
					Stream.map((chunk) =>
						chunk._tag === "exit"
							? chunk
							: { ...chunk, bytes: utf8.encode(new TextDecoder().decode(chunk.bytes)) },
					),
				),
		}),
	),
).pipe(Layer.provide(HostExe.layer()));

const host = (cwd: string, shell: Layer.Layer<Shell, never, ChildProcessSpawner.ChildProcessSpawner>) =>
	SandboxIO.mount(SandboxIO.host(cwd)).pipe(
		Layer.provide(Layer.provideMerge(Layer.merge(Local.layer, shell), EnvNodeJSDefault.layer())),
	);

const backends = {
	host: (cwd: string) => host(cwd, HostExe.layer()),
	hostReencoded: (cwd: string) => host(cwd, reencoded),
	hostBuffered: (cwd: string) => host(cwd, buffered),
	justbash: () => Sandbox.EnvBash.services(Sandbox.EnvInMemory.layer(), SandboxIO.virtual({ driver: "memory" })),
};

const call = <E>(mount: Layer.Layer<SandboxIO.Provides, E>, command: string, timeout?: number) =>
	Effect.gen(function* () {
		const filesystem = yield* SandboxIO.FileSystem;
		const tool = Tool.provide(
			bashTool,
			Layer.merge(
				fromSandboxShell.pipe(Layer.provide(Layer.succeed(SandboxIO.Shell, yield* SandboxIO.Shell))),
				Layer.succeed(SandboxIO.Current, yield* SandboxIO.Current),
			),
		);
		const outcome = yield* Executor.make([tool]).handle(
			pendingCall("bash", { command, ...(timeout === undefined ? {} : { timeout }) }, "call-1"),
		);
		const details = outcome.result.details as Details;
		// What the model reads.
		const text = outcome.result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		const saved = details.fullOutputPath;
		const spilled =
			saved === undefined
				? undefined
				: {
						content: yield* filesystem.readFile(saved),
						// This call's side files; other calls' are in flight in the same directory.
						leftovers: (yield* filesystem.readdir("/tmp")).filter(
							(name) => name.startsWith(basename(saved)) && name !== basename(saved),
						),
					};
		return { status: outcome.status, details, text, spilled };
	}).pipe(Effect.provide(mount));

const run = <E>(mount: Layer.Layer<SandboxIO.Provides, E>, command: string, timeout?: number) =>
	Effect.runPromise(call(mount, command, timeout));

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `${index + 1}\n`).join("");

const added = async (before: ReadonlyArray<string>) =>
	(await fs.readdir("/tmp")).filter((name) => !before.includes(name) && name.startsWith("codework-bash"));

// Other tests' commands share the directory: theirs are in flight, a leftover stays.
const expectNothingAdded = (before: ReadonlyArray<string>) =>
	expect.poll(() => added(before), { timeout: 5_000 }).toEqual([]);

describe.each([
	["host", "streams"],
	["hostReencoded", "streams"],
	["hostBuffered", "buffers"],
	["justbash", "buffers"],
] as const)("bash output files over %s (%s)", (backend, _mode) => {
	const mount = async () => {
		const dir = await tmpdir();
		return { dir, layer: backend === "justbash" ? backends.justbash() : backends[backend](dir.path) };
	};

	it("keeps no file for output within the limits", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		const before = backend !== "justbash" ? await fs.readdir("/tmp") : [];
		const result = await run(layer, "echo small; echo 'a ) in a comment' # )");
		expect(result.status).toBe("completed");
		expect(result.details).toMatchObject({ output: "small\na ) in a comment\n", truncated: false, exitCode: 0 });
		expect(result.text).toBe("small\na ) in a comment\n");
		expect(result.details.fullOutputPath).toBeUndefined();
		if (backend !== "justbash") await expectNothingAdded(before);
	});

	it("keeps the complete output in the sandbox and shows its tail", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		const result = await run(layer, "seq 1 2500; echo héllo; exit 3");
		expect(result.status).toBe("error");
		expect(result.details).toMatchObject({ _tag: "BashFailed", exitCode: 3, truncated: true });
		expect(result.spilled?.content).toBe(`${numbered(2500)}héllo\n`);
		expect(result.spilled?.leftovers).toEqual([]);
		expect(result.details.output.startsWith("502\n")).toBe(true);
		expect(result.details.output).toContain(
			`héllo\n\n[showing lines 502-2501 of 2501. Full output: ${result.details.fullOutputPath}]`,
		);
		expect(result.text).toBe(`${result.details.output}\n\nCommand exited with code 3`);
		if (backend !== "justbash") expect((await fs.stat(result.details.fullOutputPath!)).mode & 0o777).toBe(0o600);
		if (backend !== "justbash") await fs.rm(result.details.fullOutputPath!);
	});

	it("runs bash-only syntax under bash", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		const result = await run(layer, BASH_SYNTAX);
		await expect(`${JSON.stringify({ status: result.status, text: result.text }, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/tools.bash.syntax.json",
		);
	});

	it("keeps a syntax error inside the command", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		const result = await run(layer, "echo before; if then");
		expect(result.details).toMatchObject({ _tag: "BashFailed", exitCode: 2, shell: "bash" });
		expect(result.text).toMatch(/\n\nCommand exited with code 2$/);
	});

	it("tells the model when there is no output, and why a silent command failed", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		expect((await run(layer, "true")).text).toBe("(no output)");
		expect((await run(layer, "exit 4")).text).toBe("Command exited with code 4");
		expect((await run(layer, "echo; exit 4")).text).toBe("\n\nCommand exited with code 4");
	});

	it("waits for background jobs still writing", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		const result = await run(layer, "(sleep 0.3; echo late) & echo héllo");
		// just-bash runs a background job to completion first, so only the content is compared.
		expect(result.details.output.split("\n").sort()).toEqual(["", "héllo", "late"]);
	});

	// just-bash's awk ignores a printf width and writes "\377" as valid UTF-8, so these need a real shell.
	if (backend !== "justbash")
		it("shows the end of a huge final line", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const result = await run(layer, `awk 'BEGIN { s = sprintf("%300000s", ""); gsub(/ /, "x", s); print s }'`);
			expect(result.details.truncated).toBe(true);
			expect(result.details.output).toMatch(/^x{51200}\n\n\[showing last 50\.0KB of line 1/);
			await fs.rm(result.details.fullOutputPath!);
		});

	if (backend !== "justbash")
		it("shows the end of an over-long line followed by a blank line", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const result = await run(
				layer,
				`awk 'BEGIN { print "first line"; s = sprintf("%219000s", ""); gsub(/ /, "y", s); printf "%sEND\\n\\n", s }'`,
			);
			expect(result.details.truncated).toBe(true);
			expect(result.details.output).toMatch(/^y+END\n\n\[showing last 50\.0KB of line 2 /);
			await fs.rm(result.details.fullOutputPath!);
		});

	if (backend !== "justbash") {
		it("says it cut output that decodes larger than it is, without a file it removed", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const before = await fs.readdir("/tmp");
			const result = await run(layer, `awk 'BEGIN { for (i = 0; i < 20000; i++) printf "\\377" }'`);
			expect(result.details.truncated).toBe(true);
			expect(result.details.fullOutputPath).toBeUndefined();
			await expectNothingAdded(before);
		});

		it("numbers the shown lines of output that decodes larger than it is from the sandbox's counts", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const result = await run(layer, `awk 'BEGIN { for (i = 0; i < 2500; i++) printf "\\377\\n" }'`);
			expect(result.details.truncated).toBe(true);
			expect((await fs.stat(result.details.fullOutputPath!)).size).toBe(5000);
			expect(result.details.output.startsWith("\uFFFD\n")).toBe(true);
			expect(
				result.details.output.endsWith(
					`[showing lines 501-2500 of 2500. Full output: ${result.details.fullOutputPath}]`,
				),
			).toBe(true);
			await fs.rm(result.details.fullOutputPath!);
		});

		it("stops the command at the deadline, and leaves no files", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const before = await fs.readdir("/tmp");
			const heartbeat = `${dir.path}/heartbeat`;
			const result = await run(layer, `while :; do echo tick >> ${quote(heartbeat)}; sleep 0.1; done`, 1);
			expect(result.details).toMatchObject({ _tag: "BashTimedOut", timeoutSeconds: 1 });
			expect(result.details.exited).toBeUndefined();
			await new Promise((resolve) => setTimeout(resolve, 300));
			const settled = await fs.readFile(heartbeat, "utf8");
			expect(settled.length).toBeGreaterThan(0);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(await fs.readFile(heartbeat, "utf8")).toBe(settled);
			await expectNothingAdded(before);
		});

		it.skipIf(process.platform === "win32")(
			"reports the shell exit code and run time when background processes keep writing until timeout",
			async () => {
				const { dir, layer } = await mount();
				await using _ = dir;
				const before = await fs.readdir("/tmp");
				const result = await run(
					layer,
					"(while true; do echo tick; sleep 0.02; done) & sleep 0.2; echo boom >&2; exit 3",
					1,
				);
				expect(result.status).toBe("error");
				expect(result.details).toMatchObject({
					_tag: "BashTimedOut",
					timeoutSeconds: 1,
					exited: { exitCode: 3 },
				});
				expect(result.details.exited?.afterMs).toBeGreaterThanOrEqual(100);
				expect(result.details.exited?.afterMs).toBeLessThanOrEqual(1_000);
				const statusPattern =
					/Command timed out after 1 seconds\. The shell exited with code 3 after \d+\.\d seconds, but background processes it started kept writing output until the timeout\.$/;
				expect(result.text).toMatch(statusPattern);
				if (backend !== "hostBuffered") expect(result.text).toContain("boom");
				if (backend === "host" || backend === "hostBuffered") {
					const normalizedText = result.text
						.replace(/after \d+\.\d seconds/, "after <elapsed> seconds")
						.replace(/(?:^|\n)(?:tick\n)+/g, (match) => (match.startsWith("\n") ? "\n<ticks>\n" : "<ticks>\n"));
					const artifact = {
						backend,
						status: result.status,
						_tag: result.details._tag,
						timeoutSeconds: result.details.timeoutSeconds,
						exitedCode: result.details.exited?.exitCode,
						exitedHasTiming:
							typeof result.details.exited?.afterMs === "number" &&
							result.details.exited.afterMs >= 100 &&
							result.details.exited.afterMs <= 1_000,
						text: normalizedText,
					};
					await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
						`./__artifacts__/tools.bash.timeout.exited.${backend}.json`,
					);
				}
				await expectNothingAdded(before);
			},
		);

		it.skipIf(process.platform === "win32")("reports signal-terminated commands as failed", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const result = await run(layer, "kill -9 $$");
			expect(result.status).toBe("error");
			expect(result.details).toMatchObject({ _tag: "BashFailed", exitCode: 137 });
			expect(result.text).toMatch(/Command exited with code 137$/);
		});
	}

	it("counts a final line that ends in NUL the way the sandbox does", async () => {
		const { dir, layer } = await mount();
		await using _ = dir;
		const result = await run(layer, `seq 1 2000; printf '\\000'`);
		expect(result.details.truncated).toBe(true);
		expect(result.spilled?.content).toBe(`${numbered(2000)}\0`);
		if (backend !== "justbash") await fs.rm(result.details.fullOutputPath!);
	});

	if (backend !== "justbash")
		it("leaves no files when the call is cancelled", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const before = await fs.readdir("/tmp");
			await Effect.runPromise(
				Effect.gen(function* () {
					const fiber = yield* Effect.forkChild(call(layer, "echo partial; sleep 5"));
					yield* Effect.sleep("500 millis");
					yield* Fiber.interrupt(fiber);
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await expectNothingAdded(before);
		});

	if (backend === "host") {
		it("keeps output produced before a deadline, and no files", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const before = await fs.readdir("/tmp");
			const result = await run(layer, "echo partial-line; sleep 5", 2);
			expect(result.status).toBe("error");
			expect(result.details).toMatchObject({ _tag: "BashTimedOut", truncated: false });
			expect(result.details.output).toContain("partial-line");
			expect(result.text).toBe("partial-line\n\nCommand timed out after 2 seconds");
			await expectNothingAdded(before);
		});

		it("kills a child that outlives its parent at the deadline", async () => {
			const { dir, layer } = await mount();
			await using _ = dir;
			const result = await run(layer, `sh -c 'trap "" TERM; exec sleep 30' & echo "child $!"`, 1);
			const pid = Number(/child (\d+)/.exec(result.details.output)?.[1]);
			expect(pid).toBeGreaterThan(0);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(() => process.kill(pid, 0)).toThrow();
		});
	}
});

// A host without bash: the tools the wrapper needs, and nothing else.
const withoutBash = async (dir: string) => {
	const bin = `${dir}/bin`;
	await fs.mkdir(bin);
	for (const tool of ["awk", "cat", "mkdir", "ps", "rm", "tail", "tee", "wc"]) {
		const found = (process.env.PATH ?? "")
			.split(":")
			.map((path) => `${path}/${tool}`)
			.find((path) => existsSync(path));
		if (found === undefined) throw new Error(`${tool} not on PATH`);
		await fs.symlink(found, `${bin}/${tool}`);
	}
	return HostExe.layer({ shell: "/bin/sh", env: { PATH: bin } });
};

describe.each([
	["streams", (shell: Layer.Layer<Shell, never, ChildProcessSpawner.ChildProcessSpawner>) => shell],
	[
		"buffers",
		(shell: Layer.Layer<Shell, never, ChildProcessSpawner.ChildProcessSpawner>) =>
			Layer.effect(
				Shell,
				Effect.map(Shell, (inner) => Shell.of({ exec: inner.exec, execArgv: inner.execArgv })),
			).pipe(Layer.provide(shell)),
	],
] as const)("bash tool on a host without bash (%s)", (_mode, backend) => {
	it("runs the command under sh, and says so when it fails", async () => {
		await using dir = await tmpdir();
		const layer = host(dir.path, backend(await withoutBash(dir.path)));
		const ok = await run(layer, "echo ok");
		expect(ok).toMatchObject({ status: "completed", text: "ok\n" });
		const failed = await run(layer, "echo no; exit 3");
		expect(failed.details).toMatchObject({ _tag: "BashFailed", exitCode: 3, shell: "sh" });
		expect(failed.text).toBe("no\n\nCommand exited with code 3 (ran under sh: bash is not on PATH in this sandbox)");
	});
});

describe.each([
	["host", HostExe.layer()],
	["hostBuffered", buffered],
] as const)("bash unsaved output file fallbacks (%s)", (_name, shell) => {
	const withBlockedSpill = async () => {
		const dir = await tmpdir();
		const blocker = `${dir.path}/not-a-dir`;
		await fs.writeFile(blocker, "keep");
		const identity = { ...SandboxIO.host(dir.path), spillPath: blocker };
		const layer = SandboxIO.mount(identity).pipe(
			Layer.provide(Layer.provideMerge(Layer.merge(Local.layer, shell), EnvNodeJSDefault.layer())),
		);
		return { dir, blocker, layer };
	};

	it("keeps small output clean and leaves the existing path untouched when the spill dir cannot be created", async () => {
		const { dir, blocker, layer } = await withBlockedSpill();
		await using _ = dir;
		const result = await run(layer, "echo ok");
		expect(result.status).toBe("completed");
		expect(result.details).toMatchObject({ output: "ok\n", truncated: false, exitCode: 0 });
		expect(result.details.fullOutputPath).toBeUndefined();
		expect(result.details.fullOutputError).toBeUndefined();
		expect(await fs.readFile(blocker, "utf8")).toBe("keep");
	});

	it("keeps the truncated tail and explains why the full output could not be saved", async () => {
		const { dir, blocker, layer } = await withBlockedSpill();
		await using _ = dir;
		const result = await run(layer, "seq 1 2500");
		expect(result.status).toBe("completed");
		expect(result.details.truncated).toBe(true);
		expect(result.details.fullOutputPath).toBeUndefined();
		expect(result.details.fullOutputError).toContain("cannot create");
		expect(result.details.output).toContain(
			"2500\n\n[showing lines 501-2500 of 2500. Could not save the full output:",
		);
		expect(await fs.readFile(blocker, "utf8")).toBe("keep");
	});
});

describe("ToolShell over the host sandbox shell", () => {
	it("force-kills a command that ignores SIGTERM at its deadline", async () => {
		await using dir = await tmpdir();
		const started = Date.now();
		const error = await Effect.runPromise(
			Effect.gen(function* () {
				const shell = yield* ToolShell;
				return yield* shell.exec("trap '' TERM; sleep 5", { timeout: "100 millis" });
			}).pipe(Effect.provide(fromSandboxShell.pipe(Layer.provide(backends.host(dir.path)))), Effect.flip),
		);
		expect(error._tag).toBe("ToolShellTimeout");
		expect(Date.now() - started).toBeLessThan(2_500);
	});

	it.skipIf(process.platform === "win32")(
		"reports shell exit code and run time on ToolShellTimeout when background jobs keep pipes open",
		async () => {
			await using dir = await tmpdir();
			const error = await Effect.runPromise(
				Effect.gen(function* () {
					const shell = yield* ToolShell;
					return yield* shell.exec(
						"(trap '' TERM; while true; do echo tick; sleep 0.02; done) & sleep 0.2; exit 3",
						{ timeout: "1 second" },
					);
				}).pipe(Effect.provide(fromSandboxShell.pipe(Layer.provide(backends.host(dir.path)))), Effect.flip),
			);
			expect(error._tag).toBe("ToolShellTimeout");
			if (error._tag === "ToolShellTimeout") {
				expect(error.exited?.exitCode).toBe(3);
				expect(error.exited?.afterMs).toBeGreaterThanOrEqual(100);
				expect(error.exited?.afterMs).toBeLessThanOrEqual(1_000);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"reports signal-terminated host commands with 128 + signal instead of failing",
		async () => {
			await using dir = await tmpdir();
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const shell = yield* Shell;
					return yield* shell.execArgv([process.execPath, "-e", 'process.kill(process.pid, "SIGKILL")']);
				}).pipe(Effect.provide(backends.host(dir.path))),
			);
			expect(result.exitCode).toBe(137);
		},
	);
});

describe("tool output accumulator", () => {
	const accumulate = (text: string, options: { maxLines: number; maxBytes: number }) => {
		const acc = new Accumulator(options);
		// Single-byte chunks split every multibyte UTF-8 code point.
		for (const byte of Buffer.from(text)) acc.append(Buffer.from([byte]));
		acc.finish();
		return acc.snapshot();
	};

	it("keeps UTF-8 intact at the exact byte limit without truncating", () => {
		const text = "🙂é\n";
		const snapshot = accumulate(text, { maxLines: 1, maxBytes: Buffer.byteLength(text) });
		expect(snapshot.content).toBe(text);
		expect(snapshot.truncation.truncated).toBe(false);
	});

	it("retains the ordered tail", () => {
		const snapshot = accumulate("first\nsecond\n第三\n🙂last\n", { maxLines: 2, maxBytes: 100 });
		expect(snapshot.content).toBe("第三\n🙂last");
		expect(snapshot.truncation).toMatchObject({ truncated: true, truncatedBy: "lines", totalLines: 4 });
	});

	it("bounds an oversized unterminated Unicode line without replacement characters", () => {
		const text = "🙂".repeat(100);
		const snapshot = accumulate(text, { maxLines: 2, maxBytes: 17 });
		expect(snapshot.content).toBe("🙂".repeat(4));
		expect(Buffer.byteLength(snapshot.content)).toBeLessThanOrEqual(17);
		expect(snapshot.truncation).toMatchObject({ truncated: true, truncatedBy: "bytes", lastLinePartial: true });
	});

	it.each([
		[60_000, "\n"],
		[219_000, "\n"],
		[219_000, "\r\n"],
	])("keeps the tail of an over-long line followed by a blank line (%i bytes, %j)", (length, eol) => {
		const acc = new Accumulator();
		const data = Buffer.from(`first line${eol}${"y".repeat(length)}END${eol}${eol}`, "utf-8");
		for (let i = 0; i < data.length; i += 8192) acc.append(data.subarray(i, i + 8192));
		acc.finish();
		const snapshot = acc.snapshot();
		expect(snapshot.truncation.lastLinePartial).toBe(true);
		expect(snapshot.content).toMatch(/^y+END\r?\n/);
		expect(snapshot.truncation.totalLines - snapshot.truncation.outputLines + 1).toBe(2);
	});

	it("returns empty text from Output.window when a buffered header has no trailing newline", () => {
		const parsed = Output.window("codework-output 0 0 0 bash 1 0");
		expect(parsed).toEqual({
			bytes: 0,
			newlines: 0,
			kept: false,
			shell: "bash",
			writeFailed: false,
			text: "",
			textBytes: 0,
		});
	});
});
