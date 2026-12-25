import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { TerminalCapability, TerminalID, TerminalInfo } from "@codeworksh/contract";
import { Button } from "@codeworksh/ui";
import { useMountedSession, type ViewRenderProps } from "@codeworksh/widget/view";
import { AlertCircle, Loader2, Play, RotateCw, Terminal as TerminalIcon, X } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { resolvedThemeAtom, skinAtom } from "../../theme";
import { threadKey } from "../session/schema";
import { TerminalCanvasController } from "./canvas";
import {
	type AttachSubscription,
	createTerminalClient,
	rememberedTerminalIds,
	terminalCapabilityAtom,
	terminalFocusAtom,
	terminalSpaceKey,
	terminalTargetAtom,
} from "./data";
import { createTerminalInputWriter, type TerminalInputWriter } from "./input-writer";
import { terminalPaletteFor } from "./palette";
import { TerminalTabs } from "./TerminalTabs";

const RECONNECT_DELAYS_MS = [350, 750, 1500, 3000, 5000] as const;

export function Terminal(_props: ViewRenderProps) {
	const mounted = useMountedSession();
	const registry = useContext(RegistryContext);
	const skin = useAtomValue(skinAtom);
	const theme = useAtomValue(resolvedThemeAtom);
	const focusSignal = useAtomValue(terminalFocusAtom);

	const sessionKey =
		mounted === undefined
			? ""
			: threadKey({
					sessionId: mounted.sessionId,
					...(mounted.threadId === undefined ? {} : { threadId: mounted.threadId }),
				});
	const target = useAtomValue(terminalTargetAtom(sessionKey));
	const machineId = target?.machineId;
	const spaceId = target?.spaceId;
	const directory = target?.directory;
	const spaceKey = machineId !== undefined && spaceId !== undefined ? terminalSpaceKey(machineId, spaceId) : "";

	const client = useMemo(
		() =>
			machineId !== undefined && spaceId !== undefined ? createTerminalClient(registry, machineId, spaceId) : null,
		[registry, machineId, spaceId],
	);

	const palette = useMemo(() => terminalPaletteFor(skin, theme), [skin, theme]);

	const [capability, setCapability] = useState<TerminalCapability | null>(null);
	const [loadingCap, setLoadingCap] = useState(false);
	const [terminals, setTerminals] = useState<ReadonlyArray<TerminalInfo>>([]);
	const [activeId, setActiveId] = useState<TerminalID | null>(null);
	const [busy, setBusy] = useState(false);
	const [waking, setWaking] = useState(false);
	const [detachedBanner, setDetachedBanner] = useState<string | null>(null);
	const [restartedBanner, setRestartedBanner] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [reconnectCount, setReconnectCount] = useState(0);

	const canvasHostRef = useRef<HTMLDivElement>(null);
	const controllerRef = useRef<TerminalCanvasController | null>(null);
	const inputWriterRef = useRef<TerminalInputWriter | null>(null);
	const cursorRef = useRef<{ epoch: number; seq: number } | null>(null);
	const activeIdRef = useRef<TerminalID | null>(null);
	activeIdRef.current = activeId;

	// Track active terminal per space so closing/reopening BP reattaches cleanly.
	useEffect(() => {
		if (spaceKey && activeId !== null) {
			rememberedTerminalIds.set(spaceKey, activeId);
		}
	}, [spaceKey, activeId]);

	const openFreshTerminal = useCallback(async () => {
		if (client === null) return;
		setBusy(true);
		setErrorMessage(null);
		setDetachedBanner(null);
		setRestartedBanner(false);
		const size = controllerRef.current?.getSize() ?? { cols: 80, rows: 24 };
		const opened = await client.open({
			...(directory === undefined ? {} : { cwd: directory }),
			cols: size.cols,
			rows: size.rows,
		});
		setBusy(false);
		if (!opened.ok) {
			if (opened.reason === "detached") {
				setDetachedBanner(opened.message);
			} else {
				setErrorMessage(opened.message);
			}
			return;
		}
		cursorRef.current = null;
		setTerminals((prev) => [...prev.filter((t) => t.id !== opened.data.id), opened.data]);
		setActiveId(opened.data.id);
		if (spaceKey) rememberedTerminalIds.set(spaceKey, opened.data.id);
		requestAnimationFrame(() => controllerRef.current?.focus());
	}, [client, directory, spaceKey]);

	const wakeAndOpen = useCallback(async () => {
		if (client === null) return;
		setWaking(true);
		setErrorMessage(null);
		const woke = await client.wake();
		if (!woke.ok) {
			setWaking(false);
			setErrorMessage(woke.message);
			return;
		}
		const cap = await client.capability();
		if (cap.ok) {
			setCapability(cap.data);
			if (spaceKey) registry.set(terminalCapabilityAtom(spaceKey), cap.data);
		}
		setWaking(false);
		await openFreshTerminal();
	}, [client, openFreshTerminal, registry, spaceKey]);

	// Probe capability + load live terminals whenever the target space changes.
	useEffect(() => {
		if (client === null || !spaceKey) {
			setCapability(null);
			setTerminals([]);
			setActiveId(null);
			setDetachedBanner(null);
			setRestartedBanner(false);
			setErrorMessage(null);
			return;
		}
		let cancelled = false;
		setLoadingCap(true);
		setErrorMessage(null);
		setDetachedBanner(null);
		setRestartedBanner(false);

		void (async () => {
			const capRes = await client.capability();
			if (cancelled) return;
			setLoadingCap(false);
			if (!capRes.ok) {
				setCapability({ supported: false, reason: capRes.message });
				return;
			}
			setCapability(capRes.data);
			registry.set(terminalCapabilityAtom(spaceKey), capRes.data);
			if (!capRes.data.supported) {
				setTerminals([]);
				setActiveId(null);
				return;
			}

			// Remote sandbox stopped: show Wake gate rather than auto-waking.
			if (capRes.data.sandboxDriver !== undefined && capRes.data.sandboxStatus !== "online") {
				setTerminals([]);
				setActiveId(null);
				setDetachedBanner("Sandbox is stopped. Wake it to start an interactive terminal.");
				return;
			}

			const listRes = await client.list();
			if (cancelled) return;
			if (!listRes.ok) {
				setErrorMessage(listRes.message);
				return;
			}
			setTerminals(listRes.data);
			const remembered = rememberedTerminalIds.get(spaceKey);
			if (listRes.data.length > 0) {
				const pick =
					remembered !== undefined && listRes.data.some((t) => t.id === remembered)
						? remembered
						: listRes.data[0]!.id;
				cursorRef.current = null;
				setActiveId(pick);
				return;
			}
			// Remembered terminal vanished (host restarted): show explicit recovery banner instead of auto-spawning.
			if (remembered !== undefined) {
				setActiveId(null);
				setRestartedBanner(true);
				return;
			}
			// First open on a fresh space: open the first shell automatically.
			await openFreshTerminal();
		})();

		return () => {
			cancelled = true;
		};
	}, [client, openFreshTerminal, registry, spaceKey]);

	// Mount / update the imperative Canvas 2D surface whenever we have an active terminal.
	useEffect(() => {
		const host = canvasHostRef.current;
		if (host === null || client === null || activeId === null) return;
		const writer = createTerminalInputWriter(async (bytes) => {
			const id = activeIdRef.current;
			if (id === null) return false;
			const res = await client.write(id, bytes);
			return res.ok;
		});
		inputWriterRef.current = writer;
		const ctrl = new TerminalCanvasController({
			container: host,
			palette,
			onInput: (bytes) => {
				void writer.write(bytes);
			},
			onResize: (cols, rows) => {
				const id = activeIdRef.current;
				if (id !== null) void client.resize(id, cols, rows);
			},
			onReady: (size) => {
				const id = activeIdRef.current;
				if (id !== null) void client.resize(id, size.cols, size.rows);
			},
		});
		controllerRef.current = ctrl;
		ctrl.focus();
		return () => {
			writer.cancel();
			if (inputWriterRef.current === writer) inputWriterRef.current = null;
			ctrl.dispose();
			if (controllerRef.current === ctrl) controllerRef.current = null;
		};
		// Re-create canvas only when switching machine/space or mounting from empty.
		// Palette updates go through `setPalette` without tearing down VT state!
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [client, activeId !== null]);

	// Cancel any queued/in-flight split paste when switching tabs or reconnecting/restarting.
	useEffect(() => {
		inputWriterRef.current?.cancel();
	}, [activeId, reconnectCount]);

	useEffect(() => {
		controllerRef.current?.setPalette(palette);
	}, [palette]);

	useEffect(() => {
		if (focusSignal > 0) controllerRef.current?.focus();
	}, [focusSignal]);

	// Attach live stream for `activeId` with automatic delta/snapshot reconnect.
	useEffect(() => {
		if (client === null || activeId === null) return;
		let cancelled = false;
		let attempt = 0;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let sub: AttachSubscription | null = null;

		const connect = () => {
			if (cancelled) return;
			const cursor = cursorRef.current;
			sub = client.attach(
				{
					terminalId: activeId,
					...(cursor === null ? {} : { afterEpoch: cursor.epoch, afterSeq: cursor.seq }),
				},
				{
					onEvent: (event) => {
						attempt = 0;
						setErrorMessage(null);
						switch (event._tag) {
							case "Snapshot":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								controllerRef.current?.applySnapshot(event.data, event.cols, event.rows);
								break;
							case "Output":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								controllerRef.current?.write(event.data);
								break;
							case "Cleared":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								controllerRef.current?.clear();
								break;
							case "Meta":
								setTerminals((prev) =>
									prev.map((t) =>
										t.id === activeId
											? {
													...t,
													...(event.title === undefined ? {} : { title: event.title }),
												}
											: t,
									),
								);
								break;
							case "Resized":
								setTerminals((prev) =>
									prev.map((t) => (t.id === activeId ? { ...t, cols: event.cols, rows: event.rows } : t)),
								);
								break;
							case "Exited":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								setTerminals((prev) =>
									prev.map((t) =>
										t.id === activeId ? { ...t, status: "exited", exitCode: event.exitCode } : t,
									),
								);
								break;
						}
					},
					onEnd: () => {
						// Stream ended cleanly (terminal closed or sandbox revoked).
					},
					onError: (err) => {
						if (cancelled) return;
						if (err.reason === "not_found") {
							setTerminals((prev) => prev.filter((t) => t.id !== activeId));
							setActiveId(null);
							setRestartedBanner(true);
							return;
						}
						if (err.reason === "detached") {
							setDetachedBanner(err.message);
							return;
						}
						if (err.reason === "unsupported") {
							setErrorMessage(err.message);
							return;
						}
						// Transient network/unavailable drop: reconnect with backoff using last cursor.
						const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]!;
						attempt += 1;
						setErrorMessage("Reconnecting to terminal…");
						retryTimer = setTimeout(() => {
							retryTimer = null;
							connect();
						}, delay);
					},
				},
			);
		};

		connect();

		return () => {
			cancelled = true;
			if (retryTimer !== null) clearTimeout(retryTimer);
			sub?.close();
		};
	}, [client, activeId, reconnectCount]);

	const handleSelect = (id: TerminalID) => {
		if (id === activeId) {
			controllerRef.current?.focus();
			return;
		}
		cursorRef.current = null;
		setRestartedBanner(false);
		setActiveId(id);
	};

	const handleClose = async (id: TerminalID) => {
		if (client === null) return;
		if (activeId === id) inputWriterRef.current?.cancel();
		await client.close(id);
		const remaining = terminals.filter((t) => t.id !== id);
		setTerminals(remaining);
		if (activeId === id) {
			cursorRef.current = null;
			const next = remaining[0]?.id ?? null;
			setActiveId(next);
			if (next === null && spaceKey) rememberedTerminalIds.delete(spaceKey);
		}
	};

	const handleClear = async () => {
		if (client === null || activeId === null) return;
		await client.clear(activeId);
		controllerRef.current?.focus();
	};

	const handleRestart = async () => {
		if (client === null) return;
		inputWriterRef.current?.cancel();
		if (activeId === null) {
			await openFreshTerminal();
			return;
		}
		setBusy(true);
		const size = controllerRef.current?.getSize();
		const res = await client.restart(activeId, size);
		setBusy(false);
		if (!res.ok) {
			if (res.reason === "not_found") {
				setActiveId(null);
				setRestartedBanner(true);
			} else if (res.reason === "detached") {
				setDetachedBanner(res.message);
			} else {
				setErrorMessage(res.message);
			}
			return;
		}
		setTerminals((prev) => prev.map((t) => (t.id === res.data.id ? res.data : t)));
		setReconnectCount((c) => c + 1);
		controllerRef.current?.focus();
	};

	const activeTerminal = terminals.find((t) => t.id === activeId) ?? null;

	if (mounted === undefined || client === null) {
		return (
			<div className="flex h-full items-center justify-center p-6 text-xs text-ink-muted select-none">
				Open a session to use the integrated terminal.
			</div>
		);
	}

	if (loadingCap && capability === null) {
		return (
			<div className="flex h-full items-center justify-center gap-2 p-6 text-xs text-ink-muted select-none">
				<Loader2 className="size-4 animate-spin" aria-hidden />
				<span>Checking terminal support…</span>
			</div>
		);
	}

	if (capability !== null && !capability.supported) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center select-none">
				<TerminalIcon className="size-5 text-ink-muted" aria-hidden />
				<p className="text-xs font-medium text-ink">Terminal unavailable</p>
				<p className="max-w-sm text-xs text-ink-muted">
					{capability.reason ?? "Interactive terminals are not supported in this environment."}
				</p>
			</div>
		);
	}

	if (detachedBanner !== null) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center select-none">
				<TerminalIcon className="size-5 text-ink-muted" aria-hidden />
				<p className="text-xs font-medium text-ink">Sandbox is stopped</p>
				<p className="max-w-sm text-xs text-ink-muted">{detachedBanner}</p>
				<Button size="sm" disabled={waking} onClick={() => void wakeAndOpen()}>
					{waking ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <Play className="mr-1.5 size-3.5" />}
					{waking ? "Waking sandbox…" : "Wake Sandbox & Open Terminal"}
				</Button>
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--cw-frame)]" data-testid="terminal-widget">
			<TerminalTabs
				terminals={terminals}
				activeId={activeId}
				busy={busy}
				onSelect={handleSelect}
				onNew={() => void openFreshTerminal()}
				onClose={(id) => void handleClose(id)}
				onClear={() => void handleClear()}
				onRestart={() => void handleRestart()}
			/>

			{restartedBanner && (
				<div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/60 bg-[var(--cw-desktop)] px-3 py-2 text-xs">
					<span className="flex items-center gap-1.5 text-ink">
						<AlertCircle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
						<span>Server restarted — previous terminal session ended.</span>
					</span>
					<span className="flex shrink-0 items-center gap-1.5">
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => void openFreshTerminal()}>
							<RotateCw className="mr-1 size-3" />
							Restart Terminal
						</Button>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								setRestartedBanner(false);
								if (spaceKey) rememberedTerminalIds.delete(spaceKey);
							}}
						>
							<X className="size-3.5" />
							Close
						</Button>
					</span>
				</div>
			)}

			{errorMessage !== null && (
				<div className="flex shrink-0 items-center gap-1.5 border-b border-edge/60 bg-destructive/10 px-3 py-1.5 text-xs text-destructive-foreground">
					<AlertCircle className="size-3.5 shrink-0" aria-hidden />
					<span className="truncate">{errorMessage}</span>
				</div>
			)}

			{activeTerminal !== null && activeTerminal.status === "exited" && (
				<div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/60 bg-[var(--cw-desktop)] px-3 py-1.5 text-xs">
					<span className="text-ink-muted">Process exited with code {activeTerminal.exitCode ?? 0}.</span>
					<span className="flex shrink-0 items-center gap-1.5">
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleRestart()}>
							<RotateCw className="mr-1 size-3" />
							Restart
						</Button>
						<Button size="sm" variant="ghost" onClick={() => void handleClose(activeTerminal.id)}>
							Close
						</Button>
					</span>
				</div>
			)}

			{activeId === null ? (
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-ink-muted select-none">
					<TerminalIcon className="size-5" aria-hidden />
					<span>No open terminals in this workspace.</span>
					<Button size="sm" variant="secondary" disabled={busy} onClick={() => void openFreshTerminal()}>
						New Terminal
					</Button>
				</div>
			) : (
				<div
					ref={canvasHostRef}
					data-terminal-surface="true"
					data-testid="terminal-surface"
					className="relative min-h-0 flex-1 overflow-hidden"
					style={{ backgroundColor: palette.backgroundHex }}
					onClick={() => controllerRef.current?.focus()}
				/>
			)}
		</div>
	);
}
