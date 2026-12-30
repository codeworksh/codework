import { bashPluginSpec } from "./fixtures/bash.spec.ts";
import * as Driver from "../src/sandboxes/daytona/index.ts";
import { remoteSuite } from "./fixtures/live.ts";
import { Daytona } from "@daytona/sdk";
import { Effect, ManagedRuntime, Stream } from "effect";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { SandboxFileSystem } from "../src/sandbox/fs/filesystem.ts";
import { SandboxInstance } from "../src/sandbox/instance.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import * as EnvDaytona from "../src/sandboxes/daytona/provider.ts";
import { SandboxResource } from "../src/sandbox/resource.ts";
import * as Sandbox from "../src/sandbox/sandbox.ts";
import { Shell } from "../src/sandbox/shell/shell.ts";
import { conformanceSpec } from "./fixtures/conformance.spec.ts";
import { remoteSandboxSpec } from "./fixtures/remote.spec.ts";
import { labels, makeRemoteOwner } from "./fixtures/remote-owner.ts";
import { searchRemoteSpec } from "./fixtures/search.remote.spec.ts";
import "./utils/env.ts";

const apiKey = process.env.DAYTONA_API_KEY;
/** The SDK's `apiKey` is optional; absent is not the same as `undefined` under exactOptionalPropertyTypes. */
const config = apiKey === undefined ? {} : { apiKey };
const githubPat = process.env.GITHUB_PAT;
const suite = remoteSuite("DAYTONA_API_KEY", Boolean(apiKey?.trim()));

const PROVISION_TIMEOUT = 180_000;
const SANDBOX_CWD = "/tmp";
const BAKED_ENV = "from-sandbox";

// One fresh real sandbox serves the complete provider contract. Reattaching by the
// provider's own locator does not transfer ownership; cleanup is explicit.
suite("Sandbox.EnvDaytona (fresh sandbox)", () => {
	let runtime!: ManagedRuntime.ManagedRuntime<Sandbox.Provides | SandboxResource.Service, EnvDaytona.DaytonaError>;
	const owner = makeRemoteOwner("sandbox.daytona");

	beforeAll(async () => {
		const instanceId = SandboxInstance.ID.create();
		const sdk = new Daytona(config);
		try {
			const sandbox = await sdk.v2.create({
				persistent: true,
				lifecyclePolicy: { timeoutSeconds: 1800, onTimeout: "pause" },
				env: { CW_ENV: BAKED_ENV },
				labels: labels(instanceId),
			});
			if (sandbox.state !== "started") await sandbox.wait();
			owner.capture(sandbox.id);
			runtime = ManagedRuntime.make(
				EnvDaytona.services({
					apiKey,
					sandboxId: sandbox.id,
					instanceId,
					cwd: SANDBOX_CWD,
				}),
			);
		} finally {
			await sdk.close();
		}
	}, PROVISION_TIMEOUT);
	afterAll(
		() =>
			owner.cleanup({
				destroy: async (id) => {
					const sdk = new Daytona(config);
					try {
						await sdk.v2.delete(id);
					} finally {
						await sdk.close();
					}
				},
				dispose: () => runtime?.dispose() ?? Promise.resolve(),
			}),
		PROVISION_TIMEOUT,
	);

	const run = <A, E>(program: Effect.Effect<A, E, Sandbox.Provides>): Promise<A> => runtime.runPromise(program);

	const resourceId = () => runtime.runPromise(Effect.map(SandboxResource.Service, (r) => r.providerResourceId));

	const reattach = <A, E>(
		input: { readonly providerResourceId: string; readonly instanceId: SandboxInstance.ID },
		program: Effect.Effect<A, E, Sandbox.Provides>,
	): Promise<A> =>
		Effect.runPromise(
			program.pipe(
				Effect.scoped,
				Effect.provide(
					EnvDaytona.services({
						apiKey,
						sandboxId: input.providerResourceId,
						instanceId: input.instanceId,
						cwd: SANDBOX_CWD,
					}),
				),
			),
		);

	bashPluginSpec({ driver: Driver.make(), resourceId, streaming: true });

	searchRemoteSpec("daytona", async (cwd) =>
		EnvDaytona.services({ apiKey, sandboxId: await resourceId(), instanceId: SandboxInstance.ID.create(), cwd }),
	);

	remoteSandboxSpec({
		kind: "daytona",
		cwd: SANDBOX_CWD,
		inheritedEnv: { key: "CW_ENV", value: BAKED_ENV },
		run,
		reattach,
		resourceId,
		timeout: PROVISION_TIMEOUT,
		...(githubPat === undefined ? {} : { githubPat }),
	});

	// Daytona v2 spawns detached processes via `sandbox.process.start()` and
	// registers `handle.kill({ signal: "KILL" })` as a scope finalizer, with
	// separate stdout/stderr log frames.
	conformanceSpec({
		driver: "daytona",
		run,
		cwd: SANDBOX_CWD,
		combinesOutput: false,
		cancels: true,
		inheritsHostEnv: false,
		linux: true,
		timeout: PROVISION_TIMEOUT,
		settleMillis: 5000,
	});

	it(
		"uses the namespace default when cwd is omitted",
		async () => {
			const providerResourceId = await resourceId();
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const current = yield* SandboxIO.Current;
					const shell = yield* Shell;
					return { cwd: current.cwd, pwd: (yield* shell.exec("pwd")).stdout.trim() };
				}).pipe(
					Effect.scoped,
					Effect.provide(
						EnvDaytona.services({
							apiKey,
							sandboxId: providerResourceId,
							instanceId: SandboxInstance.ID.create(),
						}),
					),
				),
			);

			expect(result.cwd.startsWith("/")).toBe(true);
			expect(result.cwd).not.toBe(SANDBOX_CWD);
			expect(result.pwd).toBe(result.cwd);
		},
		PROVISION_TIMEOUT,
	);

	it(
		"streams stdout/stderr chunks then a terminal exit",
		async () => {
			const result = await run(
				Effect.gen(function* () {
					const filesystem = yield* SandboxFileSystem.Service;
					const shell = yield* Shell;
					if (shell.stream === undefined) throw new Error("Daytona Shell should support stream");
					const cwd = `stream-${Date.now()}`;
					yield* filesystem.mkdir(cwd);
					const chunks = yield* shell
						.stream("pwd; printf 'hello\\n'; printf 'oops\\n' >&2; exit 0", { cwd })
						.pipe(
							Stream.runCollect,
							Effect.ensuring(filesystem.rm(cwd, { recursive: true, force: true }).pipe(Effect.ignore)),
						);
					return { chunks, cwd: `${SANDBOX_CWD}/${cwd}` };
				}),
			);

			const decoder = new TextDecoder();
			let stdout = "";
			let stderr = "";
			let exitCode: number | undefined;
			for (const chunk of result.chunks) {
				if (chunk._tag === "exit") exitCode = chunk.exitCode;
				else if (chunk._tag === "stdout") stdout += decoder.decode(chunk.bytes, { stream: true });
				else stderr += decoder.decode(chunk.bytes, { stream: true });
			}

			expect(stdout).toContain(result.cwd);
			expect(stdout).toContain("hello");
			expect(stderr).toContain("oops");
			expect(exitCode).toBe(0);
			expect(result.chunks.filter((chunk) => chunk._tag === "exit")).toEqual([{ _tag: "exit", exitCode: 0 }]);
			expect(result.chunks.at(-1)).toEqual({ _tag: "exit", exitCode: 0 });
		},
		PROVISION_TIMEOUT,
	);

	it(
		"streams many lines in order over the real backend",
		async () => {
			const chunks = await run(
				Effect.gen(function* () {
					const shell = yield* Shell;
					if (shell.stream === undefined) throw new Error("Daytona Shell should support stream");
					return yield* shell.stream("seq 1 50").pipe(Stream.runCollect);
				}),
			);

			const decoder = new TextDecoder();
			let text = "";
			let exitCode: number | undefined;
			for (const chunk of chunks) {
				if (chunk._tag === "exit") exitCode = chunk.exitCode;
				else text += decoder.decode(chunk.bytes, { stream: true });
			}
			text += decoder.decode();
			const lines = text.split("\n").filter((line) => line.length > 0);

			expect(lines.length).toBe(50);
			expect(lines).toEqual(Array.from({ length: 50 }, (_, index) => String(index + 1)));
			expect(exitCode).toBe(0);
			expect(chunks.filter((chunk) => chunk._tag === "exit")).toEqual([{ _tag: "exit", exitCode: 0 }]);
			expect(chunks.at(-1)).toEqual({ _tag: "exit", exitCode: 0 });
		},
		PROVISION_TIMEOUT,
	);

	it(
		"surfaces a non-zero exit code from a streamed command",
		async () => {
			const chunks = await run(
				Effect.gen(function* () {
					const shell = yield* Shell;
					if (shell.stream === undefined) throw new Error("Daytona Shell should support stream");
					return yield* shell.stream("echo nope; exit 3").pipe(Stream.runCollect);
				}),
			);

			expect(chunks.filter((chunk) => chunk._tag === "exit")).toEqual([{ _tag: "exit", exitCode: 3 }]);
			expect(chunks.at(-1)).toEqual({ _tag: "exit", exitCode: 3 });
		},
		PROVISION_TIMEOUT,
	);

	it(
		"opens an interactive PTY, exchanges input/output, resizes, and exits cleanly",
		async () => {
			const result = await run(
				Effect.scoped(
					Effect.gen(function* () {
						const shell = yield* Shell;
						if (shell.pty === undefined) throw new Error("Daytona Shell should support PTY");
						const pty = yield* shell.pty.open({ cols: 80, rows: 24, cwd: SANDBOX_CWD });
						yield* pty.resize(100, 30);
						yield* pty.write(new TextEncoder().encode("printf 'pty-marker-ok\\n'; exit 0\n"));
						const [chunks, exit] = yield* Effect.all([Stream.runCollect(pty.output), pty.exit], {
							concurrency: "unbounded",
						});
						const decoder = new TextDecoder();
						const output =
							chunks.map((bytes) => decoder.decode(bytes, { stream: true })).join("") + decoder.decode();
						return { output, exit };
					}),
				),
			);

			expect(result.output).toContain("pty-marker-ok");
			expect(result.exit.exitCode).toBe(0);
		},
		PROVISION_TIMEOUT,
	);

	it(
		"closes a live interactive PTY scope cleanly without sending exit 0",
		async () => {
			const result = await run(
				Effect.scoped(
					Effect.gen(function* () {
						const shell = yield* Shell;
						if (shell.pty === undefined) throw new Error("Daytona Shell should support PTY");
						const pty = yield* shell.pty.open({ cols: 80, rows: 24, cwd: SANDBOX_CWD });
						yield* pty.write(new TextEncoder().encode("printf 'pty-live-close-ok\\n'\n"));
						const decoder = new TextDecoder();
						let seen = "";
						yield* pty.output.pipe(
							Stream.takeUntil((bytes) => {
								seen += decoder.decode(bytes, { stream: true });
								return seen.includes("pty-live-close-ok");
							}),
							Stream.runDrain,
						);
						return seen;
					}),
				),
			);

			expect(result).toContain("pty-live-close-ok");
		},
		PROVISION_TIMEOUT,
	);
});
