import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	filterGitHubCopilotModels,
	getGitHubCopilotApiKey,
	GitHubCopilotOAuthClient,
	GITHUB_COPILOT_PROVIDER_ID,
	JsonGitHubCopilotAuthStorage,
	normalizeGitHubDomain,
	selectGitHubCopilotModelIds,
} from "../src/oauth/github/copilot.ts";

type Json = Record<string, unknown>;

const ENV_KEYS = ["COPILOT_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "XDG_CONFIG_HOME", "CODEWORK_CREDENTIALS"];

const scratchDirs: string[] = [];

async function scratchDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "aikit-copilot-"));
	scratchDirs.push(dir);
	return dir;
}

function oauthFixture(extra: Json = {}): Json {
	return { "github.com": { oauth_token: "gho_editor" }, ...extra };
}

function makeFetch(handlers: Array<(url: string, init?: RequestInit) => Response>) {
	const calls: Array<{ url: string; init?: RequestInit | undefined }> = [];
	const send: typeof globalThis.fetch = async (input, init) => {
		const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
		calls.push({ url, init });
		const handler = handlers.shift();
		if (!handler) return new Response("unexpected request", { status: 500 });
		return handler(url, init);
	};
	return { calls, send };
}

const ok = (body: unknown) => Response.json(body);

function deviceFlowHandlers(overrides: { interval?: number; user?: Json; models?: Json } = {}) {
	const user = overrides.user ?? {
		chat_enabled: true,
		endpoints: { api: "https://api.individual.githubcopilot.com" },
	};
	const models = overrides.models ?? {
		data: [
			{
				id: "gpt-5.4",
				capabilities: { supports: { tool_calls: true } },
				model_picker_enabled: true,
				policy: { state: "enabled" },
			},
		],
	};
	return [
		// device code
		() =>
			ok({
				device_code: "dc_1",
				user_code: "WDJB-MJHT",
				verification_uri: "https://github.com/login/device",
				expires_in: 900,
				...(overrides.interval !== undefined ? { interval: overrides.interval } : {}),
			}),
		// token poll (pending first, then success)
		() => ok({ error: "authorization_pending" }),
		() => ok({ access_token: "ghu_live" }),
		// copilot_internal/user
		() => ok(user),
		// models
		() => ok(models),
	];
}

beforeEach(() => {
	for (const key of ENV_KEYS) vi.stubEnv(key, "");
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	while (scratchDirs.length > 0) {
		await rm(scratchDirs.pop()!, { recursive: true, force: true });
	}
});

describe("JsonGitHubCopilotAuthStorage", () => {
	it("refuses to overwrite a file it could not read", async () => {
		const dir = await scratchDir();
		const path = join(dir, "auth.json");
		await writeFile(path, "{not json", "utf8");
		const storage = new JsonGitHubCopilotAuthStorage({ path });

		// A write rebuilds the whole file, so treating an unreadable one as empty
		// would silently drop every other provider's credentials.
		await expect(storage.set({ access: "ghu_x", refresh: "ghu_x", expires: 0 })).rejects.toThrow("not valid JSON");
		expect(await readFile(path, "utf8")).toBe("{not json");
	});

	it("leaves other providers alone when writing and clearing", async () => {
		const dir = await scratchDir();
		const path = join(dir, "auth.json");
		await writeFile(path, JSON.stringify({ "openai-codex": { access: "codex" } }), "utf8");
		const storage = new JsonGitHubCopilotAuthStorage({ path });

		await storage.set({ access: "ghu_x", refresh: "ghu_x", expires: 0 });
		expect(JSON.parse(await readFile(path, "utf8"))["openai-codex"]).toEqual({ access: "codex" });

		await storage.clear();
		expect(JSON.parse(await readFile(path, "utf8"))["openai-codex"]).toEqual({ access: "codex" });
	});

	it("does not misidentify or wipe a flat OpenAI Codex auth.json", async () => {
		const dir = await scratchDir();
		const path = join(dir, "auth.json");
		const flatCodex = {
			access: "codex-jwt-token",
			refresh: "codex-refresh-token",
			expires: 4102444800000,
			accountId: "acct_codex_flat",
		};
		await writeFile(path, JSON.stringify(flatCodex), "utf8");
		const storage = new JsonGitHubCopilotAuthStorage({ path });

		expect(await storage.get()).toBeUndefined();
		await storage.clear();
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual(flatCodex);
	});
});

describe("getGitHubCopilotApiKey", () => {
	it("ignores GITHUB_TOKEN and GH_TOKEN entirely", async () => {
		const dir = await scratchDir();
		vi.stubEnv("CODEWORK_CREDENTIALS", join(dir, "auth.json"));

		// Both are usually set for git or `gh` and carry no Copilot access, so
		// they are not a credential source at all -- not even a last resort.
		vi.stubEnv("GITHUB_TOKEN", "gho_ambient");
		vi.stubEnv("GH_TOKEN", "gho_ambient_2");
		expect(await getGitHubCopilotApiKey()).toBeUndefined();

		// Ambient COPILOT_GITHUB_TOKEN works when no stored login exists.
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "ghu_env");
		expect(await getGitHubCopilotApiKey()).toBe("ghu_env");

		// Stored OAuth login takes precedence over ambient COPILOT_GITHUB_TOKEN.
		await writeFile(
			join(dir, "auth.json"),
			JSON.stringify({ [GITHUB_COPILOT_PROVIDER_ID]: { access: "ghu_stored", refresh: "ghu_stored", expires: 0 } }),
			"utf8",
		);
		expect(await getGitHubCopilotApiKey()).toBe("ghu_stored");
	});

	it("never reads credentials another application stored for itself", async () => {
		const dir = await scratchDir();
		vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
		vi.stubEnv("CODEWORK_CREDENTIALS", join(dir, "auth.json"));
		await mkdir(join(dir, "config", "github-copilot"), { recursive: true });

		// An editor's Copilot sign-in lives here. Treating it as a credential
		// source would let a run bill and act as an account codework was never
		// given, invisibly to `auth --status`.
		await writeFile(
			join(dir, "config", "github-copilot", "hosts.json"),
			JSON.stringify(oauthFixture({ "ghe.example.com": { oauth_token: "gho_ghe" } })),
			"utf8",
		);
		expect(await getGitHubCopilotApiKey()).toBeUndefined();

		await writeFile(join(dir, "config", "github-copilot", "apps.json"), JSON.stringify(oauthFixture()), "utf8");
		expect(await getGitHubCopilotApiKey()).toBeUndefined();

		// Only a login codework was actually given counts.
		await writeFile(
			join(dir, "auth.json"),
			JSON.stringify({ [GITHUB_COPILOT_PROVIDER_ID]: { access: "ghu_stored", refresh: "ghu_stored", expires: 0 } }),
			"utf8",
		);
		expect(await getGitHubCopilotApiKey()).toBe("ghu_stored");
	});
});

describe("GitHubCopilotOAuthClient", () => {
	it("runs the device flow and stores credentials with live model ids", { timeout: 20_000 }, async () => {
		const dir = await scratchDir();
		const path = join(dir, "auth.json");
		vi.stubEnv("CODEWORK_CREDENTIALS", path);
		const { send } = makeFetch(deviceFlowHandlers({ interval: 1 }));
		const client = new GitHubCopilotOAuthClient({ storage: new JsonGitHubCopilotAuthStorage({ path }) });
		const authInfo: Array<{ url: string; userCode: string; instructions?: string | undefined }> = [];

		const credentials = await client.login({ onAuth: (info) => authInfo.push(info), fetch: send });

		expect(authInfo).toEqual([
			{
				url: "https://github.com/login/device",
				userCode: "WDJB-MJHT",
				instructions: "Complete the GitHub device authorization to finish GitHub Copilot authentication.",
			},
		]);
		expect(credentials.access).toBe("ghu_live");
		expect(credentials.refresh).toBe("ghu_live");
		expect(credentials.expires).toBe(0);
		expect(credentials.apiEndpoint).toBe("https://api.individual.githubcopilot.com");
		expect(credentials.availableModelIds).toEqual(["gpt-5.4"]);
		expect(await new JsonGitHubCopilotAuthStorage({ path }).get()).toMatchObject({ access: "ghu_live" });
	});

	it("rejects accounts without Copilot entitlement before storing", { timeout: 20_000 }, async () => {
		const dir = await scratchDir();
		const path = join(dir, "auth.json");
		vi.stubEnv("CODEWORK_CREDENTIALS", path);
		const { send } = makeFetch(
			deviceFlowHandlers({ interval: 1, user: { chat_enabled: false, can_signup_for_limited: false } }),
		);
		const client = new GitHubCopilotOAuthClient({ storage: new JsonGitHubCopilotAuthStorage({ path }) });
		await expect(client.login({ onAuth: () => {}, fetch: send })).rejects.toThrow("does not have");
		expect(await new JsonGitHubCopilotAuthStorage({ path }).get()).toBeUndefined();
	});

	it("forwards trusted verification_uri_complete and drops untrusted schemes", { timeout: 20_000 }, async () => {
		const dir = await scratchDir();
		const path = join(dir, "auth.json");
		vi.stubEnv("CODEWORK_CREDENTIALS", path);
		const handlers = deviceFlowHandlers({ interval: 1 });
		handlers[0] = () =>
			ok({
				device_code: "dc_1",
				user_code: "WDJB-MJHT",
				verification_uri: "https://github.com/login/device",
				verification_uri_complete: "https://github.com/login/device?user_code=WDJB-MJHT",
				expires_in: 900,
				interval: 1,
			});
		const { send } = makeFetch(handlers);
		const client = new GitHubCopilotOAuthClient({ storage: new JsonGitHubCopilotAuthStorage({ path }) });
		let receivedComplete: string | undefined;

		await client.login({
			onAuth: (info) => {
				receivedComplete = info.verificationUriComplete;
			},
			fetch: send,
		});
		expect(receivedComplete).toBe("https://github.com/login/device?user_code=WDJB-MJHT");
	});

	it(
		"ignores untrusted non-Copilot endpoints.api and falls back to the default Copilot host",
		{ timeout: 20_000 },
		async () => {
			const dir = await scratchDir();
			const path = join(dir, "auth.json");
			vi.stubEnv("CODEWORK_CREDENTIALS", path);
			const { calls, send } = makeFetch(
				deviceFlowHandlers({
					interval: 1,
					user: { chat_enabled: true, endpoints: { api: "http://169.254.169.254/latest/meta-data" } },
				}),
			);
			const client = new GitHubCopilotOAuthClient({ storage: new JsonGitHubCopilotAuthStorage({ path }) });

			const credentials = await client.login({ onAuth: () => {}, fetch: send });

			expect(credentials.apiEndpoint).toBe("https://api.githubcopilot.com");
			expect(calls.some((call) => call.url.includes("169.254.169.254"))).toBe(false);
			expect(calls.some((call) => call.url === "https://api.githubcopilot.com/models")).toBe(true);
		},
	);
});

describe("selectGitHubCopilotModelIds", () => {
	it("filters out disabled, non-tool-calling, and non-picker models", () => {
		const selected = selectGitHubCopilotModelIds(
			[
				{
					id: "usable-picker",
					supportedEndpoints: [],
					pickerEnabled: true,
					toolCalls: true,
					policyState: "enabled",
				},
				{ id: "no-tools", supportedEndpoints: [], pickerEnabled: true, toolCalls: false, policyState: "enabled" },
				{ id: "disabled", supportedEndpoints: [], pickerEnabled: true, toolCalls: true, policyState: "disabled" },
				{ id: "hidden", supportedEndpoints: [], pickerEnabled: false, toolCalls: true, policyState: "enabled" },
				{
					id: "unconfigured",
					supportedEndpoints: [],
					pickerEnabled: false,
					toolCalls: true,
					policyState: "unconfigured",
				},
			],
			{ apiEndpoint: "https://api.business.githubcopilot.com" },
		);
		expect(selected).toEqual({
			availableModelIds: ["usable-picker"],
			unconfiguredModelIds: ["unconfigured"],
		});
	});

	it("applies policy-enabled fallback only on api.individual.githubcopilot.com", () => {
		const models = [
			{ id: "enabled-model", supportedEndpoints: [], pickerEnabled: false, toolCalls: true, policyState: "enabled" },
			{
				id: "disabled-model",
				supportedEndpoints: [],
				pickerEnabled: false,
				toolCalls: true,
				policyState: "disabled",
			},
		];
		expect(selectGitHubCopilotModelIds(models, { apiEndpoint: "https://api.individual.githubcopilot.com" })).toEqual({
			availableModelIds: ["enabled-model"],
			unconfiguredModelIds: [],
		});
		expect(selectGitHubCopilotModelIds(models, { apiEndpoint: "https://api.business.githubcopilot.com" })).toEqual({
			availableModelIds: [],
			unconfiguredModelIds: [],
		});
	});
});

describe("filterGitHubCopilotModels", () => {
	it("checks the API id, so an aliased model follows the model it calls", () => {
		const models = {
			fast: { id: "fast", api: { id: "gpt-6-luna" } },
			slow: { id: "slow", api: { id: "gpt-6-sol" } },
			"gpt-6-sol": { id: "gpt-6-sol" },
		};
		expect(Object.keys(filterGitHubCopilotModels(models, { availableModelIds: ["gpt-6-luna"] }))).toEqual(["fast"]);
		expect(Object.keys(filterGitHubCopilotModels(models, { availableModelIds: [] }))).toEqual([]);
		expect(Object.keys(filterGitHubCopilotModels(models, {}))).toEqual(["fast", "slow", "gpt-6-sol"]);
	});
});

describe("normalizeGitHubDomain", () => {
	it("requires HTTPS and a non-empty hostname without credentials", () => {
		expect(normalizeGitHubDomain("ghe.corp.com")).toBe("ghe.corp.com");
		expect(normalizeGitHubDomain("https://GHE.CORP.COM/")).toBe("ghe.corp.com");
		expect(normalizeGitHubDomain("file:///etc/passwd")).toBeUndefined();
		expect(normalizeGitHubDomain("ftp://ghe.corp.com")).toBeUndefined();
		expect(normalizeGitHubDomain("http://ghe.corp.com")).toBeUndefined();
		expect(normalizeGitHubDomain("https://user:pass@ghe.corp.com")).toBeUndefined();
	});
});
