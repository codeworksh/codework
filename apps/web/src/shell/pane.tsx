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
import { AsyncResult } from "effect/reactivity";
import { type PointerEvent, useContext, useMemo, useRef } from "react";

import { makeHost } from "../kernel/host";
import { serversAtom } from "../kernel/servers";
import { threadRef } from "../widgets/session/address";
import { projectsAtom } from "../widgets/session/projects";
import { ExtrasDock } from "./extras";
import { activeRegionAtom, getPaneComposer, paneMetaAtom, type ShellController } from "./store";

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
	const activeRegion = useAtomValue(activeRegionAtom);
	const paneMeta = useAtomValue(paneMetaAtom);
	const projectsResult = useAtomValue(projectsAtom);
	const serversResult = useAtomValue(serversAtom);

	const rpContainerRef = useRef<HTMLDivElement>(null);
	const bpContainerRef = useRef<HTMLDivElement>(null);

	const view = registry.resolveView(pane.address, "mp") ?? registry.getView(pane.kind);
	const context = view?.context ?? "none";
	const extrasAvailable = registry.extrasForContext(context);
	const hasExtras = extrasAvailable.length > 0;

	// Seed MountedSession immediately from `projectsAtom` + `serversAtom` mirror so RP extras boot without waiting on Conversation hydration.
	const mountedSession: MountedSession | undefined = useMemo(() => {
		const ref = threadRef(pane.address);
		if (ref === undefined) return undefined;
		const projects = AsyncResult.isSuccess(projectsResult) ? projectsResult.value : [];
		const servers = AsyncResult.isSuccess(serversResult) ? serversResult.value : [];
		let machineId: string | undefined;
		let projectId: string | undefined;
		let hostDir: string | undefined;
		for (const project of projects) {
			const match = project.sessions.find((s) => s.id === ref.sessionId);
			if (match !== undefined) {
				machineId = project.machine.id;
				projectId = project.id;
				hostDir = match.path;
				break;
			}
		}
		const server = machineId !== undefined ? servers.find((s) => s.id === machineId) : undefined;
		const readOnly = server?.kind === "remote" && server.accessMode === "member";
		return {
			sessionId: ref.sessionId,
			...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
			...(machineId === undefined ? {} : { machineId }),
			...(projectId === undefined ? {} : { projectId }),
			...(hostDir === undefined ? {} : { hostDir }),
			readOnly,
		};
	}, [pane.address, projectsResult, serversResult]);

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

	const liveMeta = paneMeta.get(pane.id);
	const displayTitle = liveMeta?.title ?? pane.title ?? view?.title ?? "Pane";
	const showSplitHeader = paneCount > 1 || zoomed !== undefined;

	const isThisZoomed = zoomed?.paneId === pane.id;
	const zoomTarget = isThisZoomed ? zoomed.target : undefined;

	const rpVisible = hasExtras && pane.rp.opened && zoomTarget !== "pane" && zoomTarget !== "bp";
	const bpVisible = hasExtras && pane.bp.opened && zoomTarget !== "pane" && zoomTarget !== "rp";
	const rpFull = pane.maximized === "rp" || zoomTarget === "rp";
	const bpFull = pane.maximized === "bp" || zoomTarget === "bp";
	const mpCovered = rpFull || bpFull;

	// rAF drag handler for RP width
	const onRpResizeDown = (event: PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		const startX = event.clientX;
		const startSize = pane.rp.size;
		let latest = startSize;
		let raf = 0;
		controller.setResizing(true);
		document.documentElement.setAttribute("data-resizing", "true");

		const onMove = (move: globalThis.PointerEvent) => {
			latest = Math.round(Math.max(200, Math.min(840, startSize - (move.clientX - startX))));
			if (raf === 0) {
				raf = requestAnimationFrame(() => {
					raf = 0;
					if (rpContainerRef.current !== null) {
						rpContainerRef.current.style.width = `${latest}px`;
					}
				});
			}
		};
		const onUp = () => {
			if (raf !== 0) cancelAnimationFrame(raf);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			document.documentElement.removeAttribute("data-resizing");
			controller.setResizing(false);
			controller.resizeDock(tabId, pane.id, "rp", latest);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	// rAF drag handler for BP height
	const onBpResizeDown = (event: PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		const startY = event.clientY;
		const startSize = pane.bp.size;
		let latest = startSize;
		let raf = 0;
		controller.setResizing(true);
		document.documentElement.setAttribute("data-resizing", "true");

		const onMove = (move: globalThis.PointerEvent) => {
			latest = Math.round(Math.max(140, Math.min(600, startSize - (move.clientY - startY))));
			if (raf === 0) {
				raf = requestAnimationFrame(() => {
					raf = 0;
					if (bpContainerRef.current !== null) {
						bpContainerRef.current.style.height = `${latest}px`;
					}
				});
			}
		};
		const onUp = () => {
			if (raf !== 0) cancelAnimationFrame(raf);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			document.documentElement.removeAttribute("data-resizing");
			controller.setResizing(false);
			controller.resizeDock(tabId, pane.id, "bp", latest);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	const inactiveSplit = paneCount > 1 && !isFocusedPane && !hiddenByZoom;

	return (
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
											...(mountedSession.spaceId === undefined ? {} : { spaceId: mountedSession.spaceId }),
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
					<div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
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
											onPointerDown={onBpResizeDown}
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
											focused={isFocusedPane && activeRegion === "bp"}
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
										onPointerDown={onRpResizeDown}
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
										focused={isFocusedPane && activeRegion === "rp"}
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
	);
}
