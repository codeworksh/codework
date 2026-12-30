import { Model } from "@codeworksh/aikit";
import { Effect, Option } from "effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import * as Location from "../src/location/location.ts";
import * as SandboxController from "../src/sandbox/control.ts";
import * as SessionStore from "../src/session/session.ts";
import * as State from "../src/state/state.ts";
import * as MultimodalUsage from "../src/usage/multimodal.ts";
import { it } from "./utils/effect.ts";

const hasGeminiKey = Boolean(
	process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GOOGLE_API_KEY,
);
const liveDescribe = hasGeminiKey ? describe : describe.skip;

liveDescribe("image-gen plugin — live Google Nano Banana 3 E2E", () => {
	let home = "";
	let workspace = "";
	const repoRoot = resolve(import.meta.dirname, "../../..");
	const catalogFile = join(repoRoot, "models.gen.json");
	const savedModelsFile = process.env.CODEWORK_MODELS_FILE;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "codework-live-img-home-"));
		workspace = mkdtempSync(join(tmpdir(), "codework-live-img-ws-"));
		if (existsSync(catalogFile)) {
			process.env.CODEWORK_MODELS_FILE = catalogFile;
			Model.configureCatalog(catalogFile);
		}
	});

	afterEach(() => {
		if (savedModelsFile === undefined) Reflect.deleteProperty(process.env, "CODEWORK_MODELS_FILE");
		else process.env.CODEWORK_MODELS_FILE = savedModelsFile;
		Model.reloadCatalog();
		rmSync(home, { recursive: true, force: true });
		rmSync(workspace, { recursive: true, force: true });
	});

	it.live(
		"generates an image via extras/codework-tool-image with google/gemini-nano-banana-3 and verifies multimodal_usage before, after, and on failure",
		() =>
			Effect.gen(function* () {
				const imageGenPluginPath = resolve(repoRoot, "extras/codework-tool-image");
				const harnessLayer = Harness.layer({
					home,
					hostCwd: workspace,
					database: ":memory:",
					plugins: [imageGenPluginPath],
				});

				yield* Effect.gen(function* () {
					const session = yield* Session.create({
						directory: workspace,
						model: { provider: "google", id: "gemini-3-flash-preview" },
					});
					const threadId = session.main.id;
					const state = yield* State.Service;
					const usage = yield* MultimodalUsage.Service;
					const sessions = yield* SessionStore.Service;
					const sandboxes = yield* SandboxController.Controller;
					const placement = Option.getOrThrow(yield* sessions.placement(threadId));

					// Before request: 0 rows, $0 cost.
					const before = yield* usage.summaryForSession(session.id);
					expect(before.calls).toBe(0);
					expect(before.cost).toBe(0);

					yield* sandboxes.withMount(
						placement.space.env,
						Effect.gen(function* () {
							const snap = yield* state.snapshot(threadId).pipe(Effect.provide(Location.layerMounted()));
							const invoke = (callID: string, args: Record<string, unknown>) =>
								snap.tools.handle({
									type: "toolCall",
									status: "pending",
									callID,
									name: "generate_image",
									arguments: args,
									time: { start: Date.now(), end: Date.now() },
								});

							// Pre-flight failure: dimensions size rejected on Google resolution model -> $0, 0 rows.
							const preflight = yield* invoke("live-preflight-fail", {
								prompt: "blue square",
								provider: "google",
								model: "gemini-nano-banana-3",
								size: "1024x1024",
							});
							expect(preflight.result.isError).toBe(true);
							expect((yield* usage.listForSession(session.id)).length).toBe(0);

							// Live call with Google Nano Banana 3 + explicit workspace save.
							const outputFile = join(workspace, "nano-banana-3.jpg");
							const live = yield* invoke("live-nano-3-ok", {
								prompt: "A minimal flat green triangle on a plain white background",
								provider: "google",
								model: "gemini-nano-banana-3",
								aspectRatio: "1:1",
								size: "1K",
								outputPath: outputFile,
							});
							expect(live.result.isError, JSON.stringify(live.result.content)).toBe(false);
							expect(existsSync(outputFile)).toBe(true);
							expect(readFileSync(outputFile).byteLength).toBeGreaterThan(1000);

							const rows = yield* usage.listForSession(session.id);
							expect(rows).toHaveLength(1);
							const row = rows[0]!;
							expect(row.sessionId).toBe(session.id);
							expect(row.threadId).toBe(threadId);
							expect(row.callId).toBe("live-nano-3-ok");
							expect(row.capability).toBe("image");
							expect(row.provider).toBe("google");
							expect(row.model).toBe("gemini-nano-banana-3");
							expect(row.input).toBeGreaterThan(0);
							expect(row.imageOutput).toBeGreaterThan(0);

							// Verify exact math against catalog rates ($1.50/M in, $7.50/M text/thought out, $30/M image out).
							const textOut = Math.max(0, row.output - row.imageOutput);
							const expectedIn = (row.input / 1_000_000) * 1.5;
							const expectedOut = (textOut / 1_000_000) * 7.5 + (row.imageOutput / 1_000_000) * 30;
							expect(row.costInput).toBeCloseTo(expectedIn, 10);
							expect(row.costOutput).toBeCloseTo(expectedOut, 10);
							expect(row.cost).toBeCloseTo(expectedIn + expectedOut, 10);

							// Write E2E artifact.
							const artifactsDir = resolve(import.meta.dirname, "__artifacts__");
							mkdirSync(artifactsDir, { recursive: true });
							writeFileSync(
								join(artifactsDir, "image.plugin.live.json"),
								`${JSON.stringify(
									{
										before,
										preflightError: preflight.result.content,
										persistedRow: {
											capability: row.capability,
											provider: row.provider,
											model: row.model,
											callId: row.callId,
											input: row.input,
											output: row.output,
											imageOutput: row.imageOutput,
											reasoning: row.reasoning,
											costInput: row.costInput,
											costOutput: row.costOutput,
											cost: row.cost,
										},
									},
									null,
									2,
								)}\n`,
							);
						}),
						{ cwd: placement.directory },
					);
				}).pipe(Effect.provide(harnessLayer));
			}),
		{ timeout: 120_000 },
	);
});
