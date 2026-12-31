/* @effect-diagnostics nodeBuiltinImport:off -- tests create throwaway repos and folders on disk. */
import * as SandboxDriver from "@codeworksh/plugin/sandbox/driver";
import { SandboxFileSystem } from "@codeworksh/plugin/sandbox/filesystem";
import { SandboxIO } from "@codeworksh/plugin/sandbox/io";
import { ShellError } from "@codeworksh/plugin/sandbox/shell";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Schema } from "effect";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as Files from "../src/daemon/files.ts";
import * as DaemonHost from "../src/daemon/host.ts";
import { Harness, Sandbox, Session } from "../src/effect.ts";

const callFiles = <T>(
	spaceId: string,
	method: "list" | "read" | "stat" | "find",
	input: Record<string, unknown> = {},
) =>
	Effect.flatMap(DaemonHost.Service, (host) =>
		host.call({ plugin: "files", spaceId, method, input }).pipe(
			Effect.map((data) => ({ ok: true as const, data: data as T })),
			Effect.catchTag("DaemonCallError", (error) =>
				Effect.succeed({
					ok: false as const,
					reason: error.reason,
					...(error.code === undefined ? {} : { code: error.code }),
				}),
			),
		),
	);

const git = (cwd: string, args: ReadonlyArray<string>) =>
	execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();

describe("files daemon & DaemonHost hardening E2E", () => {
	it("fixes non-git directory find, trailing slashes, deep gitignore, transient getHome, dead-transport detach, and stopSpace/idle races", async () => {
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cw-files-harden-")));
		const home = path.join(root, "home");

		// 1. Real git repo with trailing-slash & nested ignored directory cases
		const repo = path.join(root, "repo");
		await fs.mkdir(path.join(repo, "sub"), { recursive: true });
		await fs.mkdir(path.join(repo, "ignored-dir", "deep"), { recursive: true });
		git(repo, ["init", "-b", "main"]);
		git(repo, ["config", "user.name", "Test"]);
		git(repo, ["config", "user.email", "test@example.com"]);
		await fs.writeFile(path.join(repo, ".gitignore"), "sub/.secret\nignored-dir/\n");
		await fs.writeFile(path.join(repo, "sub", "nested.ts"), "export const ok = 1;\n");
		await fs.writeFile(path.join(repo, "sub", ".secret"), "TOP_SECRET\n");
		await fs.writeFile(path.join(repo, "ignored-dir", "deep", "junk.txt"), "ignored\n");
		git(repo, ["add", ".gitignore", "sub/nested.ts"]);
		git(repo, ["commit", "-m", "initial"]);

		// 2. Real non-git folder with empty and non-empty directories
		const plain = path.join(root, "plain");
		await fs.mkdir(path.join(plain, "app"), { recursive: true });
		await fs.mkdir(path.join(plain, "empty-dir"), { recursive: true });
		await fs.mkdir(path.join(plain, "node_modules", "pkg"), { recursive: true });
		await fs.writeFile(path.join(plain, "app", "index.ts"), "export {};\n");
		await fs.writeFile(path.join(plain, "node_modules", "pkg", "skip.js"), "skip\n");

		// 3. Deterministic remote mock sandbox for transient getHome, concurrent browseHold renewal,
		//    dead-transport ShellError detach, and stopSpace-during-wake/find non-hang.
		const EmptyConfig = Schema.Struct({});
		const RuntimeCfg = SandboxDriver.RuntimeConfigBase;
		let homeCalls = 0;
		let failDeadTransport = false;
		let findGate: { started: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;

		const mockDriver = SandboxDriver.driver({
			name: SandboxDriver.Name.make("mock-files"),
			kind: "remote",
			capabilities: {
				inspect: true,
				reattach: false,
				wake: true,
				stop: true,
				destroy: true,
				cancels: false,
				pty: false,
			},
			createConfigCodec: EmptyConfig,
			runtimeConfigCodec: RuntimeCfg,
			create: () =>
				Effect.succeed({
					providerResourceId: "mock-files-1",
					runtimeConfig: { defaultCwd: SandboxDriver.AbsolutePath.make("/work") },
				}),
			inspect: () => Effect.succeed({ status: "online" as const }),
			wake: () => Effect.succeed({ status: "online" as const }),
			stop: () => Effect.succeed({ status: "offline" as const }),
			destroy: () => Effect.void,
			attach: () =>
				Layer.mergeAll(
					Layer.succeed(SandboxIO.FileSystem, {
						exists: (p: string) => Effect.succeed(p === "/work" || p === "/home/mock" || p === "/"),
						stat: () =>
							Effect.succeed({
								type: "Directory",
								isFile: false,
								isDirectory: true,
								isSymbolicLink: false,
								size: 0,
							}),
						readdir: () => Effect.succeed([]),
						readdirWithFileTypes: (p: string) =>
							Effect.succeed(
								p === "/home/mock"
									? [{ name: "from-mock-home.txt", kind: "file" as const }]
									: [{ name: "app.ts", kind: "file" as const }],
							),
						readFile: () => Effect.fail(new Error("ENOENT")),
						readFileBuffer: () => Effect.fail(new Error("ENOENT")),
						realpath: (p: string) => Effect.succeed(p),
					} as unknown as (typeof SandboxIO.FileSystem)["Service"]),
					Layer.succeed(SandboxIO.Shell, {
						exec: (cmd: string) =>
							Effect.gen(function* () {
								if (failDeadTransport) {
									return yield* new ShellError({
										command: cmd,
										cause: new Error("502 Bad Gateway: sandbox stopped"),
									});
								}
								if (cmd.includes("$HOME")) {
									homeCalls += 1;
									if (homeCalls === 1) {
										return yield* new ShellError({
											command: cmd,
											cause: new Error("temporary shell glitch"),
										});
									}
									return { stdout: "/home/mock", stderr: "", exitCode: 0 };
								}
								if (cmd.includes("ls-files") && cmd.includes("--cached")) {
									if (findGate !== undefined) {
										const g = findGate;
										findGate = undefined;
										Deferred.doneUnsafe(g.started, Effect.void);
										yield* Deferred.await(g.release);
									}
									return { stdout: "app.ts\0\0\u0001\0", stderr: "", exitCode: 0 };
								}
								if (cmd.includes("ls-files") && cmd.includes("--ignored")) {
									return { stdout: "", stderr: "", exitCode: 0 };
								}
								return { stdout: "", stderr: "", exitCode: 0 };
							}),
						execArgv: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
						stream: () => Effect.die("unused"),
					} as unknown as (typeof SandboxIO.Shell)["Service"]),
				),
		});

		const runtime = ManagedRuntime.make(
			Harness.layer({
				database: ":memory:",
				home,
				hostCwd: repo,
				plugins: [],
				sandboxes: [mockDriver],
			}),
		);

		try {
			const artifact = await runtime.runPromise(
				Effect.gen(function* () {
					const host = yield* DaemonHost.Service;

					// A. Git repo: trailing-slash list & find + nested ignored dir lookup
					const repoSession = yield* Session.create({ directory: repo, hostDir: repo });
					const repoSpaceId = (yield* repoSession.info).spaceId;
					yield* host.wake(repoSpaceId);

					const subTrailingList = yield* callFiles<Files.ListOutput>(repoSpaceId, "list", {
						path: `${repo}/sub/`,
					});
					const deepIgnoredList = yield* callFiles<Files.ListOutput>(repoSpaceId, "list", {
						path: `${repo}/ignored-dir/deep/`,
					});
					const findUnderTrailing = yield* callFiles<Files.FindOutput>(repoSpaceId, "find", {
						query: "nested",
						under: `${repo}/sub/`,
						kind: "file",
					});

					// B. Non-git folder: directories are indexed with kind: "directory" (never "file")
					const plainSession = yield* Session.create({ directory: plain, hostDir: plain });
					const plainSpaceId = (yield* plainSession.info).spaceId;
					yield* host.wake(plainSpaceId);

					const nonGitDirs = yield* callFiles<Files.FindOutput>(plainSpaceId, "find", {
						query: "",
						kind: "directory",
					});
					const nonGitFiles = yield* callFiles<Files.FindOutput>(plainSpaceId, "find", {
						query: "",
						kind: "file",
					});

					// C. Concurrent wake + stopSpace + recreate never hangs or evicts the live replacement
					yield* Effect.all([host.wake(plainSpaceId), host.stopSpace(plainSpaceId), host.wake(plainSpaceId)], {
						concurrency: "unbounded",
					});
					yield* host.wake(plainSpaceId);
					const plainAfterChurn = yield* callFiles<Files.ListOutput>(plainSpaceId, "list");

					// D. Remote mock sandbox: transient getHome doesn't poison cachedHome,
					//    concurrent calls renew browseHold safely, stopSpace during in-flight find settles cleanly,
					//    and dead-transport ShellError detaches browseHold.
					const sb = yield* Sandbox.create({ driver: "mock-files", config: {} });
					const remoteSession = yield* Session.create({
						sandbox: sb,
						directory: "/work",
						hostDir: repo,
					});
					const remoteSpaceId = (yield* remoteSession.info).spaceId;
					yield* host.wake(remoteSpaceId);

					// 1st `~` hits transient non-dead ShellError (returns "/"), 2nd recovers real "/home/mock"
					const homeFirst = yield* callFiles<Files.ListOutput>(remoteSpaceId, "list", { path: "~" });
					const homeSecond = yield* callFiles<Files.ListOutput>(remoteSpaceId, "list", { path: "~" });

					// Concurrent calls exercise concurrent `renewBrowseHold`
					const concurrentLists = yield* Effect.all(
						[
							callFiles<Files.ListOutput>(remoteSpaceId, "list"),
							callFiles<Files.ListOutput>(remoteSpaceId, "list"),
							callFiles<Files.ListOutput>(remoteSpaceId, "list"),
						],
						{ concurrency: "unbounded" },
					);

					// `stopSpace` during an in-flight `files.find` must settle cleanly (no hung Deferred)
					findGate = {
						started: Deferred.makeUnsafe<void>(),
						release: Deferred.makeUnsafe<void>(),
					};
					const gate = findGate;
					const findFiber = yield* Effect.forkChild(
						callFiles<Files.FindOutput>(remoteSpaceId, "find", { query: "app" }),
					);
					yield* Deferred.await(gate.started);
					yield* host.stopSpace(remoteSpaceId);
					Deferred.doneUnsafe(gate.release, Effect.void);
					const findDuringStop = yield* Effect.timeoutOption(Fiber.await(findFiber), "3 seconds");

					// Re-wake, then simulate dead remote transport -> ShellError detaches browseHold
					yield* host.wake(remoteSpaceId);
					failDeadTransport = true;
					const deadFind = yield* callFiles<Files.FindOutput>(remoteSpaceId, "find", { query: "app" });

					// E. `readBytesViaShell` maps exit 21 -> EISDIR and exit 3 -> EACCES
					const readBytesEisdir = SandboxFileSystem.readBytesViaShell(async () => ({
						exitCode: 21,
						stdout: "",
						stderr: "",
					}));
					const readBytesEacces = SandboxFileSystem.readBytesViaShell(async () => ({
						exitCode: 3,
						stdout: "",
						stderr: "",
					}));
					const eisdirCode = yield* Effect.tryPromise(() => readBytesEisdir("/dir", 0, 8)).pipe(
						Effect.flip,
						Effect.map((e) => (e.cause as { code?: string } | undefined)?.code),
					);
					const eaccesCode = yield* Effect.tryPromise(() => readBytesEacces("/secret", 0, 8)).pipe(
						Effect.flip,
						Effect.map((e) => (e.cause as { code?: string } | undefined)?.code),
					);

					return {
						trailingSecretIgnored:
							subTrailingList.ok &&
							subTrailingList.data.entries.find((e) => e.name === ".secret")?.ignored === true,
						deepDirIgnored:
							deepIgnoredList.ok &&
							deepIgnoredList.data.entries.find((e) => e.name === "junk.txt")?.ignored === true,
						findUnderTrailingMatches: findUnderTrailing.ok ? findUnderTrailing.data.matches : [],
						nonGitDirMatches: nonGitDirs.ok ? nonGitDirs.data.matches : [],
						nonGitFileMatches: nonGitFiles.ok ? nonGitFiles.data.matches : [],
						plainAliveAfterChurn: plainAfterChurn.ok && plainAfterChurn.data.entries.length > 0,
						homeFirstFallback: homeFirst.ok ? homeFirst.data.path : null,
						homeSecondRecovered: homeSecond.ok ? homeSecond.data.path : null,
						concurrentRenewOk: concurrentLists.every((r) => r.ok),
						findDuringStopSettled: findDuringStop._tag === "Some",
						deadTransportDetached: !deadFind.ok && deadFind.reason === "detached",
						eisdirCode,
						eaccesCode,
					};
				}),
			);

			expect(artifact).toEqual({
				trailingSecretIgnored: true,
				deepDirIgnored: true,
				findUnderTrailingMatches: [{ path: "nested.ts", kind: "file" }],
				nonGitDirMatches: [
					{ path: "app", kind: "directory" },
					{ path: "empty-dir", kind: "directory" },
				],
				nonGitFileMatches: [{ path: "app/index.ts", kind: "file" }],
				plainAliveAfterChurn: true,
				homeFirstFallback: "/",
				homeSecondRecovered: "/home/mock",
				concurrentRenewOk: true,
				findDuringStopSettled: true,
				deadTransportDetached: true,
				eisdirCode: "EISDIR",
				eaccesCode: "EACCES",
			});
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/files.hardening.json",
			);
		} finally {
			await runtime.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
