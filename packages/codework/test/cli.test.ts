/* @effect-diagnostics nodeBuiltinImport:off -- this suite spawns the CLI as a child process. */
/* @effect-diagnostics cryptoRandomUUID:off -- fixtures only need a distinct temp path. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventList } from "@codeworksh/harness/effect";
import { Effect, Stream } from "effect";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Client from "../src/server/client.ts";
import * as Envelope from "../src/server/envelope.ts";
import { runCli, serveCli, streaming, toolCalls, truncating, writeSettings } from "./fixtures/cli.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const models = fileURLToPath(new URL("../../../models.gen.json", import.meta.url));

/**
 * The CLI discovers project settings from the directory it runs in, and searches upward, so a
 * child spawned in this repository would read the repository's own file. Every spawn below runs
 * in a temp directory instead, which is what "isolated" has to mean once discovery walks up.
 */
const run = (...args: ReadonlyArray<string>) => {
	const cwd = mkdtempSync(join(tmpdir(), "codework-cli-cwd-"));
	try {
		return spawnSync(process.execPath, ["--conditions=development", cli, ...args], { encoding: "utf8", cwd });
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
};

const runIsolated = (env: NodeJS.ProcessEnv, ...args: ReadonlyArray<string>) => {
	const home = mkdtempSync(join(tmpdir(), "codework-cli-"));
	try {
		return runIn(home, env, ...args);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
};

/** `runIsolated` against a home the caller owns, for commands whose effect outlives one spawn. */
const runIn = (home: string, env: NodeJS.ProcessEnv, ...args: ReadonlyArray<string>) => {
	{
		// HOME too: provider SDKs cache credentials under it (e.g. Vercel's OIDC
		// token in ~/Library/Application Support), so "isolated" must hide them.
		// The catalog is pinned to the workspace's unless a case says otherwise, so no
		// spawn downloads one into its throwaway home.
		const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, CODEWORK_MODELS_FILE: models, ...env };
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete childEnv[key];
		}
		return spawnSync(
			process.execPath,
			["--conditions=development", cli, "--home", home, "--database", ":memory:", ...args],
			{
				encoding: "utf8",
				env: childEnv,
				cwd: home,
				timeout: 20_000,
			},
		);
	}
};

/** A catalog file that is not JSON. */
const invalidCatalog = () => {
	const path = join(tmpdir(), `invalid-models-${crypto.randomUUID()}.json`);
	writeFileSync(path, "{");
	return path;
};

describe("codework CLI", () => {
	it("reads custom settings from --user-config-dir without requiring model flags", () => {
		const dir = mkdtempSync(join(tmpdir(), "codework-cli-settings-"));
		try {
			writeFileSync(
				join(dir, "settings.jsonc"),
				JSON.stringify({ model: { provider: "settings-test-provider", id: "settings-test-model" } }),
			);
			const result = runIsolated({ CODEWORK_MODELS_FILE: models }, "--user-config-dir", dir, "run", "test");
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("settings-test-provider");
			expect(result.stderr).toContain("settings-test-model");
			expect(result.stderr).toContain("error[model-not-found-error]");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rereads --user-config-dir settings on every invocation, including a revert", () => {
		const dir = mkdtempSync(join(tmpdir(), "codework-cli-settings-cycle-"));
		const write = (settings: object) => writeFileSync(join(dir, "settings.jsonc"), JSON.stringify(settings));
		const select = (stderr: string) => [/provider[^a-z0-9]+([a-z0-9-]+)/i.exec(stderr)?.[1] ?? "", stderr];
		try {
			// A: a selection plus a key that only A carries.
			write({ model: { provider: "cycle-a-provider", id: "cycle-a-model", options: { maxRetries: 7 } } });
			const first = runIsolated({ CODEWORK_MODELS_FILE: models }, "--user-config-dir", dir, "run", "test");
			expect(first.stderr).toContain("cycle-a-provider");
			expect(first.stderr).toContain("cycle-a-model");

			// B: a different selection, and A's extra key is absent from the file.
			write({ model: { provider: "cycle-b-provider", id: "cycle-b-model" } });
			const second = runIsolated({ CODEWORK_MODELS_FILE: models }, "--user-config-dir", dir, "run", "test");
			expect(second.stderr).toContain("cycle-b-provider");
			expect(second.stderr).toContain("cycle-b-model");
			expect(second.stderr).not.toContain("cycle-a-model");

			// Back to A: the earlier selection returns rather than sticking on B.
			write({ model: { provider: "cycle-a-provider", id: "cycle-a-model", options: { maxRetries: 7 } } });
			const third = runIsolated({ CODEWORK_MODELS_FILE: models }, "--user-config-dir", dir, "run", "test");
			expect(third.stderr).toContain("cycle-a-provider");
			expect(third.stderr).toContain("cycle-a-model");
			expect(third.stderr).not.toContain("cycle-b-model");
			expect(select(third.stderr)[0]).toBe(select(first.stderr)[0]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("documents local as the default and exposes remote sandbox flags", () => {
		const result = run("run", "--help");

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("--sandbox-driver string");
		expect(result.stdout).toContain("default: local");
		expect(result.stdout).toContain("Sandbox driver for a new session");
		expect(result.stdout).toContain("--sandbox-provider-id string");
	});

	it("validates sandbox names against the harness registry", () => {
		const result = runIsolated({}, "run", "--sandbox-driver", "missing", "test");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain('sandbox driver "missing" is not registered');
		expect(result.stderr).toContain("available: local, daytona, memory, sqldb, vercel");
	});

	it("requires a provider sandbox ID to name its driver", () => {
		const result = run("run", "--sandbox-provider-id", "existing-id", "test");

		expect(result.status).toBe(1);
		expect(result.stderr).toBe("error: --sandbox-provider-id requires a remote --sandbox-driver\n");
	});

	it("reports an invalid model catalog without an Effect stack", () => {
		const result = runIsolated(
			{ CODEWORK_MODELS_FILE: invalidCatalog() },
			"run",
			"--provider",
			"openrouter",
			"--model",
			"stealth/ox-alpha",
			"test",
		);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("error[model-catalog-invalid]: model catalog contains invalid json");
		expect(result.stderr).toContain("hint: run `codework models refresh`");
		expect(result.stderr).not.toContain("Runner.TurnError");
		expect(result.stderr).not.toContain("at Loop.runTurn");
	});

	it("reports a missing provider API key with its taxonomy and remedy", () => {
		const result = runIsolated(
			{ CODEWORK_MODELS_FILE: models, OPENROUTER_API_KEY: undefined },
			"run",
			"--provider",
			"openrouter",
			"--model",
			"z-ai/glm-5.3-flash",
			"test",
		);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("error[provider-authentication-error]");
		expect(result.stderr).toContain("openrouter API key is missing");
		expect(result.stderr).toContain("hint: set OPENROUTER_API_KEY and retry");
		expect(result.stderr).not.toContain("Runner.TurnError");
		expect(result.stderr).not.toContain("at Loop.runTurn");
		expect(result.stderr).not.toContain("requestBodyValues");
		expect(result.stderr).not.toContain("AI_LoadAPIKeyError");
	});

	it("reports the sanitized remote sandbox provider failure", () => {
		const result = runIsolated({ VERCEL_OIDC_TOKEN: undefined }, "run", "--sandbox-driver", "vercel", "test");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("error: SandboxProviderError - Could not get credentials from OIDC context.");
		expect(result.stderr).toContain("driver: vercel");
		expect(result.stderr).toContain("operation: create");
		expect(result.stderr).toContain("traceback:\nSandboxProviderError: The vercel sandbox failed to create:");
	});

	it("documents remote runs and rejects server-owned flags on the client", () => {
		expect(run("run", "--help").stdout).toContain("--server");
		const result = run("run", "--server", "ws://127.0.0.1:1/rpc/v1", "--database", ":memory:", "hello");
		expect(result.status).toBe(1);
		expect(result.stderr).toBe(
			"error: --database and --user-config-dir belong on codework serve when using --server\n",
		);
	});

	it("rejects out-of-range listening ports", () => {
		const result = run("serve", "--port", "65536");
		expect(result.status).toBe(1);
	});

	it("documents serve --host and --port", () => {
		const result = run("serve", "--help");

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("--host");
		expect(result.stdout).toContain("--port");
	});

	it("keeps machine commands under machine, and connector for Connectors only", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-machine-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		const section = (text: string, name: string) =>
			(`\n${text}`.split(`\n${name}\n`)[1] ?? "")
				.split(/\n[A-Z]+\n/)[0]!
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== "");
		const shown = (...args: ReadonlyArray<string>) => {
			const result = runIn(home, {}, ...args);
			return {
				status: result.status,
				description: section(result.stdout, "DESCRIPTION"),
				subcommands: section(result.stdout, "SUBCOMMANDS").map((line) => line.split(/\s+/)[0]),
				errors: ["ERRORS", "ERROR"].flatMap((name) => section(result.stdout + result.stderr, name)),
			};
		};
		const result = {
			machine: shown("machine"),
			connector: shown("connector"),
			"connector --machine-id": shown("connector", "--machine-id", "0196f3a0-0000-7000-8000-000000000001"),
			disconnect: shown("disconnect"),
			service: shown("service"),
			"machine.json written": existsSync(join(home, "machine.json")),
		};
		await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/cli.machine.json");
	});

	it("documents models --provider and subcommands", () => {
		const result = run("models", "--help");

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("--provider");
		expect(result.stdout).toContain("Model catalog provider ID");
		expect(result.stdout).toContain("providers");
		expect(result.stdout).toContain("refresh");
	});

	it("documents OAuth management as subcommands", () => {
		const result = run("auth", "--help");

		expect(result.status).toBe(0);
		for (const command of ["login", "status", "refresh", "logout"]) {
			expect(result.stdout).toContain(command);
		}

		const login = run("auth", "login", "--help");
		expect(login.stdout).toContain("--openai-codex");
		expect(login.stdout).toContain("--github-copilot");
		expect(login.stdout).toContain("--device");

		// Login-only options stay off the read commands.
		const status = run("auth", "status", "--help");
		expect(status.stdout).not.toContain("--device");
		expect(status.stdout).not.toContain("--enable-models");
	});

	it("requires exactly one auth provider", () => {
		expect(run("auth", "login").status).toBe(1);
		expect(run("auth", "login", "--openai-codex", "--github-copilot").stderr).toContain(
			"choose exactly one provider",
		);
	});

	it("rejects Copilot-only flags on the Codex login", () => {
		const result = run("auth", "login", "--openai-codex", "--enterprise", "github.acme.com");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("only apply to --github-copilot");
	});

	it("reads GitHub Copilot status without exposing the token", () => {
		const dir = mkdtempSync(join(tmpdir(), "codework-auth-copilot-"));
		const authFile = join(dir, "auth.json");
		try {
			writeFileSync(
				authFile,
				JSON.stringify({
					"github-copilot": {
						access: "ghu_secret",
						refresh: "ghu_secret",
						expires: 0,
						apiEndpoint: "https://api.individual.githubcopilot.com",
						availableModelIds: ["gpt-5.4", "claude-opus-5"],
					},
				}),
			);

			const result = run("auth", "status", "--github-copilot", "--auth-file", authFile);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("API endpoint: https://api.individual.githubcopilot.com");
			expect(result.stdout).toContain("Available models: 2");
			expect(result.stdout).toContain("Expires: never");
			expect(result.stdout).not.toContain("ghu_secret");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads an expired login without refreshing it", () => {
		const dir = mkdtempSync(join(tmpdir(), "codework-auth-expired-"));
		const authFile = join(dir, "auth.json");
		try {
			writeFileSync(
				authFile,
				JSON.stringify({
					"openai-codex": {
						access: "stale-access",
						refresh: "stale-refresh",
						expires: 1,
						accountId: "acct_stale",
					},
				}),
			);

			// --status is a read: it must not reach the network to renew this.
			const result = run("auth", "status", "--openai-codex", "--auth-file", authFile);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Account: acct_stale");
			expect(result.stdout).not.toContain("stale-access");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps --json stdout parseable", () => {
		const dir = mkdtempSync(join(tmpdir(), "codework-auth-json-"));
		const authFile = join(dir, "auth.json");
		try {
			writeFileSync(
				authFile,
				JSON.stringify({
					"github-copilot": {
						access: "ghu_secret",
						refresh: "ghu_secret",
						expires: 0,
						apiEndpoint: "https://api.individual.githubcopilot.com",
					},
				}),
			);

			const result = run("auth", "status", "--github-copilot", "--json", "--auth-file", authFile);

			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({
				provider: "github-copilot",
				apiEndpoint: "https://api.individual.githubcopilot.com",
			});
			expect(result.stdout).not.toContain("ghu_secret");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("offers a device-code login for Codex only", () => {
		// Copilot has no other flow, so the flag would be meaningless there.
		const result = run("auth", "login", "--github-copilot", "--device");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("always uses the device-code flow");
	});

	it("has no refresh path for GitHub Copilot", () => {
		const result = run("auth", "refresh", "--github-copilot");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("do not expire");
	});

	it("reads OAuth status without exposing stored tokens", () => {
		const dir = mkdtempSync(join(tmpdir(), "codework-auth-"));
		const authFile = join(dir, "auth.json");
		try {
			writeFileSync(
				authFile,
				JSON.stringify({
					"openai-codex": {
						access: "access-secret",
						refresh: "refresh-secret",
						expires: 4_102_444_800_000,
						accountId: "acct_cli",
					},
				}),
			);

			const result = run("auth", "status", "--openai-codex", "--auth-file", authFile);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Account: acct_cli");
			expect(result.stdout).not.toContain("access-secret");
			expect(result.stdout).not.toContain("refresh-secret");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports the selected home when OAuth credentials are missing", () => {
		const home = mkdtempSync(join(tmpdir(), "codework-auth-home-"));
		try {
			const result = run("--home", home, "auth", "status", "--openai-codex");

			expect(result.status).toBe(1);
			expect(result.stderr).toContain(`no OpenAI Codex credentials found at ${join(home, "aikit/auth.json")}`);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("lists all models with models command", () => {
		const result = runIsolated({ CODEWORK_MODELS_FILE: models }, "models");

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("openai/gpt-6-luna\n");
		expect(result.stdout).toContain("anthropic/claude-sonnet-5-5\n");
	});

	it("filters models by provider with models --provider", () => {
		const result = runIsolated({ CODEWORK_MODELS_FILE: models }, "models", "--provider", "openai");

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("openai/gpt-6-luna\n");
		expect(result.stdout).not.toContain("anthropic/");
	});

	it("lists available model providers with models providers", () => {
		const result = runIsolated({ CODEWORK_MODELS_FILE: models }, "models", "providers");

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("openai\n");
		expect(result.stdout).toContain("anthropic\n");
		expect(result.stdout).toContain("openrouter\n");
	});

	it("rejects an unknown models --provider", () => {
		const result = runIsolated({ CODEWORK_MODELS_FILE: models }, "models", "--provider", "not-a-provider");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain('provider "not-a-provider" is not in the catalog');
		expect(result.stderr).toContain("hint: run `codework models providers`");
	});

	it("reports an invalid model catalog from models without an Effect stack", () => {
		const result = runIsolated({ CODEWORK_MODELS_FILE: invalidCatalog() }, "models");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("error[model-catalog-invalid]: model catalog contains invalid json");
		expect(result.stderr).toContain("hint: run `codework models refresh`");
		expect(result.stderr).not.toContain("Runner.TurnError");
		expect(result.stderr).not.toContain("at Loop.runTurn");
	});

	it("refreshes the catalog in the home only when it is stale or forced", () => {
		const home = mkdtempSync(join(tmpdir(), "codework-refresh-"));
		const catalog = join(home, "models.gen.json");
		// aikit's recorded catalog stands in for the published one.
		const published = new URL("../../aikit/test/__artifacts__/modelgen.json", import.meta.url).href;
		const env = { CODEWORK_MODELS_FILE: undefined, CODEWORK_CATALOG_URL: published };
		try {
			const first = runIn(home, env, "models", "refresh");
			expect(first.status).toBe(0);
			expect(first.stdout).toBe(`${catalog}\n`);
			expect(first.stderr).toContain(`Refreshed model catalog at ${catalog}`);
			expect(existsSync(catalog)).toBe(true);

			const second = runIn(home, env, "models", "refresh");
			expect(second.status).toBe(0);
			expect(second.stderr).toContain("is fresh; pass --force");

			const forced = runIn(home, env, "models", "refresh", "--force");
			expect(forced.status).toBe(0);
			expect(forced.stderr).toContain(`Refreshed model catalog at ${catalog}`);

			const listed = runIn(home, env, "models", "providers");
			expect(listed.status).toBe(0);
			expect(listed.stdout).toContain("openai-codex\n");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("prints a response cut off at the output token limit, warns, and exits 1", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-truncated-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		const fake = await truncating("The answer starts here and");
		writeSettings(home, fake.url);

		const result = await runCli(
			["--home", home, "--database", ":memory:", "--user-config-dir", home, "run", "Answer at length."],
			{ cwd: home, env: { ...process.env, HOME: home, CODEWORK_MODELS_FILE: models } },
		);

		expect(result.status, result.stderr).toBe(1);
		expect(result.stdout, result.stderr).toBe("The answer starts here and\n");
		const warning = "Response was truncated: the model reached its output token limit.\n";
		expect(result.stderr.endsWith(warning), result.stderr).toBe(true);
		await expect(
			`${JSON.stringify({ status: result.status, stdout: result.stdout, warning }, null, "\t")}\n`,
		).toMatchFileSnapshot("./__artifacts__/cli.truncated.json");
	}, 60_000);

	// A run ends with `session.run.failed`, never a success: a remote run must take that as its end.
	it("reports a remote run ended by replies cut off with tool calls, and exits 1", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-run-failed-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		const fake = await streaming((_body, response) => {
			response.send(toolCalls([{ name: "bash", arguments: { command: "echo cut" } }]));
			response.finish("length");
		});
		writeSettings(home, fake.url);
		// The CLI finds the server's token in the home it resolves, here through CODEWORK_HOME_DIR.
		const env = { ...process.env, HOME: home, CODEWORK_HOME_DIR: home, CODEWORK_MODELS_FILE: models };
		const server = await serveCli(["--home", home, "--user-config-dir", home], { cwd: home, env });

		const result = await runCli(["run", "--server", server.url, "Run a long command."], { cwd: home, env });

		expect(result.status, result.stderr).toBe(1);
		expect(fake.requests).toHaveLength(2);
		const message = "The response hit the output token limit with tool calls 2 times in a row; the run is ended";
		expect(result.stderr, result.stderr).toContain(message);
		await expect(
			`${JSON.stringify({ status: result.status, stderr: result.stderr.slice(result.stderr.indexOf("error")) }, null, "\t")}\n`,
		).toMatchFileSnapshot("./__artifacts__/cli.run-failed.json");
	}, 60_000);

	// A client waiting on `codework run --server` settles on its own run's answer, even when a
	// follow-up queued behind it subsequently fails with a provider error.
	it("settles the first remote run on its own answer when a queued follow-up fails", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-followup-settle-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		let firstEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			firstEntered = resolve;
		});
		let releaseFirst!: () => void;
		const release = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const fake = await streaming((_body, response, index) => {
			if (index === 0) {
				response.send({ role: "assistant", content: "First answer." });
				firstEntered();
				void release.then(() => response.finish("stop"));
				return;
			}
			response.fail(400, "Follow-up request failed.");
		});
		writeSettings(home, fake.url);
		const env = { ...process.env, HOME: home, CODEWORK_HOME_DIR: home, CODEWORK_MODELS_FILE: models };
		const server = await serveCli(["--home", home, "--user-config-dir", home], { cwd: home, env });

		let onSession!: (id: string) => void;
		const sessionReady = new Promise<string>((resolve) => {
			onSession = resolve;
		});
		const firstRun = runCli(["run", "--server", server.url, "First prompt."], {
			cwd: home,
			env,
			onStderr: (text) => {
				const match = /\b(ses_[A-Za-z0-9-]+)\b/.exec(text);
				if (match?.[1] !== undefined) onSession(match[1]);
			},
		});

		const sessionId = await sessionReady;
		await entered;

		// Watch live admissions on the server so we release the first answer only once the follow-up is queued.
		let secondRun!: Promise<Awaited<ReturnType<typeof runCli>>>;
		await Effect.runPromise(
			Effect.gen(function* () {
				const rpc = yield* Client.make;
				yield* rpc["event.subscribe"]({}).pipe(
					Stream.tap((envelope) => {
						if (envelope.type === Envelope.Connected.type) {
							secondRun = runCli(["run", "--server", server.url, "--session", sessionId, "Second prompt."], {
								cwd: home,
								env,
							});
						}
						return Effect.void;
					}),
					Stream.filter((envelope) => {
						if (envelope.type !== EventList.PromptAdmitted.type) return false;
						const data = envelope.data as {
							readonly prompt?: { readonly parts?: ReadonlyArray<{ readonly text?: string }> };
						};
						return data.prompt?.parts?.some((part) => part.text === "Second prompt.") === true;
					}),
					Stream.take(1),
					Stream.runDrain,
				);
			}).pipe(
				Effect.scoped,
				Effect.provide(Client.layer({ url: server.url, token: server.token })),
				Effect.timeout("15 seconds"),
			),
		);

		releaseFirst();
		const [first, second] = await Promise.all([firstRun, secondRun]);

		expect(fake.requests).toHaveLength(2);
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout, first.stderr).toBe("First answer.\n");
		expect(first.stderr).not.toContain("follow-up request failed");
		expect(second.status, second.stderr).toBe(1);
		expect(second.stdout, second.stderr).toBe("");
		expect(second.stderr, second.stderr).toContain("follow-up request failed");

		const errorText = (stderr: string) => {
			const idx = stderr.indexOf("error");
			return idx === -1 ? null : stderr.slice(idx);
		};
		await expect(
			`${JSON.stringify(
				{
					first: { status: first.status, stdout: first.stdout, error: errorText(first.stderr) },
					second: { status: second.status, stdout: second.stdout, error: errorText(second.stderr) },
				},
				null,
				"\t",
			)}\n`,
		).toMatchFileSnapshot("./__artifacts__/cli.followup-settle.json");
	}, 60_000);

	it("tells the model when its tool call arguments are not valid JSON", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-malformed-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		const malformed = '{"path":"notes.txt","content":"hi","mode":.5}';
		const fake = await streaming((body, response) => {
			const result = body.messages.find((message) => message.role === "tool");
			if (result !== undefined) {
				response.send({ role: "assistant", content: "Noted." });
				response.finish("stop");
				return;
			}
			response.send({
				role: "assistant",
				tool_calls: [
					{ index: 0, id: "call_0", type: "function", function: { name: "write", arguments: malformed } },
				],
			});
			response.finish("tool_calls");
		});
		writeSettings(home, fake.url);

		const result = await runCli(
			["--home", home, "--database", ":memory:", "--user-config-dir", home, "run", "Write notes.txt."],
			{ cwd: home, env: { ...process.env, HOME: home, CODEWORK_MODELS_FILE: models } },
		);

		expect(result.status, result.stderr).toBe(0);
		expect(fake.requests).toHaveLength(2);
		expect(existsSync(join(home, "notes.txt"))).toBe(false);
		const toolResult = fake.requests[1]?.messages.find((message) => message.role === "tool")?.content;
		await expect(`${JSON.stringify({ toolResult, stdout: result.stdout }, null, "\t")}\n`).toMatchFileSnapshot(
			"./__artifacts__/cli.malformed-arguments.json",
		);
	}, 60_000);

	it("refuses incompatible (pre-reset and newer) databases, naming the file and cleanup hint, and exits 1", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-incompatible-database-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		const fake = await streaming((_body, response) => {
			response.send({ role: "assistant", content: "hello" });
			response.finish("stop");
		});
		writeSettings(home, fake.url);
		const options = { cwd: home, env: { ...process.env, HOME: home, CODEWORK_MODELS_FILE: models } };
		const args = ["--home", home, "--user-config-dir", home, "run", "Say hello."];
		const created = await runCli(args, options);
		expect(created.status, created.stderr).toBe(0);

		// 1. Pre-reset date-prefixed database -> error[migration-diverged]
		const file = join(home, "data", "codework.db");
		const oldDb = new DatabaseSync(file);
		const applied = oldDb
			.prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
			.all() as Array<{ readonly migration_id: number; readonly name: string }>;
		oldDb.exec("DELETE FROM effect_sql_migrations");
		oldDb.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (202610290001, 'init')");
		oldDb.close();
		const oldResult = await runCli(args, options);
		expect(oldResult.status, oldResult.stderr).toBe(1);
		expect(oldResult.stderr).toContain("error[migration-diverged]");
		expect(oldResult.stderr).toContain(file);
		expect(oldResult.stderr).toContain("codework cleanup store");

		// 2. Newer database (current migrations + 99_future_schema) -> error[database-newer]
		const newerDb = new DatabaseSync(file);
		newerDb.exec("DELETE FROM effect_sql_migrations");
		const insertMigration = newerDb.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)");
		for (const row of applied) insertMigration.run(row.migration_id, row.name);
		insertMigration.run(99, "future_schema");
		newerDb.close();
		const newerResult = await runCli(args, options);

		expect(newerResult.status, newerResult.stderr).toBe(1);
		expect(fake.requests).toHaveLength(1);
		expect(newerResult.stderr).toContain("error[database-newer]");
		expect(newerResult.stderr).toContain(file);
		expect(newerResult.stderr).toContain("codework cleanup store");
		await expect(
			`${JSON.stringify(
				{
					preReset: { status: oldResult.status, stderr: oldResult.stderr.replaceAll(home, "<home>") },
					newer: { status: newerResult.status, stderr: newerResult.stderr.replaceAll(home, "<home>") },
				},
				null,
				"\t",
			)}\n`,
		).toMatchFileSnapshot("./__artifacts__/cli.old-database.json");
	}, 60_000);

	it("enforces --max-turns in-process and with --server, and allows --max-turns -1 to override settings", async () => {
		const home = mkdtempSync(join(tmpdir(), "codework-cli-max-turns-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		let calls = 0;
		const fake = await streaming((body, response) => {
			calls += 1;
			const toolCount = body.messages.filter((m) => m.role === "tool").length;
			if (toolCount < 2) {
				response.send({
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${calls}`,
							type: "function",
							function: { name: "bash", arguments: '{"command":"echo hi"}' },
						},
					],
				});
				response.finish("tool_calls");
				return;
			}
			response.send({ role: "assistant", content: "Finished after 2 tool turns." });
			response.finish("stop");
		});
		writeSettings(home, fake.url, { maxTurns: 1 });
		const env = { ...process.env, HOME: home, CODEWORK_MODELS_FILE: models };

		// 1. In-process --max-turns 1 stops with run.turn_limit and exits 1.
		const localLimited = await runCli(
			["--home", home, "--database", ":memory:", "--user-config-dir", home, "run", "--max-turns", "1", "Loop."],
			{ cwd: home, env },
		);
		expect(localLimited.status).toBe(1);
		expect(localLimited.stderr).toContain("error[run.turn_limit]:");

		// 2. In-process --max-turns=-1 overrides settings maxTurns=1 and finishes!
		const localUnlimited = await runCli(
			["--home", home, "--database", ":memory:", "--user-config-dir", home, "run", "--max-turns=-1", "Loop."],
			{ cwd: home, env },
		);
		expect(localUnlimited.status, localUnlimited.stderr).toBe(0);
		expect(localUnlimited.stdout.trim()).toBe("Finished after 2 tool turns.");

		// 3. Remote --server --max-turns 1 stops with run.turn_limit and exits 1.
		const server = await serveCli(["--home", home, "--user-config-dir", home], { cwd: home, env });
		const remoteLimited = await runCli(
			["--home", home, "run", "--server", server.url, "--max-turns", "1", "Loop remote."],
			{ cwd: home, env },
		);
		expect(remoteLimited.status).toBe(1);
		expect(remoteLimited.stderr).toContain("error[run.turn_limit]:");

		const errLine = (stderr: string) => stderr.slice(stderr.indexOf("error[")).trim();
		await expect(
			`${JSON.stringify(
				{
					localLimited: { status: localLimited.status, error: errLine(localLimited.stderr) },
					localUnlimited: { status: localUnlimited.status, stdout: localUnlimited.stdout.trim() },
					remoteLimited: { status: remoteLimited.status, error: errLine(remoteLimited.stderr) },
				},
				null,
				"\t",
			)}\n`,
		).toMatchFileSnapshot("./__artifacts__/cli.max-turns.json");
	}, 90_000);

	it("reports a failed refresh", () => {
		const result = runIsolated(
			{ CODEWORK_MODELS_FILE: undefined, CODEWORK_CATALOG_URL: "http://127.0.0.1:1/v1/models.json" },
			"models",
			"refresh",
		);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("error[catalog-refresh-failed]: failed to refresh the model catalog at");
		expect(result.stderr).toContain("hint: check the network connection and retry");
	});
});
