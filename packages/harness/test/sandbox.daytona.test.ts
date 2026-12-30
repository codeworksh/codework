/* oxlint-disable effecttsgo/async-function -- mock Daytona SDK boundaries and node:fs checks are Promise-based. */
import { Daytona } from "@daytona/sdk";
import { FileNotFoundError, GoneError, NotFoundError, SandboxTerminalStateError } from "@daytona/sdk/v2";
import { Effect, Layer, Option, Scope, Stream } from "effect";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { SandboxDriver, SandboxInstance, SandboxProvider } from "../src/sandbox.ts";
import { SandboxFileSystem } from "../src/sandbox/fs/filesystem.ts";
import { Shell } from "../src/sandbox/shell/shell.ts";
import * as Driver from "../src/sandboxes/daytona/index.ts";
import * as EnvDaytona from "../src/sandboxes/daytona/provider.ts";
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

describe("Daytona provider & driver hardening", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("closes a live PTY scope cleanly without deadlocking when the shell never exits", async () => {
		const events: Array<string> = [];
		let resolveReadable!: () => void;
		const readableClosed = new Promise<void>((resolve) => {
			resolveReadable = resolve;
		});
		let readerStarted!: () => void;
		const readerBlocking = new Promise<void>((resolve) => {
			readerStarted = resolve;
		});

		const connection = {
			readable: {
				async *[Symbol.asyncIterator]() {
					yield new TextEncoder().encode("prompt$ ");
					readerStarted();
					// Blocks until `connection.close()` is called — mirrors @daytona/sdk/v2 terminalConnection.
					await readableClosed;
				},
			},
			write: () => {},
			close: () => {
				events.push("conn.close");
				resolveReadable();
			},
		};

		const handle = {
			kill: async (opts?: { readonly signal?: string }) => {
				events.push(`handle.kill:${opts?.signal ?? ""}`);
			},
			delete: async () => {
				events.push("handle.delete");
			},
			resize: async () => {},
			wait: ({ signal }: { readonly signal?: AbortSignal } = {}) =>
				new Promise<never>((_, reject) => {
					if (signal?.aborted) {
						events.push("wait.aborted");
						reject(new Error("aborted"));
						return;
					}
					signal?.addEventListener("abort", () => {
						events.push("wait.aborted");
						reject(new Error("aborted"));
					});
				}),
		};

		const sandbox = {
			pty: {
				attach: async () => ({ handle, connection }),
			},
		} as unknown as import("@daytona/sdk/v2").Sandbox;

		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const shell = yield* Shell;
				const scope = yield* Scope.make();
				const pty = yield* shell.pty!.open({ cols: 80, rows: 24 }).pipe(Effect.provideService(Scope.Scope, scope));
				// Confirm reader fiber is actively blocked inside `for await (connection.readable)`.
				yield* Effect.promise(() => readerBlocking);
				// Close scope while the interactive shell is still alive (no `exit 0`, no `pty.kill()`).
				yield* Scope.close(scope, undefined as never);
				const exit = yield* pty.exit;
				const output = yield* Stream.runCollect(pty.output);
				return { exit, output };
			}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
		);

		expect(result.exit).toEqual({ exitCode: 137 });
		expect(events).toContain("conn.close");
		expect(events.filter((e) => e === "handle.kill:KILL")).toHaveLength(1);
		expect(events).toContain("handle.delete");
		expect(events.indexOf("conn.close")).toBeLessThan(events.indexOf("handle.delete"));
	});

	it("follows symlinks in exists()/stat() while rm({ force: true }) still deletes dangling symlinks", async () => {
		await using tmp = await tmpdir();
		const dir = await fs.realpath(tmp.path);
		const realFile = path.join(dir, "real.txt");
		const validLink = path.join(dir, "valid.link");
		const danglingLink = path.join(dir, "dangling.link");
		const missingPath = path.join(dir, "missing.txt");

		await fs.writeFile(realFile, "hello");
		await fs.symlink(realFile, validLink);
		await fs.symlink(path.join(dir, "nonexistent.txt"), danglingLink);

		const sandbox = {
			fs: {
				// Faithfully emulate Daytona v2 `fs.stat` (lstat semantics + FileNotFoundError on ENOENT).
				stat: async (target: string) => {
					try {
						const info = await fs.lstat(target);
						return {
							name: path.basename(target),
							isDir: info.isDirectory(),
							size: info.size,
							mode: info.isSymbolicLink() ? "lrwxrwxrwx" : info.isDirectory() ? "drwxr-xr-x" : "-rw-r--r--",
							modifiedAt: info.mtime.toISOString(),
						};
					} catch (cause) {
						if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
							throw new FileNotFoundError(`file not found: ${target}`, {
								statusCode: 404,
								code: "FILE_NOT_FOUND",
							});
						}
						throw cause;
					}
				},
				remove: async (target: string, opts?: { readonly recursive?: boolean }) => {
					await fs.rm(target, { recursive: opts?.recursive === true });
				},
			},
			process: {
				run: async (command: { readonly argv: ReadonlyArray<string> }) => {
					const [cmd, ...args] = command.argv;
					const res = await runLocalShell(cmd!, args);
					return { reason: "exited" as const, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
				},
			},
		} as unknown as import("@daytona/sdk/v2").Sandbox;

		const outcome = await Effect.runPromise(
			Effect.gen(function* () {
				const filesystem = yield* SandboxFileSystem.Service;
				const existsReal = yield* filesystem.exists(realFile);
				const existsValid = yield* filesystem.exists(validLink);
				const existsDangling = yield* filesystem.exists(danglingLink);
				const existsMissing = yield* filesystem.exists(missingPath);
				const statDanglingErr = yield* Effect.flip(filesystem.stat(danglingLink));
				const lstatDangling = yield* filesystem.lstat!(danglingLink);
				yield* filesystem.rm(danglingLink, { force: true });
				yield* filesystem.rm(missingPath, { force: true });
				return { existsReal, existsValid, existsDangling, existsMissing, statDanglingErr, lstatDangling };
			}).pipe(Effect.provide(EnvDaytona.transport(sandbox))),
		);

		expect(outcome.existsReal).toBe(true);
		expect(outcome.existsValid).toBe(true);
		expect(outcome.existsDangling).toBe(false);
		expect(outcome.existsMissing).toBe(false);
		expect(SandboxFileSystem.isNotFoundError(outcome.statDanglingErr.cause)).toBe(true);
		expect(outcome.lstatDangling.isSymbolicLink).toBe(true);
		// Dangling symlink must actually be deleted by rm({ force: true }).
		await expect(fs.lstat(danglingLink)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("maps v2 NotFoundError, GoneError, and destroyed SandboxTerminalStateError to notFound and rejects destroyed attach/wake", async () => {
		const runtimeInput = (resourceId: string) => ({
			id: SandboxInstance.ID.create(),
			providerResourceId: Option.some(resourceId),
			runtimeConfig: {
				defaultCwd: SandboxDriver.AbsolutePath.make("/root"),
				spillPath: SandboxDriver.AbsolutePath.make("/tmp"),
			},
		});

		const runDriver = (mockV2: Record<string, unknown>) => {
			vi.spyOn(Daytona.prototype, "v2", "get").mockReturnValue(
				mockV2 as unknown as import("@daytona/sdk").DaytonaV2Client,
			);
			return Driver.make({ apiKey: "test-key" });
		};

		// 1. NotFoundError -> notFound: true
		const driverNotFound = runDriver({
			get: async () => {
				throw new NotFoundError("sandbox missing", { statusCode: 404, code: "NOT_FOUND" });
			},
		});
		const errNotFound = await Effect.runPromise(Effect.flip(driverNotFound.inspect!(runtimeInput("sbx_404"))));
		expect(SandboxProvider.providerErrorIsNotFound(errNotFound)).toBe(true);

		// 2. GoneError -> notFound: true
		const driverGone = runDriver({
			get: async () => {
				throw new GoneError("sandbox gone", { statusCode: 410, code: "GONE" });
			},
		});
		const errGone = await Effect.runPromise(Effect.flip(driverGone.inspect!(runtimeInput("sbx_410"))));
		expect(SandboxProvider.providerErrorIsNotFound(errGone)).toBe(true);

		// 3. SandboxTerminalStateError("destroyed") during wake -> notFound: true
		const driverDestroyedTerm = runDriver({
			get: async () => ({
				id: "sbx_term_destroyed",
				state: "stopped",
				start: async () => {
					throw new SandboxTerminalStateError("sbx_term_destroyed", "destroyed", { operation: "start" });
				},
			}),
		});
		const errTermDestroyed = await Effect.runPromise(
			Effect.flip(driverDestroyedTerm.wake!(runtimeInput("sbx_term_destroyed"))),
		);
		expect(SandboxProvider.providerErrorIsNotFound(errTermDestroyed)).toBe(true);

		// 4. SandboxTerminalStateError("error") during wake -> notFound: false
		const driverErrorTerm = runDriver({
			get: async () => ({
				id: "sbx_term_error",
				state: "stopped",
				start: async () => {
					throw new SandboxTerminalStateError("sbx_term_error", "error", { operation: "start" });
				},
			}),
		});
		const errTermError = await Effect.runPromise(Effect.flip(driverErrorTerm.wake!(runtimeInput("sbx_term_error"))));
		expect(SandboxProvider.providerErrorIsNotFound(errTermError)).toBe(false);

		// 5. attach() and wake() fail with notFound: true when get() returns state === "destroyed"
		const deleteSpy = vi.fn(async () => {});
		const driverDestroyedState = runDriver({
			get: async () => ({
				id: "sbx_destroyed",
				state: "destroyed",
				delete: deleteSpy,
			}),
		});
		const attachDestroyedErr = await Effect.runPromise(
			Effect.flip(Layer.build(driverDestroyedState.attach(runtimeInput("sbx_destroyed"))).pipe(Effect.scoped)),
		);
		expect(SandboxProvider.providerErrorIsNotFound(attachDestroyedErr)).toBe(true);

		const wakeDestroyedErr = await Effect.runPromise(
			Effect.flip(driverDestroyedState.wake!(runtimeInput("sbx_destroyed"))),
		);
		expect(SandboxProvider.providerErrorIsNotFound(wakeDestroyedErr)).toBe(true);

		// destroy() succeeds idempotently on an already-destroyed sandbox without calling delete().
		await Effect.runPromise(driverDestroyedState.destroy!(runtimeInput("sbx_destroyed")));
		expect(deleteSpy).not.toHaveBeenCalled();

		// 6. attach() fails cleanly (notFound: false) when get() returns state === "error" or "destroying"
		for (const state of ["error", "destroying"] as const) {
			const driverBadState = runDriver({
				get: async () => ({ id: `sbx_${state}`, state }),
			});
			const attachErr = await Effect.runPromise(
				Effect.flip(Layer.build(driverBadState.attach(runtimeInput(`sbx_${state}`))).pipe(Effect.scoped)),
			);
			expect(SandboxProvider.providerErrorIsNotFound(attachErr)).toBe(false);
		}
	});

	it("applies DEFAULT_TIMEOUT_SECONDS (3600) to persistent snapshot sandboxes unless overridden", async () => {
		const calls: Array<{ readonly snapshot: string; readonly options: Record<string, unknown> }> = [];
		const mockV2 = {
			createFromSnapshot: async (snapshot: string, options: Record<string, unknown>) => {
				calls.push({ snapshot, options });
				return { id: "sbx_snap", state: "started" };
			},
		} as unknown as import("@daytona/sdk").DaytonaV2Client;

		await EnvDaytona.createSandbox(mockV2, { snapshot: "snap_default" });
		await EnvDaytona.createSandbox(mockV2, {
			snapshot: "snap_override",
			lifecyclePolicy: { timeoutSeconds: 900 },
		});
		await EnvDaytona.createSandbox(mockV2, { snapshot: "snap_ephemeral", persistent: false });

		expect(calls[0]).toEqual({
			snapshot: "snap_default",
			options: { lifecyclePolicy: { timeoutSeconds: 3600 } },
		});
		expect(calls[1]).toEqual({
			snapshot: "snap_override",
			options: { lifecyclePolicy: { timeoutSeconds: 900 } },
		});
		expect(calls[2]).toEqual({
			snapshot: "snap_ephemeral",
			options: {},
		});
	});
});
