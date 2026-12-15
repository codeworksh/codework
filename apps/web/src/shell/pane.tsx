import type { PaneNode, TabZoom } from "@codeworksh/contract";
import { cn } from "@codeworksh/ui";
import {
	Boundary,
	HostContext,
	type MountedSession,
	type ScreenApi,
	ScreenContext,
	type ScreenComposer,
	Slot,
	useRegistry,
	type ViewMeta,
	ViewMetaContext,
} from "@codeworksh/widget/view";
import { RegistryContext as AtomRegistryContext, useAtomValue } from "@effect/atom-react";
import {
	ArrowsInIcon,
	ArrowsOutIcon,
	ArrowSquareOutIcon,
	SidebarIcon,
	SquareSplitHorizontalIcon,
	SquareSplitVerticalIcon,
	XIcon,
} from "@phosphor-icons/react";
import { createContext, type PointerEvent, useContext, useMemo, useRef } from "react";

import { useResizeDrag } from "../hooks/resize";
import { makeHost } from "../kernel/host";
import { machineReadOnlyAtom } from "../kernel/servers";
import { threadRef } from "../widgets/session/address";
import { sessionLocationAtom } from "../widgets/session/projects";
import { ExtrasDock } from "./extras";
import {
	BP_DEFAULT_HEIGHT,
	BP_MAX_HEIGHT,
	BP_MIN_HEIGHT,
	getPaneComposer,
	paneFocusedRegionAtom,
	paneMetaForAtom,
	RP_DEFAULT_WIDTH,
	RP_MAX_WIDTH,
	RP_MIN_WIDTH,
	type ShellController,
} from "./store";

const TabActiveContext = createContext<boolean>(true);
export const useTabActive = (): boolean => useContext(TabActiveContext);

const NOOP_COMPOSER: ScreenComposer = {
	available: false,
	quote: () => {},
	attach: () => {},
	send: () => {},
	focus: () => {},
};

export interface PaneViewProps {
	readonly tabId: string;
	readonly pane: PaneNode;
	readonly paneCount: number;
	readonly isFocusedPane: boolean;
	readonly isActiveTab: boolean;
	readonly zoomed?: TabZoom | undefined;
	readonly hiddenByZoom: boolean;
	readonly controller: ShellController;
}

export function PaneView({
	tabId,
	pane,
	paneCount,
	isFocusedPane,
	isActiveTab,
	zoomed,
	hiddenByZoom,
	controller,
}: PaneViewProps) {
	const atomRegistry = useContext(AtomRegistryContext);
	const registry = useRegistry();
	const focusedRegion = useAtomValue(paneFocusedRegionAtom(pane.id));
	const liveMeta = useAtomValue(paneMetaForAtom(pane.id));
	const parsedRef = useMemo(() => threadRef(pane.address), [pane.address]);
	const sessionLoc = useAtomValue(sessionLocationAtom(parsedRef?.sessionId ?? ""));
	const readOnly = useAtomValue(machineReadOnlyAtom(sessionLoc?.machineId ?? ""));

	const paneBodyRef = useRef<HTMLDivElement>(null);
	const rpContainerRef = useRef<HTMLDivElement>(null);
	const bpContainerRef = useRef<HTMLDivElement>(null);
	const startResize = useResizeDrag();

	const view = registry.resolveView(pane.address, "mp") ?? registry.getView(pane.kind);
	const context = view?.context ?? "none";
	const extrasAvailable = registry.extrasForContext(context);
	const hasExtras = extrasAvailable.length > 0;

	// Seed MountedSession immediately from narrow per-session/per-machine atoms so unrelated sync/health ticks never re-render panes.
	const mountedSession: MountedSession | undefined = useMemo(() => {
		if (parsedRef === undefined) return undefined;
		return {
			sessionId: parsedRef.sessionId,
			...(parsedRef.threadId === undefined ? {} : { threadId: parsedRef.threadId }),
			...(sessionLoc === undefined
				? {}
				: {
						machineId: sessionLoc.machineId,
						projectId: sessionLoc.projectId,
						hostDir: sessionLoc.hostDir,
					}),
			readOnly,
		};
	}, [parsedRef, sessionLoc, readOnly]);

	const host = useMemo(
		() => makeHost({ registry: atomRegistry, package: "codework", instanceId: pane.id }),
		[atomRegistry, pane.id],
	);

	const viewMetaController = useMemo(
		() => ({
			setMeta: (meta: ViewMeta) => controller.setPaneMeta(pane.id, meta),
		}),
		[controller, pane.id],
	);

	const screenApi: ScreenApi = useMemo(() => {
		const composer: ScreenComposer = {
			get available() {
				if (mountedSession?.readOnly) return false;
				return getPaneComposer(pane.id)?.available ?? false;
			},
			quote: (text) => {
				if (mountedSession?.readOnly) return;
				getPaneComposer(pane.id)?.quote(text);
			},
			attach: (path) => {
				if (mountedSession?.readOnly) return;
				getPaneComposer(pane.id)?.attach(path);
			},
			send: (text) => {
				if (mountedSession?.readOnly) return;
				getPaneComposer(pane.id)?.send(text);
			},
			focus: () => {
				if (mountedSession?.readOnly) return;
				getPaneComposer(pane.id)?.focus();
			},
		};
		return {
			paneId: pane.id,
			...(mountedSession === undefined ? {} : { session: mountedSession }),
			composer: mountedSession?.readOnly ? NOOP_COMPOSER : composer,
			comments: {
				add: (file, range, body) => {
					const loc =
						range.end !== undefined && range.end !== range.start
							? `${file}:${range.start}-${range.end}`
							: `${file}:${range.start}`;
					composer.quote(`\`${loc}\`\n${body}`);
					composer.focus();
				},
			},
		};
	}, [pane.id, mountedSession]);

	const displayTitle = liveMeta?.title ?? pane.title ?? view?.title ?? "Pane";
	const showSplitHeader = paneCount > 1 || zoomed !== undefined;

	const isThisZoomed = zoomed?.paneId === pane.id;
	const zoomTarget = isThisZoomed ? zoomed.target : undefined;

	const rpVisible = hasExtras && pane.rp.opened && zoomTarget !== "pane" && zoomTarget !== "bp";
	const bpVisible = hasExtras && pane.bp.opened && zoomTarget !== "pane" && zoomTarget !== "rp";
	const rpFull = pane.maximized === "rp" || zoomTarget === "rp";
	const bpFull = pane.maximized === "bp" || zoomTarget === "bp";
	const mpCovered = rpFull || bpFull;

	// 120fps pointer-capture drag handler for RP width with dynamic container-relative clamp
	const onRpResizeDown = (event: PointerEvent<HTMLDivElement>) => {
		const startSize = pane.rp.size;
		const bodyWidth = paneBodyRef.current?.getBoundingClientRect().width ?? 0;
		const maxWidth = bodyWidth > 0 ? Math.max(RP_MIN_WIDTH, Math.min(RP_MAX_WIDTH, bodyWidth - 240)) : RP_MAX_WIDTH;
		let latest = startSize;
		startResize(event, {
			startX: event.clientX,
			startY: event.clientY,
			onResizingChange: (active) => controller.setResizing(active),
			onFrame: (dx) => {
				latest = Math.round(Math.max(RP_MIN_WIDTH, Math.min(maxWidth, startSize - dx)));
				if (rpContainerRef.current !== null) {
					rpContainerRef.current.style.width = `${latest}px`;
				}
			},
			onCommit: () => {
				controller.resizeDock(tabId, pane.id, "rp", latest);
			},
		});
	};

	// 120fps pointer-capture drag handler for BP height with dynamic container-relative clamp
	const onBpResizeDown = (event: PointerEvent<HTMLDivElement>) => {
		const startSize = pane.bp.size;
		const bodyHeight = paneBodyRef.current?.getBoundingClientRect().height ?? 0;
		const maxHeight =
			bodyHeight > 0 ? Math.max(BP_MIN_HEIGHT, Math.min(BP_MAX_HEIGHT, bodyHeight - 180)) : BP_MAX_HEIGHT;
		let latest = startSize;
		startResize(event, {
			startX: event.clientX,
			startY: event.clientY,
			onResizingChange: (active) => controller.setResizing(active),
			onFrame: (_dx, dy) => {
				latest = Math.round(Math.max(BP_MIN_HEIGHT, Math.min(maxHeight, startSize - dy)));
				if (bpContainerRef.current !== null) {
					bpContainerRef.current.style.height = `${latest}px`;
				}
			},
			onCommit: () => {
				controller.resizeDock(tabId, pane.id, "bp", latest);
			},
		});
	};

	const inactiveSplit = paneCount > 1 && !isFocusedPane && !hiddenByZoom;

	return (
		<TabActiveContext.Provider value={isActiveTab && !hiddenByZoom}>
			<HostContext.Provider value={host}>
				<ScreenContext.Provider value={screenApi}>
					<div
						data-slot="mp-pane"
						data-pane-id={pane.id}
						data-focused={isFocusedPane && isActiveTab ? "true" : undefined}
						hidden={hiddenByZoom}
						inert={hiddenByZoom || undefined}
						data-agent-hidden={hiddenByZoom ? "true" : undefined}
						onPointerDown={() => {
							if (!isFocusedPane) controller.focusPane(tabId, pane.id, "mp");
						}}
						className={cn(
							"cw-pane-sheet relative flex min-h-0 min-w-0 flex-1 flex-col",
							hiddenByZoom && "paused-animations",
						)}
					>
						{/* Compact split header bar with Pop Out (`↗`), Split, RP/BP toggles, Zoom, Close */}
						{showSplitHeader && (
							<div
								style={{ height: "var(--cw-extras-header-height)" }}
								className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cw-edge)] bg-[var(--cw-frame)] px-[var(--cw-space-2)] select-none"
							>
								<div className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-[var(--cw-ink-secondary)]">
									<span className="truncate">{displayTitle}</span>
									{mountedSession !== undefined && (
										<Slot
											name="session.header"
											props={{
												sessionId: mountedSession.sessionId,
												...(mountedSession.threadId === undefined
													? {}
													: { threadId: mountedSession.threadId }),
												...(mountedSession.machineId === undefined
													? {}
													: { machineId: mountedSession.machineId }),
												...(mountedSession.projectId === undefined
													? {}
													: { projectId: mountedSession.projectId }),
												...(mountedSession.spaceId === undefined
													? {}
													: { spaceId: mountedSession.spaceId }),
												compact: true,
												readOnly: mountedSession.readOnly,
											}}
										/>
									)}
								</div>

								<div className="flex shrink-0 items-center gap-0.5">
									<button
										type="button"
										aria-label="Pop out to new tab"
										title="Pop Out to New Tab"
										disabled={paneCount <= 1}
										onClick={() => controller.popOutPane(tabId, pane.id)}
										className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:opacity-35"
									>
										<ArrowSquareOutIcon size={12} aria-hidden />
									</button>
									<button
										type="button"
										aria-label="Split right"
										title="Split Right"
										onClick={() => controller.splitPane(tabId, pane.id, "horizontal")}
										className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
									>
										<SquareSplitHorizontalIcon size={12} aria-hidden />
									</button>
									<button
										type="button"
										aria-label="Split down"
										title="Split Down"
										onClick={() => controller.splitPane(tabId, pane.id, "vertical")}
										className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
									>
										<SquareSplitVerticalIcon size={12} aria-hidden />
									</button>
									{hasExtras && (
										<button
											type="button"
											aria-label="Toggle right panel"
											title="Toggle Right Panel"
											onClick={() => controller.toggleDock(tabId, pane.id, "rp")}
											className={cn(
												"inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]",
												pane.rp.opened && "bg-[var(--cw-selection)] text-[var(--cw-ink)]",
											)}
										>
											<SidebarIcon size={12} className="rotate-180" aria-hidden />
										</button>
									)}
									<button
										type="button"
										aria-label={isThisZoomed ? "Unzoom pane" : "Zoom pane"}
										title={isThisZoomed ? "Unzoom Pane" : "Zoom Pane"}
										onClick={() => controller.toggleZoom(tabId, pane.id, "pane")}
										className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
									>
										{isThisZoomed ? (
											<ArrowsInIcon size={12} aria-hidden />
										) : (
											<ArrowsOutIcon size={12} aria-hidden />
										)}
									</button>
									<button
										type="button"
										aria-label="Close pane"
										title="Close Pane"
										onClick={() => controller.closePane(tabId, pane.id)}
										className="inline-flex size-5 items-center justify-center rounded-[var(--cw-radius-xs)] text-[var(--cw-ink-muted)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
									>
										<XIcon size={12} aria-hidden />
									</button>
								</div>
							</div>
						)}

						{/* Atomic Pane Body: (MP + BP) | RP */}
						<div ref={paneBodyRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
							{/* Left column: MP + optional BP */}
							<div
								hidden={rpFull}
								inert={rpFull || undefined}
								data-agent-hidden={rpFull ? "true" : undefined}
								className={cn(
									"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
									rpFull && "paused-animations",
								)}
							>
								{/* MP Content — stays mounted while covered by maximized RP/BP */}
								<div
									data-slot="mp-content"
									data-workspace-region={isFocusedPane && isActiveTab && !mpCovered ? "mp" : undefined}
									hidden={mpCovered}
									inert={mpCovered || undefined}
									data-agent-hidden={mpCovered ? "true" : undefined}
									onPointerDown={() => controller.focusPane(tabId, pane.id, "mp")}
									className={cn(
										"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
										mpCovered && "paused-animations",
									)}
								>
									<ViewMetaContext.Provider value={viewMetaController}>
										{view !== undefined ? (
											<Boundary name={view.title}>
												{view.render({
													paneId: pane.id,
													address: pane.address,
													params: pane.params ?? {},
													compact: paneCount > 1,
												})}
											</Boundary>
										) : (
											<div className="flex h-full items-center justify-center p-6 text-[13px] text-[var(--cw-ink-muted)]">
												No view registered for {pane.address}
											</div>
										)}
									</ViewMetaContext.Provider>
								</div>

								{/* Optional BP (Bottom Panel) */}
								{bpVisible && (
									<>
										{!bpFull && (
											<div
												role="separator"
												aria-orientation="horizontal"
												aria-label="Resize bottom panel"
												title="Drag to resize · Double-click to reset"
												onPointerDown={onBpResizeDown}
												onDoubleClick={() => controller.resizeDock(tabId, pane.id, "bp", BP_DEFAULT_HEIGHT)}
												className="h-[3px] shrink-0 cursor-row-resize border-t border-[var(--cw-edge)] bg-transparent hover:bg-[color-mix(in_srgb,var(--cw-brand)_35%,transparent)]"
											/>
										)}
										<div
											ref={bpContainerRef}
											style={bpFull ? undefined : { height: pane.bp.size }}
											className={cn(
												"flex min-h-0 min-w-0 flex-col overflow-hidden",
												bpFull ? "flex-1" : "shrink-0",
											)}
										>
											<ExtrasDock
												tabId={tabId}
												paneId={pane.id}
												side="bp"
												dock={pane.bp}
												context={context}
												address={pane.address}
												isMaximized={pane.maximized === "bp"}
												isZoomed={zoomTarget === "bp"}
												focused={focusedRegion === "bp"}
												controller={controller}
											/>
										</div>
									</>
								)}
							</div>

							{/* Optional RP (Right Panel) */}
							{rpVisible && (
								<>
									{!rpFull && (
										<div
											role="separator"
											aria-orientation="vertical"
											aria-label="Resize right panel"
											title="Drag to resize · Double-click to reset"
											onPointerDown={onRpResizeDown}
											onDoubleClick={() => controller.resizeDock(tabId, pane.id, "rp", RP_DEFAULT_WIDTH)}
											className="w-[3px] shrink-0 cursor-col-resize border-l border-[var(--cw-edge)] bg-transparent hover:bg-[color-mix(in_srgb,var(--cw-brand)_35%,transparent)]"
										/>
									)}
									<div
										ref={rpContainerRef}
										style={rpFull ? undefined : { width: pane.rp.size }}
										className={cn(
											"flex min-h-0 min-w-0 flex-col overflow-hidden",
											rpFull ? "flex-1" : "shrink-0",
										)}
									>
										<ExtrasDock
											tabId={tabId}
											paneId={pane.id}
											side="rp"
											dock={pane.rp}
											context={context}
											address={pane.address}
											isMaximized={pane.maximized === "rp"}
											isZoomed={zoomTarget === "rp"}
											focused={focusedRegion === "rp"}
											controller={controller}
										/>
									</div>
								</>
							)}
						</div>

						{/* Inactive split pane dimming via tint overlay (never opacity < 1 on wrapper!) */}
						{inactiveSplit && (
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 z-10 rounded-[inherit] bg-[var(--cw-inactive-tint)]"
							/>
						)}
					</div>
				</ScreenContext.Provider>
			</HostContext.Provider>
		</TabActiveContext.Provider>
	);
}
