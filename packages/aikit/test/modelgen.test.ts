import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Value from "typebox/value";
import { describe, expect, it } from "vite-plus/test";
import { buildCatalog, githubCopilotApiMethod, githubCopilotBuiltInModels } from "../src/cli/modelgen.ts";
import * as Model from "../src/model/model.ts";
import * as ModelCatalog from "../src/model/catalog.ts";
import * as Thinking from "../src/llm/thinking.ts";
import { generateModels } from "../src/modelgen.ts";
import { type ModelsDevSpec, modelsDevModel, modelsDevProvider } from "./utils/modelsdev.ts";

function copilotModelsDevProvider(): Parameters<typeof githubCopilotBuiltInModels>[0] {
	const model = (id: string, name: string, extra: Partial<ModelsDevSpec> = {}) =>
		modelsDevModel(id, {
			name,
			...(id.startsWith("claude-")
				? { sdk: "@ai-sdk/anthropic", baseUrl: "https://api.githubcopilot.com/v1" }
				: id.startsWith("gpt-")
					? { sdk: "@ai-sdk/openai", baseUrl: "https://api.githubcopilot.com" }
					: { sdk: "@ai-sdk/openai-compatible", baseUrl: "https://api.githubcopilot.com" }),
			cost: { input: 1, output: 4 },
			limit: { context: 400_000, output: 128_000 },
			...extra,
		});
	const effort = ["low", "medium", "high", "xhigh", "max"];
	return modelsDevProvider(
		"github-copilot",
		[
			model("claude-opus-4.8", "Claude Opus 4.8", { effort }),
			model("claude-opus-5.5", "Claude Opus 5.5", { effort }),
			model("claude-fable-5.2", "Claude Fable 5.2", { effort }),
			model("claude-sonnet-5", "Claude Sonnet 5", { effort }),
			// Copilot rejects it as deprecated; models.dev does not mark it.
			model("claude-sonnet-4.6", "Claude Sonnet 4.6", { effort: ["low", "medium", "high", "max"] }),
			model("gpt-5.3-codex", "GPT-5.3 Codex", { effort: ["low", "medium", "high", "xhigh"] }),
			model("gpt-5.4", "GPT-5.4", { effort: ["none", "low", "medium", "high", "xhigh"] }),
			model("gpt-5.6-luna", "GPT-5.6 Luna", { effort: ["none", ...effort] }),
			model("gpt-6.1-terra", "GPT-6.1 Terra", { effort: ["none", ...effort] }),
			model("gpt-6.2-sol", "GPT-6.2 Sol", { effort }),
			model("gpt-6.3-astra", "GPT-6.3 Astra", { effort }),
			model("gemini-3.6-flash", "Gemini 3.6 Flash", { effort: ["minimal", "low", "medium", "high"] }),
			model("gemini-4-argon", "Gemini 4 Argon", { effort: ["low", "medium", "high"] }),
			model("kimi-k3", "Kimi K3", { effort: ["none", "low", "high", "max"] }),
			model("mai-code-2", "MAI-Code-2", { effort }),
			model("chat-without-efforts", "Chat Without Efforts"),
			model("gpt-4o", "GPT-4o", { reasoning: false, status: "deprecated" }),
			model("gpt-realtime-2", "GPT Realtime 2", { reasoning: false, type: "realtime" }),
		],
		{ name: "GitHub Copilot", env: ["GITHUB_TOKEN"] },
	);
}

const claude = (id: string, extra: Partial<ModelsDevSpec> = {}) =>
	modelsDevModel(id, {
		sdk: "@ai-sdk/anthropic",
		baseUrl: "https://api.anthropic.com/v1",
		cost: { input: 3, output: 15 },
		limit: { context: 1_000_000, output: 128_000 },
		...extra,
	});

const gpt = (id: string, extra: Partial<ModelsDevSpec> = {}) =>
	modelsDevModel(id, {
		sdk: "@ai-sdk/openai",
		baseUrl: "https://api.openai.com/v1",
		cost: { input: 2, output: 10 },
		limit: { context: 1_050_000, output: 128_000 },
		...extra,
	});

const VERTEX_ANTHROPIC_URL =
	"https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}/publishers/anthropic/models";

const anthropicProvider = (models: Array<ReturnType<typeof modelsDevModel>>) =>
	modelsDevProvider("anthropic", models, { name: "Anthropic", env: ["ANTHROPIC_API_KEY"] });

const openAIProvider = (models: Array<ReturnType<typeof modelsDevModel>>) =>
	modelsDevProvider("openai", models, { name: "OpenAI", env: ["OPENAI_API_KEY"] });

describe("generateModels", () => {
	it("generates supported provider models and merges explicit Codex models", async () => {
		const directory = await mkdtemp(join(tmpdir(), "aikit-modelgen-"));
		const modelsDevPath = join(directory, "modelsdev.json");
		const outputPath = join(directory, "models.gen.json");
		const configuredModelsDevPath = process.env.CODEWORK_MODELS_DEV_FILE;
		const supported = (id: string, sdk: string, baseUrl: string, extra: Partial<ModelsDevSpec> = {}) =>
			modelsDevModel(id, {
				sdk,
				baseUrl,
				input: ["text", "image", "audio"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				limit: { context: 200_000, output: 8_192 },
				...extra,
			});
		const googleIds = [
			"gemini-3.5-flash",
			"gemini-3.5-flash-lite",
			"gemini-3.7-flash",
			"gemini-3.8-flash",
			"gemini-3.1-pro-preview",
		];
		// models.dev's listed efforts; a host may serve Gemini under a prefixed id.
		const gemini4Efforts: Record<string, string[]> = {
			"gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
			"gemini-4-argon": ["low", "medium", "high"],
			"google/gemini-4-neon": ["low", "medium", "high", "xhigh"],
		};
		// models.dev lists only a thinking toggle for Gemma 4; hosts spell it with or without the dash.
		const gemma4Ids = ["gemma-4-26b-a4b-it", "gemma4-26b"];
		const googleBaseUrls: Record<string, string> = {
			google: "https://generativelanguage.googleapis.com/v1beta",
			"google-vertex":
				"https://${GOOGLE_VERTEX_ENDPOINT}/v1beta1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}",
		};
		const googleProviders = Object.fromEntries(
			Object.entries(googleBaseUrls).map(([id, baseUrl]) => {
				const google = (modelId: string, extra: Partial<ModelsDevSpec> = {}) =>
					supported(modelId, `@ai-sdk/${id}`, baseUrl, extra);
				return [
					id,
					modelsDevProvider(id, [
						...googleIds.map((modelId) => google(modelId)),
						google("gemini-2.5-pro", { status: "deprecated" }),
						...Object.entries(gemini4Efforts).map(([modelId, effort]) => google(modelId, { effort })),
						...gemma4Ids.map((modelId) => google(modelId, { toggle: true })),
						google("gemini-3.1-flash-image", { type: "image" }),
					]),
				];
			}),
		);

		try {
			const anthropic = (id: string, extra: Partial<ModelsDevSpec> = {}) =>
				supported(id, "@ai-sdk/anthropic", "https://api.anthropic.com/v1", extra);
			await writeFile(
				modelsDevPath,
				JSON.stringify({
					...googleProviders,
					anthropic: modelsDevProvider(
						"anthropic",
						[
							anthropic("claude-test", { name: "Claude Test" }),
							anthropic("claude-without-tools", { name: "Claude Without Tools", tools: false }),
						],
						{ name: "Anthropic", env: ["ANTHROPIC_API_KEY"] },
					),
				}),
			);
			process.env.CODEWORK_MODELS_DEV_FILE = modelsDevPath;

			await expect(generateModels({ path: outputPath })).resolves.toBe(outputPath);
			const catalog = (await ModelCatalog.load(outputPath)) as Model.BuiltInModels;
			const model = catalog.anthropic?.["claude-test"];

			// Google's deprecated models are left out of the catalog.
			expect(catalog.google?.["gemini-2.5-pro"]).toBeUndefined();
			expect(catalog["google-vertex"]?.["gemini-2.5-pro"]).toBeUndefined();
			expect(catalog.google?.["gemini-3.8-flash"]).toBeDefined();
			// So are models.dev's models that are not chat models.
			expect(catalog.google?.["gemini-3.1-flash-image"]).toBeUndefined();
			expect(catalog["google-vertex"]?.["gemini-3.1-flash-image"]).toBeUndefined();
			// Vertex builds its URL from the GOOGLE_VERTEX_* settings.
			expect(catalog["google-vertex"]?.["gemini-3.8-flash"]?.baseUrl).toBe("");

			expect(Value.Check(Model.Info, model)).toBe(true);
			expect(model).toMatchObject({
				id: "claude-test",
				provider: { id: "anthropic", source: "api", env: ["ANTHROPIC_API_KEY"] },
				baseUrl: "https://api.anthropic.com/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				contextWindow: 200_000,
				maxTokens: 8_192,
				api: { id: "claude-test", method: "languageModel" },
				providerOptionsKey: "anthropic",
				protocol: "anthropic",
			});
			expect(catalog.anthropic?.["claude-without-tools"]).toBeUndefined();
			// Codex builds on the OpenAI entries, which this snapshot has none of, so it is left out.
			expect(catalog["openai-codex"]).toBeUndefined();
			for (const provider of ["google", "google-vertex"]) {
				for (const id of googleIds) {
					const generated = catalog[provider]?.[id];
					expect(Value.Check(Model.Info, generated)).toBe(true);
					if (!generated) throw new Error(`Missing generated model ${provider}/${id}`);
					const restricted = !id.startsWith("gemini-3.5");
					if (restricted) {
						expect(generated.thinkingLevelMap).toEqual({ off: "low", minimal: null });
						expect(Model.getSupportedThinkingLevels(generated)).toEqual(["off", "low", "medium", "high"]);
					} else {
						expect(generated.thinkingLevelMap).toBeUndefined();
						expect(Model.getSupportedThinkingLevels(generated)).toContain("minimal");
					}
					const off = Thinking.resolvePlan(generated, { messages: [] }, {});
					const minimal = Thinking.resolvePlan(generated, { messages: [] }, { reasoning: "minimal" });
					expect(Thinking.reasoningProviderOptions(generated, off)[provider]?.thinkingConfig).toEqual({
						thinkingLevel: restricted ? "low" : "minimal",
					});
					expect(Thinking.reasoningProviderOptions(generated, minimal)[provider]?.thinkingConfig).toEqual({
						thinkingLevel: restricted ? "low" : "minimal",
						includeThoughts: true,
					});
				}
				for (const [id, efforts] of Object.entries(gemini4Efforts)) {
					const generated = catalog[provider]?.[id];
					expect(Value.Check(Model.Info, generated)).toBe(true);
					if (!generated) throw new Error(`Missing generated model ${provider}/${id}`);
					const xhigh = efforts.includes("xhigh");
					expect(generated.compat?.supportsThinkingLevel).toBe(true);
					expect(generated.thinkingBudgets).toBeUndefined();
					expect(generated.thinkingLevelMap).toEqual({
						off: null,
						minimal: null,
						low: "low",
						medium: "medium",
						high: "high",
						xhigh: xhigh ? "xhigh" : null,
						max: null,
					});
					expect(Model.getSupportedThinkingLevels(generated)).toEqual([
						"low",
						"medium",
						"high",
						...(xhigh ? ["xhigh"] : []),
					]);
					const thinkingConfig = (options: Parameters<typeof Thinking.resolvePlan>[2]) =>
						Thinking.reasoningProviderOptions(
							generated,
							Thinking.resolvePlan(generated, { messages: [] }, options),
						)[provider]?.thinkingConfig;
					// Gemini 4 cannot disable thinking or take minimal: both become its lowest level.
					expect(thinkingConfig({})).toEqual({ thinkingLevel: "low" });
					for (const reasoning of ["minimal", "low"] as const) {
						expect(thinkingConfig({ reasoning })).toEqual({ thinkingLevel: "low", includeThoughts: true });
					}
					expect(thinkingConfig({ reasoning: "medium" })).toEqual({
						thinkingLevel: "medium",
						includeThoughts: true,
					});
					expect(thinkingConfig({ reasoning: "xhigh" })).toEqual({
						thinkingLevel: xhigh ? "xhigh" : "high",
						includeThoughts: true,
					});
				}
				for (const id of gemma4Ids) {
					const generated = catalog[provider]?.[id];
					expect(Value.Check(Model.Info, generated)).toBe(true);
					if (!generated) throw new Error(`Missing generated model ${provider}/${id}`);
					expect(generated.compat?.supportsThinkingLevel).toBe(true);
					expect(generated.thinkingBudgets).toBeUndefined();
					expect(generated.thinkingLevelMap).toEqual({
						off: null,
						minimal: "minimal",
						low: null,
						medium: null,
						high: "high",
					});
					expect(Model.getSupportedThinkingLevels(generated)).toEqual(["minimal", "high"]);
					const thinkingConfig = (options: Parameters<typeof Thinking.resolvePlan>[2]) =>
						Thinking.reasoningProviderOptions(
							generated,
							Thinking.resolvePlan(generated, { messages: [] }, options),
						)[provider]?.thinkingConfig;
					// Gemma 4 rejects low and medium: the clamp walks up to high.
					expect(thinkingConfig({})).toEqual({ thinkingLevel: "minimal" });
					expect(thinkingConfig({ reasoning: "minimal" })).toEqual({
						thinkingLevel: "minimal",
						includeThoughts: true,
					});
					for (const reasoning of ["low", "medium", "high", "xhigh"] as const) {
						expect(thinkingConfig({ reasoning })).toEqual({ thinkingLevel: "high", includeThoughts: true });
					}
				}
			}
		} finally {
			if (configuredModelsDevPath === undefined) delete process.env.CODEWORK_MODELS_DEV_FILE;
			else process.env.CODEWORK_MODELS_DEV_FILE = configuredModelsDevPath;
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("buildCatalog from recorded sources", () => {
	// models.dev's OpenAI and Anthropic providers from its v2 API, recorded 2026-12-05 in its key
	// order (the first cache write price is the default TTL), and a slice of OpenRouter's listing
	// recorded 2026-10-18. The artifact is the catalog those sources produce: re-run with -u after a
	// deliberate generator change and review its diff.
	it("builds OpenAI, Codex, Anthropic, and OpenRouter", async () => {
		const fixture = (name: string) => readFile(new URL(`./fixtures/modelgen/${name}`, import.meta.url), "utf8");
		const catalog = buildCatalog({
			modelsDev: JSON.parse(await fixture("models.dev.json")),
			openRouter: JSON.parse(await fixture("openrouter.json")),
		});

		expect(Object.keys(catalog)).toEqual(["anthropic", "openai", "openai-codex", "openrouter"]);
		for (const models of Object.values(catalog)) {
			for (const model of Object.values(models ?? {})) expect(Value.Check(Model.Info, model)).toBe(true);
		}
		await expect(`${JSON.stringify(catalog, null, 2)}\n`).toMatchFileSnapshot("./__artifacts__/modelgen.json");
	});

	it("leaves out deprecated OpenAI models and non-Responses chat models", () => {
		const catalog = buildCatalog({
			modelsDev: {
				openai: modelsDevProvider("openai", [
					gpt("gpt-6-luna"),
					gpt("gpt-audio", { protocol: "chat-completions" }),
					gpt("gpt-4o", { reasoning: false, status: "deprecated" }),
					gpt("gpt-4o-mini", { reasoning: false, status: "deprecated" }),
					gpt("gpt-4.1", { reasoning: false, status: "deprecated" }),
					gpt("gpt-4.1-mini", { reasoning: false, status: "deprecated" }),
				]),
			},
		});

		expect(Object.keys(catalog.openai ?? {})).toEqual(["gpt-6-luna"]);
	});

	it("marks the Anthropic models that take system messages and tools mid-conversation", () => {
		const ids = ["claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-2", "claude-sonnet-4-6"];
		const catalog = buildCatalog({
			modelsDev: { anthropic: anthropicProvider(ids.map((id) => claude(id, { cost: { input: 10, output: 50 } }))) },
		});
		for (const id of ["claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-2"]) {
			expect(catalog.anthropic?.[id]?.compat).toMatchObject({
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
			});
		}
		expect(catalog.anthropic?.["claude-sonnet-4-6"]?.compat?.supportsMidConvoSystemMessages).toBeUndefined();
	});

	it("marks the models that take thinking level changes in the conversation", () => {
		const marked = [
			"claude-opus-5",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
			"claude-fable-5-1",
			"claude-fable-5-2",
			"claude-mythos-5-2",
			"claude-opus-5-5-20261101",
		];
		const unmarked = ["claude-fable-5", "claude-opus-4-8", "claude-sonnet-5", "claude-sonnet-4-6"];
		const gpt6 = [
			"gpt-6-astra",
			"gpt-6-luna",
			"gpt-6-sol",
			"gpt-6.1-sol",
			"gpt-6.1-terra",
			"gpt-6.2-astra",
			"gpt-6.2-sol",
			"gpt-6.3-astra",
		];
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: anthropicProvider([...marked, ...unmarked].map((id) => claude(id))),
				"google-vertex": modelsDevProvider("google-vertex", [
					claude("claude-fable-5-1@default", {
						sdk: "@ai-sdk/google-vertex/anthropic",
						baseUrl: VERTEX_ANTHROPIC_URL,
					}),
				]),
				openai: openAIProvider([...gpt6, "gpt-6.2-sol-healthcare", "gpt-5.6-luna"].map((id) => gpt(id))),
			},
		});

		for (const id of [...marked, ...unmarked]) {
			expect(catalog.anthropic?.[id]?.compat?.supportsMidConvoEffort, id).toBe(marked.includes(id) || undefined);
		}
		// Temperature goes out with the flag, Fable included.
		for (const id of marked) expect(catalog.anthropic?.[id]?.compat?.supportsTemperature, id).toBe(false);
		expect(catalog.anthropic?.["claude-fable-5"]?.compat?.supportsTemperature).toBe(false);
		expect(catalog["google-vertex"]?.["claude-fable-5-1@default"]?.compat?.supportsMidConvoEffort).toBe(undefined);
		for (const id of gpt6) {
			expect(catalog.openai?.[id]?.compat?.supportsMidConvoEffort, id).toBe(true);
			expect(catalog["openai-codex"]?.[id]?.compat?.supportsMidConvoEffort, id).toBe(true);
		}
		for (const id of ["gpt-6.2-sol-healthcare", "gpt-5.6-luna"]) {
			expect(catalog.openai?.[id]?.compat?.supportsMidConvoEffort, id).toBeUndefined();
		}
	});

	it("forces adaptive thinking on Mythos, leaves temperature out on Sonnet 5 and Fable 5, and exposes only max on Opus 4.6", () => {
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: anthropicProvider([
					claude("claude-mythos-5-2"),
					claude("claude-mythos-5"),
					claude("claude-fable-5"),
					claude("claude-sonnet-5"),
					claude("claude-sonnet-5-20260801"),
					claude("claude-sonnet-4-6", { toggle: true }),
					claude("claude-opus-4-6", { toggle: true }),
					claude("claude-future", { temperature: false }),
				]),
			},
		});
		expect(catalog.anthropic?.["claude-mythos-5-2"]?.compat?.forceAdaptiveThinking).toBe(true);
		for (const id of [
			"claude-sonnet-5",
			"claude-sonnet-5-20260801",
			"claude-fable-5",
			"claude-mythos-5",
			"claude-future",
		]) {
			expect(catalog.anthropic?.[id]?.compat?.supportsTemperature, id).toBe(false);
		}
		expect(catalog.anthropic?.["claude-sonnet-4-6"]?.compat?.supportsTemperature).toBeUndefined();
		expect(catalog.anthropic?.["claude-opus-4-6"]?.thinkingLevelMap).toEqual({ max: "max" });
	});

	it("marks GPT-6.2 and GPT-6.3 as taking mid-conversation developer messages on OpenAI", () => {
		const ids = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-sol-healthcare"];
		const catalog = buildCatalog({
			modelsDev: {
				openai: openAIProvider(ids.map((id) => gpt(id))),
			},
		});
		for (const id of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
			expect(catalog.openai?.[id]?.compat?.supportsMidConvoSystemMessages, id).toBe(true);
		}
		expect(catalog.openai?.["gpt-6.2-sol-healthcare"]?.compat?.supportsMidConvoSystemMessages).toBeUndefined();
	});

	it("gives GPT-6.1 Terra, GPT-6.2, and GPT-6.3 the GPT-6 levels without models.dev's efforts", () => {
		const ids = ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"];
		const catalog = buildCatalog({
			modelsDev: {
				openai: openAIProvider([...ids.map((id) => gpt(id)), gpt("gpt-5.6-cyber")]),
			},
		});
		for (const id of ids) {
			expect(catalog.openai?.[id]?.thinkingLevelMap, id).toEqual({
				off: id === "gpt-6.1-terra" ? "none" : null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: "max",
			});
		}
		expect(catalog.openai?.["gpt-5.6-cyber"]?.thinkingLevelMap).toMatchObject({
			off: "none",
			minimal: null,
			xhigh: "xhigh",
			max: "max",
		});
	});

	it("caps GPT-6.1 Terra, GPT-6.2, and GPT-6.3 at the short context on OpenAI and serves them on Codex", () => {
		const ids = ["gpt-5.3-codex-spark", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"];
		const catalog = buildCatalog({
			modelsDev: {
				openai: openAIProvider(
					ids.map((id) =>
						gpt(id, {
							cost: { input: 2, output: 10, cacheRead: 0.1 },
							limit: { context: 1_050_000, output: 200_000 },
						}),
					),
				),
			},
		});
		for (const id of ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
			expect(catalog.openai?.[id], id).toMatchObject({
				contextWindow: 272_000,
				maxTokens: 128_000,
				cost: { input: 2, output: 10, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15 }] },
			});
		}

		// The Codex backend rejects Spark for ChatGPT accounts with model_not_found.
		expect(Object.keys(catalog["openai-codex"] ?? {}).sort()).toEqual([
			"gpt-6.1-terra",
			"gpt-6.2-astra",
			"gpt-6.2-sol",
			"gpt-6.3-astra",
		]);
		for (const [id, contextWindow] of [
			["gpt-6.1-terra", 500_000],
			["gpt-6.2-astra", 272_000],
			["gpt-6.2-sol", 500_000],
			["gpt-6.3-astra", 272_000],
		] as const) {
			const model = catalog["openai-codex"]?.[id];
			expect(model, id).toMatchObject({ contextWindow, maxTokens: 128_000 });
			expect(model?.compat, id).toEqual({
				supportsOpenAIGrammarTools: true,
				supportsMidConvoSystemMessages: true,
				supportsToolSearch: true,
				supportsAdditionalTools: true,
				supportsMidConvoEffort: true,
			});
			expect(model?.thinkingLevelMap, id).toEqual({
				off: id === "gpt-6.1-terra" ? "none" : null,
				minimal: "low",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: "max",
			});
		}
	});

	it("marks OpenRouter inception/mercury-2 off unsupported so tool calling stays enabled", () => {
		const catalog = buildCatalog({
			modelsDev: {},
			openRouter: {
				data: [
					{
						id: "inception/mercury-2",
						supported_parameters: ["tools", "reasoning"],
						reasoning: { mandatory: false, supported_efforts: ["high", "medium", "low", "none"] },
					},
					{
						id: "openai/gpt-6-luna",
						supported_parameters: ["tools", "reasoning"],
						reasoning: { mandatory: false, supported_efforts: ["max", "xhigh", "high", "medium", "low", "none"] },
					},
				],
			},
		});
		expect(catalog.openrouter?.["inception/mercury-2"]?.thinkingLevelMap).toMatchObject({
			off: null,
			low: "low",
			medium: "medium",
			high: "high",
		});
		expect(catalog.openrouter?.["openai/gpt-6-luna"]?.thinkingLevelMap).toMatchObject({
			off: "none",
			minimal: null,
			low: "low",
			max: "max",
		});
	});

	// Hosts list no thinking toggle on any Claude model, so Anthropic's own entry decides "off".
	it("takes Claude thinking off support from Anthropic's own models.dev entry on every host", () => {
		const effort = ["low", "medium", "high", "xhigh", "max"];
		const host = (sdk: string, baseUrl: string) => (id: string, toggle: boolean, canonical?: string) =>
			claude(id, {
				sdk,
				baseUrl,
				effort,
				toggle,
				cost: { input: 5, output: 25 },
				...(canonical ? { canonical } : {}),
			});
		const onAnthropic = host("@ai-sdk/anthropic", "https://api.anthropic.com/v1");
		const onCopilot = host("@ai-sdk/anthropic", "https://api.githubcopilot.com/v1");
		const onVertex = host("@ai-sdk/google-vertex/anthropic", VERTEX_ANTHROPIC_URL);
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: anthropicProvider([
					onAnthropic("claude-opus-5-5", false),
					onAnthropic("claude-fable-5-2", false),
					onAnthropic("claude-haiku-5-5", true),
					onAnthropic("claude-sonnet-5", true),
				]),
				"github-copilot": modelsDevProvider("github-copilot", [
					onCopilot("claude-opus-5.5", false, "anthropic/claude-opus-5-5"),
					onCopilot("claude-fable-5.2", false, "anthropic/claude-fable-5-2"),
					onCopilot("claude-haiku-5.5", false, "anthropic/claude-haiku-5-5"),
					onCopilot("claude-sonnet-5", false),
				]),
				"google-vertex": modelsDevProvider("google-vertex", [
					onVertex("claude-opus-5-5@default", false, "anthropic/claude-opus-5-5"),
					onVertex("claude-haiku-5-5@default", false, "anthropic/claude-haiku-5-5"),
				]),
			},
			openRouter: {
				data: ["anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"].map((id) => ({
					id,
					supported_parameters: ["tools", "reasoning"],
					reasoning: { mandatory: false, supported_efforts: ["max", "xhigh", "high", "medium", "low", "none"] },
				})),
			},
		});
		const offers = (provider: string, id: string) => {
			const model = catalog[provider]?.[id];
			if (!model) throw new Error(`Missing generated model ${provider}/${id}`);
			return Model.getSupportedThinkingLevels(model).includes("off");
		};

		for (const [provider, id] of [
			["anthropic", "claude-opus-5-5"],
			["anthropic", "claude-fable-5-2"],
			["github-copilot", "claude-opus-5.5"],
			["github-copilot", "claude-fable-5.2"],
			["google-vertex", "claude-opus-5-5@default"],
			["openrouter", "anthropic/claude-opus-5.5"],
		] as const) {
			expect(offers(provider, id), `${provider}/${id}`).toBe(false);
		}
		for (const [provider, id] of [
			["anthropic", "claude-haiku-5-5"],
			["anthropic", "claude-sonnet-5"],
			["github-copilot", "claude-haiku-5.5"],
			["github-copilot", "claude-sonnet-5"],
			["google-vertex", "claude-haiku-5-5@default"],
			["openrouter", "anthropic/claude-haiku-5.5"],
		] as const) {
			expect(offers(provider, id), `${provider}/${id}`).toBe(true);
		}
	});

	it("marks OpenAI promptCacheOptions support from models.dev cache metadata on direct and proxied providers", () => {
		const explicitCache = { implicit: { min_tokens: 1024 }, explicit: { ttl: ["30m", "12h"], min_tokens: 1024 } };
		const implicitOnly = { implicit: { ttl: ["24h"], min_tokens: 1024 } };
		const proxied = (id: string, extra: Partial<ModelsDevSpec> = {}) =>
			gpt(id, { baseUrl: "https://proxy.example.com/v1", ...extra });
		const catalog = buildCatalog({
			modelsDev: {
				openai: openAIProvider([
					gpt("gpt-5.6-luna", { cache: explicitCache }),
					gpt("gpt-6-luna", { cache: explicitCache }),
					gpt("gpt-daybreak-red-latest", { canonical: "openai/gpt-5.6-cyber", cache: explicitCache }),
					gpt("gpt-5.4", { cache: implicitOnly }),
					gpt("gpt-5.5-pro", { cache: false }),
					// Absent cache metadata falls back to model ID version detection.
					gpt("gpt-6.3-astra"),
					gpt("gpt-5.3-codex"),
				]),
				neon: modelsDevProvider("neon", [
					proxied("neon/gpt-5-6-luna", { canonical: "openai/gpt-5.6-luna" }),
					proxied("neon/daybreak-alias", { canonical: "openai/gpt-daybreak-red-latest" }),
					proxied("neon/gpt-5-4", { canonical: "openai/gpt-5.4" }),
					proxied("neon/explicit-cache-model", { cache: explicitCache }),
					proxied("neon/gpt-5-6-uncanonical"),
				]),
				"github-copilot": modelsDevProvider("github-copilot", [
					gpt("gpt-5.6-luna", { baseUrl: "https://api.githubcopilot.com", cache: explicitCache }),
					gpt("gpt-5.4", { baseUrl: "https://api.githubcopilot.com", cache: implicitOnly }),
				]),
			},
		});

		for (const id of ["gpt-5.6-luna", "gpt-6-luna", "gpt-daybreak-red-latest", "gpt-6.3-astra"]) {
			expect(catalog.openai?.[id]?.compat?.supportsPromptCacheOptions, `openai/${id}`).toBe(true);
		}
		for (const id of ["gpt-5.4", "gpt-5.5-pro", "gpt-5.3-codex"]) {
			expect(catalog.openai?.[id]?.compat?.supportsPromptCacheOptions, `openai/${id}`).toBe(false);
		}
		for (const id of [
			"neon/gpt-5-6-luna",
			"neon/daybreak-alias",
			"neon/explicit-cache-model",
			"neon/gpt-5-6-uncanonical",
		]) {
			expect(catalog.neon?.[id]?.compat?.supportsPromptCacheOptions, `neon/${id}`).toBe(true);
		}
		expect(catalog.neon?.["neon/gpt-5-4"]?.compat?.supportsPromptCacheOptions).toBe(false);

		// Codex and Copilot use their own protocols and only send prompt_cache_key.
		for (const model of Object.values(catalog["openai-codex"] ?? {})) {
			expect(model.compat?.supportsPromptCacheOptions, `openai-codex/${model.id}`).toBeUndefined();
		}
		for (const model of Object.values(catalog["github-copilot"] ?? {})) {
			expect(model.compat?.supportsPromptCacheOptions, `github-copilot/${model.id}`).toBeUndefined();
		}
	});

	it("applies Claude 5.6 metadata across Anthropic, Vertex Anthropic, and GitHub Copilot", () => {
		const effort = ["low", "medium", "high", "xhigh", "max"];
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: anthropicProvider(
					["claude-opus-5-6", "claude-sonnet-5-6"].map((id) => claude(id, { toggle: true })),
				),
				"google-vertex": modelsDevProvider(
					"google-vertex",
					["claude-opus-5-6@default", "claude-sonnet-5-6@default"].map((id) =>
						claude(id, { sdk: "@ai-sdk/google-vertex/anthropic", baseUrl: VERTEX_ANTHROPIC_URL }),
					),
				),
				"github-copilot": modelsDevProvider(
					"github-copilot",
					["claude-opus-5.6", "claude-sonnet-5.6"].map((id) =>
						claude(id, {
							baseUrl: "https://api.githubcopilot.com/v1",
							effort,
							limit: { context: 400_000, output: 128_000 },
						}),
					),
				),
			},
		});
		const levels = { minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
		const fullCompat = {
			forceAdaptiveThinking: true,
			supportsTemperature: false,
			supportsMidConvoSystemMessages: true,
			supportsAdditionalTools: true,
			supportsMidConvoEffort: true,
		};
		for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
			expect(catalog.anthropic?.[id], id).toMatchObject({ compat: fullCompat, thinkingLevelMap: levels });
		}
		for (const id of ["claude-opus-5-6@default", "claude-sonnet-5-6@default"]) {
			const model = catalog["google-vertex"]?.[id];
			expect(model, id).toMatchObject({
				compat: { forceAdaptiveThinking: true, supportsTemperature: false },
				thinkingLevelMap: levels,
			});
			expect(model?.compat?.supportsMidConvoSystemMessages, id).toBeUndefined();
			expect(model?.compat?.supportsMidConvoEffort, id).toBeUndefined();
		}
		for (const id of ["claude-opus-5.6", "claude-sonnet-5.6"]) {
			expect(catalog["github-copilot"]?.[id], id).toMatchObject({
				api: { method: "messages" },
				contextWindow: 1_000_000,
				compat: fullCompat,
				thinkingLevelMap: levels,
			});
		}
	});
});

describe("generateModels refetch", () => {
	it("reads models.dev again on every call, for a process that regenerates", async () => {
		const directory = await mkdtemp(join(tmpdir(), "aikit-modelgen-"));
		const modelsDevPath = join(directory, "modelsdev.json");
		const outputPath = join(directory, "models.gen.json");
		const configuredModelsDevPath = process.env.CODEWORK_MODELS_DEV_FILE;
		const provider = (id: string) =>
			modelsDevProvider(id, [claude("claude-test", { name: "Claude Test", reasoning: false, input: ["text"] })]);
		try {
			process.env.CODEWORK_MODELS_DEV_FILE = modelsDevPath;
			await writeFile(modelsDevPath, JSON.stringify({ first: provider("first") }));
			await generateModels({ path: outputPath });
			expect(Object.keys(await ModelCatalog.load(outputPath))).toContain("first");

			await writeFile(modelsDevPath, JSON.stringify({ second: provider("second") }));
			await generateModels({ path: outputPath });
			const catalog = await ModelCatalog.load(outputPath);
			expect(Object.keys(catalog)).toContain("second");
			expect(Object.keys(catalog)).not.toContain("first");
		} finally {
			if (configuredModelsDevPath === undefined) delete process.env.CODEWORK_MODELS_DEV_FILE;
			else process.env.CODEWORK_MODELS_DEV_FILE = configuredModelsDevPath;
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("githubCopilotApiMethod", () => {
	it("routes Claude 4.x/5.x to Anthropic Messages", () => {
		for (const id of ["claude-haiku-4.5", "claude-sonnet-5", "claude-opus-4.8", "claude-opus-5"]) {
			expect(githubCopilotApiMethod(id)).toBe(Model.APIMethodEnum.messages);
		}
	});

	it("routes GPT-5+, Grok, OSWE, and MAI to Responses", () => {
		for (const id of [
			"gpt-5.4",
			"gpt-5-mini",
			"gpt-6-astra",
			"grok-4.6",
			"oswe-vscode-prime",
			"mai-code-1.1-flash",
		]) {
			expect(githubCopilotApiMethod(id)).toBe(Model.APIMethodEnum.responses);
		}
	});
});

describe("githubCopilotBuiltInModels", () => {
	it("rewrites the models.dev provider onto the bundled Copilot provider", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		for (const model of Object.values(models)) {
			expect(Value.Check(Model.Info, model)).toBe(true);
			expect(model.protocol).toBe(Model.KnownProviderEnum.githubCopilot);
			expect(model.provider.id).toBe("github-copilot");
			expect(model.provider.env).toEqual(["COPILOT_GITHUB_TOKEN"]);
			expect(model.npm).toBe("@codeworksh/ai-sdk-github-copilot");
			expect(model.baseUrl).toBe("https://api.githubcopilot.com");
			expect(model.api?.url).toBe("https://api.githubcopilot.com");
			expect(model.providerOptionsKey).toBe("github-copilot");
			expect(model.headers?.["Copilot-Integration-Id"]).toBe("vscode-chat");
		}
	});

	it("marks strict tools supported on every Copilot route", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		const methods = new Set(Object.values(models).map((model) => model.api?.method));
		expect(methods).toEqual(new Set(["chat", "messages", "responses"]));
		for (const model of Object.values(models)) {
			expect(model.compat?.supportsStrictMode, model.id).toBe(true);
		}
	});

	it("marks adaptive Claude and in-place tool support for Responses models", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		const claude = models["claude-opus-4.8"]!;
		expect(claude.compat?.forceAdaptiveThinking).toBe(true);
		expect(claude.thinkingLevelMap).toMatchObject({ minimal: "low", xhigh: "xhigh", max: "max" });

		for (const id of ["gpt-5.6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
			expect(models[id]?.compat, id).toMatchObject({
				supportsOpenAIGrammarTools: true,
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
			});
		}
	});

	// GPT-5.5 and older namespace tools loaded mid-conversation and reject replayed calls without
	// the namespace, so history from another model fails there with 400.
	it("declares GPT-5.4 tools top-level and keeps its mid-conversation developer messages", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		const gpt = models["gpt-5.4"]!;
		expect(gpt.providerOptions?.["github-copilot"]).toBeUndefined();
		expect(gpt.compat).toMatchObject({ supportsOpenAIGrammarTools: true, supportsMidConvoSystemMessages: true });
		expect(gpt.compat?.supportsAdditionalTools).toBeUndefined();
		expect(gpt.thinkingLevelMap).toMatchObject({ off: "none", minimal: "low", xhigh: "xhigh", max: null });
	});

	it("marks the Claude models that take system messages and tools mid-conversation on /v1/messages", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		for (const id of ["claude-opus-4.8", "claude-fable-5.2"]) {
			expect(models[id]?.api?.method).toBe("messages");
			expect(models[id]?.compat).toMatchObject({
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
			});
		}
		expect(models["claude-sonnet-5"]?.api?.method).toBe("messages");
		expect(models["claude-sonnet-5"]?.compat?.supportsMidConvoSystemMessages).toBeUndefined();
		expect(models["claude-sonnet-5"]?.compat?.supportsAdditionalTools).toBeUndefined();
	});

	it("marks the models that take thinking level changes in the conversation", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["claude-fable-5.2"]?.compat).toMatchObject({
			supportsMidConvoEffort: true,
			supportsTemperature: false,
		});
		for (const id of ["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
			expect(models[id]?.api?.method).toBe("responses");
			expect(models[id]?.compat?.supportsMidConvoEffort, id).toBe(true);
		}
		for (const id of ["claude-opus-4.8", "claude-sonnet-5"]) {
			expect(models[id]?.compat?.supportsMidConvoEffort, id).toBeUndefined();
		}
	});

	it("leaves out deprecated models, including those only Copilot reports deprecated, and non-chat models", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["gpt-4o"]).toBeUndefined();
		expect(models["gpt-realtime-2"]).toBeUndefined();
		expect(models["claude-sonnet-4.6"]).toBeUndefined();
		expect(models["claude-sonnet-5"]).toBeDefined();
	});

	it("scopes Copilot off and minimal levels to listed efforts and narrow overrides", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["gpt-6.1-terra"]?.thinkingLevelMap).toEqual({
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		expect(models["gpt-6.2-sol"]?.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		expect(models["gpt-6.3-astra"]?.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		// gpt-5.3-codex omits "none" in Copilot metadata; GPT-5* keeps the narrow minimal -> low alias.
		expect(models["gpt-5.3-codex"]?.thinkingLevelMap).toEqual({
			off: null,
			minimal: "low",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		});
		// Claude 5.5 keeps minimal: null while Claude Opus 4.8 keeps its narrow minimal -> low override.
		expect(models["claude-opus-5.5"]?.thinkingLevelMap?.minimal).toBeNull();
		expect(models["claude-opus-4.8"]?.thinkingLevelMap?.minimal).toBe("low");
		expect(models["gemini-3.6-flash"]?.thinkingLevelMap?.minimal).toBe("minimal");
	});

	it("marks Copilot Responses models outside OpenAI's list that take mid-conversation system messages", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["mai-code-2"]?.api?.method).toBe("responses");
		expect(models["mai-code-2"]?.compat?.supportsMidConvoSystemMessages).toBe(true);
		expect(models["mai-code-2"]?.compat?.supportsAdditionalTools).toBeUndefined();
	});

	it("marks Chat Completions models that list efforts as taking reasoning_effort", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["gemini-4-argon"]).toMatchObject({
			api: { method: "chat" },
			compat: { supportsReasoningEffort: true },
			thinkingLevelMap: {
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: null,
				max: null,
			},
		});
		expect(models["kimi-k3"]).toMatchObject({
			compat: { supportsReasoningEffort: true },
			thinkingLevelMap: {
				off: "none",
				minimal: null,
				low: "low",
				medium: null,
				high: "high",
				xhigh: null,
				max: "max",
			},
		});
		expect(models["chat-without-efforts"]?.api?.method).toBe("chat");
		expect(models["chat-without-efforts"]?.compat?.supportsReasoningEffort).toBeUndefined();
		for (const id of ["claude-opus-4.8", "gpt-5.4"]) {
			expect(models[id]?.compat?.supportsReasoningEffort).toBeUndefined();
		}
	});

	it("does not carry dead overrides for models upstream no longer lists", () => {
		const provider = modelsDevProvider(
			"github-copilot",
			[
				modelsDevModel("claude-fable-5", {
					sdk: "@ai-sdk/anthropic",
					baseUrl: "https://api.githubcopilot.com/v1",
					limit: { context: 200_000, output: 64_000 },
				}),
				modelsDevModel("claude-opus-5", {
					sdk: "@ai-sdk/anthropic",
					baseUrl: "https://api.githubcopilot.com/v1",
					limit: { context: 200_000, output: 64_000 },
					effort: ["low", "medium", "high"],
				}),
				modelsDevModel("mai-code-1.1-flash", {
					sdk: "@ai-sdk/openai",
					baseUrl: "https://api.githubcopilot.com",
					limit: { context: 200_000, output: 64_000 },
				}),
			],
			{ name: "GitHub Copilot", env: ["GITHUB_TOKEN"] },
		);
		const models = githubCopilotBuiltInModels(provider);
		expect(models["claude-fable-5"]?.contextWindow).toBe(200_000);
		expect(models["claude-opus-5"]?.contextWindow).toBe(200_000);
		expect(models["mai-code-1.1-flash"]?.compat?.supportsMidConvoSystemMessages).toBeUndefined();
	});
});

describe("Google catalog flags and rolling aliases", () => {
	const GEMINI_3_FLAGS = {
		supportsThinkingLevel: true,
		supportsStrictMode: true,
		supportsMultimodalToolResults: true,
		requiresThoughtSignatures: true,
	};
	const GEMINI_2_5_FLAGS = {
		supportsThinkingLevel: false,
		supportsStrictMode: false,
		supportsMultimodalToolResults: false,
		requiresThoughtSignatures: false,
	};
	const googleUrls = {
		google: "https://generativelanguage.googleapis.com/v1beta",
		"google-vertex":
			"https://${GOOGLE_VERTEX_ENDPOINT}/v1beta1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}",
	} as const;

	it("derives Gemini API flags from models.dev efforts for versionless models and rolling aliases", () => {
		const catalog = buildCatalog({
			modelsDev: Object.fromEntries(
				Object.entries(googleUrls).map(([providerId, baseUrl]) => {
					const m = (id: string, extra: Partial<ModelsDevSpec> = {}) =>
						modelsDevModel(id, { sdk: `@ai-sdk/${providerId}`, baseUrl, ...extra });
					return [
						providerId,
						modelsDevProvider(providerId, [
							m("gemini-helium", {
								effort: ["minimal", "low", "medium", "high", "xhigh"],
								cost: { input: 1.5, output: 7.5 },
							}),
							m("gemini-pro-latest", {
								effort: ["low", "medium", "high"],
								cost: { input: 2, output: 12 },
							}),
							m("gemini-flash-latest", {
								effort: ["low", "medium", "high"],
								cost: { input: 1.5, output: 7.5 },
							}),
							m("gemini-flash-lite-latest", {
								effort: ["minimal", "low", "medium", "high"],
								cost: { input: 0.3, output: 2.5 },
							}),
							m("gemini-robotics-er-2-preview", {
								effort: ["minimal", "low", "medium", "high"],
								cost: { input: 1, output: 5 },
							}),
							m("gemini-3.9-flash"),
							m("gemini-2.5-flash", { toggle: true, cost: { input: 0.3, output: 2.5 } }),
							m("gemma-4-31b-it", { toggle: true }),
						]),
					];
				}),
			),
		});

		for (const providerId of ["google", "google-vertex"] as const) {
			const models = catalog[providerId]!;
			for (const id of [
				"gemini-helium",
				"gemini-pro-latest",
				"gemini-flash-latest",
				"gemini-flash-lite-latest",
				"gemini-robotics-er-2-preview",
				"gemini-3.9-flash",
			]) {
				expect(models[id]?.compat, `${providerId}/${id}`).toEqual(GEMINI_3_FLAGS);
				expect(models[id]?.thinkingBudgets, `${providerId}/${id}`).toBeUndefined();
			}

			expect(models["gemini-helium"]?.thinkingLevelMap).toEqual({
				off: null,
				minimal: "minimal",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: null,
			});
			// Rolling aliases come straight from their own models.dev entries (levels and prices).
			expect(models["gemini-flash-latest"]?.thinkingLevelMap?.minimal).toBeNull();
			expect(models["gemini-flash-latest"]?.cost).toMatchObject({ input: 1.5, output: 7.5 });
			expect(models["gemini-flash-lite-latest"]?.thinkingLevelMap?.minimal).toBe("minimal");
			expect(models["gemini-flash-lite-latest"]?.cost).toMatchObject({ input: 0.3, output: 2.5 });
			expect(models["gemini-pro-latest"]?.thinkingLevelMap?.minimal).toBeNull();
			expect(models["gemini-pro-latest"]?.cost).toMatchObject({ input: 2, output: 12 });

			expect(models["gemini-2.5-flash"]?.compat).toEqual(GEMINI_2_5_FLAGS);
			expect(models["gemini-2.5-flash"]?.thinkingBudgets).toEqual({
				minimal: 128,
				low: 2048,
				medium: 8192,
				high: 24576,
			});
			// Gemma 4 takes thinking levels but is not a Gemini model.
			expect(models["gemma-4-31b-it"]?.compat).toEqual({
				supportsThinkingLevel: true,
				supportsStrictMode: false,
				supportsMultimodalToolResults: false,
				requiresThoughtSignatures: false,
			});
		}
	});

	it("does not hardcode rolling aliases when models.dev lists no efforts for them", () => {
		const catalog = buildCatalog({
			modelsDev: {
				google: modelsDevProvider("google", [
					modelsDevModel("gemini-flash-latest", {
						sdk: "@ai-sdk/google",
						baseUrl: googleUrls.google,
						cost: { input: 0.3, output: 2.5 },
					}),
				]),
			},
		});
		expect(catalog.google?.["gemini-flash-latest"]?.compat).toEqual(GEMINI_2_5_FLAGS);
	});
});
