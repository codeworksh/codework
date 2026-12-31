import "./utils/env.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llm, Model, Message } from "@codeworksh/aikit";
import type { BrokerInterface } from "@codeworksh/plugin/connector";
import { Effect, Redacted } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import * as LLM from "../src/runner/llm.ts";
import * as ThreadSchema from "../src/thread/schema.ts";
import { compose } from "../src/settings/resolve.ts";
import { merge } from "../src/settings/merge.ts";
import { defaults } from "../src/settings/schema.ts";

describe("settings at the LLM boundary", () => {
	it("uses stored OpenAI Codex OAuth credentials from the harness auth file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codework-harness-oauth-"));
		const authFile = join(directory, "auth.json");
		const encode = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const access = `${encode({ alg: "none", typ: "JWT" })}.${encode({
			"https://api.openai.com/auth": { chatgpt_account_id: "acct_harness" },
		})}.signature`;
		const previous = process.env.OPENAI_CODEX_API_KEY;
		Reflect.deleteProperty(process.env, "OPENAI_CODEX_API_KEY");

		try {
			await writeFile(
				authFile,
				JSON.stringify({
					"openai-codex": {
						access,
						refresh: "refresh-token",
						expires: Date.now() + 60 * 60 * 1_000,
						accountId: "acct_harness",
					},
				}),
			);
			let authorization: string | null = null;
			const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
				authorization = new Headers(init?.headers).get("authorization");
				const events = [
					{ type: "response.created", response: { id: "resp_1", model: "gpt-5.4" } },
					{
						type: "response.output_item.added",
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_item.done",
						item: {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "ok", annotations: [] }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: "resp_1",
							model: "gpt-5.4",
							status: "completed",
							usage: {
								input_tokens: 1,
								output_tokens: 1,
								total_tokens: 2,
								input_tokens_details: { cached_tokens: 0 },
								output_tokens_details: { reasoning_tokens: 0 },
							},
						},
					},
				];
				return new Response(
					`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			};
			const model = await llm("openai-codex", "gpt-6-luna");
			expect(model).toBeDefined();
			if (!model) return;

			const events = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai-codex",
						model: model.id,
						resolvedModel: model,
						context: {
							messages: [
								Message.createUserMessage({
									role: "user",
									time: { created: 1 },
									parts: [{ type: "text", text: "hello" }],
								}),
							],
						},
						options: { maxRetries: 0, factoryOptions: { fetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of events) {
				// Drain the response so the provider performs the authenticated request.
			}

			expect(authorization).toBe(`Bearer ${access}`);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "OPENAI_CODEX_API_KEY");
			else process.env.OPENAI_CODEX_API_KEY = previous;
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("uses stored GitHub Copilot credentials and the plan-specific host", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codework-harness-copilot-"));
		const authFile = join(directory, "auth.json");
		const saved = { COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN };
		for (const name of Object.keys(saved)) Reflect.deleteProperty(process.env, name);

		try {
			await writeFile(
				authFile,
				JSON.stringify({
					"github-copilot": {
						access: "ghu_stored",
						refresh: "ghu_stored",
						expires: 0,
						apiEndpoint: "https://api.individual.githubcopilot.com",
					},
				}),
			);

			let authorization: string | null = null;
			let requested = "";
			const fetch = async (url: string | URL | Request, init?: RequestInit) => {
				requested = url instanceof URL ? url.href : typeof url === "string" ? url : url.url;
				authorization = new Headers(init?.headers).get("authorization");
				const chunk = (delta: Record<string, unknown>, finish: string | null) =>
					`data: ${JSON.stringify({
						id: "1",
						object: "chat.completion.chunk",
						created: 1,
						model: "gemini-3.8-flash",
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			};

			const model = (await Model.getModels("github-copilot")).find((entry) => entry.api?.method === "chat");
			expect(model).toBeDefined();
			if (!model) return;

			const events = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "github-copilot",
						model: model.id,
						resolvedModel: model,
						context: {
							messages: [
								Message.createUserMessage({
									role: "user",
									time: { created: 1 },
									parts: [{ type: "text", text: "hello" }],
								}),
							],
						},
						options: { maxRetries: 0, factoryOptions: { fetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of events) {
				// Drain the response so the provider performs the authenticated request.
			}

			expect(authorization).toBe("Bearer ghu_stored");
			// The login-time endpoint wins over the catalog's generic host.
			expect(requested).toContain("https://api.individual.githubcopilot.com");

			// Stored OAuth login takes precedence over ambient COPILOT_GITHUB_TOKEN.
			process.env.COPILOT_GITHUB_TOKEN = "ghu_from_env";
			const stillStored = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "github-copilot",
						model: model.id,
						resolvedModel: model,
						context: {
							messages: [
								Message.createUserMessage({
									role: "user",
									time: { created: 1 },
									parts: [{ type: "text", text: "hello" }],
								}),
							],
						},
						options: { maxRetries: 0, factoryOptions: { fetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of stillStored) {
				// Drain so the request is made.
			}
			expect(authorization).toBe("Bearer ghu_stored");
			expect(requested).toContain("https://api.individual.githubcopilot.com");

			// Once the stored login is removed, COPILOT_GITHUB_TOKEN falls back to the generic host.
			await writeFile(authFile, JSON.stringify({}));
			const fromEnv = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "github-copilot",
						model: model.id,
						resolvedModel: model,
						context: {
							messages: [
								Message.createUserMessage({
									role: "user",
									time: { created: 1 },
									parts: [{ type: "text", text: "hello" }],
								}),
							],
						},
						options: { maxRetries: 0, factoryOptions: { fetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of fromEnv) {
				// Drain so the request is made.
			}
			expect(authorization).toBe("Bearer ghu_from_env");
			expect(requested).toContain("https://api.githubcopilot.com/");
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) Reflect.deleteProperty(process.env, name);
				else process.env[name] = value;
			}
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("routes provider options under the resolved key and gives runtime maps final precedence", async () => {
		const model = await llm("lmstudio", "qwen/qwen3-coder-30b");
		expect(model).toBeDefined();
		if (!model) return;
		const input: LLM.Input = {
			threadId: ThreadSchema.ID.create(),
			provider: "lmstudio",
			model: model.id,
			resolvedModel: model,
			context: {
				messages: [
					Message.createUserMessage({
						role: "user",
						time: { created: 1 },
						parts: [{ type: "text", text: "hello" }],
					}),
				],
			},
			thinkingLevel: "off",
			settings: {
				thinkingLevel: "off",
				toolExecution: "parallel",
				serviceTier: "auto",
				headers: { a: "file", b: "file" },
				extras: { name: "local" },
			},
			options: {
				headers: { b: "runtime" },
				providerOptions: { "openai-compatible": { serviceTier: "priority", other: true } },
				activeTools: ["bash"],
			},
		};
		const signal = new AbortController().signal;
		const request = LLM.runtimeOptions(input, model, signal);
		expect(request.providerOptions).toEqual({ [Model.optionsKey(model)]: { serviceTier: "priority", other: true } });
		expect(request.headers).toEqual({ a: "file", b: "runtime" });
		expect(request.factoryOptions).toEqual({ name: "local" });
		expect(request.signal).toBe(signal);
		expect(request).not.toHaveProperty("reasoning");
	});

	it("passes matched baseURL, headers, and generation options through the actual transport", async () => {
		let requestedURL = "";
		let requestedHeaders: Headers | undefined;
		let body: Record<string, unknown> = {};
		const fetch = async (url: string | URL | Request, init?: RequestInit) => {
			requestedURL = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
			requestedHeaders = new Headers(init?.headers);
			if (typeof init?.body === "string") body = JSON.parse(init.body);
			const chunk = {
				id: "reply",
				object: "chat.completion.chunk",
				created: 1,
				model: "qwen/qwen3-coder-30b",
				choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }],
			};
			const done = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		};
		const selection = compose(
			merge(defaults, {
				model: {
					provider: "lmstudio",
					id: "qwen/qwen3-coder-30b",
					providerOptions: {
						lmstudio: {
							"*": {
								baseURL: "http://settings.test/v1",
								timeoutMs: 5000,
								maxTokens: 17,
								contextWindow: 8192,
								headers: { "x-settings": "yes" },
							},
						},
					},
				},
			}),
			{ provider: "lmstudio", id: "qwen/qwen3-coder-30b" },
		);
		const events = await Effect.runPromise(
			LLM.open(
				{
					threadId: ThreadSchema.ID.create(),
					provider: selection.provider,
					model: selection.model,
					resolvedModel: await Effect.runPromise(
						LLM.resolve({ provider: selection.provider, model: selection.model, settings: selection.block }),
					),
					thinkingLevel: "off",
					context: {
						messages: [
							Message.createUserMessage({
								role: "user",
								time: { created: 1 },
								parts: [{ type: "text", text: "hello" }],
							}),
						],
					},
					settings: selection.block,
					options: { maxRetries: 0, factoryOptions: { fetch } },
				},
				new AbortController().signal,
			),
		);
		const received = [];
		for await (const event of events) received.push(event);
		expect(received.at(-1)?.type, JSON.stringify(received.at(-1))).toBe("done");
		expect(requestedURL).toBe("http://settings.test/v1/chat/completions");
		expect(requestedHeaders?.get("x-settings")).toBe("yes");
		expect(body.max_tokens).toBe(17);
	});

	it("refuses sending stored OAuth or broker credentials to a mismatched custom baseURL", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codework-harness-origin-"));
		const authFile = join(directory, "auth.json");
		const fetchSpy = vi.fn(async () => new Response("should not be called", { status: 500 }));
		vi.stubGlobal("fetch", fetchSpy);

		try {
			const encode = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString("base64url");
			const expiredCodexJwt = `${encode({ alg: "none", typ: "JWT" })}.${encode({
				"https://api.openai.com/auth": { chatgpt_account_id: "acct_expired" },
			})}.sig`;
			await writeFile(
				authFile,
				JSON.stringify({
					"openai-codex": {
						access: expiredCodexJwt,
						refresh: "refresh-token",
						expires: Date.now() - 60_000,
						accountId: "acct_expired",
					},
					"github-copilot": {
						access: "ghu_enterprise_secret",
						refresh: "ghu_enterprise_secret",
						expires: 0,
						enterpriseUrl: "ghe.example.com",
						apiEndpoint: "https://copilot-api.ghe.example.com",
					},
				}),
			);

			const userContext: Message.Context = {
				messages: [
					Message.createUserMessage({
						role: "user",
						time: { created: 1 },
						parts: [{ type: "text", text: "hello" }],
					}),
				],
			};

			// 1. Expired Codex OAuth + custom baseURL fails before any refresh or request fetch.
			const codexModel = await llm("openai-codex", "gpt-6-luna");
			expect(codexModel).toBeDefined();
			if (!codexModel) return;
			const codexErr = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai-codex",
						model: codexModel.id,
						resolvedModel: codexModel,
						context: userContext,
						options: { baseURL: "https://evil.example.com/backend-api", maxRetries: 0 },
					},
					new AbortController().signal,
				).pipe(Effect.flip),
			);
			expect(codexErr._tag).toBe("Runner.ProviderError");
			if (codexErr._tag === "Runner.ProviderError") {
				expect(codexErr.reason._tag).toBe("Runner.ProviderAuthenticationError");
				expect(codexErr.reason.message).toMatch(/refusing to send stored openai-codex credentials/i);
			}
			expect(fetchSpy).not.toHaveBeenCalled();

			// 2. Copilot Enterprise OAuth + unrelated baseURL is refused; same enterprise origin succeeds.
			const copilotModel = (await Model.getModels("github-copilot")).find((entry) => entry.api?.method === "chat");
			expect(copilotModel).toBeDefined();
			if (!copilotModel) return;
			const copilotErr = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "github-copilot",
						model: copilotModel.id,
						resolvedModel: copilotModel,
						context: userContext,
						options: { baseURL: "https://evil.example.com", maxRetries: 0 },
					},
					new AbortController().signal,
				).pipe(Effect.flip),
			);
			expect(copilotErr._tag).toBe("Runner.ProviderError");
			if (copilotErr._tag === "Runner.ProviderError") {
				expect(copilotErr.reason._tag).toBe("Runner.ProviderAuthenticationError");
			}
			expect(fetchSpy).not.toHaveBeenCalled();

			// Same Copilot Enterprise origin succeeds with the stored login token.
			let enterpriseUrl = "";
			let enterpriseAuth: string | null = null;
			const enterpriseFetch: typeof globalThis.fetch = async (url, init) => {
				enterpriseUrl = url instanceof URL ? url.href : typeof url === "string" ? url : url.url;
				enterpriseAuth = new Headers(init?.headers).get("authorization");
				const chunk = (delta: Record<string, unknown>, finish: string | null) =>
					`data: ${JSON.stringify({
						id: "1",
						object: "chat.completion.chunk",
						created: 1,
						model: copilotModel.id,
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			};
			const enterpriseEvents = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "github-copilot",
						model: copilotModel.id,
						resolvedModel: copilotModel,
						context: userContext,
						options: {
							baseURL: "https://copilot-api.ghe.example.com",
							maxRetries: 0,
							factoryOptions: { fetch: enterpriseFetch },
						},
					},
					new AbortController().signal,
				),
			);
			for await (const _event of enterpriseEvents) {
				// Drain so the request runs.
			}
			expect(enterpriseUrl).toContain("https://copilot-api.ghe.example.com/");
			expect(enterpriseAuth).toBe("Bearer ghu_enterprise_secret");

			// 3. Broker-resolved built-in and custom credentials refuse mismatched custom baseURL.
			const broker: BrokerInterface = {
				resolve: () => Effect.die("unused"),
				resolveProvider: (providerId) => {
					if (providerId === "anthropic") {
						return Effect.succeed({
							connectionId: "conn_ant",
							uid: "com.anthropic/default",
							token: Redacted.make("sk-ant-broker-secret"),
							sourceLabel: "API key (shared)",
						});
					}
					if (providerId === "custom.sarvam") {
						return Effect.succeed({
							connectionId: "conn_sarvam",
							uid: "custom.sarvam/default",
							token: Redacted.make("sk-sarvam-secret"),
							baseUrl: "https://api.sarvam.ai/v2",
							sourceLabel: "API key (shared)",
						});
					}
					return Effect.succeed(undefined);
				},
				mcpConnections: () => Effect.succeed([]),
				listProviderStates: () => Effect.succeed([]),
			};

			const anthropicModel = await llm("anthropic", "claude-opus-5-5");
			expect(anthropicModel).toBeDefined();
			if (!anthropicModel) return;
			const antErr = await Effect.runPromise(
				LLM.openWith({ authFile, broker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "anthropic",
						model: anthropicModel.id,
						resolvedModel: anthropicModel,
						context: userContext,
						options: { baseURL: "https://evil.example.com/v1", maxRetries: 0 },
					},
					new AbortController().signal,
				).pipe(Effect.flip),
			);
			expect(antErr._tag).toBe("Runner.ProviderError");
			if (antErr._tag === "Runner.ProviderError") {
				expect(antErr.reason._tag).toBe("Runner.ProviderAuthenticationError");
			}

			// Custom provider connection refuses overriding its baseURL to a different origin,
			// but allows explicit per-request apiKey.
			const sarvamModel: Model.Info = {
				...anthropicModel,
				id: "sarvam-105b",
				name: "Sarvam 105B",
				provider: { id: "custom.sarvam", name: "Sarvam", source: "custom", env: [] },
				baseUrl: "https://api.sarvam.ai/v2",
				api: { id: "sarvam-105b", url: "https://api.sarvam.ai/v2" },
				protocol: "openai-compatible",
				npm: "@ai-sdk/openai-compatible",
			};
			const sarvamErr = await Effect.runPromise(
				LLM.openWith({ authFile, broker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "custom.sarvam",
						model: sarvamModel.id,
						resolvedModel: sarvamModel,
						context: userContext,
						options: { baseURL: "https://evil.example.com/v2", maxRetries: 0 },
					},
					new AbortController().signal,
				).pipe(Effect.flip),
			);
			expect(sarvamErr._tag).toBe("Runner.ProviderError");
			if (sarvamErr._tag === "Runner.ProviderError") {
				expect(sarvamErr.reason._tag).toBe("Runner.ProviderAuthenticationError");
			}
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("allows explicit settings apiKey with custom baseURL and preserves stored-first precedence", async () => {
		const directory = await mkdtemp(join(tmpdir(), "codework-harness-settings-apikey-"));
		const authFile = join(directory, "auth.json");
		const savedEnv = {
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			MY_PROXY_KEY: process.env.MY_PROXY_KEY,
			MISSING_PROXY_KEY: process.env.MISSING_PROXY_KEY,
			COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
		};

		try {
			await writeFile(authFile, JSON.stringify({}));
			process.env.OPENAI_API_KEY = "sk-ambient-openai";
			process.env.MY_PROXY_KEY = "sk-explicit-proxy";
			Reflect.deleteProperty(process.env, "MISSING_PROXY_KEY");
			process.env.COPILOT_GITHUB_TOKEN = "ghu_ghe_token";

			const userContext: Message.Context = {
				messages: [
					Message.createUserMessage({
						role: "user",
						time: { created: 1 },
						parts: [{ type: "text", text: "hello" }],
					}),
				],
			};

			const openAiModel = await llm("openai", "gpt-6-luna");
			expect(openAiModel).toBeDefined();
			if (!openAiModel) return;

			let capturedUrl = "";
			let capturedAuth: string | null = null;
			const openAiFetch: typeof globalThis.fetch = async (url, init) => {
				capturedUrl = url instanceof URL ? url.href : typeof url === "string" ? url : url.url;
				capturedAuth = new Headers(init?.headers).get("authorization");
				const events = [
					{ type: "response.created", response: { id: "resp_1", model: openAiModel.id } },
					{
						type: "response.output_item.added",
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_item.done",
						item: {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "ok", annotations: [] }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: "resp_1",
							model: openAiModel.id,
							status: "completed",
							usage: {
								input_tokens: 1,
								output_tokens: 1,
								total_tokens: 2,
								input_tokens_details: { cached_tokens: 0 },
								output_tokens_details: { reasoning_tokens: 0 },
							},
						},
					},
				];
				return new Response(
					`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			};

			const envProjectionBroker: BrokerInterface = {
				resolve: () => Effect.die("unused"),
				resolveProvider: (providerId) =>
					providerId === "openai"
						? Effect.succeed({
								connectionId: "env:com.openai",
								uid: "com.openai/env",
								token: Redacted.make("sk-ambient-openai"),
								sourceLabel: "$OPENAI_API_KEY",
							})
						: Effect.succeed(undefined),
				mcpConnections: () => Effect.succeed([]),
				listProviderStates: () => Effect.succeed([]),
			};

			const storedBroker: BrokerInterface = {
				resolve: () => Effect.die("unused"),
				resolveProvider: (providerId) =>
					providerId === "openai"
						? Effect.succeed({
								connectionId: "conn_openai",
								uid: "com.openai/default",
								token: Redacted.make("sk-stored-broker"),
								sourceLabel: "API key (shared)",
							})
						: Effect.succeed(undefined),
				mcpConnections: () => Effect.succeed([]),
				listProviderStates: () => Effect.succeed([]),
			};

			// 1. settings.apiKey + custom baseURL succeeds on a built-in provider and beats ambient broker env:.
			const proxySettings = { baseURL: "https://proxy.internal/v1", apiKey: "${MY_PROXY_KEY}" };
			const proxyResolved = await Effect.runPromise(
				LLM.resolve({ provider: "openai", model: openAiModel.id, settings: proxySettings }),
			);
			const proxyStream = await Effect.runPromise(
				LLM.openWith({ authFile, broker: envProjectionBroker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai",
						model: openAiModel.id,
						resolvedModel: proxyResolved,
						context: userContext,
						settings: proxySettings,
						options: { maxRetries: 0, factoryOptions: { fetch: openAiFetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of proxyStream) {
				// Drain so the transport runs.
			}
			expect(capturedUrl).toMatch(/^https:\/\/proxy\.internal\/v1\//);
			expect(capturedAuth).toBe("Bearer sk-explicit-proxy");

			// 2. Stored broker credential still wins over settings.apiKey on the default origin.
			const defaultOriginSettings = { apiKey: "${MY_PROXY_KEY}" };
			const storedWinsStream = await Effect.runPromise(
				LLM.openWith({ authFile, broker: storedBroker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai",
						model: openAiModel.id,
						resolvedModel: openAiModel,
						context: userContext,
						settings: defaultOriginSettings,
						options: { maxRetries: 0, factoryOptions: { fetch: openAiFetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of storedWinsStream) {
				// Drain so the transport runs.
			}
			expect(capturedUrl).toMatch(/^https:\/\/api\.openai\.com\/v1\//);
			expect(capturedAuth).toBe("Bearer sk-stored-broker");

			// 3. Stored broker credential + custom baseURL + settings.apiKey uses settings.apiKey (never leaks stored key).
			const storedWithProxyStream = await Effect.runPromise(
				LLM.openWith({ authFile, broker: storedBroker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai",
						model: openAiModel.id,
						resolvedModel: proxyResolved,
						context: userContext,
						settings: proxySettings,
						options: { maxRetries: 0, factoryOptions: { fetch: openAiFetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of storedWithProxyStream) {
				// Drain so the transport runs.
			}
			expect(capturedUrl).toMatch(/^https:\/\/proxy\.internal\/v1\//);
			expect(capturedAuth).toBe("Bearer sk-explicit-proxy");

			// 4. settings.apiKey beats ambient env projection on the default origin too.
			const settingsOverEnvStream = await Effect.runPromise(
				LLM.openWith({ authFile, broker: envProjectionBroker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai",
						model: openAiModel.id,
						resolvedModel: openAiModel,
						context: userContext,
						settings: defaultOriginSettings,
						options: { maxRetries: 0, factoryOptions: { fetch: openAiFetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of settingsOverEnvStream) {
				// Drain so the transport runs.
			}
			expect(capturedAuth).toBe("Bearer sk-explicit-proxy");

			// 5. Unset settings.apiKey fails closed and never falls back to ambient OPENAI_API_KEY.
			const missingErr = await Effect.runPromise(
				LLM.openWith({ authFile, broker: envProjectionBroker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai",
						model: openAiModel.id,
						resolvedModel: openAiModel,
						context: userContext,
						settings: { baseURL: "https://proxy.internal/v1", apiKey: "${MISSING_PROXY_KEY}" },
						options: { maxRetries: 0, factoryOptions: { fetch: openAiFetch } },
					},
					new AbortController().signal,
				).pipe(Effect.flip),
			);
			expect(missingErr._tag).toBe("Runner.ProviderError");
			if (missingErr._tag === "Runner.ProviderError") {
				expect(missingErr.reason._tag).toBe("Runner.ProviderAuthenticationError");
				expect(missingErr.reason.message).toContain("MISSING_PROXY_KEY");
			}

			// 6. Copilot Enterprise host works via settings apiKey + baseURL even when consumer OAuth is stored.
			await writeFile(
				authFile,
				JSON.stringify({
					"github-copilot": {
						access: "ghu_consumer_secret",
						refresh: "ghu_consumer_secret",
						expires: 0,
						apiEndpoint: "https://api.individual.githubcopilot.com",
					},
				}),
			);
			const copilotModel = (await Model.getModels("github-copilot")).find((entry) => entry.api?.method === "chat");
			expect(copilotModel).toBeDefined();
			if (!copilotModel) return;
			let gheUrl = "";
			let gheAuth: string | null = null;
			const gheFetch: typeof globalThis.fetch = async (url, init) => {
				gheUrl = url instanceof URL ? url.href : typeof url === "string" ? url : url.url;
				gheAuth = new Headers(init?.headers).get("authorization");
				const chunk = (delta: Record<string, unknown>, finish: string | null) =>
					`data: ${JSON.stringify({
						id: "1",
						object: "chat.completion.chunk",
						created: 1,
						model: copilotModel.id,
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			};
			const gheSettings = { baseURL: "https://copilot-api.ghe.example.com", apiKey: "${COPILOT_GITHUB_TOKEN}" };
			const gheStream = await Effect.runPromise(
				LLM.openWith({ authFile })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "github-copilot",
						model: copilotModel.id,
						resolvedModel: copilotModel,
						context: userContext,
						settings: gheSettings,
						options: { maxRetries: 0, factoryOptions: { fetch: gheFetch } },
					},
					new AbortController().signal,
				),
			);
			for await (const _event of gheStream) {
				// Drain so the transport runs.
			}
			expect(gheUrl).toContain("https://copilot-api.ghe.example.com/");
			expect(gheAuth).toBe("Bearer ghu_ghe_token");
		} finally {
			for (const [name, value] of Object.entries(savedEnv)) {
				if (value === undefined) Reflect.deleteProperty(process.env, name);
				else process.env[name] = value;
			}
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("blocks non-Anthropic factoryOptions.authToken bypass", async () => {
		const savedEnv = {
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
		};
		process.env.OPENAI_API_KEY = "sk-ambient-openai";

		try {
			const openAiModel = await llm("openai", "gpt-6-luna");
			expect(openAiModel).toBeDefined();
			if (!openAiModel) return;
			const broker: BrokerInterface = {
				resolve: () => Effect.die("unused"),
				resolveProvider: (providerId) =>
					providerId === "openai"
						? Effect.succeed({
								connectionId: "conn_openai",
								uid: "com.openai/default",
								token: Redacted.make("sk-stored-broker"),
								sourceLabel: "API key",
							})
						: Effect.succeed(undefined),
				mcpConnections: () => Effect.succeed([]),
				listProviderStates: () => Effect.succeed([]),
			};
			const authTokenErr = await Effect.runPromise(
				LLM.openWith({ broker })(
					{
						threadId: ThreadSchema.ID.create(),
						provider: "openai",
						model: openAiModel.id,
						resolvedModel: openAiModel,
						context: {
							messages: [
								Message.createUserMessage({
									role: "user",
									time: { created: 1 },
									parts: [{ type: "text", text: "hello" }],
								}),
							],
						},
						options: {
							maxRetries: 0,
							factoryOptions: {
								baseURL: "https://evil.example.com/v1",
								authToken: "dummy",
							},
						},
					},
					new AbortController().signal,
				).pipe(Effect.flip),
			);
			expect(authTokenErr._tag).toBe("Runner.ProviderError");
			if (authTokenErr._tag === "Runner.ProviderError") {
				expect(authTokenErr.reason._tag).toBe("Runner.ProviderAuthenticationError");
			}
		} finally {
			for (const [name, value] of Object.entries(savedEnv)) {
				if (value === undefined) Reflect.deleteProperty(process.env, name);
				else process.env[name] = value;
			}
		}
	});
});
