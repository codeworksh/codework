import { app, ipcMain } from "electron";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { SERVER_CHANNEL } from "./ipc.ts";
import { channel } from "./manifest.ts";
import type { ServerBootError } from "./recovery.ts";
import type { MigrationProgressEvent } from "./splash.ts";

// The server bundle: in the app's Resources when packaged, else beside this app in the workspace.
const ENTRY = app.isPackaged
	? path.join(process.resourcesPath, "server", "index.mjs")
	: path.resolve(app.getAppPath(), "../server/dist/index.mjs");

// How long the server gets to stop by itself on quit before it is killed.
const STOP_GRACE_MS = 5000;
const EXIT_DRAIN_MS = 500;

const BOOT_ERROR_CODES = new Set<ServerBootError["code"]>([
	"database-newer",
	"database-corrupt",
	"database-open",
	"migration-diverged",
	"migration-failed",
	"disk-space",
	"unknown",
]);

function parseBootError(line: string): ServerBootError | undefined {
	const parsed: unknown = JSON.parse(line);
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.type !== "boot-error") return undefined;
	if (typeof record.code !== "string" || typeof record.message !== "string") return undefined;
	const code: ServerBootError["code"] = BOOT_ERROR_CODES.has(record.code as ServerBootError["code"])
		? (record.code as ServerBootError["code"])
		: "unknown";
	return {
		code,
		message: record.message,
		...(typeof record.dbPath === "string" ? { dbPath: record.dbPath } : {}),
		...(typeof record.backupPath === "string" ? { backupPath: record.backupPath } : {}),
	};
}

function parseMigrationProgress(line: string): MigrationProgressEvent | undefined {
	const parsed: unknown = JSON.parse(line);
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.type !== "migration") return undefined;
	if (
		typeof record.current !== "number" ||
		typeof record.total !== "number" ||
		typeof record.id !== "number" ||
		typeof record.name !== "string" ||
		!Number.isFinite(record.current) ||
		!Number.isFinite(record.total) ||
		!Number.isFinite(record.id)
	) {
		return undefined;
	}
	return {
		current: record.current,
		total: record.total,
		id: record.id,
		name: record.name,
	};
}

/** Where the renderer reaches the app server, and the token its door takes. */
export interface Endpoint {
	readonly url: string;
	readonly token: string;
}

export interface ServerHandle {
	readonly endpoint: Endpoint;
	/** Stops the app server cleanly and resolves once it exits. Safe to call more than once. */
	readonly stop: () => Promise<void>;
	/** Signals the server to exit without blocking `before-quit` (used during macOS Squirrel restart). */
	readonly beginShutdown: () => void;
}

export class ServerStartError extends Error {
	readonly boot: ServerBootError;
	readonly output: string;

	constructor(boot: ServerBootError, output = "") {
		super(boot.message);
		this.name = "ServerStartError";
		this.boot = boot;
		this.output = output;
	}
}

export interface StartServerOptions {
	readonly onMigrationProgress?: (progress: MigrationProgressEvent) => void;
}

/** Starts the app server and resolves with its RPC endpoint once it listens. */
export function startServer(options: StartServerOptions = {}): Promise<ServerHandle> {
	// Electron's own binary in Node mode: no system Node needed, and the child
	// does not become a second GUI app instance.
	const child = spawn(process.execPath, [ENTRY], {
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: "1",
			// The app server keeps app.db in the CodeWork home under desktop/<channel>; from the repo, `local`.
			CODEWORK_CHANNEL: channel(),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});

	const MAX_STARTUP_LINES = 40;
	const startupOutput: Array<string> = [];
	const recordOutput = (line: string) => {
		startupOutput.push(line);
		if (startupOutput.length > MAX_STARTUP_LINES) startupOutput.shift();
	};

	let stopping = false;
	let stopPromise: Promise<void> | undefined;
	const running = () => child.exitCode === null && child.signalCode === null;

	const stop = (): Promise<void> => {
		if (!running()) return Promise.resolve();
		if (stopPromise !== undefined) return stopPromise;
		stopping = true;
		stopPromise = new Promise<void>((resolve) => {
			const force = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
			child.once("exit", () => {
				clearTimeout(force);
				resolve();
			});
			child.kill("SIGTERM");
		});
		return stopPromise;
	};

	const beginShutdown = () => {
		if (!running() || stopping) return;
		stopping = true;
		child.kill("SIGTERM");
	};

	// Quitting waits for the server to stop, asked with SIGTERM and killed if it outlasts the grace, so
	// the app never leaves it running. When an update already started shutdown, before-quit proceeds unblocked.
	app.on("before-quit", (event) => {
		if (!running() || stopping) return;
		event.preventDefault();
		void stop().then(() => app.quit());
	});

	return new Promise((resolve, reject) => {
		let ready = false;
		let settled = false;
		let bootError: ServerBootError | undefined;
		let exitInfo: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
		let stdoutClosed = false;
		let stderrClosed = false;
		let exitTimer: ReturnType<typeof setTimeout> | undefined;

		const finishStartupFailure = () => {
			if (settled || ready || stopping || exitInfo === undefined) return;
			settled = true;
			if (exitTimer !== undefined) {
				clearTimeout(exitTimer);
				exitTimer = undefined;
			}
			reject(
				new ServerStartError(
					bootError ?? {
						code: "unknown",
						message: `The app server exited before starting (code ${exitInfo.code ?? "null"}, signal ${exitInfo.signal ?? "null"}).`,
					},
					startupOutput.join("\n"),
				),
			);
		};

		const maybeFinishStartupFailure = () => {
			if (exitInfo !== undefined && stdoutClosed && stderrClosed) {
				finishStartupFailure();
			}
		};

		const stderrRl = createInterface({ input: child.stderr });
		stderrRl.on("line", (line) => {
			if (!ready) recordOutput(line);
			console.error(line);
		});
		stderrRl.once("close", () => {
			stderrClosed = true;
			maybeFinishStartupFailure();
		});

		const stdoutRl = createInterface({ input: child.stdout });
		stdoutRl.once("close", () => {
			stdoutClosed = true;
			maybeFinishStartupFailure();
		});

		child.once("exit", (code, signal) => {
			if (stopping) return;
			if (!ready) {
				exitInfo = { code, signal };
				if (stdoutClosed && stderrClosed) {
					finishStartupFailure();
				} else {
					exitTimer = setTimeout(finishStartupFailure, EXIT_DRAIN_MS);
					exitTimer.unref();
				}
				return;
			}
			// No restart yet: the app is unusable without its server, so it ends
			// with it and the dev runner (or the user) starts it again.
			console.error(`server exited (code ${code}, signal ${signal})`);
			app.quit();
		});

		stdoutRl.on("line", (line) => {
			// The ready line carries the token, so it is the one line never echoed.
			if (!ready && line.startsWith('{"type":"ready"')) {
				ready = true;
				settled = true;
				if (exitTimer !== undefined) {
					clearTimeout(exitTimer);
					exitTimer = undefined;
				}
				const { port, token } = JSON.parse(line) as { port: number; token: string };
				const endpoint: Endpoint = { url: `ws://127.0.0.1:${port}/rpc`, token };
				ipcMain.on(SERVER_CHANNEL, (event) => {
					event.returnValue = endpoint;
				});
				resolve({ endpoint, stop, beginShutdown });
				return;
			}
			if (!ready && line.startsWith('{"type":"migration"')) {
				try {
					const parsed = parseMigrationProgress(line);
					if (parsed !== undefined) {
						options.onMigrationProgress?.(parsed);
						return;
					}
				} catch {
					// Fall through to normal logging on malformed lines.
				}
			}
			if (!ready && line.startsWith('{"type":"boot-error"')) {
				try {
					const parsed = parseBootError(line);
					if (parsed !== undefined) {
						bootError = parsed;
						return;
					}
				} catch {
					// Fall through to normal logging on malformed lines.
				}
			}
			if (!ready) recordOutput(line);
			console.log(`[server] ${line}`);
		});
	});
}
