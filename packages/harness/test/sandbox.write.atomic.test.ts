/* oxlint-disable effecttsgo/async-function -- mock SDK boundaries and node:fs checks are Promise-based. */
import { FileNotFoundError } from "@daytona/sdk/v2";
import { create, MemoryProvider, RealFSProvider, SqliteProvider, type VirtualProvider } from "@platformatic/vfs";
import { Effect, Layer } from "effect";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { SandboxFileSystem } from "../src/sandbox/fs/filesystem.ts";
import * as Local from "../src/sandbox/fs/vfs.ts";
import * as EnvDaytona from "../src/sandboxes/daytona/provider.ts";
import * as EnvVercel from "../src/sandboxes/vercel/provider.ts";
import { tmpdir } from "./fixtures/tempdir.ts";

const execFileAsync = promisify(execFile);

const runLocalShell = async (
	cmd: string,
	args: ReadonlyArray<string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
	try {
		const { stdout, stderr } = await execFileAsync(cmd, [...args], { encoding: "utf8" });
		return { exitCode: 0, stdout, stderr };
	} catch (error) {
		const failed = error as { code?: number | string; stdout?: string; stderr?: string };
		return {
			exitCode: typeof failed.code === "number" ? failed.code : 1,
			stdout: failed.stdout ?? "",
			stderr: failed.stderr ?? "",
		};
	}
};

const runVfs = <A, E>(provider: VirtualProvider, program: Effect.Effect<A, E, SandboxFileSystem.Service>) => {
	const vfs = create(provider, { moduleHooks: false, virtualCwd: true });
	const layer = Local.layer.pipe(Layer.provide(Layer.succeed(Local.Vfs, vfs)));
	return Effect.runPromise(program.pipe(Effect.provide(layer)));
};

describe("atomic staged writeFile", () => {
	describe("local VFS providers (host, memory, sqldb)", () => {
		const backends: ReadonlyArray<{
			readonly name: string;
			readonly setup: () => Promise<{
				readonly provider: VirtualProvider;
				readonly dir: string;
				readonly cleanup: () => Promise<void>;
			}>;
		}> = [
			{
				name: "host",
				setup: async () => {
					const tmp = await tmpdir();
					const dir = await fs.realpath(tmp.path);
					return {
						provider: new RealFSProvider("/"),
						dir,
						cleanup: () => tmp[Symbol.asyncDispose](),
					};
				},
			},
			{
				name: "memory",
				setup: async () => {
					const provider = new MemoryProvider();
					await provider.mkdir("/work", { recursive: true });
					return { provider, dir: "/work", cleanup: async () => {} };
				},
			},
			{
				name: "sqldb",
				setup: async () => {
					const provider = new SqliteProvider();
					await provider.mkdir("/work", { recursive: true });
					return {
						provider,
						dir: "/work",
						cleanup: async () => provider.close(),
					};
				},
			},
		];

		for (const backend of backends) {
			it(`preserves original content and cleans up temp file when write fails mid-flight (${backend.name})`, async () => {
				const { provider, dir, cleanup } = await backend.setup();
				try {
					const target = path.posix.join(dir, "existing.txt");
					await provider.writeFile(target, "original-bytes");

					const originalWrite = provider.writeFile.bind(provider);
					let stagedPath: string | undefined;
					provider.writeFile = async (filePath, data, options) => {
						stagedPath = filePath;
						// Simulate a partial write followed by an abort / I/O error.
						await originalWrite(filePath, "partial", options);
						throw new Error("simulated mid-flight write failure");
					};

					const error = await runVfs(
						provider,
						Effect.gen(function* () {
							const filesystem = yield* SandboxFileSystem.Service;
							return yield* Effect.flip(filesystem.writeFile(target, "replacement-bytes"));
						}),
					);

					expect(error._tag).toBe("SandboxFileSystemError");
					expect(stagedPath).toBeDefined();
					expect(stagedPath).not.toBe(target);
					expect(path.posix.dirname(stagedPath!)).toBe(dir);
					expect(await provider.readFile(target, "utf8")).toBe("original-bytes");
					expect(await provider.readdir(dir)).toEqual(["existing.txt"]);
				} finally {
					await cleanup();
				}
			});

			it(`preserves original content and cleans up temp file when rename fails (${backend.name})`, async () => {
				const { provider, dir, cleanup } = await backend.setup();
				try {
					const target = path.posix.join(dir, "existing.txt");
					await provider.writeFile(target, "original-bytes");

					provider.rename = async () => {
						throw new Error("simulated rename failure");
					};

					const error = await runVfs(
						provider,
						Effect.gen(function* () {
							const filesystem = yield* SandboxFileSystem.Service;
							return yield* Effect.flip(filesystem.writeFile(target, "replacement-bytes"));
						}),
					);

					expect(error._tag).toBe("SandboxFileSystemError");
					expect(await provider.readFile(target, "utf8")).toBe("original-bytes");
					expect(await provider.readdir(dir)).toEqual(["existing.txt"]);
				} finally {
					await cleanup();
				}
			});

			it(`writes through a symlink without replacing the symlink (${backend.name})`, async () => {
				const { provider, dir, cleanup } = await backend.setup();
				try {
					const real = path.posix.join(dir, "real.txt");
					const link = path.posix.join(dir, "link.txt");
					await provider.writeFile(real, "before");
					await provider.symlink("real.txt", link);

					await runVfs(
						provider,
						Effect.gen(function* () {
							const filesystem = yield* SandboxFileSystem.Service;
							yield* filesystem.writeFile(link, "after");
						}),
					);

					expect(await provider.readFile(real, "utf8")).toBe("after");
					expect((await provider.lstat(link)).isSymbolicLink()).toBe(true);
					const entries = (await provider.readdir(dir)) as string[];
					expect([...entries].sort((a, b) => a.localeCompare(b))).toEqual(["link.txt", "real.txt"]);
				} finally {
					await cleanup();
				}
			});
		}

		it("preserves existing file permissions on host overwrite and refuses read-only files", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const executable = path.join(dir, "script.sh");
			const secret = path.join(dir, "secret.env");
			const readonly = path.join(dir, "readonly.txt");

			await fs.writeFile(executable, "#!/bin/sh\necho old\n");
			await fs.chmod(executable, 0o755);
			await fs.writeFile(secret, "OLD=1\n");
			await fs.chmod(secret, 0o600);
			await fs.writeFile(readonly, "immutable");
			await fs.chmod(readonly, 0o444);

			const provider = new RealFSProvider("/");
			const readonlyError = await runVfs(
				provider,
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					yield* filesystem.writeFile(executable, "#!/bin/sh\necho new\n");
					yield* filesystem.writeFile(secret, "NEW=2\n");
					return yield* Effect.flip(filesystem.writeFile(readonly, "mutated"));
				}),
			);

			expect((await fs.stat(executable)).mode & 0o777).toBe(0o755);
			expect(await fs.readFile(executable, "utf8")).toBe("#!/bin/sh\necho new\n");
			expect((await fs.stat(secret)).mode & 0o777).toBe(0o600);
			expect(await fs.readFile(secret, "utf8")).toBe("NEW=2\n");

			expect((readonlyError.cause as NodeJS.ErrnoException | undefined)?.code).toBe("EACCES");
			expect(await fs.readFile(readonly, "utf8")).toBe("immutable");
			expect((await fs.readdir(dir)).sort()).toEqual(["readonly.txt", "script.sh", "secret.env"]);

			await fs.chmod(readonly, 0o644);
		});
	});

	describe("Daytona provider staged writeFile", () => {
		const makeMockDaytona = (
			hooks: {
				readonly onWriteBytes?: (dest: string, data: Uint8Array) => Promise<void>;
				readonly onRun?: (command: { readonly argv: ReadonlyArray<string> }) => Promise<{
					exitCode: number;
					stdout: string;
					stderr: string;
				}>;
			} = {},
		) => {
			const uploaded: Array<string> = [];
			const deleted: Array<string> = [];
			const sandbox = {
				fs: {
					writeBytes: async (dest: string, data: Uint8Array) => {
						uploaded.push(dest);
						if (hooks.onWriteBytes) {
							await hooks.onWriteBytes(dest, data);
							return;
						}
						await fs.writeFile(dest, data);
					},
					remove: async (target: string) => {
						deleted.push(target);
						await fs.rm(target, { force: true });
					},
				},
				process: {
					run: async (command: { readonly argv: ReadonlyArray<string> }) => {
						if (hooks.onRun) return hooks.onRun(command);
						const [cmd, ...args] = command.argv;
						const res = await runLocalShell(cmd!, args);
						return { reason: "exited" as const, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
					},
				},
			} as unknown as import("@daytona/sdk/v2").Sandbox;
			return { sandbox, uploaded, deleted };
		};

		it("stages to a sibling temp file, preserves mode and symlinks, and leaves no temp files", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "app.sh");
			const link = path.join(dir, "link.sh");
			await fs.writeFile(target, "#!/bin/sh\necho v1\n");
			await fs.chmod(target, 0o755);
			await fs.symlink("app.sh", link);

			const { sandbox, uploaded } = makeMockDaytona();
			await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					yield* filesystem.writeFile(link, "#!/bin/sh\necho v2\n");
				}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
			);

			expect(uploaded.length).toBe(1);
			expect(uploaded[0]).not.toBe(link);
			expect(path.dirname(uploaded[0]!)).toBe(dir);
			expect(await fs.readFile(target, "utf8")).toBe("#!/bin/sh\necho v2\n");
			expect((await fs.stat(target)).mode & 0o777).toBe(0o755);
			expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
			expect((await fs.readdir(dir)).sort()).toEqual(["app.sh", "link.sh"]);
		});

		it("preserves original file and cleans up staged file when writeBytes fails mid-flight", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "data.txt");
			await fs.writeFile(target, "original-daytona");

			const { sandbox, uploaded, deleted } = makeMockDaytona({
				onWriteBytes: async (dest) => {
					await fs.writeFile(dest, "partial-upload");
					throw new Error("ECONNRESET: connection dropped mid-upload");
				},
			});

			const error = await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					return yield* Effect.flip(filesystem.writeFile(target, "new-daytona"));
				}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
			);

			expect(error._tag).toBe("SandboxFileSystemError");
			expect(uploaded.every((p) => p !== target)).toBe(true);
			expect(deleted.length).toBeGreaterThan(0);
			expect(await fs.readFile(target, "utf8")).toBe("original-daytona");
			expect(await fs.readdir(dir)).toEqual(["data.txt"]);
		});

		it("preserves original file and cleans up staged file when commit shell fails", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "data.txt");
			await fs.writeFile(target, "original-daytona");

			const { sandbox, deleted } = makeMockDaytona({
				onRun: async () => {
					throw new Error("remote transport disconnected");
				},
			});

			const error = await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					return yield* Effect.flip(filesystem.writeFile(target, "new-daytona"));
				}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
			);

			expect(error._tag).toBe("SandboxFileSystemError");
			expect(deleted.length).toBeGreaterThan(0);
			expect(await fs.readFile(target, "utf8")).toBe("original-daytona");
			expect(await fs.readdir(dir)).toEqual(["data.txt"]);
		});

		it("surfaces stdout error detail when stderr is empty string on writeFile commit and readBytes", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "data.txt");

			const { sandbox } = makeMockDaytona({
				onRun: async (command) => {
					const script = command.argv[2] ?? "";
					const isReadBytes = script.includes("base64");
					return {
						exitCode: 1,
						stdout: isReadBytes ? "readBytes stdout detail\n" : "commit stdout detail\n",
						stderr: "",
					};
				},
			});

			const { writeErr, readErr } = await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					const writeErr = yield* Effect.flip(filesystem.writeFile(target, "hello"));
					const readErr = yield* Effect.flip(filesystem.readBytes(target, 0, 10));
					return { writeErr, readErr };
				}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
			);

			expect(String(writeErr.cause)).toContain("commit stdout detail");
			expect(String(readErr.cause)).toContain("readBytes stdout detail");
		});

		it("does not run mkdir or re-upload on EACCES/EISDIR, but creates missing parents on FileNotFoundError", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const readonlyTarget = path.join(dir, "readonly.txt");
			const dirTarget = path.join(dir, "subdir");
			const nestedTarget = path.join(dir, "missing-parent", "nested", "file.txt");

			await fs.writeFile(readonlyTarget, "locked");
			await fs.chmod(readonlyTarget, 0o444);
			await fs.mkdir(dirTarget);

			const mkdirCalls: Array<ReadonlyArray<string>> = [];
			const { sandbox, uploaded } = makeMockDaytona({
				onWriteBytes: async (dest, data) => {
					try {
						await fs.writeFile(dest, data);
					} catch (cause) {
						if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
							throw new FileNotFoundError(`parent missing: ${dest}`, {
								statusCode: 404,
								code: "FILE_NOT_FOUND",
							});
						}
						throw cause;
					}
				},
				onRun: async (command) => {
					if (command.argv[0] === "mkdir") mkdirCalls.push(command.argv);
					const [cmd, ...args] = command.argv;
					const res = await runLocalShell(cmd!, args);
					return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
				},
			});

			try {
				const { eaccesErr, eisdirErr } = await Effect.runPromise(
					Effect.gen(function* () {
						const filesystem = yield* SandboxFileSystem.Service;
						const eaccesErr = yield* Effect.flip(filesystem.writeFile(readonlyTarget, "mutated"));
						const eisdirErr = yield* Effect.flip(filesystem.writeFile(dirTarget, "mutated"));
						return { eaccesErr, eisdirErr };
					}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
				);

				expect((eaccesErr.cause as NodeJS.ErrnoException | undefined)?.code).toBe("EACCES");
				expect((eisdirErr.cause as NodeJS.ErrnoException | undefined)?.code).toBe("EISDIR");
				// Exactly 1 upload per deterministic failure, and ZERO mkdir retries.
				expect(uploaded).toHaveLength(2);
				expect(mkdirCalls).toHaveLength(0);

				// Missing parent triggers FileNotFoundError -> ENOENT -> mkdir -p -> retry succeeds.
				await Effect.runPromise(
					Effect.gen(function* () {
						const filesystem = yield* SandboxFileSystem.Service;
						yield* filesystem.writeFile(nestedTarget, "created-with-parent");
					}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
				);
				expect(mkdirCalls).toHaveLength(1);
				expect(await fs.readFile(nestedTarget, "utf8")).toBe("created-with-parent");
			} finally {
				await fs.chmod(readonlyTarget, 0o644);
			}
		});
	});

	describe("Vercel provider staged writeFile", () => {
		const makeMockVercel = (
			hooks: {
				readonly onWriteFile?: (target: string, data: Buffer) => Promise<void>;
				readonly onRunCommand?: (input: {
					readonly cmd: string;
					readonly args: ReadonlyArray<string>;
				}) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
			} = {},
		) => {
			const staged: Array<string> = [];
			const removed: Array<string> = [];
			const sandbox = {
				fs: {
					writeFile: async (target: string, data: Buffer) => {
						staged.push(target);
						if (hooks.onWriteFile) {
							await hooks.onWriteFile(target, data);
							return;
						}
						await fs.writeFile(target, data);
					},
					rm: async (target: string) => {
						removed.push(target);
						await fs.rm(target, { force: true });
					},
				},
				runCommand: async (input: { cmd: string; args?: ReadonlyArray<string> }) => {
					const result = hooks.onRunCommand
						? await hooks.onRunCommand({ cmd: input.cmd, args: input.args ?? [] })
						: await runLocalShell(input.cmd, input.args ?? []);
					return {
						wait: async () => ({
							exitCode: result.exitCode,
							stdout: async () => result.stdout,
							stderr: async () => result.stderr,
						}),
					};
				},
			} as unknown as import("@vercel/sandbox").Sandbox;
			return { sandbox, staged, removed };
		};

		it("stages to a sibling temp file, preserves mode and symlinks, and leaves no temp files", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "app.sh");
			const link = path.join(dir, "link.sh");
			await fs.writeFile(target, "#!/bin/sh\necho v1\n");
			await fs.chmod(target, 0o755);
			await fs.symlink("app.sh", link);

			const { sandbox, staged } = makeMockVercel();
			await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					yield* filesystem.writeFile(link, "#!/bin/sh\necho v2\n");
				}).pipe(Effect.provide(EnvVercel.transport(sandbox))),
			);

			expect(staged.length).toBe(1);
			expect(staged[0]).not.toBe(link);
			expect(path.dirname(staged[0]!)).toBe(dir);
			expect(await fs.readFile(target, "utf8")).toBe("#!/bin/sh\necho v2\n");
			expect((await fs.stat(target)).mode & 0o777).toBe(0o755);
			expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
			expect((await fs.readdir(dir)).sort()).toEqual(["app.sh", "link.sh"]);
		});

		it("preserves original file and cleans up staged file when writeFile fails mid-flight", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "data.txt");
			await fs.writeFile(target, "original-vercel");

			const { sandbox, staged, removed } = makeMockVercel({
				onWriteFile: async (dest) => {
					await fs.writeFile(dest, "partial-upload");
					throw new Error("socket hang up");
				},
			});

			const error = await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					return yield* Effect.flip(filesystem.writeFile(target, "new-vercel"));
				}).pipe(Effect.provide(EnvVercel.transport(sandbox))),
			);

			expect(error._tag).toBe("SandboxFileSystemError");
			expect(staged.every((p) => p !== target)).toBe(true);
			expect(removed.length).toBeGreaterThan(0);
			expect(await fs.readFile(target, "utf8")).toBe("original-vercel");
			expect(await fs.readdir(dir)).toEqual(["data.txt"]);
		});

		it("preserves original file and cleans up staged file when commit shell fails", async () => {
			await using tmp = await tmpdir();
			const dir = await fs.realpath(tmp.path);
			const target = path.join(dir, "data.txt");
			await fs.writeFile(target, "original-vercel");

			const { sandbox, removed } = makeMockVercel({
				onRunCommand: async () => {
					throw new Error("remote command timed out");
				},
			});

			const error = await Effect.runPromise(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					return yield* Effect.flip(filesystem.writeFile(target, "new-vercel"));
				}).pipe(Effect.provide(EnvVercel.transport(sandbox))),
			);

			expect(error._tag).toBe("SandboxFileSystemError");
			expect(removed.length).toBeGreaterThan(0);
			expect(await fs.readFile(target, "utf8")).toBe("original-vercel");
			expect(await fs.readdir(dir)).toEqual(["data.txt"]);
		});
	});
});
