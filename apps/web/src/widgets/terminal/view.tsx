import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { TerminalCapability, TerminalEvent, TerminalID, TerminalInfo } from "@codeworksh/contract";
import { Button } from "@codeworksh/ui";
import { useMountedSession, useShell, type ViewRenderProps } from "@codeworksh/widget/view";
import { AlertCircle, Play, RotateCw, Terminal as TerminalIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { DRAFT_SYNC_EVENT } from "../../shell/uimcp";
import { resolvedThemeAtom, skinAtom } from "../../theme";
import { filesOpenPathAtom } from "../files/data";
import { joinPosix } from "../files/navigation";
import { threadKey } from "../session/schema";
import {
	addTerminalContext,
	formatTerminalContextLabel,
	type TerminalSelection,
	terminalTabLabel,
	terminalTooltip,
} from "./context";
import {
	createTerminalClient,
	rememberedTerminalIds,
	terminalCapabilityAtom,
	terminalFocusAtom,
	terminalSpaceKey,
	terminalSyncAtom,
	terminalTargetAtom,
} from "./data";
import type { TerminalLinkHit } from "./links";
import { terminalPaletteFor } from "./palette";
import { TerminalPane, type TerminalPaneHandle } from "./TerminalPane";
import { TerminalTabs } from "./TerminalTabs";

const emptyState =
	"flex h-full flex-col items-center justify-center-safe gap-2 overflow-y-auto p-4 text-center text-xs text-pretty text-ink-muted select-none";
const banner = "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 pane-divider px-3 py-1.5 text-xs leading-snug";
const bannerText = "flex min-w-0 flex-[1_1_12rem] items-center gap-2 text-pretty text-ink";
const bannerActions = "ms-auto flex shrink-0 items-center gap-2";

const MAX_SPLIT_PANES = 4;
let openFileSeq = 0;

export function Terminal({ paneId }: ViewRenderProps) {
	const mounted = useMountedSession();
	const shell = useShell();
	const registry = useContext(RegistryContext);
	const skin = useAtomValue(skinAtom);
	const theme = useAtomValue(resolvedThemeAtom);
	const focusSignal = useAtomValue(terminalFocusAtom);
	const syncSignal = useAtomValue(terminalSyncAtom);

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

	const rootRef = useRef<HTMLDivElement>(null);
	const [palette, setPalette] = useState(() => terminalPaletteFor(skin, theme));

	useLayoutEffect(() => {
		setPalette(terminalPaletteFor(skin, theme, rootRef.current));
	}, [skin, theme]);

	const [capability, setCapability] = useState<TerminalCapability | null>(null);
	const [loadingCap, setLoadingCap] = useState(false);
	const [terminals, setTerminals] = useState<ReadonlyArray<TerminalInfo>>([]);
	const [activeId, setActiveId] = useState<TerminalID | null>(null);
	const [splitIds, setSplitIds] = useState<ReadonlyArray<TerminalID>>([]);
	const [splitDir, setSplitDir] = useState<"horizontal" | "vertical">("horizontal");
	const [confirmCloseId, setConfirmCloseId] = useState<TerminalID | null>(null);
	const [busy, setBusy] = useState(false);
	const [waking, setWaking] = useState(false);
	const [detachedBanner, setDetachedBanner] = useState<string | null>(null);
	const [restartedBanner, setRestartedBanner] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [reconnectCount, setReconnectCount] = useState(0);

	const paneHandlesRef = useRef<Map<TerminalID, TerminalPaneHandle>>(new Map());

	const registerPaneHandle = useCallback((id: TerminalID, handle: TerminalPaneHandle | null) => {
		if (handle === null) paneHandlesRef.current.delete(id);
		else paneHandlesRef.current.set(id, handle);
	}, []);

	// Track active terminal per space so closing/reopening the bottom pane reattaches cleanly.
	useEffect(() => {
		if (spaceKey && activeId !== null) {
			rememberedTerminalIds.set(spaceKey, activeId);
		}
	}, [spaceKey, activeId]);

	const openFreshTerminal = useCallback(
		async (mode: "tab" | "split-horizontal" | "split-vertical" = "tab") => {
			if (client === null) return;
			setBusy(true);
			setErrorMessage(null);
			setDetachedBanner(null);
			setRestartedBanner(false);
			setConfirmCloseId(null);
			const activeHandle = activeId !== null ? paneHandlesRef.current.get(activeId) : undefined;
			const size = activeHandle?.getSize() ?? { cols: 80, rows: 24 };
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
			const nextId = opened.data.id;
			setTerminals((prev) => [...prev.filter((t) => t.id !== nextId), opened.data]);
			if (mode === "split-horizontal" || mode === "split-vertical") {
				setSplitDir(mode === "split-horizontal" ? "horizontal" : "vertical");
				setSplitIds((prev) => {
					const base = prev.length > 0 ? prev : activeId !== null ? [activeId] : [];
					if (base.includes(nextId)) return base;
					return [...base, nextId].slice(-MAX_SPLIT_PANES);
				});
			} else {
				setSplitIds([nextId]);
			}
			setActiveId(nextId);
			if (spaceKey) rememberedTerminalIds.set(spaceKey, nextId);
			requestAnimationFrame(() => paneHandlesRef.current.get(nextId)?.focus());
		},
		[activeId, client, directory, spaceKey],
	);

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
		await openFreshTerminal("tab");
	}, [client, openFreshTerminal, registry, spaceKey]);

	// Probe capability + load live terminals whenever the target space changes.
	useEffect(() => {
		if (client === null || !spaceKey) {
			setCapability(null);
			setTerminals([]);
			setActiveId(null);
			setSplitIds([]);
			setConfirmCloseId(null);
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
		setConfirmCloseId(null);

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
				setSplitIds([]);
				return;
			}

			if (capRes.data.sandboxDriver !== undefined && capRes.data.sandboxStatus !== "online") {
				setTerminals([]);
				setActiveId(null);
				setSplitIds([]);
				setDetachedBanner("Wake the sandbox to start an interactive terminal.");
				return;
			}

			const listRes = await client.list();
			if (cancelled) return;
			if (!listRes.ok) {
				setErrorMessage(listRes.message);
				return;
			}
			setTerminals(listRes.data);
			const requested = registry.get(terminalSyncAtom).terminalId;
			const remembered = rememberedTerminalIds.get(spaceKey);
			if (listRes.data.length > 0) {
				const pick =
					requested !== undefined && listRes.data.some((t) => t.id === requested)
						? requested
						: remembered !== undefined && listRes.data.some((t) => t.id === remembered)
							? remembered
							: listRes.data[0]!.id;
				setActiveId(pick);
				setSplitIds([pick]);
				return;
			}
			if (remembered !== undefined) {
				setActiveId(null);
				setSplitIds([]);
				setRestartedBanner(true);
				return;
			}
			await openFreshTerminal("tab");
		})();

		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [client, registry, spaceKey]);

	useEffect(() => {
		if (syncSignal.seq === 0 || client === null || !spaceKey) return;
		let cancelled = false;
		void (async () => {
			const listRes = await client.list();
			if (cancelled || !listRes.ok) return;
			setTerminals(listRes.data);
			setRestartedBanner(false);
			setDetachedBanner(null);
			setErrorMessage(null);
			const requested = syncSignal.terminalId;
			if (requested !== undefined && listRes.data.some((t) => t.id === requested)) {
				setActiveId(requested);
				setSplitIds((prev) => (prev.includes(requested) ? prev : [requested]));
				rememberedTerminalIds.set(spaceKey, requested);
				return;
			}
			const ids = new Set(listRes.data.map((t) => t.id));
			setSplitIds((prev) => {
				const kept = prev.filter((id) => ids.has(id));
				if (kept.length > 0) return kept;
				return listRes.data[0] !== undefined ? [listRes.data[0].id] : [];
			});
			setActiveId((prev) => {
				if (prev !== null && ids.has(prev)) return prev;
				return listRes.data[0]?.id ?? null;
			});
		})();
		return () => {
			cancelled = true;
		};
	}, [client, spaceKey, syncSignal]);

	useEffect(() => {
		if (focusSignal > 0 && activeId !== null) {
			paneHandlesRef.current.get(activeId)?.focus();
		}
	}, [focusSignal, activeId]);

	const handleTerminalEvent = useCallback((id: TerminalID, event: TerminalEvent) => {
		switch (event._tag) {
			case "Meta":
				setTerminals((prev) =>
					prev.map((t) =>
						t.id === id
							? {
									...t,
									...(event.title === undefined ? {} : { title: event.title }),
									...(event.busy === undefined ? {} : { busy: event.busy }),
									...(event.process === undefined ? {} : { process: event.process }),
								}
							: t,
					),
				);
				break;
			case "Resized":
				setTerminals((prev) => prev.map((t) => (t.id === id ? { ...t, cols: event.cols, rows: event.rows } : t)));
				break;
			case "Exited":
				setTerminals((prev) =>
					prev.map((t) => (t.id === id ? { ...t, status: "exited", busy: false, exitCode: event.exitCode } : t)),
				);
				break;
		}
	}, []);

	const handleTerminalNotFound = useCallback((id: TerminalID) => {
		setTerminals((prev) => prev.filter((t) => t.id !== id));
		setSplitIds((prev) => prev.filter((x) => x !== id));
		setActiveId((prev) => (prev === id ? null : prev));
		setRestartedBanner(true);
	}, []);

	const handleSelect = (id: TerminalID) => {
		setConfirmCloseId(null);
		setRestartedBanner(false);
		if (splitIds.includes(id)) {
			setActiveId(id);
			requestAnimationFrame(() => paneHandlesRef.current.get(id)?.focus());
			return;
		}
		setSplitIds([id]);
		setActiveId(id);
		requestAnimationFrame(() => paneHandlesRef.current.get(id)?.focus());
	};

	const executeClose = async (id: TerminalID) => {
		if (client === null) return;
		setConfirmCloseId(null);
		paneHandlesRef.current.get(id)?.cancelInput();
		await client.close(id);
		const remaining = terminals.filter((t) => t.id !== id);
		setTerminals(remaining);
		const nextSplits = splitIds.filter((x) => x !== id);
		if (nextSplits.length > 0) {
			setSplitIds(nextSplits);
			if (activeId === id) setActiveId(nextSplits[0]!);
		} else {
			const next = remaining[0]?.id ?? null;
			setActiveId(next);
			setSplitIds(next === null ? [] : [next]);
			if (next === null) {
				if (spaceKey) rememberedTerminalIds.delete(spaceKey);
				shell.queue("terminal.close-dock");
			}
		}
	};

	const handleRequestClose = (id: TerminalID) => {
		const targetTerm = terminals.find((t) => t.id === id);
		if (targetTerm !== undefined && targetTerm.status === "running" && targetTerm.busy === true) {
			setConfirmCloseId(id);
			return;
		}
		void executeClose(id);
	};

	const handleClear = async () => {
		if (client === null || activeId === null) return;
		await client.clear(activeId);
		paneHandlesRef.current.get(activeId)?.focus();
	};

	const handleRestart = async () => {
		if (client === null) return;
		if (activeId === null) {
			await openFreshTerminal("tab");
			return;
		}
		paneHandlesRef.current.get(activeId)?.cancelInput();
		setBusy(true);
		const size = paneHandlesRef.current.get(activeId)?.getSize();
		const res = await client.restart(activeId, size);
		setBusy(false);
		if (!res.ok) {
			if (res.reason === "not_found") {
				handleTerminalNotFound(activeId);
			} else if (res.reason === "detached") {
				setDetachedBanner(res.message);
			} else {
				setErrorMessage(res.message);
			}
			return;
		}
		setTerminals((prev) => prev.map((t) => (t.id === res.data.id ? res.data : t)));
		setReconnectCount((c) => c + 1);
		paneHandlesRef.current.get(activeId)?.focus();
	};

	const handleLinkActivate = useCallback(
		(hit: TerminalLinkHit) => {
			if (hit.kind === "url") {
				window.open(hit.target, "_blank", "noopener,noreferrer");
				return;
			}
			if (!spaceKey) return;
			const activeTerm = terminals.find((t) => t.id === activeId);
			const baseCwd = activeTerm?.cwd ?? directory ?? "/";
			const resolved = joinPosix(baseCwd, hit.target);
			openFileSeq += 1;
			registry.set(filesOpenPathAtom, { seq: openFileSeq, spaceKey, path: resolved });
		},
		[activeId, directory, registry, spaceKey, terminals],
	);

	const handleSendSelectionToChat = useCallback(
		(terminalId: TerminalID, selection: TerminalSelection) => {
			if (!sessionKey) return;
			const index = terminals.findIndex((t) => t.id === terminalId);
			const info = index >= 0 ? terminals[index] : undefined;
			const terminalLabel = index >= 0 ? terminalTabLabel(index) : "Terminal 1";
			const tooltip = info !== undefined ? terminalTooltip(info) : undefined;
			const item = addTerminalContext(registry, sessionKey, {
				terminalId,
				terminalLabel,
				...(tooltip === undefined ? {} : { tooltip }),
				...(selection.lineStart === undefined ? {} : { lineStart: selection.lineStart }),
				...(selection.lineEnd === undefined ? {} : { lineEnd: selection.lineEnd }),
				text: selection.text,
			});
			if (item !== null) {
				window.dispatchEvent(
					new CustomEvent(DRAFT_SYNC_EVENT, {
						detail: {
							key: sessionKey,
							paneId,
							insertToken: {
								type: "terminal",
								value: item.id,
								label: formatTerminalContextLabel(item),
							},
							focus: true,
						},
					}),
				);
			}
		},
		[paneId, registry, sessionKey, terminals],
	);

	const activeTerminal = terminals.find((t) => t.id === activeId) ?? null;
	const confirmCloseTerm = confirmCloseId !== null ? (terminals.find((t) => t.id === confirmCloseId) ?? null) : null;
	const visiblePaneIds = splitIds.length > 0 ? splitIds : activeId !== null ? [activeId] : [];
	const canSplit = activeId !== null && visiblePaneIds.length < MAX_SPLIT_PANES;

	if (mounted === undefined || client === null) {
		return (
			<div className={emptyState}>
				<TerminalIcon className="size-5" aria-hidden />
				Open a session to use the integrated terminal.
			</div>
		);
	}

	if (loadingCap && capability === null) {
		return (
			<div role="status" className={emptyState}>
				<TerminalIcon className="size-5" aria-hidden />
				<span>Checking terminal support…</span>
			</div>
		);
	}

	if (capability !== null && !capability.supported) {
		return (
			<div className={emptyState}>
				<TerminalIcon className="size-5 text-ink-muted" aria-hidden />
				<p className="text-xs font-medium text-ink">Terminal unavailable</p>
				<p className="max-w-sm leading-relaxed wrap-anywhere">
					{capability.reason ?? "Interactive terminals are not supported in this environment."}
				</p>
			</div>
		);
	}

	if (detachedBanner !== null) {
		return (
			<div className={emptyState}>
				<TerminalIcon className="size-5 text-ink-muted" aria-hidden />
				<p className="text-xs font-medium text-ink">Sandbox is stopped</p>
				<p className="max-w-sm leading-relaxed wrap-anywhere">{detachedBanner}</p>
				<Button
					size="sm"
					variant="primary"
					className="mt-1 min-w-36"
					disabled={waking}
					onClick={() => void wakeAndOpen()}
				>
					<Play className="size-3.5" aria-hidden />
					{waking ? "Waking sandbox…" : "Wake sandbox"}
				</Button>
			</div>
		);
	}

	return (
		<div
			ref={rootRef}
			className="flex h-full min-h-0 flex-col overflow-hidden bg-frame"
			data-testid="terminal-widget"
		>
			<TerminalTabs
				terminals={terminals}
				activeId={activeId}
				splitIds={visiblePaneIds}
				busy={busy}
				canSplit={canSplit}
				onSelect={handleSelect}
				onNew={() => void openFreshTerminal("tab")}
				onSplitHorizontal={() => void openFreshTerminal("split-horizontal")}
				onSplitVertical={() => void openFreshTerminal("split-vertical")}
				onFind={() => {
					if (activeId !== null) paneHandlesRef.current.get(activeId)?.openFind();
				}}
				onClose={handleRequestClose}
				onClear={() => void handleClear()}
				onRestart={() => void handleRestart()}
			/>

			{confirmCloseTerm !== null && (
				<div className={cn(banner, "bg-destructive/6")}>
					<span className={bannerText}>
						<AlertCircle className="size-3.5 shrink-0 text-destructive-foreground" aria-hidden />
						<span className="min-w-0 truncate font-mono" title={confirmCloseTerm.process}>
							{confirmCloseTerm.process || "Command"}
						</span>
						<span className="shrink-0">is still running.</span>
					</span>
					<span className={bannerActions}>
						<Button size="sm" variant="ghost" onClick={() => setConfirmCloseId(null)}>
							Cancel
						</Button>
						<Button size="sm" variant="destructive" onClick={() => void executeClose(confirmCloseTerm.id)}>
							Kill terminal
						</Button>
					</span>
				</div>
			)}

			{restartedBanner && (
				<div className={cn(banner, "bg-warning/6")}>
					<span className={bannerText}>
						<AlertCircle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
						<span>The server restarted and ended this terminal.</span>
					</span>
					<span className={bannerActions}>
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => void openFreshTerminal("tab")}>
							<RotateCw className="size-3.5" aria-hidden />
							Restart
						</Button>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								setRestartedBanner(false);
								if (spaceKey) rememberedTerminalIds.delete(spaceKey);
								shell.queue("terminal.close-dock");
							}}
						>
							Close
						</Button>
					</span>
				</div>
			)}

			{errorMessage !== null && (
				<div
					role="alert"
					className="flex shrink-0 items-center gap-2 pane-divider bg-destructive/6 px-3 py-2 text-xs text-destructive-foreground"
				>
					<AlertCircle className="size-3.5 shrink-0" aria-hidden />
					<span className="line-clamp-2 min-w-0 wrap-anywhere" title={errorMessage}>
						{errorMessage}
					</span>
				</div>
			)}

			{activeTerminal !== null && activeTerminal.status === "exited" && (
				<div className={cn(banner, "bg-selection-subtle")}>
					<span className="text-ink-muted tabular-nums">
						Process exited with code {activeTerminal.exitCode ?? 0}.
					</span>
					<span className={bannerActions}>
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleRestart()}>
							<RotateCw className="size-3.5" aria-hidden />
							Restart
						</Button>
						<Button size="sm" variant="ghost" onClick={() => void executeClose(activeTerminal.id)}>
							Close
						</Button>
					</span>
				</div>
			)}

			{visiblePaneIds.length === 0 ? (
				<div className="min-h-0 flex-1" style={{ backgroundColor: palette.backgroundHex }} />
			) : (
				<div
					className={cn(
						"flex min-h-0 flex-1 divide-edge/60 overflow-hidden",
						splitDir === "horizontal"
							? "flex-row divide-x-(length:--cw-hairline)"
							: "flex-col divide-y-(length:--cw-hairline)",
					)}
				>
					{visiblePaneIds.map((termId) => (
						<TerminalPane
							key={termId}
							client={client}
							terminalId={termId}
							palette={palette}
							focused={termId === activeId}
							splitMode={visiblePaneIds.length > 1}
							reconnectCount={reconnectCount}
							registerHandle={registerPaneHandle}
							onFocus={() => setActiveId(termId)}
							onTerminalEvent={handleTerminalEvent}
							onTerminalNotFound={handleTerminalNotFound}
							onTerminalDetached={setDetachedBanner}
							onTerminalError={setErrorMessage}
							onLinkActivate={handleLinkActivate}
							onClearTerminal={() => {
								void client.clear(termId);
								paneHandlesRef.current.get(termId)?.focus();
							}}
							onSendSelectionToChat={
								sessionKey && !mounted.readOnly
									? (selection) => handleSendSelectionToChat(termId, selection)
									: undefined
							}
						/>
					))}
				</div>
			)}
		</div>
	);
}
