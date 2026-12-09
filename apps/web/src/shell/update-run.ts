import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { toast } from "sonner";

import { messageOf } from "@/lib/utils";
import type { DesktopBridge, DesktopUpdateActionResult } from "../env";
import { dismissDownloadedVersion, installDesktopUpdate, sanitizeUpdateError } from "./updates";

const RESTART_COUNTDOWN_MS = 5_000;
const SAVED_RESULT_KEY = "codework.update.result";
const SAVED_RESULT_TTL_MS = 10 * 60 * 1000;

export interface DesktopRunItem {
	readonly fromVersion: string;
	readonly targetVersion: string;
	readonly status: "downloading" | "ready" | "installing" | "postponed" | "failed";
	readonly error: string | null;
}

export interface CliRunItem {
	readonly serverId: string;
	readonly serverName: string;
	readonly fromVersion: string | undefined;
	readonly targetVersion: string;
	readonly status: "running" | "done" | "failed";
	readonly error: string | null;
}

export interface UpdateRunState {
	readonly phase: "running" | "countdown" | "installing" | "failed";
	readonly startedAt: number;
	readonly restartAt: number | null;
	readonly desktop: DesktopRunItem | null;
	readonly cli: CliRunItem | null;
}

export interface SavedUpdateResult {
	readonly savedAt: number;
	readonly desktopVersion: string | null;
	readonly cliVersion: string | null;
}

/** Current active orchestrated update run (CLI update, or Desktop + CLI together). */
const updateRunAtom = Atom.make<UpdateRunState | null>(null).pipe(Atom.keepAlive);

let currentRun: UpdateRunState | null = null;
let countdownTimer: ReturnType<typeof setTimeout> | null = null;
let countdownRemainingMs = 0;
let visibilityCleanup: (() => void) | null = null;
let setRunRef: ((next: UpdateRunState | null) => void) | null = null;

function setRun(next: UpdateRunState | null): void {
	currentRun = next;
	setRunRef?.(next);
}

function clearCountdown(): void {
	if (countdownTimer !== null) {
		clearTimeout(countdownTimer);
		countdownTimer = null;
	}
	if (visibilityCleanup !== null) {
		visibilityCleanup();
		visibilityCleanup = null;
	}
	countdownRemainingMs = 0;
}

export function saveUpdateResult(result: Omit<SavedUpdateResult, "savedAt">): void {
	try {
		const payload: SavedUpdateResult = { ...result, savedAt: Date.now() };
		localStorage.setItem(SAVED_RESULT_KEY, JSON.stringify(payload));
	} catch {
		// Ignore unavailable storage.
	}
}

export function clearSavedUpdateResult(): void {
	try {
		localStorage.removeItem(SAVED_RESULT_KEY);
	} catch {
		// Ignore unavailable storage.
	}
}

export function consumeSavedUpdateResult(): SavedUpdateResult | null {
	try {
		const raw = localStorage.getItem(SAVED_RESULT_KEY);
		if (raw === null) return null;
		localStorage.removeItem(SAVED_RESULT_KEY);
		const parsed = JSON.parse(raw) as Partial<SavedUpdateResult>;
		if (typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > SAVED_RESULT_TTL_MS) return null;
		return {
			savedAt: parsed.savedAt,
			desktopVersion: typeof parsed.desktopVersion === "string" ? parsed.desktopVersion : null,
			cliVersion: typeof parsed.cliVersion === "string" ? parsed.cliVersion : null,
		};
	} catch {
		return null;
	}
}

/** Subscribes to the active orchestrated update run and registers the module setter. */
export function useUpdateRun(): UpdateRunState | null {
	const value = useAtomValue(updateRunAtom);
	return value;
}

export interface StartUpdateRunOptions {
	readonly setAtom: (next: UpdateRunState | null) => void;
	readonly bridge: DesktopBridge | undefined;
	readonly desktop: {
		readonly fromVersion: string;
		readonly targetVersion: string;
		readonly alreadyDownloaded: boolean;
	} | null;
	readonly cli: {
		readonly serverId: string;
		readonly serverName: string;
		readonly fromVersion: string | undefined;
		readonly targetVersion: string;
		readonly alreadyDone?: boolean;
		readonly runInstall: () => Promise<void>;
	} | null;
}

let lastCliInstaller: (() => Promise<void>) | null = null;
let lastBridge: DesktopBridge | undefined;

async function commitDesktopRestart(bridge: DesktopBridge, run: UpdateRunState): Promise<void> {
	if (run.desktop === null) return;
	clearCountdown();
	setRun({
		...run,
		phase: "installing",
		restartAt: null,
		desktop: { ...run.desktop, status: "installing", error: null },
	});
	saveUpdateResult({
		desktopVersion: run.desktop.targetVersion,
		cliVersion: run.cli?.status === "done" ? run.cli.targetVersion : null,
	});
	let result: DesktopUpdateActionResult | null = null;
	try {
		result = await installDesktopUpdate(bridge);
	} catch (cause) {
		clearSavedUpdateResult();
		const message = sanitizeUpdateError(messageOf(cause), "Could not install desktop update.");
		if (currentRun !== null && currentRun.desktop !== null) {
			setRun({
				...currentRun,
				phase: "failed",
				restartAt: null,
				desktop: { ...currentRun.desktop, status: "failed", error: message },
			});
		}
		return;
	}
	if (result === null || !result.completed) {
		clearSavedUpdateResult();
		const message = sanitizeUpdateError(result?.state.message, "Could not install desktop update.");
		if (currentRun !== null && currentRun.desktop !== null) {
			setRun({
				...currentRun,
				phase: "failed",
				restartAt: null,
				desktop: { ...currentRun.desktop, status: "failed", error: message },
			});
		}
	}
}

function startCountdownTimer(bridge: DesktopBridge): void {
	if (countdownTimer !== null) {
		clearTimeout(countdownTimer);
		countdownTimer = null;
	}
	const run = currentRun;
	if (run === null || run.phase !== "countdown") return;
	const delay = Math.max(0, countdownRemainingMs);
	setRun({ ...run, restartAt: Date.now() + delay });
	countdownTimer = setTimeout(() => {
		countdownTimer = null;
		if (currentRun?.phase === "countdown") {
			void commitDesktopRestart(bridge, currentRun);
		}
	}, delay);
}

function scheduleRestartIfReady(): void {
	const run = currentRun;
	if (run === null || run.desktop === null || lastBridge === undefined) return;
	if (run.desktop.status !== "ready") return;
	if (run.cli !== null && run.cli.status !== "done") return;

	clearCountdown();
	const bridge = lastBridge;
	countdownRemainingMs = RESTART_COUNTDOWN_MS;
	const isHidden = typeof document !== "undefined" && document.hidden;
	setRun({ ...run, phase: "countdown", restartAt: null });

	if (typeof document !== "undefined") {
		const onVisibilityChange = () => {
			if (currentRun?.phase !== "countdown") {
				clearCountdown();
				return;
			}
			if (document.hidden) {
				if (countdownTimer !== null) {
					clearTimeout(countdownTimer);
					countdownTimer = null;
				}
				if (currentRun.restartAt !== null) {
					countdownRemainingMs = Math.max(0, currentRun.restartAt - Date.now());
					setRun({ ...currentRun, restartAt: null });
				}
			} else if (countdownTimer === null) {
				startCountdownTimer(bridge);
			}
		};
		document.addEventListener("visibilitychange", onVisibilityChange);
		visibilityCleanup = () => document.removeEventListener("visibilitychange", onVisibilityChange);
	}

	if (!isHidden) {
		startCountdownTimer(bridge);
	}
}

/** Runs CodeWork CLI update and Desktop download in parallel, then schedules a 5s restart countdown. */
export async function startUpdateRun(options: StartUpdateRunOptions): Promise<void> {
	const { setAtom, bridge, desktop, cli } = options;
	if (desktop === null && cli === null) return;
	setRunRef = setAtom;
	lastBridge = bridge;
	lastCliInstaller = cli?.runInstall ?? null;
	clearCountdown();

	const initial: UpdateRunState = {
		phase: "running",
		startedAt: Date.now(),
		restartAt: null,
		desktop:
			desktop === null
				? null
				: {
						fromVersion: desktop.fromVersion,
						targetVersion: desktop.targetVersion,
						status: desktop.alreadyDownloaded ? "ready" : "downloading",
						error: null,
					},
		cli:
			cli === null
				? null
				: {
						serverId: cli.serverId,
						serverName: cli.serverName,
						fromVersion: cli.fromVersion,
						targetVersion: cli.targetVersion,
						status: cli.alreadyDone === true ? "done" : "running",
						error: null,
					},
	};
	setRun(initial);

	const tasks: Array<Promise<void>> = [];

	if (cli !== null && cli.alreadyDone !== true) {
		tasks.push(
			cli
				.runInstall()
				.then(() => {
					if (currentRun?.cli === null || currentRun === null) return;
					setRun({ ...currentRun, cli: { ...currentRun.cli, status: "done", error: null } });
				})
				.catch((cause: unknown) => {
					if (currentRun?.cli === null || currentRun === null) return;
					setRun({
						...currentRun,
						phase: "failed",
						cli: {
							...currentRun.cli,
							status: "failed",
							error: sanitizeUpdateError(messageOf(cause), "Could not update CodeWork CLI."),
						},
					});
				}),
		);
	}

	if (desktop !== null && !desktop.alreadyDownloaded && bridge?.downloadUpdate !== undefined) {
		tasks.push(
			bridge
				.downloadUpdate()
				.then((result) => {
					if (currentRun?.desktop === null || currentRun === null) return;
					if (result.completed) {
						setRun({
							...currentRun,
							desktop: { ...currentRun.desktop, status: "ready", error: null },
						});
					} else {
						setRun({
							...currentRun,
							phase: "failed",
							desktop: {
								...currentRun.desktop,
								status: "failed",
								error: sanitizeUpdateError(result.state.message, "Could not download desktop update."),
							},
						});
					}
				})
				.catch((cause: unknown) => {
					if (currentRun?.desktop === null || currentRun === null) return;
					setRun({
						...currentRun,
						phase: "failed",
						desktop: {
							...currentRun.desktop,
							status: "failed",
							error: sanitizeUpdateError(messageOf(cause), "Could not download desktop update."),
						},
					});
				}),
		);
	}

	await Promise.allSettled(tasks);

	const finalRun = currentRun;
	if (finalRun === null) return;
	const cliFailed = finalRun.cli?.status === "failed";
	const desktopFailed = finalRun.desktop?.status === "failed";
	if (cliFailed || desktopFailed) {
		setRun({ ...finalRun, phase: "failed", restartAt: null });
		return;
	}

	if (finalRun.desktop === null && finalRun.cli?.status === "done") {
		const version = finalRun.cli.targetVersion;
		setRun(null);
		toast.success("Updated CodeWork CLI", {
			description: `v${version} installed and local server restarted.`,
		});
		return;
	}

	scheduleRestartIfReady();
}

export function postponeUpdateRestart(): void {
	clearCountdown();
	if (currentRun === null || currentRun.desktop === null) return;
	setRun({
		...currentRun,
		phase: "running",
		restartAt: null,
		desktop: { ...currentRun.desktop, status: "postponed" },
	});
}

export function restartNowFromRun(): void {
	if (currentRun === null || lastBridge === undefined) return;
	void commitDesktopRestart(lastBridge, currentRun);
}

export function dismissUpdateRun(): void {
	clearCountdown();
	const desktop = currentRun?.desktop;
	if (desktop !== null && desktop !== undefined && (desktop.status === "ready" || desktop.status === "postponed")) {
		dismissDownloadedVersion(desktop.targetVersion);
	}
	setRun(null);
}

export function retryFailedUpdateRun(): void {
	const run = currentRun;
	if (run === null || setRunRef === null) return;
	void startUpdateRun({
		setAtom: setRunRef,
		bridge: lastBridge,
		desktop:
			run.desktop === null
				? null
				: {
						fromVersion: run.desktop.fromVersion,
						targetVersion: run.desktop.targetVersion,
						alreadyDownloaded: run.desktop.status === "ready" || run.desktop.status === "postponed",
					},
		cli:
			run.cli === null
				? null
				: run.cli.status === "done"
					? {
							serverId: run.cli.serverId,
							serverName: run.cli.serverName,
							fromVersion: run.cli.fromVersion,
							targetVersion: run.cli.targetVersion,
							alreadyDone: true,
							runInstall: lastCliInstaller ?? (async () => {}),
						}
					: run.cli.status === "failed" && lastCliInstaller !== null
						? {
								serverId: run.cli.serverId,
								serverName: run.cli.serverName,
								fromVersion: run.cli.fromVersion,
								targetVersion: run.cli.targetVersion,
								runInstall: lastCliInstaller,
							}
						: null,
	});
}

export { updateRunAtom };
