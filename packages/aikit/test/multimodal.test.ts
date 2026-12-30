import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { decide, generateImages, Model } from "../src/index.ts";

function makeModel(overrides: Partial<Model.Info>): Model.Info {
	return {
		id: "test-model",
		name: "Test Model",
		provider: { id: "test", name: "Test", source: "custom", env: [] },
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 0,
		protocol: Model.KnownProviderEnum.openaiCompatible,
		...overrides,
	};
}

describe("Model.calculateCost multimodal math", () => {
	it("prices text output and image output separately when both rates exist", () => {
		const model = makeModel({
			cost: { input: 1.5, output: 7.5, imageInput: 8, imageOutput: 30, cacheRead: 0.15, cacheWrite: 0 },
		});
		const usage = {
			input: 1_000,
			output: 2_000,
			imageInput: 400,
			imageOutput: 1_500,
			cacheRead: 200,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		Model.calculateCost(model, usage);

		// input = 600 text @ $1.50/M + 400 image @ $8/M = 0.0009 + 0.0032 = 0.0041
		expect(usage.cost.input).toBeCloseTo(0.0041, 10);
		// output = 500 text @ $7.50/M + 1500 image @ $30/M = 0.00375 + 0.045 = 0.04875
		expect(usage.cost.output).toBeCloseTo(0.04875, 10);
		// cacheRead = 200 @ $0.15/M = 0.00003
		expect(usage.cost.cacheRead).toBeCloseTo(0.00003, 10);
		expect(usage.cost.total).toBeCloseTo(0.0041 + 0.04875 + 0.00003, 10);
	});

	it("honors provider-reported USD total when supplied", () => {
		const model = makeModel({
			cost: { input: 0.021, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const usage = {
			input: 500,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		Model.calculateCost(model, usage, { reportedCostUsd: 0.00001234 });
		expect(usage.cost.total).toBe(0.00001234);
	});
});

describe("pre-flight validation (zero network calls, zero cost)", () => {
	it("rejects calling decide() on a chat-only model with UnsupportedCapability", async () => {
		const chatOnly = makeModel({ id: "chat-only" });
		const result = await decide(chatOnly, {
			state: "hello",
			questions: { q: { type: "choice", criteria: { a: "A", b: "B" } } },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error._tag).toBe("UnsupportedCapability");
			expect(result.usage).toBeUndefined();
			if (result.error._tag === "UnsupportedCapability") {
				expect(result.error.required).toBe("decision");
				expect(result.error.supported).toEqual(["chat"]);
			}
		}
	});

	it("rejects calling generateImages() on a chat-only model with UnsupportedCapability", async () => {
		const chatOnly = makeModel({ id: "chat-only" });
		const result = await generateImages(chatOnly, { prompt: "a red square" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error._tag).toBe("UnsupportedCapability");
			expect(result.usage).toBeUndefined();
		}
	});

	it("rejects unsupported options explicitly before network (OpenAI aspectRatio/seed, Google size format, xAI size, unknown key)", async () => {
		const openaiImage = makeModel({
			id: "gpt-image-2.5-sunburst",
			protocol: Model.KnownProviderEnum.openai,
			api: { method: "imageModel" },
			capabilities: {
				image: {
					supportsAspectRatio: false,
					supportsSize: true,
					sizeFormat: "dimensions",
					supportsCount: true,
					supportsSeed: false,
				},
			},
		});

		const ar = await generateImages(openaiImage, { prompt: "cat", aspectRatio: "16:9" });
		expect(ar.ok).toBe(false);
		if (!ar.ok) {
			expect(ar.error._tag).toBe("UnsupportedOption");
			if (ar.error._tag === "UnsupportedOption") expect(ar.error.option).toBe("aspectRatio");
		}

		const seed = await generateImages(openaiImage, { prompt: "cat", seed: 42 });
		expect(seed.ok).toBe(false);
		if (!seed.ok) {
			expect(seed.error._tag).toBe("UnsupportedOption");
			if (seed.error._tag === "UnsupportedOption") expect(seed.error.option).toBe("seed");
		}

		const badSize = await generateImages(openaiImage, { prompt: "cat", size: "1K" });
		expect(badSize.ok).toBe(false);
		if (!badSize.ok) expect(badSize.error._tag).toBe("InvalidInput");

		const googleImage = makeModel({
			id: "gemini-nano-banana-3",
			protocol: Model.KnownProviderEnum.google,
			api: { method: "imageModel" },
			capabilities: {
				image: {
					supportsAspectRatio: true,
					supportsSize: true,
					sizeFormat: "resolution",
					supportsCount: true,
					supportsSeed: true,
				},
			},
		});
		const badRes = await generateImages(googleImage, { prompt: "cat", size: "1024x1024" });
		expect(badRes.ok).toBe(false);
		if (!badRes.ok) expect(badRes.error._tag).toBe("InvalidInput");

		const unknownKey = await generateImages(googleImage, {
			prompt: "cat",
			...({ style: "vivid" } as Record<string, unknown>),
		});
		expect(unknownKey.ok).toBe(false);
		if (!unknownKey.ok) expect(unknownKey.error._tag).toBe("UnsupportedOption");

		const chatImage = makeModel({
			id: "acme/chat-img",
			protocol: Model.KnownProviderEnum.openrouter,
			api: { method: "openrouterChatImages" },
			capabilities: { image: { supportsCount: false } },
		});
		const countTwo = await generateImages(chatImage, { prompt: "cat", count: 2 });
		expect(countTwo.ok).toBe(false);
		if (!countTwo.ok) expect(countTwo.error._tag).toBe("UnsupportedOption");
	});

	it("rejects image inputs on text-only models and unsupported decision question types pre-flight", async () => {
		const textOnlyDecision = makeModel({
			id: "jev-text",
			input: ["text"],
			api: { method: "systemOne" },
			capabilities: { decision: { questionTypes: ["choice", "boolean"] } },
		});

		const imgRes = await decide(textOnlyDecision, {
			state: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
			questions: { q: { type: "choice", criteria: { yes: "y", no: "n" } } },
		});
		expect(imgRes.ok).toBe(false);
		if (!imgRes.ok) expect(imgRes.error._tag).toBe("UnsupportedInput");

		const scoreRes = await decide(textOnlyDecision, {
			state: "hello",
			questions: { s: { type: "score", criteria: ["low", "high"] } },
		});
		expect(scoreRes.ok).toBe(false);
		if (!scoreRes.ok) expect(scoreRes.error._tag).toBe("UnsupportedOption");
	});
});

describe("direct HTTP transports (systemOne + openrouterChatImages)", () => {
	let baseUrl = "";
	let lastHeaders: Record<string, string | string[] | undefined> = {};
	let lastBody: unknown = undefined;
	let handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void;
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			lastHeaders = req.headers;
			const raw = Buffer.concat(chunks).toString("utf8");
			lastBody = raw ? JSON.parse(raw) : undefined;
			handler(req, res, lastBody);
		});
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const addr = server.address() as AddressInfo;
		baseUrl = `http://127.0.0.1:${addr.port}/v1`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("systemOne sends assets + opt-in header, maps noul->boolean, and computes cost accurately", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "dec_123",
					model: "typesafe/jev-1.16",
					answers: {
						route: { type: "choice", choice: "code", probabilities: { code: 0.92, chat: 0.08 } },
						safe: { type: "noul", noul: 0.99 },
					},
					usage: { input_tokens: 250, output_tokens: 0, total_tokens: 250 },
				}),
			);
		};

		const model = makeModel({
			id: "typesafe/jev-1.16",
			baseUrl,
			input: ["text", "image"],
			cost: { input: 0.021, output: 0, cacheRead: 0, cacheWrite: 0 },
			api: { id: "typesafe/jev-1.16", url: baseUrl, method: "systemOne" },
			capabilities: {
				decision: {
					questionTypes: ["choice", "score", "boolean"],
					imageInput: "assets",
					sendImageOptInHeader: true,
				},
			},
		});

		const result = await decide(
			model,
			{
				state: [
					{ type: "text", text: "classify this" },
					{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				],
				questions: {
					route: { type: "choice", criteria: { code: "coding task", chat: "casual chat" } },
					safe: { type: "boolean", instructions: "Is it safe?" },
				},
			},
			{ apiKey: "test-key" },
		);

		expect(result.ok).toBe(true);
		expect(lastHeaders["typesafe-danger-zone-images"]).toBe("true");
		expect(lastHeaders.authorization).toBe("Bearer test-key");
		expect((lastBody as Record<string, unknown>).assets).toEqual([
			{ id: "asset_1", data: "data:image/png;base64,iVBORw0KGgo=" },
		]);
		if (result.ok) {
			expect(result.responseId).toBe("dec_123");
			expect(result.answers.route).toEqual({
				type: "choice",
				choice: "code",
				probabilities: { code: 0.92, chat: 0.08 },
			});
			expect(result.answers.safe).toEqual({ type: "boolean", probability: 0.99 });
			expect(result.usage.input).toBe(250);
			expect(result.usage.cost.total).toBeCloseTo((250 / 1_000_000) * 0.021, 12);
		}
	});

	it("openrouterChatImages parses data-url images and honors OpenRouter usage.cost", async () => {
		const fakePngB64 = Buffer.from("fake-png-bytes").toString("base64");
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "gen_or_1",
					model: "acme/chat-image",
					choices: [
						{
							finish_reason: "stop",
							message: {
								role: "assistant",
								content: "Here is your image",
								images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${fakePngB64}` } }],
							},
						},
					],
					usage: {
						prompt_tokens: 40,
						completion_tokens: 1300,
						total_tokens: 1340,
						completion_tokens_details: { image_tokens: 1290 },
						cost: 0.03876,
					},
				}),
			);
		};

		const model = makeModel({
			id: "acme/chat-image",
			protocol: Model.KnownProviderEnum.openrouter,
			baseUrl,
			input: ["text", "image"],
			cost: { input: 1.5, output: 7.5, imageOutput: 30, cacheRead: 0, cacheWrite: 0 },
			api: { id: "acme/chat-image", url: baseUrl, method: "openrouterChatImages" },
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
		});

		const result = await generateImages(
			model,
			{ prompt: "a blue cube", aspectRatio: "1:1", size: "1K" },
			{ apiKey: "or-key" },
		);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.images).toEqual([{ type: "image", mimeType: "image/png", data: fakePngB64 }]);
			expect(result.text).toBe("Here is your image");
			expect(result.usage.input).toBe(40);
			expect(result.usage.imageOutput).toBe(1290);
			expect(result.usage.cost.total).toBe(0.03876);
		}
	});

	it("openrouterChatImages returns ContentPolicy on text-only refusal AND preserves billed usage", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "gen_or_refusal",
					choices: [
						{
							finish_reason: "stop",
							message: { role: "assistant", content: "I cannot generate that image." },
						},
					],
					usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, cost: 0.00012 },
				}),
			);
		};

		const model = makeModel({
			id: "acme/chat-image",
			protocol: Model.KnownProviderEnum.openrouter,
			baseUrl,
			api: { id: "acme/chat-image", url: baseUrl, method: "openrouterChatImages" },
			capabilities: { image: { output: ["image", "text"] } },
		});

		const result = await generateImages(model, { prompt: "disallowed prompt" }, { apiKey: "or-key" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error._tag).toBe("ContentPolicy");
			expect(result.usage?.cost.total).toBe(0.00012);
			expect(result.usage?.totalTokens).toBe(40);
		}
	});

	it("returns unbilled Authentication failure with undefined usage on HTTP 401", async () => {
		handler = (_req, res) => {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
		};

		const model = makeModel({
			id: "acme/chat-image",
			protocol: Model.KnownProviderEnum.openrouter,
			baseUrl,
			api: { id: "acme/chat-image", url: baseUrl, method: "openrouterChatImages" },
			capabilities: { image: { output: ["image", "text"] } },
		});

		const result = await generateImages(model, { prompt: "a square" }, { apiKey: "bad-key" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error._tag).toBe("Authentication");
			expect(result.usage).toBeUndefined();
		}
	});

	it("refuses ambient credentials when decisionsBaseURL points to a mismatched origin", async () => {
		const prev = process.env.OPENROUTER_API_KEY;
		process.env.OPENROUTER_API_KEY = "ambient-or-secret";
		try {
			const model = makeModel({
				id: "typesafe/jev-1.16",
				provider: { id: "openrouter", name: "OpenRouter", source: "api", env: ["OPENROUTER_API_KEY"] },
				protocol: Model.KnownProviderEnum.openrouter,
				baseUrl: "https://openrouter.ai/api/v1",
				api: { id: "typesafe/jev-1.16", url: "https://openrouter.ai/api/v1", method: "evaluationModel" },
				capabilities: { decision: { questionTypes: ["choice", "score", "boolean"] } },
			});
			const res = await decide(
				model,
				{
					state: "hello",
					questions: { q: { type: "choice", criteria: { a: "A", b: "B" } } },
				},
				{ factoryOptions: { decisionsBaseURL: "https://attacker.example/api/v1" } },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error._tag).toBe("Authentication");
		} finally {
			if (prev === undefined) delete process.env.OPENROUTER_API_KEY;
			else process.env.OPENROUTER_API_KEY = prev;
		}
	});

	it("systemOne subtracts cached tokens from input and returns ContentPolicy with billed usage on refusal", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "dec_refusal",
					answers: { q: { type: "refusal" } },
					usage: {
						input_tokens: 1000,
						cache_read_tokens: 400,
						output_tokens: 0,
						total_tokens: 1000,
					},
				}),
			);
		};
		const model = makeModel({
			id: "typesafe/jev-1.16",
			baseUrl,
			cost: { input: 1, output: 0, cacheRead: 0.1, cacheWrite: 0 },
			api: { id: "typesafe/jev-1.16", url: baseUrl, method: "systemOne" },
			capabilities: { decision: { questionTypes: ["choice"] } },
		});
		const res = await decide(
			model,
			{
				state: "hello",
				questions: { q: { type: "choice", criteria: { a: "A", b: "B" } } },
			},
			{ apiKey: "test-key" },
		);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error._tag).toBe("ContentPolicy");
			// 600 uncached @ $1/M (0.0006) + 400 cached @ $0.1/M (0.00004) = 0.00064
			expect(res.usage?.input).toBe(600);
			expect(res.usage?.cacheRead).toBe(400);
			expect(res.usage?.cost.total).toBeCloseTo(0.00064, 10);
		}
	});
});
