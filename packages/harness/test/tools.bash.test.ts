import { Clock, Effect, Layer, Stream } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { bashTool } from "../src/plugin/builtin/tool/bash.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import { Shell } from "../src/sandbox/shell/shell.ts";
import * as Executor from "../src/tool/executor.ts";
import { make as makeProgress } from "../src/tool/progress.ts";
import * as Tool from "../src/tool/tool.ts";
import { pendingCall } from "./tools.fixture.ts";
import {
	fromSandboxShell,
	type IToolShell,
	ToolShell,
	type ToolShellEvent,
	ToolShellTimeout,
} from "../src/tool/shell.ts";

// A hand-made buffered ToolShell Layer with canned behaviour — for the def/exec split.
const stubToolShell = (exec: IToolShell["exec"]): Layer.Layer<ToolShell> =>
	Layer.succeed(ToolShell, ToolShell.of({ exec }));

// A hand-made streaming ToolShell Layer that replays canned events (variant B).
const streamingStub = (events: ReadonlyArray<ToolShellEvent>): Layer.Layer<ToolShell> =>
	Layer.succeed(
		ToolShell,
		ToolShell.of({
			exec: () => Effect.die(new Error("exec should not run for the streaming stub")),
			stream: () => Stream.fromIterable(events),
		}),
	);

const utf8 = new TextEncoder();
const output = (text: string): ToolShellEvent => ({ _tag: "Output", channel: "stdout", bytes: utf8.encode(text) });
const exited = (exitCode: number): ToolShellEvent => ({ _tag: "Exit", exitCode });

const ctx = { callID: "call-1", toolName: "bash", rawArgs: {} as Record<string, unknown> };

const call = (arguments_: Record<string, unknown>) => pendingCall("bash", arguments_, "call-1");

// bash registered with a specific ToolShell backend (provided at registration, per the erasure
// model) → a RegisteredTool the executor runs with no residual tool `R`.
// The output file path comes from the mount; the stubs never create one.
const identity = SandboxIO.identityLayer(SandboxIO.host("/"));
const bashExec = (shell: Layer.Layer<ToolShell>) =>
	Executor.make([Tool.provide(bashTool, Layer.merge(shell, identity))]);

describe("bash tool error reconciliation (stub backend)", () => {
	it("uses the ToolShellTimeout duration when encoding BashTimedOut details", async () => {
		const layer = stubToolShell((command) => Effect.fail(new ToolShellTimeout({ command, timeoutMillis: 12_500 })));

		const outcome = await Effect.runPromise(bashExec(layer).handle(call({ command: "sleep 100", timeout: 5 })));

		expect(outcome.status).toBe("error");
		expect(outcome.result.details).toMatchObject({ _tag: "BashTimedOut", timeoutSeconds: 12.5 });
	});

	it("reports shell exit code and run time from ToolShellTimeout.exited when cleanup cannot inspect", async () => {
		const layer = stubToolShell((command) =>
			Effect.fail(new ToolShellTimeout({ command, timeoutMillis: 1_000, exited: { exitCode: 3, afterMs: 240 } })),
		);

		const outcome = await Effect.runPromise(bashExec(layer).handle(call({ command: "anything", timeout: 1 })));
		const text = outcome.result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

		expect(outcome.status).toBe("error");
		expect(outcome.result.details).toMatchObject({
			_tag: "BashTimedOut",
			timeoutSeconds: 1,
			exited: { exitCode: 3, afterMs: 240 },
		});
		expect(text).toBe(
			"Command timed out after 1 seconds. The shell exited with code 3 after 0.2 seconds, but background processes it started kept writing output until the timeout.",
		);
	});

	it("clamps ToolShellTimeout.exited.afterMs to [0, timeoutMillis] in buffered mode", async () => {
		const layer = stubToolShell((command) =>
			Effect.fail(new ToolShellTimeout({ command, timeoutMillis: 1_000, exited: { exitCode: 0, afterMs: 1_450 } })),
		);

		const outcome = await Effect.runPromise(bashExec(layer).handle(call({ command: "anything", timeout: 1 })));

		expect(outcome.status).toBe("error");
		expect(outcome.result.details).toMatchObject({
			_tag: "BashTimedOut",
			timeoutSeconds: 1,
			exited: { exitCode: 0, afterMs: 1_000 },
		});
	});

	it("inspects cleanup before interrupting the buffered shell fiber so teardown SIGTERM does not fabricate exited", async () => {
		let interrupted = false;
		const order: string[] = [];
		const backing = Layer.succeed(
			Shell,
			Shell.of({
				exec: (command) => {
					if (command.includes("codework-exited")) {
						order.push("cleanup");
						// Simulate a command that only writes `$f.rc` (143) if interrupted BEFORE cleanup runs.
						return Effect.succeed({
							stdout: interrupted ? "codework-exited 143 1150\n" : "",
							stderr: "",
							exitCode: 0,
						});
					}
					return Effect.never.pipe(
						Effect.onInterrupt(() =>
							Effect.sync(() => {
								interrupted = true;
								order.push("interrupt");
							}),
						),
					);
				},
				execArgv: () => Effect.die(new Error("unused")),
			}),
		);
		const layer = fromSandboxShell.pipe(Layer.provide(backing));

		const outcome = await Effect.runPromise(bashExec(layer).handle(call({ command: "sleep 10", timeout: 0.05 })));

		expect(order).toEqual(["cleanup", "interrupt"]);
		expect(outcome.status).toBe("error");
		expect(outcome.result.details).toMatchObject({ _tag: "BashTimedOut", timeoutSeconds: 0.05 });
		expect((outcome.result.details as { exited?: unknown }).exited).toBeUndefined();
	});
});

describe("bash handler in isolation — streaming (variant B)", () => {
	it("reports interim output via ToolProgress while streaming", async () => {
		const reports: string[] = [];
		const capturing = makeProgress((partial) =>
			Effect.sync(() => {
				const part = partial.content?.[0];
				if (part?.type === "text") reports.push(part.text);
			}),
		);
		const layer = streamingStub([output("first\n"), output("second\n"), exited(0)]);

		await Effect.runPromise(
			bashTool
				.handler({ command: "x" }, ctx)
				.pipe(Effect.provide(layer), Effect.provide(capturing), Effect.provide(identity)),
		);

		expect(reports.length).toBeGreaterThan(0);
		expect(reports.at(-1)).toContain("second");
	});

	it("anchors elapsed run time and deadline to onSpawn when post-spawn setup is slow", async () => {
		const layer = Layer.succeed(
			ToolShell,
			ToolShell.of({
				exec: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
				stream: (_command, options) =>
					Stream.unwrap(
						Effect.gen(function* () {
							const spawnedAt = yield* Clock.monotonicTimeNanos;
							options?.onSpawn?.(spawnedAt);
							// Simulate slow post-spawn setup before the exit notice arrives.
							yield* Effect.sleep("250 millis");
							return Stream.concat(
								Stream.succeed<ToolShellEvent>({
									_tag: "Output",
									channel: "stderr",
									bytes: utf8.encode("codework-exited 3\n"),
								}),
								Stream.fromEffect(Effect.never),
							);
						}),
					),
			}),
		);

		const started = Date.now();
		const outcome = await Effect.runPromise(bashExec(layer).handle(call({ command: "x", timeout: 0.6 })));
		const elapsed = Date.now() - started;

		expect(outcome.status).toBe("error");
		expect(outcome.result.details).toMatchObject({
			_tag: "BashTimedOut",
			timeoutSeconds: 0.6,
			exited: { exitCode: 3 },
		});
		const afterMs = (outcome.result.details as { exited?: { afterMs?: number } }).exited?.afterMs ?? 0;
		expect(afterMs).toBeGreaterThanOrEqual(200);
		expect(afterMs).toBeLessThanOrEqual(600);
		// Deadline counted from onSpawn, not from after the 250ms post-spawn setup.
		expect(elapsed).toBeLessThan(800);
	});

	it("clamps cleanup afterMs to timeoutMillis in streaming mode", async () => {
		const layer = Layer.succeed(
			ToolShell,
			ToolShell.of({
				exec: () => Effect.succeed({ stdout: "codework-exited 0 1800\n", stderr: "", exitCode: 0 }),
				stream: () => Stream.fromEffect(Effect.never),
			}),
		);

		const outcome = await Effect.runPromise(bashExec(layer).handle(call({ command: "x", timeout: 0.05 })));

		expect(outcome.status).toBe("error");
		expect(outcome.result.details).toMatchObject({
			_tag: "BashTimedOut",
			timeoutSeconds: 0.05,
			exited: { exitCode: 0, afterMs: 50 },
		});
	});
});
