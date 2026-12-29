import { fileSink, readSink, outputTextOf } from "./fixtures/progress.ts";
import { tmpdir } from "./fixtures/tempdir.ts";
import { remoteSuite } from "./fixtures/live.ts";
import { Daytona } from "@daytona/sdk";
import { Effect, Layer, ManagedRuntime } from "effect";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import * as EnvDaytona from "../src/sandboxes/daytona/provider.ts";
import { SandboxInstance } from "../src/sandbox/instance.ts";
import { bashTool } from "../src/plugin/builtin/tool/bash.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import * as Registry from "../src/tool/registry.ts";
import { fromSandboxShell, ToolShell } from "../src/tool/shell.ts";
import * as Tool from "../src/tool/tool.ts";
import { labels, makeRemoteOwner } from "./fixtures/remote-owner.ts";
import { pendingCall } from "./tools.fixture.ts";
import "./utils/env.ts";

// Real-backend registry tests: the bash tool registered over an ACTUAL remote sandbox
// (Daytona = streaming exec), executed through `Registry.resolve().handle`
// with live progress flushed to a File IO temp sink. Gated on provider credentials from
// the root `.env.local` (see ./utils/env) — each suite skips when its key is absent.
//
// The Vercel streaming case lives in sandbox.vercel.e2e.test.ts so every Vercel
// contract shares that file's single free-tier resource.

const daytonaKey = process.env.DAYTONA_API_KEY;
/** The SDK's `apiKey` is optional; absent is not the same as `undefined` here. */
const daytonaConfig = daytonaKey === undefined ? {} : { apiKey: daytonaKey };
const daytonaSuite = remoteSuite("DAYTONA_API_KEY", Boolean(daytonaKey?.trim()));

const PROVISION_TIMEOUT = 180_000;

const LINES = 120;
const line = (i: number) => `progress-line-${i}/${LINES}`;
/** Long-running: one line every 20ms → ~2.4s of paced output, so progress arrives over time. */
const STREAMING_COMMAND = `for i in $(seq 1 ${LINES}); do echo "progress-line-$i/${LINES}"; sleep 0.02; done`;

const acquireToolShell = <E>(runtime: ManagedRuntime.ManagedRuntime<ToolShell, E>) =>
	runtime.runPromise(
		Effect.gen(function* () {
			return yield* ToolShell;
		}),
	);

// ── Daytona: real remote sandbox, streaming exec path ────────────────────────────────────────

const makeDaytonaRuntime = (sandboxId: string, instanceId: SandboxInstance.ID) =>
	ManagedRuntime.make(
		Layer.provideMerge(fromSandboxShell, EnvDaytona.services({ apiKey: daytonaKey, sandboxId, instanceId })),
	);

daytonaSuite("ToolRegistry × real Daytona sandbox — streaming bash", () => {
	let runtime!: ReturnType<typeof makeDaytonaRuntime>;
	const owner = makeRemoteOwner("tools.registry.daytona");
	beforeAll(async () => {
		const instanceId = SandboxInstance.ID.create();
		const sdk = new Daytona(daytonaConfig);
		try {
			const sandbox = await sdk.v2.create({
				persistent: true,
				labels: labels(instanceId),
			});
			if (sandbox.state !== "started") await sandbox.wait();
			owner.capture(sandbox.id);
			runtime = makeDaytonaRuntime(sandbox.id, instanceId);
		} finally {
			await sdk.close();
		}
	}, PROVISION_TIMEOUT);
	afterAll(
		() =>
			owner.cleanup({
				destroy: async (id) => {
					const sdk = new Daytona(daytonaConfig);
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

	it(
		"streams 100+ lines of live progress into the temp-file sink",
		async () => {
			const shell = await acquireToolShell(runtime);
			expect(shell.stream).toBeDefined();
			const current = await runtime.runPromise(Effect.flatMap(SandboxIO.Current, Effect.succeed));
			const resolved = Registry.make([
				Tool.provide(
					bashTool,
					Layer.merge(Layer.succeed(ToolShell, shell), Layer.succeed(SandboxIO.Current, current)),
				),
			]).resolve();
			await using temp = await tmpdir();
			const path = join(temp.path, "progress.ndjson");

			const abort = new AbortController();
			let settled = false;
			const pending = Effect.runPromise(
				resolved
					.handle(pendingCall("bash", { command: STREAMING_COMMAND }, "daytona-bash"), {
						onProgress: fileSink(path),
						progressBuffer: LINES * 2,
					})
					.pipe(Effect.timeout("30 seconds")),
				{ signal: abort.signal },
			).finally(() => {
				settled = true;
			});

			void pending.catch(() => undefined);
			try {
				let sawEntryBeforeSettlement = false;
				while (!settled) {
					const entries = await readSink(path);
					if (!settled && entries.length > 0) {
						sawEntryBeforeSettlement = true;
						break;
					}
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				const outcome = await pending;
				expect(sawEntryBeforeSettlement).toBe(true);
				expect(outcome.status).toBe("completed");
				const finalText = outputTextOf(outcome);
				const finalLines = finalText.split("\n").filter(Boolean);
				expect(finalLines).toHaveLength(LINES);
				expect(finalLines).toEqual(Array.from({ length: LINES }, (_, index) => line(index + 1)));

				const written = await readSink(path);
				expect(written.length).toBeGreaterThanOrEqual(1);
				expect(written.every((entry) => entry.callID === "daytona-bash")).toBe(true);
				for (const entry of written) expect(finalText.startsWith(entry.text)).toBe(true);
				for (let index = 1; index < written.length; index += 1) {
					const previous = written[index - 1];
					const currentEntry = written[index];
					if (previous === undefined || currentEntry === undefined) throw new Error("unreachable: checked length");
					expect(currentEntry.text.length).toBeGreaterThan(previous.text.length);
					expect(currentEntry.text.startsWith(previous.text)).toBe(true);
				}
			} finally {
				abort.abort();
				await pending.catch(() => undefined);
			}
		},
		PROVISION_TIMEOUT,
	);
});
