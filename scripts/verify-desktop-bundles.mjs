#!/usr/bin/env node
// Verifies the packaged desktop bundles (`apps/server/dist/index.mjs`, `apps/desktop/out/main.cjs`,
// `apps/desktop/out/preload.cjs`) are self-contained and that the app server boots from an isolated
// directory outside the repo (no parent node_modules). Runs in PR CI and before electron-builder.

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverDist = join(repoRoot, "apps/server/dist");
const serverBundle = join(serverDist, "index.mjs");
const desktopOut = join(repoRoot, "apps/desktop/out");
const mainBundle = join(desktopOut, "main.cjs");
const preloadBundle = join(desktopOut, "preload.cjs");

function requireExists(file) {
	if (!existsSync(file)) {
		throw new Error(`Missing bundle ${file}. Build @codeworksh/server and @codeworksh/desktop first.`);
	}
}

function verifyServerStaticImports(source) {
	// Every top-level ESM import in the bundled app server must be a Node built-in.
	const bad = [];
	for (const match of source.matchAll(/^import\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["'];?$/gm)) {
		const spec = match[1];
		if (!isBuiltin(spec)) bad.push(spec);
	}
	if (bad.length > 0) {
		throw new Error(
			`apps/server/dist/index.mjs left non-builtin imports external: ${[...new Set(bad)].join(", ")}. ` +
				`A packaged desktop app ships without node_modules, so these will fail with ERR_MODULE_NOT_FOUND.`,
		);
	}
}

function verifyMainStaticImports(source) {
	const bad = [];
	for (const match of source.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
		const spec = match[1];
		if (spec.startsWith("@codeworksh/") || spec.startsWith("./") || spec.startsWith("../")) {
			bad.push(spec);
		}
	}
	if (bad.length > 0) {
		throw new Error(
			`apps/desktop/out/main.cjs has unbundled workspace/relative requires: ${[...new Set(bad)].join(", ")}.`,
		);
	}
}

function verifyPreloadBundle(source) {
	const bad = [];
	for (const match of source.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
		const spec = match[1];
		if (spec !== "electron" && !spec.startsWith("electron/") && !isBuiltin(spec)) {
			bad.push(spec);
		}
	}
	if (bad.length > 0) {
		throw new Error(
			`apps/desktop/out/preload.cjs requires modules unavailable in Electron's sandboxed preload: ${[...new Set(bad)].join(", ")}.`,
		);
	}

	const exposed = new Map();
	const ipcRenderer = {
		send: () => undefined,
		sendSync: (channel) => (channel.includes("server") ? { url: "ws://127.0.0.1:1", token: "smoke" } : "/tmp"),
		invoke: () => Promise.resolve(undefined),
		on: () => undefined,
		off: () => undefined,
		removeListener: () => undefined,
	};
	const electron = {
		contextBridge: { exposeInMainWorld: (name, api) => exposed.set(name, api) },
		ipcRenderer,
		webUtils: { getPathForFile: () => "" },
	};

	vm.runInNewContext(
		source,
		{
			process: { contextIsolated: true, platform: process.platform, env: {} },
			window: {},
			require: (id) => {
				if (id === "electron" || id.startsWith("electron/")) return electron;
				throw new Error(`Unexpected preload require: ${id}`);
			},
		},
		{ filename: "preload.cjs", timeout: 2_000 },
	);

	const bridge = exposed.get("desktopBridge");
	if (!bridge || typeof bridge.getUpdateState !== "function" || typeof bridge.setTheme !== "function") {
		throw new Error("apps/desktop/out/preload.cjs did not expose the expected desktopBridge API.");
	}
	if (!exposed.has("__clerk_internal_electron")) {
		throw new Error("apps/desktop/out/preload.cjs did not expose the Clerk Electron bridge.");
	}
}

async function verifyServerIsolatedBoot() {
	// Copy into a temp directory outside the repo so Node cannot accidentally resolve unbundled
	// dependencies by walking up into the workspace's node_modules.
	const sandbox = mkdtempSync(join(tmpdir(), "codework-server-bundle-"));
	const isolatedServer = join(sandbox, "server");
	const isolatedHome = join(sandbox, "home");
	mkdirSync(isolatedServer, { recursive: true });
	mkdirSync(isolatedHome, { recursive: true });
	cpSync(serverBundle, join(isolatedServer, "index.mjs"));
	if (existsSync(join(serverDist, "node_modules"))) {
		cpSync(join(serverDist, "node_modules"), join(isolatedServer, "node_modules"), { recursive: true });
	}

	try {
		await new Promise((resolvePromise, rejectPromise) => {
			const child = spawn(process.execPath, [join(isolatedServer, "index.mjs")], {
				cwd: isolatedServer,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: isolatedHome,
					CODEWORK_HOME_DIR: isolatedHome,
					CODEWORK_DATABASE: join(isolatedHome, "app.db"),
				},
				stdio: ["ignore", "pipe", "pipe"],
			});

			let stdout = "";
			let lineBuffer = "";
			let stderr = "";
			let ready = false;
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				rejectPromise(
					new Error(`Isolated app server did not become ready within 15s.\nstdout: ${stdout}\nstderr: ${stderr}`),
				);
			}, 15_000);

			child.stdout.on("data", (chunk) => {
				const text = chunk.toString();
				stdout += text;
				lineBuffer += text;
				for (;;) {
					const newline = lineBuffer.indexOf("\n");
					if (newline === -1 || ready) break;
					const line = lineBuffer.slice(0, newline).trim();
					lineBuffer = lineBuffer.slice(newline + 1);
					if (!line.startsWith("{")) continue;
					try {
						const parsed = JSON.parse(line);
						if (parsed?.type === "ready" && typeof parsed.port === "number" && typeof parsed.token === "string") {
							ready = true;
							child.kill("SIGTERM");
							return;
						}
						if (parsed?.type === "boot-error") {
							child.kill("SIGKILL");
							rejectPromise(new Error(`Isolated app server reported boot-error: ${line}\nstderr: ${stderr}`));
							return;
						}
					} catch {
						// Non-JSON log line.
					}
				}
			});
			child.stderr.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			child.on("error", (error) => {
				clearTimeout(timer);
				rejectPromise(error);
			});
			child.on("exit", (code, signal) => {
				clearTimeout(timer);
				if (ready) resolvePromise();
				else {
					rejectPromise(
						new Error(
							`Isolated app server exited before ready (code ${code}, signal ${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
						),
					);
				}
			});
		});
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}
}

requireExists(serverBundle);
requireExists(mainBundle);
requireExists(preloadBundle);

verifyServerStaticImports(readFileSync(serverBundle, "utf8"));
verifyMainStaticImports(readFileSync(mainBundle, "utf8"));
verifyPreloadBundle(readFileSync(preloadBundle, "utf8"));
await verifyServerIsolatedBoot();

console.log("Desktop and app server bundles verified: self-contained and server booted cleanly in isolation.");
