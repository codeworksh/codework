import type { BrokerInterface } from "@codeworksh/plugin/connector";
import { Effect, Layer } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect } from "vite-plus/test";
import * as Global from "../src/global.ts";
import * as ModelCatalog from "../src/model/catalog.ts";
import * as LLM from "../src/runner/llm.ts";
import * as Settings from "../src/settings/settings.ts";
import { it } from "./utils/effect.ts";

describe("ModelCatalog", () => {
	const saved = { file: process.env.CODEWORK_MODELS_FILE, url: process.env.CODEWORK_CATALOG_URL };
	let home: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "codework-catalog-"));
		// A local published catalog, so a refresh never downloads one.
		const published = join(home, "published.json");
		writeFileSync(published, JSON.stringify({}));
		process.env.CODEWORK_CATALOG_URL = pathToFileURL(published).href;
		Reflect.deleteProperty(process.env, "CODEWORK_MODELS_FILE");
	});

	afterEach(() => {
		for (const [key, value] of [
			["CODEWORK_MODELS_FILE", saved.file],
			["CODEWORK_CATALOG_URL", saved.url],
		] as const) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		rmSync(home, { recursive: true, force: true });
	});

	it.live("leaves a pinned catalog alone on the automatic check", () =>
		Effect.gen(function* () {
			const pinned = join(home, "pinned.json");
			process.env.CODEWORK_MODELS_FILE = pinned;
			expect(yield* ModelCatalog.sync(home)).toBe(pinned);
			expect(existsSync(pinned)).toBe(false);
			expect(existsSync(join(home, "models.gen.json"))).toBe(false);
			// Nothing to read yet: aikit's bundled baseline stands in.
			expect(yield* ModelCatalog.providers).toEqual(["anthropic", "openai", "openrouter"]);
		}),
	);

	it.effect("reloads the catalog a watching layer sees change on disk", () =>
		Effect.gen(function* () {
			const pinned = join(home, "pinned.json");
			process.env.CODEWORK_MODELS_FILE = pinned;
			writeFileSync(pinned, JSON.stringify({ anthropic: {} }));
			yield* Layer.build(ModelCatalog.layer({ home, watch: true }));
			expect(yield* ModelCatalog.providers).toEqual(["anthropic", "openai", "openrouter"]);

			writeFileSync(pinned, JSON.stringify({ anthropic: {}, xai: {} }));
			const later = new Date(Date.now() + 60_000);
			utimesSync(pinned, later, later);
			expect(yield* ModelCatalog.providers).toEqual(["anthropic", "openai", "openrouter"]);

			yield* TestClock.adjust("1 minute");
			// The tick stats the real file, so give that I/O a moment to land.
			for (let attempt = 0; attempt < 50; attempt++) {
				if ((yield* ModelCatalog.providers).length === 4) break;
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
			}
			expect(yield* ModelCatalog.providers).toEqual(["anthropic", "openai", "openrouter", "xai"]);
		}),
	);

	it.live("exposes custom provider connector models in available() and LLM.resolve()", () =>
		Effect.gen(function* () {
			const broker: BrokerInterface = {
				resolve: () => Effect.die("unused"),
				resolveProvider: () => Effect.succeed(undefined),
				mcpConnections: () => Effect.succeed([]),
				listProviderStates: () =>
					Effect.succeed([
						{
							providerId: "custom.sarvam",
							connectorId: "custom.sarvam",
							uid: "custom.sarvam/default",
							name: "Sarvam",
							source: "custom",
							protocol: "openai",
							baseUrl: "https://api.sarvam.ai/v2",
							headers: { "X-Provider": "sarvam", "X-Shared": "from-provider" },
							models: [
								{
									id: "sarvam-105b",
									reasoning: true,
									contextWindow: 262_144,
									headers: { "X-Shared": "from-model" },
								},
							],
							authType: "apikey",
							status: "active",
							sourceLabel: "API key (shared)",
						},
					]),
			};

			const usable = yield* ModelCatalog.available().pipe(
				Effect.provideService(ModelCatalog.Credentials, { authFile: undefined, broker }),
				Effect.provide(
					Settings.layer({}).pipe(Layer.provide(Layer.succeed(Global.Service, Global.make({ home })))),
				),
			);
			const custom = usable.find((p) => p.id === "custom.sarvam");
			expect(custom?.credential).toBe("apiKey");
			expect(custom?.models["sarvam-105b"]?.provider.name).toBe("Sarvam");
			expect(custom?.models["sarvam-105b"]?.protocol).toBe("openai");
			expect(custom?.models["sarvam-105b"]?.baseUrl).toBe("https://api.sarvam.ai/v2");
			expect(custom?.models["sarvam-105b"]?.reasoning).toBe(true);
			expect(custom?.models["sarvam-105b"]?.contextWindow).toBe(262_144);
			expect(custom?.models["sarvam-105b"]?.headers).toEqual({
				"X-Provider": "sarvam",
				"X-Shared": "from-model",
			});

			const resolved = yield* LLM.resolve({
				provider: "custom.sarvam",
				model: "sarvam-105b",
				broker,
			});
			expect(resolved.id).toBe("sarvam-105b");
			expect(resolved.provider.id).toBe("custom.sarvam");
			expect(resolved.baseUrl).toBe("https://api.sarvam.ai/v2");
		}),
	);
});
