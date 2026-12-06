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

function copilotModelsDevProvider(): Parameters<typeof githubCopilotBuiltInModels>[0] {
	const base = {
		family: "test",
		attachment: true,
		tool_call: true,
		temperature: true,
		release_date: "2026-01-01",
		last_updated: "2026-01-01",
		modalities: { input: ["text", "image"], output: ["text"] },
		open_weights: false,
		cost: { input: 1, output: 4 },
		limit: { context: 400_000, output: 128_000 },
	};
	return {
		id: "github-copilot",
		name: "GitHub Copilot",
		env: ["GITHUB_TOKEN"],
		npm: "@ai-sdk/openai-compatible",
		api: "https://api.githubcopilot.com",
		models: {
			"claude-opus-4.8": {
				...base,
				id: "claude-opus-4.8",
				name: "Claude Opus 4.8",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
			},
			"claude-fable-5.2": {
				...base,
				id: "claude-fable-5.2",
				name: "Claude Fable 5.2",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
			},
			"claude-sonnet-5": {
				...base,
				id: "claude-sonnet-5",
				name: "Claude Sonnet 5",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
			},
			// Copilot rejects it as deprecated; models.dev does not mark it.
			"claude-sonnet-4.6": {
				...base,
				id: "claude-sonnet-4.6",
				name: "Claude Sonnet 4.6",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "max"] }],
			},
			"gpt-5.4": {
				...base,
				id: "gpt-5.4",
				name: "GPT-5.4",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }],
			},
			"gpt-5.6-luna": {
				...base,
				id: "gpt-5.6-luna",
				name: "GPT-5.6 Luna",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
			},
			"gpt-6.1-terra": {
				...base,
				id: "gpt-6.1-terra",
				name: "GPT-6.1 Terra",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
			},
			"gpt-6.2-sol": {
				...base,
				id: "gpt-6.2-sol",
				name: "GPT-6.2 Sol",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
			},
			"gemini-3.6-flash": {
				...base,
				id: "gemini-3.6-flash",
				name: "Gemini 3.6 Flash",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high"] }],
			},
			"gemini-4-argon": {
				...base,
				id: "gemini-4-argon",
				name: "Gemini 4 Argon",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
			},
			"kimi-k3": {
				...base,
				id: "kimi-k3",
				name: "Kimi K3",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
			},
			"mai-code-2": {
				...base,
				id: "mai-code-2",
				name: "MAI-Code-2",
				reasoning: true,
				reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
			},
			"chat-without-efforts": {
				...base,
				id: "chat-without-efforts",
				name: "Chat Without Efforts",
				reasoning: true,
			},
			"gpt-5-chat-latest": {
				...base,
				id: "gpt-5-chat-latest",
				name: "GPT-5 Chat Latest",
				reasoning: false,
			},
			deprecated: {
				...base,
				id: "gpt-4o",
				name: "GPT-4o",
				reasoning: false,
				status: "deprecated",
			},
		},
	};
}

describe("generateModels", () => {
	it("generates supported provider models and merges explicit Codex models", async () => {
		const directory = await mkdtemp(join(tmpdir(), "aikit-modelgen-"));
		const modelsDevPath = join(directory, "modelsdev.json");
		const outputPath = join(directory, "models.gen.json");
		const configuredModelsDevPath = process.env.CODEWORK_MODELS_DEV_FILE;
		const supportedModel = {
			id: "claude-test",
			name: "Claude Test",
			family: "claude",
			attachment: true,
			reasoning: true,
			tool_call: true,
			temperature: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image", "audio"], output: ["text"] },
			open_weights: false,
			cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
			limit: { context: 200_000, output: 8_192 },
		};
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
		const googleProviders = Object.fromEntries(
			["google", "google-vertex"].map((id) => [
				id,
				{
					id,
					name: id,
					env: [],
					npm: `@ai-sdk/${id}`,
					models: {
						...Object.fromEntries(
							googleIds.map((modelId) => [modelId, { ...supportedModel, id: modelId, name: modelId }]),
						),
						"gemini-2.5-pro": {
							...supportedModel,
							id: "gemini-2.5-pro",
							name: "gemini-2.5-pro",
							status: "deprecated",
						},
						...Object.fromEntries(
							Object.entries(gemini4Efforts).map(([modelId, values]) => [
								modelId,
								{
									...supportedModel,
									id: modelId,
									name: modelId,
									reasoning_options: [{ type: "effort", values }],
								},
							]),
						),
						...Object.fromEntries(
							gemma4Ids.map((modelId) => [
								modelId,
								{ ...supportedModel, id: modelId, name: modelId, reasoning_options: [{ type: "toggle" }] },
							]),
						),
					},
				},
			]),
		);

		try {
			await writeFile(
				modelsDevPath,
				JSON.stringify({
					...googleProviders,
					anthropic: {
						id: "anthropic",
						name: "Anthropic",
						env: ["ANTHROPIC_API_KEY"],
						npm: "@ai-sdk/anthropic",
						api: "https://api.anthropic.com/v1",
						models: {
							"claude-test": supportedModel,
							"claude-without-tools": {
								...supportedModel,
								id: "claude-without-tools",
								name: "Claude Without Tools",
								tool_call: false,
							},
						},
					},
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
	// models.dev's OpenAI and Anthropic providers and a slice of OpenRouter's listing, recorded
	// 2026-10-18, with Anthropic's reasoning options as of 2026-12-04, when models.dev added the
	// thinking toggle. The artifact is the catalog those sources produce: re-run with -u after a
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

	it("marks the Anthropic models that take system messages and tools mid-conversation", () => {
		const claude = (id: string) => ({
			id,
			name: id,
			family: "claude",
			attachment: true,
			reasoning: true,
			tool_call: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 10, output: 50 },
			limit: { context: 1_000_000, output: 128_000 },
		});
		const ids = ["claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-2", "claude-sonnet-4-6"];
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: {
					id: "anthropic",
					name: "Anthropic",
					env: ["ANTHROPIC_API_KEY"],
					npm: "@ai-sdk/anthropic",
					models: Object.fromEntries(ids.map((id) => [id, claude(id)])),
				},
			},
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
		const model = (id: string, family: string) => ({
			id,
			name: id,
			family,
			attachment: true,
			reasoning: true,
			tool_call: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 2, output: 10 },
			limit: { context: 1_000_000, output: 128_000 },
		});
		const provider = (id: string, npm: string, ids: string[], family: string) => ({
			id,
			name: id,
			env: [],
			npm,
			models: Object.fromEntries(ids.map((modelId) => [modelId, model(modelId, family)])),
		});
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
		];
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: provider("anthropic", "@ai-sdk/anthropic", [...marked, ...unmarked], "claude"),
				"google-vertex-anthropic": provider(
					"google-vertex-anthropic",
					"@ai-sdk/google-vertex/anthropic",
					["claude-fable-5-1@default"],
					"claude",
				),
				openai: provider("openai", "@ai-sdk/openai", [...gpt6, "gpt-6.2-sol-healthcare", "gpt-5.6-luna"], "gpt"),
			},
		});

		for (const id of [...marked, ...unmarked]) {
			expect(catalog.anthropic?.[id]?.compat?.supportsMidConvoEffort, id).toBe(marked.includes(id) || undefined);
		}
		// Temperature goes out with the flag, Fable included.
		for (const id of marked) expect(catalog.anthropic?.[id]?.compat?.supportsTemperature, id).toBe(false);
		expect(catalog.anthropic?.["claude-fable-5"]?.compat?.supportsTemperature).toBeUndefined();
		expect(catalog["google-vertex-anthropic"]?.["claude-fable-5-1@default"]?.compat?.supportsMidConvoEffort).toBe(
			undefined,
		);
		for (const id of gpt6) {
			expect(catalog.openai?.[id]?.compat?.supportsMidConvoEffort, id).toBe(true);
			expect(catalog["openai-codex"]?.[id]?.compat?.supportsMidConvoEffort, id).toBe(true);
		}
		for (const id of ["gpt-6.2-sol-healthcare", "gpt-5.6-luna"]) {
			expect(catalog.openai?.[id]?.compat?.supportsMidConvoEffort, id).toBeUndefined();
		}
	});

	it("forces adaptive thinking on Mythos and leaves temperature out on every Sonnet 5", () => {
		const claude = (id: string) => ({
			id,
			name: id,
			family: "claude",
			attachment: true,
			reasoning: true,
			tool_call: true,
			temperature: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 3, output: 15 },
			limit: { context: 1_000_000, output: 128_000 },
		});
		const ids = ["claude-mythos-5-2", "claude-sonnet-5", "claude-sonnet-5-20260801", "claude-sonnet-4-6"];
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: {
					id: "anthropic",
					name: "Anthropic",
					env: ["ANTHROPIC_API_KEY"],
					npm: "@ai-sdk/anthropic",
					models: Object.fromEntries(ids.map((id) => [id, claude(id)])),
				},
			},
		});
		expect(catalog.anthropic?.["claude-mythos-5-2"]?.compat?.forceAdaptiveThinking).toBe(true);
		for (const id of ["claude-sonnet-5", "claude-sonnet-5-20260801"]) {
			expect(catalog.anthropic?.[id]?.compat?.supportsTemperature, id).toBe(false);
		}
		expect(catalog.anthropic?.["claude-sonnet-4-6"]?.compat?.supportsTemperature).toBeUndefined();
	});

	it("marks GPT-6.2 as taking mid-conversation developer messages on OpenAI", () => {
		const gpt = (id: string) => ({
			id,
			name: id,
			family: "gpt",
			attachment: true,
			reasoning: true,
			tool_call: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 2, output: 10 },
			limit: { context: 1_050_000, output: 128_000 },
		});
		const ids = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-sol-healthcare"];
		const catalog = buildCatalog({
			modelsDev: {
				openai: {
					id: "openai",
					name: "OpenAI",
					env: ["OPENAI_API_KEY"],
					npm: "@ai-sdk/openai",
					models: Object.fromEntries(ids.map((id) => [id, gpt(id)])),
				},
			},
		});
		for (const id of ["gpt-6.2-astra", "gpt-6.2-sol"]) {
			expect(catalog.openai?.[id]?.compat?.supportsMidConvoSystemMessages, id).toBe(true);
		}
		expect(catalog.openai?.["gpt-6.2-sol-healthcare"]?.compat?.supportsMidConvoSystemMessages).toBeUndefined();
	});

	it("gives GPT-6.1 Terra and GPT-6.2 the GPT-6 levels without models.dev's efforts", () => {
		const gpt = (id: string) => ({
			id,
			name: id,
			family: "gpt",
			attachment: true,
			reasoning: true,
			tool_call: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 2, output: 10 },
			limit: { context: 1_050_000, output: 128_000 },
		});
		const ids = ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"];
		const catalog = buildCatalog({
			modelsDev: {
				openai: {
					id: "openai",
					name: "OpenAI",
					env: ["OPENAI_API_KEY"],
					npm: "@ai-sdk/openai",
					models: Object.fromEntries(ids.map((id) => [id, gpt(id)])),
				},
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
	});

	it("caps GPT-6.1 Terra and GPT-6.2 at the short context on OpenAI and serves them on Codex", () => {
		const gpt = (id: string) => ({
			id,
			name: id,
			family: "gpt",
			attachment: true,
			reasoning: true,
			tool_call: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 2, output: 10, cache_read: 0.1 },
			limit: { context: 1_050_000, output: 200_000 },
		});
		const ids = ["gpt-5.3-codex-spark", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"];
		const catalog = buildCatalog({
			modelsDev: {
				openai: {
					id: "openai",
					name: "OpenAI",
					env: ["OPENAI_API_KEY"],
					npm: "@ai-sdk/openai",
					models: Object.fromEntries(ids.map((id) => [id, gpt(id)])),
				},
			},
		});
		for (const id of ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"]) {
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
		]);
		for (const [id, contextWindow] of [
			["gpt-6.1-terra", 500_000],
			["gpt-6.2-astra", 272_000],
			["gpt-6.2-sol", 500_000],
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

	// Hosts list no thinking toggle on any Claude model, so Anthropic's own entry decides "off".
	it("takes Claude thinking off support from Anthropic's own models.dev entry on every host", () => {
		const effort = { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] };
		const claude = (id: string, toggle: boolean, canonical?: string) => ({
			id,
			name: id,
			family: "claude",
			attachment: true,
			reasoning: true,
			tool_call: true,
			release_date: "2026-01-01",
			last_updated: "2026-01-01",
			modalities: { input: ["text", "image"], output: ["text"] },
			open_weights: false,
			cost: { input: 5, output: 25 },
			limit: { context: 1_000_000, output: 128_000 },
			reasoning_options: toggle ? [{ type: "toggle" }, effort] : [effort],
			provider: { npm: "@ai-sdk/anthropic" },
			...(canonical ? { canonical_model_id: canonical } : {}),
		});
		const host = (id: string, models: Array<ReturnType<typeof claude>>) => ({
			id,
			name: id,
			env: [],
			npm: "@ai-sdk/openai-compatible",
			api: "https://example.com/v1",
			models: Object.fromEntries(models.map((model) => [model.id, model])),
		});
		const catalog = buildCatalog({
			modelsDev: {
				anthropic: host("anthropic", [
					claude("claude-opus-5-5", false),
					claude("claude-fable-5-2", false),
					claude("claude-haiku-5-5", true),
					claude("claude-sonnet-5", true),
				]),
				"github-copilot": host("github-copilot", [
					claude("claude-opus-5.5", false, "anthropic/claude-opus-5-5"),
					claude("claude-fable-5.2", false, "anthropic/claude-fable-5-2"),
					claude("claude-haiku-5.5", false, "anthropic/claude-haiku-5-5"),
					claude("claude-sonnet-5", false),
				]),
				"google-vertex-anthropic": host("google-vertex-anthropic", [
					claude("claude-opus-5-5@default", false, "anthropic/claude-opus-5-5"),
					claude("claude-haiku-5-5@default", false, "anthropic/claude-haiku-5-5"),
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
			["google-vertex-anthropic", "claude-opus-5-5@default"],
			["openrouter", "anthropic/claude-opus-5.5"],
		] as const) {
			expect(offers(provider, id), `${provider}/${id}`).toBe(false);
		}
		for (const [provider, id] of [
			["anthropic", "claude-haiku-5-5"],
			["anthropic", "claude-sonnet-5"],
			["github-copilot", "claude-haiku-5.5"],
			["github-copilot", "claude-sonnet-5"],
			["google-vertex-anthropic", "claude-haiku-5-5@default"],
			["openrouter", "anthropic/claude-haiku-5.5"],
		] as const) {
			expect(offers(provider, id), `${provider}/${id}`).toBe(true);
		}
	});
});

describe("generateModels refetch", () => {
	it("reads models.dev again on every call, for a process that regenerates", async () => {
		const directory = await mkdtemp(join(tmpdir(), "aikit-modelgen-"));
		const modelsDevPath = join(directory, "modelsdev.json");
		const outputPath = join(directory, "models.gen.json");
		const configuredModelsDevPath = process.env.CODEWORK_MODELS_DEV_FILE;
		const provider = (id: string) => ({
			id,
			name: id,
			env: [],
			npm: "@ai-sdk/anthropic",
			models: {
				"claude-test": {
					id: "claude-test",
					name: "Claude Test",
					family: "claude",
					attachment: true,
					tool_call: true,
					release_date: "2026-01-01",
					last_updated: "2026-01-01",
					modalities: { input: ["text"], output: ["text"] },
					open_weights: false,
				},
			},
		});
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

		for (const id of ["gpt-5.6-luna", "gpt-6.1-terra", "gpt-6.2-sol"]) {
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
		for (const id of ["gpt-6.1-terra", "gpt-6.2-sol"]) {
			expect(models[id]?.api?.method).toBe("responses");
			expect(models[id]?.compat?.supportsMidConvoEffort, id).toBe(true);
		}
		for (const id of ["claude-opus-4.8", "claude-sonnet-5"]) {
			expect(models[id]?.compat?.supportsMidConvoEffort, id).toBeUndefined();
		}
	});

	it("leaves out deprecated models, including those only Copilot reports deprecated", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["gpt-4o"]).toBeUndefined();
		expect(models["claude-sonnet-4.6"]).toBeUndefined();
		expect(models["claude-sonnet-5"]).toBeDefined();
	});

	// Copilot forwards reasoning.effort to OpenAI unchanged, so it takes "none" exactly where OpenAI does.
	it("turns reasoning off on the GPT-6 models OpenAI lets take none", () => {
		const models = githubCopilotBuiltInModels(copilotModelsDevProvider());
		expect(models["gpt-6.1-terra"]?.thinkingLevelMap).toMatchObject({
			off: "none",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		expect(models["gpt-6.2-sol"]?.thinkingLevelMap).toMatchObject({ off: null, xhigh: "xhigh", max: "max" });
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
				minimal: "low",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: null,
				max: null,
			},
		});
		expect(models["kimi-k3"]).toMatchObject({
			compat: { supportsReasoningEffort: true },
			thinkingLevelMap: { off: "none", low: "low", medium: null, high: "high", xhigh: null, max: "max" },
		});
		expect(models["chat-without-efforts"]?.api?.method).toBe("chat");
		expect(models["chat-without-efforts"]?.compat?.supportsReasoningEffort).toBeUndefined();
		for (const id of ["claude-opus-4.8", "gpt-5.4"]) {
			expect(models[id]?.compat?.supportsReasoningEffort).toBeUndefined();
		}
	});
});
