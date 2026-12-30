import { Model } from "@codeworksh/aikit";
import { Effect, Exit, Layer, Option } from "effect";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from "vite-plus/test";
import * as Harness from "../src/effect/harness.ts";
import * as Session from "../src/effect/session.ts";
import * as Global from "../src/global.ts";
import * as Location from "../src/location/location.ts";
import * as ModelCatalog from "../src/model/catalog.ts";
import * as LLM from "../src/runner/llm.ts";
import * as SandboxController from "../src/sandbox/control.ts";
import * as SessionStore from "../src/session/session.ts";
import * as Settings from "../src/settings/settings.ts";
import * as State from "../src/state/state.ts";
import * as MultimodalUsage from "../src/usage/multimodal.ts";
import { it } from "./utils/effect.ts";

describe("Harness multimodal models, ctx.models, and multimodal_usage", () => {
	let baseUrl = "";
	let handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void;
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			handler(req, res, raw ? JSON.parse(raw) : undefined);
		});
	});

	const saved = {
		file: process.env.CODEWORK_MODELS_FILE,
		url: process.env.CODEWORK_CATALOG_URL,
		testKey: process.env.TEST_MM_API_KEY,
	};
	let home = "";
	let workspace = "";
	let catalogPath = "";

	beforeAll(async () => {
		await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
		const addr = server.address() as AddressInfo;
		baseUrl = `http://127.0.0.1:${addr.port}/v1`;
	});

	afterAll(async () => {
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	});

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "codework-mm-home-"));
		workspace = mkdtempSync(join(tmpdir(), "codework-mm-ws-"));
		catalogPath = join(home, "models.json");
		const catalog: Model.BuiltInModels = {
			testmm: {
				"chat-1": {
					id: "chat-1",
					name: "Chat 1",
					provider: { id: "testmm", name: "TestMM", source: "custom", env: ["TEST_MM_API_KEY"] },
					baseUrl,
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 32_000,
					maxTokens: 4096,
					api: { id: "chat-1", url: baseUrl, method: "chat" },
					protocol: Model.KnownProviderEnum.openaiCompatible,
				},
				"img-1": {
					id: "img-1",
					name: "Image 1",
					provider: { id: "testmm", name: "TestMM", source: "custom", env: ["TEST_MM_API_KEY"] },
					baseUrl,
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 1.5, output: 7.5, imageOutput: 30, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 0,
					maxTokens: 0,
					api: { id: "img-1", url: baseUrl, method: "openrouterChatImages" },
					capabilities: {
						image: {
							output: ["image", "text"],
							supportsAspectRatio: true,
							supportsSize: true,
							sizeFormat: "resolution",
							supportsCount: false,
							supportsSeed: true,
						},
					},
					protocol: Model.KnownProviderEnum.openaiCompatible,
				},
				"dec-1": {
					id: "dec-1",
					name: "Decision 1",
					provider: { id: "testmm", name: "TestMM", source: "custom", env: ["TEST_MM_API_KEY"] },
					baseUrl,
					reasoning: false,
					input: ["text"],
					cost: { input: 0.05, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 64_000,
					maxTokens: 0,
					api: { id: "dec-1", url: baseUrl, method: "systemOne" },
					capabilities: {
						decision: {
							questionTypes: ["choice", "score", "boolean"],
							imageInput: "state-image-urls",
						},
					},
					protocol: Model.KnownProviderEnum.openaiCompatible,
				},
				"dual-1": {
					id: "dual-1",
					name: "Dual Chat+Image",
					provider: { id: "testmm", name: "TestMM", source: "custom", env: ["TEST_MM_API_KEY"] },
					baseUrl,
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 1.5, output: 7.5, imageOutput: 30, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 131_072,
					maxTokens: 8192,
					api: { id: "dual-1", url: baseUrl, method: "chat" },
					capabilities: {
						chat: {},
						image: {
							api: { id: "dual-1", url: baseUrl, method: "openrouterChatImages" },
							output: ["image", "text"],
							supportsAspectRatio: true,
							supportsSize: true,
							sizeFormat: "resolution",
							supportsCount: false,
							supportsSeed: true,
						},
					},
					protocol: Model.KnownProviderEnum.openaiCompatible,
				},
			},
			imgonly: {
				"pure-img": {
					id: "pure-img",
					name: "Pure Image",
					provider: { id: "imgonly", name: "ImgOnly", source: "custom", env: ["TEST_MM_API_KEY"] },
					baseUrl,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, imageOutput: 30, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 0,
					maxTokens: 0,
					api: { id: "pure-img", url: baseUrl, method: "openrouterChatImages" },
					capabilities: { image: { output: ["image"] } },
					protocol: Model.KnownProviderEnum.openaiCompatible,
				},
			},
		};
		writeFileSync(catalogPath, JSON.stringify(catalog));
		process.env.CODEWORK_MODELS_FILE = catalogPath;
		process.env.CODEWORK_CATALOG_URL = pathToFileURL(catalogPath).href;
		process.env.TEST_MM_API_KEY = "test-mm-secret";
		Model.configureCatalog(catalogPath);
	});

	afterEach(() => {
		for (const [key, value] of [
			["CODEWORK_MODELS_FILE", saved.file],
			["CODEWORK_CATALOG_URL", saved.url],
			["TEST_MM_API_KEY", saved.testKey],
		] as const) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		Model.reloadCatalog();
		rmSync(home, { recursive: true, force: true });
		rmSync(workspace, { recursive: true, force: true });
	});

	it.live("isolates chat pickers from pure image/decision models and rejects non-chat in LLM.resolve()", () =>
		Effect.gen(function* () {
			const chatProviders = yield* ModelCatalog.available();
			const testmmChat = chatProviders.find((p) => p.id === "testmm");
			expect(Object.keys(testmmChat?.models ?? {}).sort()).toEqual(["chat-1", "dual-1"]);
			// Provider with only pure image models must not appear in default chat picker.
			expect(chatProviders.find((p) => p.id === "imgonly")).toBeUndefined();

			const imageProviders = yield* ModelCatalog.available({ capability: "image" });
			expect(Object.keys(imageProviders.find((p) => p.id === "testmm")?.models ?? {}).sort()).toEqual([
				"dual-1",
				"img-1",
			]);
			expect(Object.keys(imageProviders.find((p) => p.id === "imgonly")?.models ?? {})).toEqual(["pure-img"]);

			const decisionProviders = yield* ModelCatalog.available({ capability: "decision" });
			expect(Object.keys(decisionProviders.find((p) => p.id === "testmm")?.models ?? {})).toEqual(["dec-1"]);

			// LLM.resolve() defaults to capability: "chat" and rejects pure image/decision models explicitly.
			const chatResolveImg = yield* LLM.resolve({ provider: "testmm", model: "img-1" }).pipe(Effect.exit);
			expect(Exit.isFailure(chatResolveImg)).toBe(true);
			if (Exit.isFailure(chatResolveImg)) {
				expect(chatResolveImg.cause.reasons[0]).toMatchObject({
					_tag: "Fail",
					error: { _tag: "Model.UnsupportedCapabilityError", required: "chat", supported: ["image"] },
				});
			}

			const imgResolved = yield* LLM.resolve({ provider: "testmm", model: "img-1", capability: "image" });
			expect(imgResolved.id).toBe("img-1");
		}).pipe(
			Effect.provide(
				Layer.mergeAll(
					Settings.layer().pipe(
						Layer.provide(Global.layerWith({ home, bin: home, cache: home, data: home, log: home })),
					),
					Layer.succeed(ModelCatalog.Credentials, { authFile: undefined }),
				),
			),
		),
	);

	it.live("runs image-gen plugin via ctx.models and verifies multimodal_usage before, after, and on failure", () =>
		Effect.gen(function* () {
			const imageGenPluginPath = resolve(import.meta.dirname, "../../../extras/codework-tool-image");
			const harnessLayer = Harness.layer({
				home,
				hostCwd: workspace,
				database: ":memory:",
				plugins: [imageGenPluginPath],
			});

			yield* Effect.gen(function* () {
				const session = yield* Session.create({
					directory: workspace,
					model: { provider: "testmm", id: "chat-1" },
				});
				const threadId = session.main.id;
				const state = yield* State.Service;
				const usage = yield* MultimodalUsage.Service;
				const sessions = yield* SessionStore.Service;
				const sandboxes = yield* SandboxController.Controller;
				const placement = Option.getOrThrow(yield* sessions.placement(threadId));

				// 1. Before any request: 0 rows, $0 cost.
				expect(yield* usage.listForSession(session.id)).toEqual([]);
				expect((yield* usage.summaryForSession(session.id)).cost).toBe(0);

				yield* sandboxes.withMount(
					placement.space.env,
					Effect.gen(function* () {
						const snap = yield* state.snapshot(threadId).pipe(Effect.provide(Location.layerMounted()));
						const generateImageTool = snap.tools.defs.find((d) => d.name === "generate_image");
						expect(generateImageTool).toBeDefined();
						const invoke = (callID: string, args: Record<string, unknown>) =>
							snap.tools.handle({
								type: "toolCall",
								status: "pending",
								callID,
								name: "generate_image",
								arguments: args,
								time: { start: Date.now(), end: Date.now() },
							});

						// 2. Pre-flight failure (unsupported count: 2 on openrouterChatImages): $0 cost, 0 rows written.
						const preflightResult = yield* invoke("call-preflight", {
							prompt: "two cubes",
							provider: "testmm",
							model: "img-1",
							count: 2,
						});
						expect(preflightResult.result.isError).toBe(true);
						expect(JSON.stringify(preflightResult.result.content)).toContain("Model.UnsupportedOptionError");
						expect(yield* usage.listForSession(session.id)).toEqual([]);

						// 3. Unbilled HTTP 401 failure: 0 rows written.
						handler = (_req, res) => {
							res.writeHead(401, { "content-type": "application/json" });
							res.end(JSON.stringify({ error: { message: "bad key" } }));
						};
						const authFailResult = yield* invoke("call-unbilled-401", {
							prompt: "red cube",
							provider: "testmm",
							model: "img-1",
						});
						expect(authFailResult.result.isError).toBe(true);
						expect(yield* usage.listForSession(session.id)).toEqual([]);

						// 4. Successful image generation via `generate_image` plugin tool: exact cost & call_id persisted!
						const fakePng = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
						handler = (_req, res) => {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									id: "gen_ok_1",
									model: "img-1",
									choices: [
										{
											finish_reason: "stop",
											message: {
												role: "assistant",
												images: [
													{ type: "image_url", image_url: { url: `data:image/png;base64,${fakePng}` } },
												],
											},
										},
									],
									usage: {
										prompt_tokens: 100,
										completion_tokens: 1100,
										total_tokens: 1200,
										completion_tokens_details: { image_tokens: 1000 },
									},
								}),
							);
						};
						const okResult = yield* invoke("call-img-success", {
							prompt: "a blue cube",
							provider: "testmm",
							model: "img-1",
							aspectRatio: "1:1",
						});
						expect(okResult.result.isError).toBe(false);
						const rowsAfterOk = yield* usage.listForSession(session.id);
						expect(rowsAfterOk).toHaveLength(1);
						// Expected math:
						// input = 100 @ $1.50/M = 0.00015
						// output = 100 text @ $7.50/M (0.00075) + 1000 image @ $30/M (0.03) = 0.03075
						// total = 0.0309
						expect(rowsAfterOk[0]).toMatchObject({
							sessionId: session.id,
							threadId,
							callId: "call-img-success",
							capability: "image",
							provider: "testmm",
							model: "img-1",
							input: 100,
							output: 1100,
							imageOutput: 1000,
							responseId: "gen_ok_1",
						});
						expect(rowsAfterOk[0]!.costInput).toBeCloseTo(0.00015, 10);
						expect(rowsAfterOk[0]!.costOutput).toBeCloseTo(0.03075, 10);
						expect(rowsAfterOk[0]!.cost).toBeCloseTo(0.0309, 10);

						// 5. Billed refusal failure (provider returns usage.cost despite text-only refusal): billed row IS recorded!
						handler = (_req, res) => {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									id: "gen_refused_1",
									choices: [
										{ finish_reason: "content_filter", message: { role: "assistant", content: "Blocked" } },
									],
									usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, cost: 0.00025 },
								}),
							);
						};
						const refusedResult = yield* invoke("call-img-refused", {
							prompt: "blocked",
							provider: "testmm",
							model: "img-1",
						});
						expect(refusedResult.result.isError).toBe(true);
						const rowsAfterRefusal = yield* usage.listForSession(session.id);
						expect(rowsAfterRefusal).toHaveLength(2);
						expect(rowsAfterRefusal[1]).toMatchObject({
							callId: "call-img-refused",
							capability: "image",
							input: 50,
							output: 5,
							cost: 0.00025,
						});
						expect((yield* usage.summaryForSession(session.id)).cost).toBeCloseTo(0.0309 + 0.00025, 10);
					}),
					{ cwd: placement.directory },
				);
			}).pipe(Effect.provide(harnessLayer));
		}),
	);
});
