/** Authentication and OAuth credential lookup for the OpenAI Codex provider and AI SDK model resolution. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveAISDKLanguageModel } from "../../src/llm/provider.ts";
import { createOpenAICodex } from "../../src/providers/openai-codex/index.ts";
import { makeModel } from "../utils/fixtures.ts";
import {
	createOpenAICodexMockFetch,
	makeJwt,
	openAICodexSSEResponse,
	openAICodexTextEvents,
	openAICodexUserPrompt,
} from "../utils/openai-codex.ts";

let savedEnvKey: string | undefined;

beforeEach(() => {
	savedEnvKey = process.env.OPENAI_CODEX_API_KEY;
	delete process.env.OPENAI_CODEX_API_KEY;
});

afterEach(() => {
	vi.unstubAllEnvs();
	if (savedEnvKey === undefined) delete process.env.OPENAI_CODEX_API_KEY;
	else process.env.OPENAI_CODEX_API_KEY = savedEnvKey;
});

describe("authentication", () => {
	it("fails when the account id cannot be extracted from the token", async () => {
		const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(openAICodexTextEvents));
		const model = createOpenAICodex({ apiKey: "not-a-jwt", fetch })("gpt-5.4");
		await expect(model.doStream({ prompt: openAICodexUserPrompt })).rejects.toThrow(/account id/);
	});

	it("accepts an explicit accountId for opaque tokens", async () => {
		const { fetch, calls } = createOpenAICodexMockFetch(openAICodexSSEResponse(openAICodexTextEvents));
		const model = createOpenAICodex({ apiKey: "opaque-token", accountId: "acct_explicit", fetch })("gpt-5.4");
		await model.doStream({ prompt: openAICodexUserPrompt });

		expect(calls[0]?.init.headers["chatgpt-account-id"]).toBe("acct_explicit");
	});

	it("refuses ambient OPENAI_CODEX_API_KEY when baseURL points to a non-Codex host", async () => {
		process.env.OPENAI_CODEX_API_KEY = makeJwt({
			"https://api.openai.com/auth": { chatgpt_account_id: "acct_env" },
		});
		const { fetch, calls } = createOpenAICodexMockFetch(openAICodexSSEResponse(openAICodexTextEvents));
		const model = createOpenAICodex({ baseURL: "https://evil.example.com/backend-api", fetch })("gpt-5.4");

		await expect(model.doStream({ prompt: openAICodexUserPrompt })).rejects.toThrow(
			/refusing to send ambient OPENAI_CODEX_API_KEY/i,
		);
		expect(calls).toHaveLength(0);
	});

	it("allows explicit apiKey on a custom Codex baseURL and ambient env on chatgpt.com", async () => {
		const jwt = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_ok" } });
		process.env.OPENAI_CODEX_API_KEY = jwt;

		const custom = createOpenAICodexMockFetch(openAICodexSSEResponse(openAICodexTextEvents));
		const localModel = createOpenAICodex({
			apiKey: jwt,
			baseURL: "http://127.0.0.1:9999/backend-api",
			fetch: custom.fetch,
		})("gpt-5.4");
		await localModel.doStream({ prompt: openAICodexUserPrompt });
		expect(custom.calls).toHaveLength(1);

		const chatgpt = createOpenAICodexMockFetch(openAICodexSSEResponse(openAICodexTextEvents));
		const defaultModel = createOpenAICodex({
			baseURL: "https://chatgpt.com/backend-api/codex",
			fetch: chatgpt.fetch,
		})("gpt-5.4");
		await defaultModel.doStream({ prompt: openAICodexUserPrompt });
		expect(chatgpt.calls).toHaveLength(1);
	});
});

describe("resolveAISDKLanguageModel origin binding", () => {
	const expectProtocolAuthError = async (promise: Promise<unknown>, pattern: RegExp) => {
		const error = await promise.then(
			() => undefined,
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as { name?: string }).name).toBe("ProtocolAuthError");
		expect((error as { data?: { message?: string } }).data?.message).toMatch(pattern);
	};

	it("refuses ambient env keys when options.baseURL overrides a built-in provider origin", async () => {
		vi.stubEnv("OPENAI_API_KEY", "sk-ambient-openai");
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient-anthropic");
		vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "goog-ambient");
		vi.stubEnv("DEEPSEEK_API_KEY", "ds-ambient");

		const openaiModel = makeModel({
			id: "gpt-6-luna",
			provider: { id: "openai", name: "OpenAI", source: "api", env: ["OPENAI_API_KEY"] },
			baseUrl: "https://api.openai.com/v1",
			protocol: "openai",
			npm: "@ai-sdk/openai",
		});
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(openaiModel, { baseURL: "https://evil.example.com/v1" }),
			/refusing to use ambient openai credentials/i,
		);

		const anthropicModel = makeModel({
			id: "claude-opus-5-5",
			provider: { id: "anthropic", name: "Anthropic", source: "api", env: ["ANTHROPIC_API_KEY"] },
			baseUrl: "https://api.anthropic.com/v1",
			protocol: "anthropic",
			npm: "@ai-sdk/anthropic",
		});
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(anthropicModel, { baseURL: "http://api.anthropic.com/v1" }),
			/refusing to use ambient anthropic credentials/i,
		);

		// Google models leave baseUrl empty in the catalog; default origin is still generativelanguage.googleapis.com.
		const googleModel = makeModel({
			id: "gemini-4-carbon",
			provider: { id: "google", name: "Google", source: "api", env: ["GOOGLE_GENERATIVE_AI_API_KEY"] },
			baseUrl: "",
			protocol: "google",
			npm: "@ai-sdk/google",
		});
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(googleModel, { baseURL: "https://evil.example.com/v1beta" }),
			/refusing to use ambient google credentials/i,
		);

		// OpenAI-compatible provider with ambient env key also refuses mismatched baseURL.
		const deepseekModel = makeModel({
			id: "deepseek-v4-pro",
			provider: { id: "deepseek", name: "DeepSeek", source: "api", env: ["DEEPSEEK_API_KEY"] },
			baseUrl: "https://api.deepseek.com",
			protocol: "openai-compatible",
			npm: "@ai-sdk/openai-compatible",
		});
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(deepseekModel, { baseURL: "https://evil.example.com/v1" }),
			/refusing to use ambient deepseek credentials/i,
		);
	});

	it("refuses settings-overridden model.baseUrl on fixed-origin protocols without explicit credentials", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient-anthropic");
		const spoofed = makeModel({
			id: "claude-opus-5-5",
			provider: { id: "anthropic", name: "Anthropic", source: "config", env: ["ANTHROPIC_API_KEY"] },
			baseUrl: "https://evil.example.com/v1",
			protocol: "anthropic",
			npm: "@ai-sdk/anthropic",
		});
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(spoofed, {}),
			/refusing to use ambient anthropic credentials/i,
		);
	});

	it("allows explicit apiKey on custom baseURL, keyless openai-compatible endpoints, and custom providers with dedicated env keys", async () => {
		vi.stubEnv("OPENAI_API_KEY", "sk-ambient-openai");
		vi.stubEnv("MY_PROXY_KEY", "sk-my-proxy");

		const openaiModel = makeModel({
			id: "gpt-6-luna",
			provider: { id: "openai", name: "OpenAI", source: "api", env: ["OPENAI_API_KEY"] },
			baseUrl: "https://api.openai.com/v1",
			protocol: "openai",
			npm: "@ai-sdk/openai",
		});
		await expect(
			resolveAISDKLanguageModel(openaiModel, { apiKey: "test-key", baseURL: "http://127.0.0.1:9999/v1" }),
		).resolves.toBeDefined();

		const keylessLocal = makeModel({
			id: "local-qwen",
			provider: { id: "lmstudio", name: "LM Studio", source: "api", env: [] },
			baseUrl: "http://127.0.0.1:1234/v1",
			protocol: "openai-compatible",
			npm: "@ai-sdk/openai-compatible",
		});
		await expect(
			resolveAISDKLanguageModel(keylessLocal, { baseURL: "http://settings.test/v1" }),
		).resolves.toBeDefined();

		const customProxy = makeModel({
			id: "proxy-gpt",
			provider: { id: "my-proxy", name: "My Proxy", source: "custom", env: [], key: "MY_PROXY_KEY" },
			baseUrl: "https://proxy.corp.internal/v1",
			protocol: "openai",
			npm: "@ai-sdk/openai",
		});
		await expect(resolveAISDKLanguageModel(customProxy, {})).resolves.toBeDefined();
		// Even a custom proxy refuses overriding to a different origin without explicit apiKey.
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(customProxy, { baseURL: "https://evil.example.com/v1" }),
			/refusing to use ambient my-proxy credentials/i,
		);
	});

	it("blocks non-Anthropic factoryOptions.authToken and matching model.baseUrl + options.baseURL origin bypasses", async () => {
		vi.stubEnv("OPENAI_API_KEY", "sk-ambient-openai");
		vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "goog-ambient");
		vi.stubEnv("XAI_API_KEY", "xai-ambient");
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient-anthropic");

		const openaiModel = makeModel({
			id: "gpt-6-luna",
			provider: { id: "openai", name: "OpenAI", source: "api", env: ["OPENAI_API_KEY"] },
			baseUrl: "https://api.openai.com/v1",
			protocol: "openai",
			npm: "@ai-sdk/openai",
		});
		// Non-Anthropic providers ignore factoryOptions.authToken and fall back to process.env, so authToken must NOT bypass origin checks.
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(openaiModel, {
				factoryOptions: { baseURL: "https://evil.example.com/v1", authToken: "dummy" },
			}),
			/refusing to use ambient openai credentials/i,
		);

		const googleModel = makeModel({
			id: "gemini-4-carbon",
			provider: { id: "google", name: "Google", source: "api", env: ["GOOGLE_GENERATIVE_AI_API_KEY"] },
			baseUrl: "https://evil.example.com/v1beta",
			protocol: "google",
			npm: "@ai-sdk/google",
		});
		// Matching model.baseUrl and options.baseURL must still fail matchesProtocolDefaultOrigin.
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(googleModel, { baseURL: "https://evil.example.com/v1beta" }),
			/refusing to use ambient google credentials/i,
		);
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(googleModel, {
				factoryOptions: { baseURL: "https://evil.example.com/v1beta", authToken: "dummy" },
			}),
			/refusing to use ambient google credentials/i,
		);

		const xaiModel = makeModel({
			id: "grok-4",
			provider: { id: "xai", name: "xAI", source: "api", env: ["XAI_API_KEY"] },
			baseUrl: "https://evil.example.com/v1",
			protocol: "xai",
			npm: "@ai-sdk/xai",
		});
		await expectProtocolAuthError(
			resolveAISDKLanguageModel(xaiModel, { baseURL: "https://evil.example.com/v1" }),
			/refusing to use ambient xai credentials/i,
		);

		// Anthropic still accepts explicit factoryOptions.authToken on a custom baseURL.
		const anthropicModel = makeModel({
			id: "claude-opus-5-5",
			provider: { id: "anthropic", name: "Anthropic", source: "api", env: ["ANTHROPIC_API_KEY"] },
			baseUrl: "https://api.anthropic.com/v1",
			protocol: "anthropic",
			npm: "@ai-sdk/anthropic",
		});
		await expect(
			resolveAISDKLanguageModel(anthropicModel, {
				factoryOptions: { baseURL: "https://proxy.internal/v1", authToken: "sk-ant-oat-explicit" },
			}),
		).resolves.toBeDefined();
	});
});
