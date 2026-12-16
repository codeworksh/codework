import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";

/**
 * Live E2E UI-as-MCP Interaction Graph Suite.
 *
 * Drives the running Electron desktop app (`--remote-debugging-port=9222`) over the real
 * Streamable HTTP MCP protocol (`POST /mcp` + Bearer auth) alongside `agent-browser` DOM
 * verification, covering all 6 `ui://*` resources, all 11 single-word MCP tools, real
 * multi-model mid-session switching (OpenRouter DeepSeek -> GitHub Copilot Claude Haiku),
 * per-turn model attribution persistence, inline/app prompts, `@ui-sdk` `act()`, Tier 1 prefs,
 * agent-to-agent handoff provenance + hop caps, and read-only `member` refusal.
 *
 * Skips cleanly when no Electron debug instance is listening on CDP 9222.
 */

const CDP = process.env.CODEWORK_UI_MCP_CDP ?? "9222";
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const APP_DB = process.env.CODEWORK_UI_MCP_DB ?? path.join(REPO_ROOT, ".scratch/home/desktop/local/app.db");
const MUD_REPO = process.env.CODEWORK_UI_MCP_PROJECT ?? path.join(REPO_ROOT, ".scratch/mud");

const MODEL_A = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" };
const MODEL_B = { provider: "github-copilot", id: "claude-haiku-5.5" };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function cdpAvailable(): boolean {
	try {
		execFileSync("agent-browser", ["--cdp", CDP, "eval", "document.title"], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return fs.existsSync(APP_DB);
	} catch {
		return false;
	}
}

function ab(...args: ReadonlyArray<string>): string {
	return execFileSync("agent-browser", ["--cdp", CDP, ...args], {
		encoding: "utf8",
		timeout: 30_000,
	}).trim();
}

function evalJs<T = unknown>(code: string): T {
	const out = ab("eval", code);
	if (out === "" || out === "undefined") return undefined as T;
	try {
		return JSON.parse(out) as T;
	} catch {
		return out as T;
	}
}

async function waitFor<T>(
	label: string,
	fn: () => T | Promise<T>,
	timeoutMs = 20_000,
	intervalMs = 150,
): Promise<NonNullable<T>> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		last = await fn();
		if (last) return last as NonNullable<T>;
		await sleep(intervalMs);
	}
	throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)})`);
}

interface ToolCallEnvelope {
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text: string }>;
	readonly isError?: boolean;
}

/** Zero-dependency Streamable HTTP MCP JSON-RPC 2.0 client matching `@modelcontextprotocol/client` wire framing. */
class McpHttpClient {
	private nextId = 1;
	private sessionId: string | undefined;
	private readonly url: string;
	private readonly token: string;
	private readonly extraHeaders: Readonly<Record<string, string>>;

	constructor(url: string, token: string, extraHeaders: Readonly<Record<string, string>> = {}) {
		this.url = url;
		this.token = token;
		this.extraHeaders = extraHeaders;
	}

	private async rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
		const id = this.nextId++;
		const res = await fetch(this.url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json",
				authorization: `Bearer ${this.token}`,
				...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
				...this.extraHeaders,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }),
		});
		if (!res.ok) throw new Error(`MCP HTTP ${res.status} on ${method}`);
		const sid = res.headers.get("mcp-session-id");
		if (sid !== null) this.sessionId = sid;
		const body = (await res.json()) as { readonly result?: T; readonly error?: { readonly message: string } };
		if (body.error !== undefined) throw new Error(`MCP RPC error on ${method}: ${body.error.message}`);
		return body.result as T;
	}

	async initialize(): Promise<Record<string, unknown>> {
		const result = await this.rpc<Record<string, unknown>>("initialize", {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "uimcp-live-test", version: "1.0.0" },
		});
		// Send notifications/initialized (expects 202)
		const notif = await fetch(this.url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.token}`,
				...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
				...this.extraHeaders,
			},
			body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
		});
		expect(notif.status).toBe(202);
		return result;
	}

	ping() {
		return this.rpc<Record<string, unknown>>("ping");
	}

	listResources() {
		return this.rpc<{ readonly resources: ReadonlyArray<{ readonly uri: string }> }>("resources/list");
	}

	readResource<T = unknown>(uri: string): Promise<T> {
		return this.rpc<{ readonly contents: ReadonlyArray<{ readonly text: string }> }>("resources/read", { uri }).then(
			(res) => JSON.parse(res.contents[0]!.text) as T,
		);
	}

	listTools() {
		return this.rpc<{ readonly tools: ReadonlyArray<{ readonly name: string }> }>("tools/list");
	}

	async callTool(
		name: string,
		args: Record<string, unknown> = {},
	): Promise<{ readonly raw: ToolCallEnvelope; readonly data: Record<string, unknown> }> {
		const raw = await this.rpc<ToolCallEnvelope>("tools/call", { name, arguments: args });
		const data = JSON.parse(raw.content?.[0]?.text ?? "{}") as Record<string, unknown>;
		return { raw, data };
	}

	async close(): Promise<void> {
		if (this.sessionId === undefined) return;
		await fetch(this.url, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${this.token}`,
				"mcp-session-id": this.sessionId,
			},
		}).catch(() => {});
		this.sessionId = undefined;
	}
}

async function callAppRpc<T = unknown>(tag: string, payload?: unknown): Promise<T> {
	const info = evalJs<{ readonly url?: string; readonly token?: string } | null>(
		`window.desktopBridge?.server ?? null`,
	);
	if (!info?.url || !info.token) throw new Error("window.desktopBridge.server unavailable");
	return new Promise<T>((resolve, reject) => {
		const ws = new WebSocket(info.url!, ["codework", info.token!]);
		const reqId = String(Date.now());
		const timer = setTimeout(() => {
			ws.close();
			reject(new Error(`App RPC ${tag} timed out`));
		}, 10_000);
		ws.onopen = () => {
			ws.send(
				`${JSON.stringify({ _tag: "Request", id: reqId, tag, payload: payload === undefined ? null : payload, headers: [] })}\n`,
			);
		};
		ws.onmessage = (ev) => {
			for (const line of String(ev.data).split("\n").filter(Boolean)) {
				const msg = JSON.parse(line) as {
					readonly _tag?: string;
					readonly requestId?: string | number;
					readonly exit?: { readonly _tag?: string; readonly value?: T };
				};
				if (msg._tag === "Exit" && String(msg.requestId) === reqId) {
					clearTimeout(timer);
					ws.close();
					if (msg.exit?._tag === "Success") resolve(msg.exit.value as T);
					else reject(new Error(`App RPC ${tag} failed: ${JSON.stringify(msg.exit)}`));
					return;
				}
			}
		};
		ws.onerror = (err) => {
			clearTimeout(timer);
			reject(err);
		};
	});
}

async function openSettingsConnect(): Promise<void> {
	evalJs(`(() => {
		if (document.querySelector('[data-slot="settings-screen"]')) return;
		const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Settings' || b.getAttribute('aria-label') === 'Settings');
		if (btn) btn.click();
	})()`);
	await waitFor("Settings screen", () => evalJs<boolean>(`!!document.querySelector('[data-slot="settings-screen"]')`));
	evalJs(`(() => {
		const btn = [...document.querySelectorAll('[data-slot="settings-screen"] nav button')].find(b => b.textContent?.includes('Desktop Connect'));
		if (btn) btn.click();
	})()`);
	await waitFor("Desktop Connect section", () =>
		evalJs<boolean>(
			`(document.querySelector('[data-slot="settings-screen"] main')?.innerText ?? '').includes('Enable Desktop Connect')`,
		),
	);
}

const hasLiveElectron = cdpAvailable();

describe.skipIf(!hasLiveElectron)("Desktop UI-as-MCP live interaction graph", () => {
	it("covers all 6 resources, all 11 tools, real multi-model mid-session switching, prompts, @ui-sdk act, prefs, handoffs, and security guards", async () => {
		expect(fs.existsSync(MUD_REPO)).toBe(true);

		// Install renderer error spy.
		evalJs(`(() => {
			window.__uiMcpLiveErrors = [];
			if (!window.__uiMcpLiveHooked) {
				window.__uiMcpLiveHooked = true;
				window.addEventListener('error', (e) => window.__uiMcpLiveErrors.push('error: ' + (e.message || String(e.error))));
				window.addEventListener('unhandledrejection', (e) => window.__uiMcpLiveErrors.push('rejection: ' + String(e.reason)));
				const origErr = console.error.bind(console);
				console.error = (...args) => {
					window.__uiMcpLiveErrors.push('console.error: ' + args.map(String).join(' '));
					origErr(...args);
				};
			}
		})()`);

		// Ensure opt-in defaults start OFF (master switch + Loopback HTTP sub-toggle).
		await callAppRpc("uiMcp.setHttpEnabled", { enabled: false });
		await callAppRpc("uiMcp.setEnabled", { enabled: false });

		const coveredTools = new Set<string>();
		const coveredResources = new Set<string>();
		const artifact: Record<string, unknown> = {};

		// 1. Settings > Application > Desktop Connect opt-in toggles, Host RPC bridge, Loopback HTTP auth/rotation, secret redaction.
		await openSettingsConnect();
		const initialSwitch = await waitFor("switch ready", () =>
			evalJs<{ readonly checked: boolean; readonly disabled: boolean } | null>(`(() => {
				const sw = document.querySelector('[aria-label="Enable Desktop Connect"]');
				if (!sw) return null;
				const disabled = sw.disabled === true || sw.getAttribute('aria-disabled') === 'true';
				if (disabled) return null;
				return { checked: sw.getAttribute('aria-checked') === 'true' || sw.dataset.state === 'checked' || sw.checked === true, disabled };
			})()`),
		);
		expect(initialSwitch.checked).toBe(false);

		evalJs(`document.querySelector('[aria-label="Enable Desktop Connect"]')?.click()`);
		await waitFor("This Machine Host RPC bridge connected", async () => {
			const next = await callAppRpc<{
				readonly enabled: boolean;
				readonly httpEnabled: boolean;
				readonly running: boolean;
				readonly machines: ReadonlyArray<{ readonly id: string; readonly state: string }>;
			}>("uiMcp.status");
			return next.enabled && next.machines.find((m) => m.id === "local")?.state === "connected" ? next : null;
		});

		// Loopback HTTP stays OFF until explicitly enabled.
		evalJs(`document.querySelector('[aria-label="Enable Loopback HTTP Endpoint"]')?.click()`);
		await waitFor("Listening status", () =>
			evalJs<boolean>(
				`(document.querySelector('[data-slot="settings-screen"] main')?.innerText ?? '').includes('Loopback Endpoint')`,
			),
		);

		let status = await callAppRpc<{
			readonly enabled: boolean;
			readonly httpEnabled: boolean;
			readonly running: boolean;
			readonly url: string;
			readonly token: string;
			readonly clientConnected: boolean;
			readonly machines: ReadonlyArray<{ readonly id: string; readonly state: string }>;
		}>("uiMcp.status");
		expect(status.enabled && status.httpEnabled && status.running && status.clientConnected).toBe(true);
		expect(status.machines.find((m) => m.id === "local")?.state).toBe("connected");
		expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

		// HTTP auth & method security probes.
		expect((await fetch(status.url, { method: "POST", body: "{}" })).status).toBe(401);
		expect(
			(await fetch(status.url, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" })).status,
		).toBe(401);
		expect(
			(
				await fetch(status.url.replace("/mcp", "/other"), {
					method: "POST",
					headers: { authorization: `Bearer ${status.token}` },
					body: "{}",
				})
			).status,
		).toBe(404);
		expect(
			(await fetch(status.url, { method: "GET", headers: { authorization: `Bearer ${status.token}` } })).status,
		).toBe(405);

		// Rotate token via Settings UI button and confirm old token gets 401.
		const oldToken = status.token;
		evalJs(`(() => {
			[...document.querySelectorAll('[data-agent-secret="true"] button')].find(b => b.textContent?.includes('Rotate'))?.click();
		})()`);
		status = await waitFor("token rotated", async () => {
			const next = await callAppRpc<typeof status>("uiMcp.status");
			return next.token !== oldToken ? next : null;
		});
		expect(
			(await fetch(status.url, { method: "POST", headers: { authorization: `Bearer ${oldToken}` }, body: "{}" }))
				.status,
		).toBe(401);

		const mcp = new McpHttpClient(status.url, status.token);
		const init = await mcp.initialize();
		await mcp.ping();

		const listedResources = (await mcp.listResources()).resources.map((r) => r.uri).sort();
		const listedTools = (await mcp.listTools()).tools.map((t) => t.name).sort();

		// Verify bearer token never appears in snapshot (`data-agent-secret`).
		const settingsSnap = await mcp.callTool("snapshot");
		coveredTools.add("snapshot");
		expect(settingsSnap.data.ok).toBe(true);
		expect(JSON.stringify(settingsSnap.data.value)).not.toContain(status.token);

		artifact.protocol = {
			serverName: isRecord(init.serverInfo) ? init.serverInfo.name : null,
			resources: listedResources,
			tools: listedTools,
			authEnforced: true,
			tokenRotated: true,
			secretRedacted: true,
		};

		// 2. Read all 6 ui://* resources.
		const ws0 = await mcp.readResource<Record<string, unknown>>("ui://workspace");
		coveredResources.add("ui://workspace");
		expect(ws0.settingsOpen).toBe(true);

		const controls0 = await mcp.readResource<unknown[]>("ui://controls");
		coveredResources.add("ui://controls");
		expect(Array.isArray(controls0) && controls0.length > 0).toBe(true);

		const commands0 = await mcp.readResource<Array<{ readonly id: string }>>("ui://commands");
		coveredResources.add("ui://commands");
		const cmdIds = new Set(commands0.map((c) => c.id));
		for (const required of [
			"models.list",
			"session.configure",
			"session.create",
			"session.prompt",
			"session.draft",
			"session.stop",
			"thread.fork",
			"changes.open",
			"tab.pin",
		]) {
			expect(cmdIds.has(required)).toBe(true);
		}

		const prefs0 = await mcp.readResource<Record<string, unknown>>("ui://prefs");
		coveredResources.add("ui://prefs");
		expect(typeof prefs0.theme).toBe("string");

		// 3. Real-world Multi-Model Dev Scenario on project `mud` (OpenRouter DeepSeek -> GitHub Copilot Claude Haiku 5.5).
		const modelsRes = await mcp.callTool("command", { id: "models.list", args: { hostDir: MUD_REPO } });
		coveredTools.add("command");
		expect(modelsRes.data.ok).toBe(true);
		const providers =
			(modelsRes.data.providers as Array<{
				readonly id: string;
				readonly models: Array<{ readonly id: string; readonly name: string }>;
			}>) ?? [];
		const hasModelB = providers.some((p) => p.id === MODEL_B.provider && p.models.some((m) => m.id === MODEL_B.id));
		const chosenModelB = hasModelB
			? MODEL_B
			: (() => {
					for (const p of providers) {
						for (const m of p.models) {
							if (p.id !== MODEL_A.provider || m.id !== MODEL_A.id) return { provider: p.id, id: m.id };
						}
					}
					return MODEL_A;
				})();

		// Create `mud` session on Model A in background, run Turn 1 with a real tool call so WorkLog renders its model label.
		const createdA = await mcp.callTool("command", {
			id: "session.create",
			args: {
				directory: MUD_REPO,
				title: "Add look command tests",
				model: MODEL_A,
				prompt: "Use the read tool to inspect src/parser.ts and reply with the exported function name only.",
				where: "background",
			},
		});
		expect(createdA.data.ok).toBe(true);
		const sessionA = createdA.data.sessionId as string;

		const waitForTurnDone = async (sessionId: string, minUserCount: number) => {
			const db = new DatabaseSync(APP_DB, { readOnly: true });
			try {
				await waitFor(
					`session ${sessionId} user turn ${minUserCount}`,
					() => {
						const row = db
							.prepare(`SELECT run_state, run_outcome FROM thread WHERE session_id = ? AND origin_kind = 'main'`)
							.get(sessionId) as { readonly run_state?: string; readonly run_outcome?: string } | undefined;
						if (row?.run_state !== "idle" || row.run_outcome !== "succeeded") return null;
						const users = db
							.prepare(
								`SELECT COUNT(*) AS n FROM entry WHERE thread_id IN (SELECT id FROM thread WHERE session_id = ?) AND type = 'user' AND state = 'committed'`,
							)
							.get(sessionId) as { readonly n?: number } | undefined;
						const last = db
							.prepare(
								`SELECT type, state FROM entry WHERE thread_id IN (SELECT id FROM thread WHERE session_id = ?) ORDER BY seq DESC LIMIT 1`,
							)
							.get(sessionId) as { readonly type?: string; readonly state?: string } | undefined;
						return (users?.n ?? 0) >= minUserCount && last?.type === "assistant" && last?.state === "committed"
							? row
							: null;
					},
					60_000,
					400,
				);
			} finally {
				db.close();
			}
		};

		// Open Session A in active tab (`focus: true` dismisses Settings) so `thread.sync` mirrors entries.
		const openedA = await mcp.callTool("open", {
			address: `codework://session/${sessionA}`,
			where: "tab",
			focus: true,
		});
		coveredTools.add("open");
		expect(openedA.data.ok).toBe(true);
		await waitForTurnDone(sessionA, 1);

		// Verify `ModelPicker` is discoverable via `@ui-sdk` `query({ text: "Model" })` and opens via `act()`.
		await waitFor("ModelPicker mounted", () => evalJs<boolean>(`!!document.querySelector('[aria-label="Model"]')`));
		const modelQuery = await mcp.callTool("query", { text: "Model" });
		coveredTools.add("query");
		expect(modelQuery.data.ok).toBe(true);
		const modelControls = modelQuery.data.value as Array<{ readonly ref: string; readonly actions: string[] }>;
		expect(modelControls.length).toBeGreaterThanOrEqual(1);

		const pickerRef = modelControls[0]!.ref;
		const pickerOpen = await mcp.callTool("act", {
			steps: [{ ref: pickerRef, action: "setOpen", args: [true] }],
		});
		coveredTools.add("act");
		expect(pickerOpen.data.ok).toBe(true);
		await mcp.callTool("act", { steps: [{ ref: pickerRef, action: "setOpen", args: [false] }] });

		// Switch model mid-session to Model B via `session.configure`, then run Turn 2.
		const configured = await mcp.callTool("command", {
			id: "session.configure",
			args: { sessionId: sessionA, model: chosenModelB },
		});
		expect(configured.data.ok).toBe(true);

		const turn2 = await mcp.callTool("command", {
			id: "session.prompt",
			args: {
				sessionId: sessionA,
				text: "Use the read tool to inspect src/engine.ts and reply with the exported function name only.",
			},
		});
		expect(turn2.data.ok).toBe(true);
		await waitForTurnDone(sessionA, 2);

		// Verify per-turn model attribution bug fix: Turn 1 kept Model A, Turn 2 recorded Model B!
		const entryModels = (() => {
			const db = new DatabaseSync(APP_DB, { readOnly: true });
			try {
				return db
					.prepare(
						`SELECT model_provider, model_id FROM entry WHERE thread_id IN (SELECT id FROM thread WHERE session_id = ?) AND type = 'assistant' ORDER BY seq ASC`,
					)
					.all(sessionA) as Array<{ readonly model_provider: string | null; readonly model_id: string | null }>;
			} finally {
				db.close();
			}
		})();
		expect(entryModels.length).toBeGreaterThanOrEqual(2);
		const firstModel = entryModels[0]!;
		const lastModel = entryModels.at(-1)!;
		expect(firstModel).toEqual({ model_provider: MODEL_A.provider, model_id: MODEL_A.id });
		expect(lastModel).toEqual({ model_provider: chosenModelB.provider, model_id: chosenModelB.id });

		// Also verify DOM renders BOTH distinct model labels in the conversation (Turn 1 kept Model A, Turn 2 shows Model B!).
		const workLabels = await waitFor("two assistant work labels in DOM", () =>
			evalJs<string[] | null>(`(() => {
				const buttons = [...document.querySelectorAll('section button')]
					.map(b => b.textContent?.trim() ?? '')
					.filter(t => t.includes('worked for'));
				return buttons.length >= 2 ? buttons : null;
			})()`),
		);
		expect(workLabels.length).toBeGreaterThanOrEqual(2);
		const turn1Label = workLabels[0]!.split(" worked for")[0]!.trim();
		const turn2Label = workLabels.at(-1)!.split(" worked for")[0]!.trim();
		if (chosenModelB.id !== MODEL_A.id) {
			expect(turn1Label).not.toBe(turn2Label);
		}

		artifact.multiModel = {
			turn1Model: `${firstModel.model_provider}/${firstModel.model_id}`,
			turn2Model: `${lastModel.model_provider}/${lastModel.model_id}`,
			turn1Label,
			turn2Label,
			distinctTurnLabelsPreserved: chosenModelB.id === MODEL_A.id || turn1Label !== turn2Label,
			modelPickerDrivenViaAct: true,
		};

		// 4. `ui://self` with bound session token ignores forged headers.
		const mintedA = await callAppRpc<{ readonly url: string; readonly token: string; readonly sessionId: string }>(
			"uiMcp.mintSessionToken",
			{ sessionId: sessionA },
		);
		const boundA = new McpHttpClient(mintedA.url, mintedA.token, { "X-CodeWork-Session-Id": "forged_session" });
		await boundA.initialize();
		const selfA = await boundA.readResource<Record<string, unknown>>("ui://self");
		coveredResources.add("ui://self");
		expect(selfA.sessionId).toBe(sessionA);
		expect(selfA.readOnly).toBe(false);

		// 5. Shell operations: `focus: false` open, 4-pane split cap, Changes RP + maximize, batched `act()` on Session menu.
		const focusedBefore = await mcp.readResource<Record<string, unknown>>("ui://pane/focused");
		coveredResources.add("ui://pane/focused");
		expect(focusedBefore.address).toBe(`codework://session/${sessionA}`);

		// 2-step batched `act()`: open Session menu and click Changes -> opens RP Changes (`changes:main`).
		const menuQuery = await mcp.callTool("query", { text: "Session menu" });
		const menuRef = (menuQuery.data.value as Array<{ readonly ref: string }>)[0]!.ref;
		const menuAct = await mcp.callTool("act", {
			steps: [
				{ ref: menuRef, action: "setOpen", args: [true] },
				{ ref: menuRef, action: "press", args: ["Changes"] },
			],
		});
		expect(menuAct.data.ok).toBe(true);
		const focusedWithChanges = await waitFor("RP Changes open", async () => {
			const f = await mcp.readResource<{
				readonly rp: { readonly opened: boolean; readonly panes: Array<{ readonly tabs: string[] }> };
			}>("ui://pane/focused");
			return f.rp.opened && f.rp.panes[0]!.tabs.includes("changes:main") ? f : null;
		});
		await mcp.callTool("command", { id: "rp.maximize" });
		const maxFocused = await mcp.readResource<{ readonly maximized: string | null }>("ui://pane/focused");
		expect(maxFocused.maximized).toBe("rp");
		await mcp.callTool("command", { id: "rp.maximize" });
		await mcp.callTool("command", { id: "shell.toggle-rp" });

		// 4-pane split cap on a clean tab.
		await mcp.callTool("open", { address: "codework://newtab", where: "tab", focus: true });
		for (const where of ["split-right", "split-down", "split-right"]) {
			expect((await mcp.callTool("open", { address: "codework://newtab", where, focus: true })).data.ok).toBe(true);
		}
		const fifthSplit = await mcp.callTool("open", {
			address: "codework://newtab",
			where: "split-right",
			focus: true,
		});
		expect(fifthSplit.raw.isError).toBe(true);
		await mcp.callTool("command", { id: "pane.popout" });
		await mcp.callTool("command", { id: "tab.pin" });
		await mcp.callTool("command", { id: "tab.rename", args: { label: "mud workspace" } });
		await mcp.callTool("command", { id: "tab.unpin" });
		await mcp.callTool("command", { id: "tab.close" });
		await mcp.callTool("command", { id: "tab.close" });

		// Focus back to Session A for prompt/draft/status checks.
		await mcp.callTool("open", { address: `codework://session/${sessionA}`, where: "tab", focus: true });

		// 6. Ask & Tell the Human: notify, app-scoped input/pick/confirm, inline SessionPromptSeat, busy/timeout.
		const notified = await mcp.callTool("notify", {
			title: "mud checks passed",
			body: "src/engine.ts ready for review",
			tone: "success",
		});
		coveredTools.add("notify");
		expect(notified.data.ok).toBe(true);

		// App-scoped input
		const inputPromise = mcp.callTool("input", {
			title: "Release Version",
			value: "0.2.0",
			confirm: "Set Version",
			timeout: 30,
		});
		coveredTools.add("input");
		await waitFor("Input dialog", () => evalJs<boolean>(`document.body.textContent.includes('Release Version')`));
		evalJs(`(() => {
			const dialog = document.querySelector('[role="dialog"], dialog[open]');
			[...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('Set Version'))?.click();
		})()`);
		expect((await inputPromise).data).toEqual({ ok: true, value: "0.2.0" });

		// App-scoped pick (multiple + exclusivity check)
		const badPick = await mcp.callTool("pick", { title: "Bad", items: ["a"], multiple: true, allowOther: true });
		coveredTools.add("pick");
		expect(badPick.raw.isError).toBe(true);

		const pickPromise = mcp.callTool("pick", {
			title: "Target Environments",
			items: ["dev", "staging", "prod"],
			multiple: true,
			confirm: "Apply",
			timeout: 30,
		});
		await waitFor("Pick dialog", () => evalJs<boolean>(`document.body.textContent.includes('Target Environments')`));
		evalJs(`(() => {
			const dialog = document.querySelector('[role="dialog"], dialog[open]');
			[...dialog.querySelectorAll('button, [role="option"]')].find(el => el.textContent?.includes('prod'))?.click();
			[...dialog.querySelectorAll('button, [role="option"]')].find(el => el.textContent?.includes('dev'))?.click();
		})()`);
		await sleep(100);
		evalJs(`(() => {
			const dialog = document.querySelector('[role="dialog"], dialog[open]');
			[...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('Apply'))?.click();
		})()`);
		expect((await pickPromise).data).toEqual({ ok: true, value: ["dev", "prod"] });

		// Session-scoped inline confirm (`danger: true` focuses Cancel) + busy guard
		const confirmPromise = mcp.callTool("confirm", {
			sessionId: sessionA,
			title: "Run destructive reset?",
			confirm: "Reset",
			cancel: "Keep",
			danger: true,
			timeout: 30,
		});
		coveredTools.add("confirm");
		await waitFor("Inline seat confirm", () =>
			evalJs<boolean>(
				`document.querySelector('[data-slot="session-prompt-seat"]')?.textContent?.includes('Run destructive reset?') ?? false`,
			),
		);
		const busyAttempt = await mcp.callTool("confirm", {
			sessionId: sessionA,
			title: "Overlapping",
			timeout: 5,
		});
		expect(busyAttempt.raw.isError).toBe(true);
		expect(busyAttempt.data.why).toBe("busy");

		evalJs(`(() => {
			const seat = document.querySelector('[data-slot="session-prompt-seat"]');
			[...seat.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Reset')?.click();
		})()`);
		expect((await confirmPromise).data).toEqual({ ok: true, value: true });

		// 7. Scoped status, live draft sync, and Tier 1 prefs + security guards.
		expect(
			(
				await mcp.callTool("status", {
					scope: { sessionId: sessionA },
					id: "mud/test",
					state: "working",
					progress: 80,
					msg: "Running mud engine tests",
				})
			).data.ok,
		).toBe(true);
		coveredTools.add("status");
		expect(
			(await mcp.callTool("status", { scope: { sessionId: sessionA }, id: "mud/test", state: "clear" })).data.ok,
		).toBe(true);

		expect(
			(await mcp.callTool("command", { id: "session.draft", args: { sessionId: sessionA, text: "Draft via MCP" } }))
				.data.ok,
		).toBe(true);
		await waitFor("Live draft text", () =>
			evalJs<boolean>(
				`[...document.querySelectorAll('textarea')].some(t => t.offsetParent !== null && t.value === 'Draft via MCP')`,
			),
		);
		await mcp.callTool("command", { id: "session.draft", args: { sessionId: sessionA, text: "" } });

		const initialPrefs = await mcp.callTool("prefs");
		coveredTools.add("prefs");
		const origPrefs = initialPrefs.data.prefs as Record<string, unknown>;
		const patchedPrefs = await mcp.callTool("prefs", { patch: { lpWidth: 260, trayGap: 8, sheetRadius: 12 } });
		expect(patchedPrefs.data.ok).toBe(true);
		await waitFor("DOM vars patched", () =>
			evalJs<boolean>(
				`getComputedStyle(document.documentElement).getPropertyValue('--cw-lp-width').trim() === '260px'`,
			),
		);
		expect((await mcp.callTool("prefs", { patch: { uiMcpEnabled: false } })).raw.isError).toBe(true);
		await mcp.callTool("prefs", {
			patch: {
				lpWidth: origPrefs.lpWidth,
				trayGap: origPrefs.trayGap,
				sheetRadius: origPrefs.sheetRadius,
			},
		});

		// 8. Agent-to-agent handoff provenance chip + thread.fork + session.stop + member refusal.
		const createdB = await mcp.callTool("command", {
			id: "session.create",
			args: { directory: MUD_REPO, title: "Review mud engine", model: MODEL_A, where: "tab", focus: true },
		});
		const sessionB = createdB.data.sessionId as string;
		const handoff = await boundA.callTool("command", {
			id: "session.prompt",
			args: { sessionId: sessionB, text: "Reply with only: HANDOFF_MUD_OK" },
		});
		expect(handoff.data.ok).toBe(true);
		const chipText = await waitFor("Provenance chip", () =>
			evalJs<string | null>(
				`[...document.querySelectorAll('[data-slot="handoff-provenance"]')].find((el) => el.offsetParent !== null)?.textContent?.trim() ?? null`,
			),
		);
		expect(chipText).toBe("From Add look command tests");
		await waitForTurnDone(sessionB, 1);

		const forked = await mcp.callTool("command", {
			id: "thread.fork",
			args: { sessionId: sessionB, where: "tab", focus: true },
		});
		expect(forked.data.ok).toBe(true);

		await mcp.callTool("command", {
			id: "session.prompt",
			args: { sessionId: sessionB, text: "Write a 400-word essay on mud engines." },
		});
		await sleep(300);
		expect((await mcp.callTool("command", { id: "session.stop", args: { sessionId: sessionB } })).data.ok).toBe(true);

		// Read-only `member` machine refusal.
		const fakeId = `member_live_${Date.now()}`;
		const now = Date.now();
		const db = new DatabaseSync(APP_DB);
		let memberRefusedAll = false;
		try {
			db.prepare(
				`INSERT INTO machine (id, kind, namespace, access_mode, is_default, pos, created_at) VALUES (?, 'remote', 'test', 'member', 0, 999, ?)`,
			).run(fakeId, now);
			db.prepare(
				`INSERT INTO project (machine_id, id, namespace, name, status, created_at, updated_at) VALUES (?, ?, 'test', 'Member', 'active', ?, ?)`,
			).run(fakeId, `p_${fakeId}`, now, now);
			db.prepare(
				`INSERT INTO space (machine_id, id, project_id, kind, location, status, created_at, updated_at) VALUES (?, ?, ?, 'primary', '/tmp/member', 'active', ?, ?)`,
			).run(fakeId, `sp_${fakeId}`, `p_${fakeId}`, now, now);
			db.prepare(
				`INSERT INTO session (id, machine_id, space_id, slug, dir, created_at, updated_at) VALUES (?, ?, ?, 'member', '/tmp/member', ?, ?)`,
			).run(`s_${fakeId}`, fakeId, `sp_${fakeId}`, now, now);
			db.prepare(
				`INSERT INTO thread (id, session_id, origin_kind, title, run_state, status, status_at, priority, ordering, created_seq, created_at, updated_at) VALUES (?, ?, 'main', 'Member', 'idle', 'review', ?, 0, 0, 1, ?, ?)`,
			).run(`t_${fakeId}`, `s_${fakeId}`, now, now, now);

			const memberTok = await callAppRpc<{ readonly url: string; readonly token: string }>(
				"uiMcp.mintSessionToken",
				{
					sessionId: `s_${fakeId}`,
					threadId: `t_${fakeId}`,
				},
			);
			const memberMcp = new McpHttpClient(memberTok.url, memberTok.token);
			await memberMcp.initialize();
			try {
				const memberSelf = await memberMcp.readResource<{ readonly readOnly: boolean }>("ui://self");
				expect(memberSelf.readOnly).toBe(true);
				const refused = await memberMcp.callTool("open", { address: "codework://newtab" });
				expect(refused.raw.isError).toBe(true);
				expect(refused.data.why).toBe("unsupported");
				memberRefusedAll = true;
			} finally {
				await memberMcp.close();
			}
		} finally {
			db.prepare(`DELETE FROM thread WHERE id = ?`).run(`t_${fakeId}`);
			db.prepare(`DELETE FROM session WHERE id = ?`).run(`s_${fakeId}`);
			db.prepare(`DELETE FROM space WHERE machine_id = ?`).run(fakeId);
			db.prepare(`DELETE FROM project WHERE machine_id = ?`).run(fakeId);
			db.prepare(`DELETE FROM machine WHERE id = ?`).run(fakeId);
			db.close();
		}

		await boundA.close();
		await mcp.close();

		const consoleErrors = evalJs<string[]>(`window.__uiMcpLiveErrors ?? []`);
		expect(consoleErrors).toEqual([]);

		// Every exposed resource and tool must have been exercised!
		expect([...coveredResources].sort()).toEqual(listedResources);
		expect([...coveredTools].sort()).toEqual(listedTools);

		artifact.coverage = {
			resourcesExercised: [...coveredResources].sort(),
			toolsExercised: [...coveredTools].sort(),
			rpChangesTabs: focusedWithChanges.rp.panes[0]!.tabs,
			handoffChip: chipText,
			memberRefused: memberRefusedAll,
			consoleErrors: consoleErrors.length,
		};

		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/uimcp.graph.json");
	}, 180_000);
});
