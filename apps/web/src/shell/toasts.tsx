import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { Clone } from "@codeworksh/contract";
import { Button, Spinner } from "@codeworksh/ui";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef } from "react";
import { toast, Toaster } from "sonner";

import { useRowId } from "@/components/machine";
import { resolvedThemeAtom } from "../theme";
import { serversAtom } from "../kernel/servers";
import { machineAtom, placeAtom } from "../landing/place";
import {
	cloneDisplayName,
	cloneMachinesAtom,
	cloneProgressSummary,
	failedAction,
	useCloneActions,
	useClones,
} from "./clones";
import { openInShell } from "./shell";
import { activeTabIdAtom, findPane, NEWTAB_ADDRESS, tabsListAtom } from "./store";
import { MigrationToasts } from "./migration-toast";
import { clearSavedUpdateResult, consumeSavedUpdateResult, saveUpdateResult, useUpdateRun } from "./update-run";
import {
	dismissDownloadedVersion,
	downloadAndInstallUpdate,
	installDesktopUpdate,
	isAutoInstallPending,
	isDownloadedVersionDismissed,
	sanitizeUpdateError,
	useDesktopInstallPending,
	useDesktopUpdateState,
} from "./updates";

const DONE_TIMEOUT = 8_000;
const UPDATE_TOAST_ID = "desktop-update";

const toastId = (machineId: string | undefined, path: string) => `project-clone:${machineId ?? ""}:${path}`;
const renderKey = (clone: Clone) =>
	`${clone.phase}:${clone.stage}:${clone.percent ?? ""}:${clone.detail ?? ""}:${clone.stalled}:${clone.error ?? ""}`;

/** The app's toasts, and the clones they follow. */
export function Toasts() {
	const theme = useAtomValue(resolvedThemeAtom);
	return (
		<>
			<Toaster
				theme={theme}
				position="bottom-right"
				gap={8}
				offset={16}
				icons={{
					success: <CheckCircle2 size={15} className="text-success" aria-hidden />,
					error: <AlertCircle size={15} className="text-destructive" aria-hidden />,
					warning: <AlertTriangle size={15} className="text-warning" aria-hidden />,
					info: <Info size={15} className="text-info" aria-hidden />,
					loading: <Spinner size={15} className="text-ink-muted" aria-hidden />,
				}}
				toastOptions={{
					// The menus' surface, so a toast reads as one more floating panel; only the icon carries colour.
					classNames: {
						toast: "items-start! gap-2.5! rounded-lg! tabular-nums! [overflow-wrap:anywhere]! border! border-edge! bg-popover! px-3.5! py-3! text-ui! text-ink! shadow-(--cw-menu-shadow)! duration-200! ease-(--ease-out)! motion-reduce:transition-none!",
						title: "font-medium! leading-snug! text-pretty! text-ink!",
						content: "min-w-0! flex-1! gap-0.5!",
						icon: "mt-0.5! m-0! size-4! shrink-0! items-center! justify-center!",
						description: "text-xs! leading-relaxed! text-pretty! text-ink-muted!",
						// The app's own small buttons, primary and outline.
						actionButton:
							"h-7! shrink-0! self-center! rounded-md! bg-primary! px-2.5! text-xs! font-medium! text-primary-foreground! transition-[background-color,transform]! duration-100! hover:bg-primary/85! motion-safe:active:scale-[0.97]!",
						cancelButton:
							"h-7! shrink-0! self-center! rounded-md! border! border-edge! bg-transparent! px-2.5! text-xs! font-medium! text-ink! transition-[background-color,transform]! duration-100! hover:bg-selection! motion-safe:active:scale-[0.97]!",
					},
				}}
			/>
			<CloneToasts />
			<MigrationToasts />
			<UpdateToasts />
		</>
	);
}

/**
 * Surfaces desktop app updates as a bottom-right toast. Dismissing hides it for that version while
 * the sidebar footer update button remains available.
 */
function UpdateToasts() {
	const state = useDesktopUpdateState();
	const installPending = useDesktopInstallPending();
	const run = useUpdateRun();
	const dismissedAvailable = useRef<string | null>(null);
	const lastErrorKey = useRef<string | null>(null);
	const launchChecked = useRef(false);

	// One-shot post-restart confirmation (or warning if the update did not apply).
	useEffect(() => {
		if (launchChecked.current || state === null) return;
		launchChecked.current = true;
		const saved = consumeSavedUpdateResult();
		if (state.notAppliedVersion !== undefined) {
			toast.warning("Update did not apply", {
				description: `CodeWork is still on v${state.currentVersion} instead of v${state.notAppliedVersion}.`,
			});
			return;
		}
		if (saved === null) return;
		const desktopApplied = saved.desktopVersion !== null && saved.desktopVersion === state.currentVersion;
		const parts = [
			desktopApplied ? `Desktop app v${saved.desktopVersion}` : null,
			saved.cliVersion !== null ? `CodeWork CLI v${saved.cliVersion}` : null,
		].filter((part): part is string => part !== null);
		if (parts.length > 0) {
			toast.success("CodeWork updated", {
				description: `${parts.join(" and ")} ready.`,
			});
		}
	}, [state]);

	useEffect(() => {
		const bridge = window.desktopBridge;
		if (state === null || !state.enabled || bridge === undefined) return;
		if (run !== null) {
			toast.dismiss(UPDATE_TOAST_ID);
			return;
		}
		if (installPending) {
			lastErrorKey.current = null;
			toast.dismiss(UPDATE_TOAST_ID);
			return;
		}

		if (state.errorContext === "download" || state.errorContext === "install") {
			const errorKey = `${state.errorContext}:${state.message ?? ""}:${state.availableVersion ?? state.downloadedVersion ?? ""}`;
			if (lastErrorKey.current === errorKey) return;
			lastErrorKey.current = errorKey;
			const isInstall = state.errorContext === "install";
			const version = state.downloadedVersion ?? state.availableVersion ?? "";
			const description = sanitizeUpdateError(
				state.message,
				isInstall
					? "Could not install the update. Try again later."
					: "Could not download the update. Try again later.",
			);
			toast.custom(
				(id) => (
					<UpdatePromptToast
						tone="error"
						title={isInstall ? "Could Not Install Update" : "Could Not Download Update"}
						description={description}
						actionLabel="Retry"
						onAction={() => {
							toast.dismiss(id);
							lastErrorKey.current = null;
							if (version !== "") saveUpdateResult({ desktopVersion: version, cliVersion: null });
							if (isInstall) {
								void installDesktopUpdate(bridge)
									.then((result) => {
										if (result === null || !result.completed) clearSavedUpdateResult();
									})
									.catch(() => clearSavedUpdateResult());
							} else {
								void downloadAndInstallUpdate(bridge)
									.then((installed) => {
										if (!installed) clearSavedUpdateResult();
									})
									.catch(() => clearSavedUpdateResult());
							}
						}}
						onDismiss={() => {
							toast.dismiss(id);
						}}
					/>
				),
				{ id: UPDATE_TOAST_ID, duration: Number.POSITIVE_INFINITY },
			);
			return;
		}
		lastErrorKey.current = null;

		if (state.status === "available") {
			const version = state.availableVersion ?? "";
			if (dismissedAvailable.current === version) return;
			toast.custom(
				(id) => (
					<UpdatePromptToast
						title="Update Available"
						description="A new version of the desktop app is available. The app will relaunch automatically after installing."
						actionLabel="Install"
						onAction={() => {
							dismissedAvailable.current = version;
							toast.dismiss(id);
							if (version !== "") saveUpdateResult({ desktopVersion: version, cliVersion: null });
							void downloadAndInstallUpdate(bridge)
								.then((installed) => {
									if (!installed) clearSavedUpdateResult();
								})
								.catch(() => clearSavedUpdateResult());
						}}
						onDismiss={() => {
							dismissedAvailable.current = version;
							toast.dismiss(id);
						}}
					/>
				),
				{ id: UPDATE_TOAST_ID, duration: Number.POSITIVE_INFINITY },
			);
			return;
		}

		if (state.status === "downloaded") {
			if (isAutoInstallPending() || !state.canRetry) {
				toast.dismiss(UPDATE_TOAST_ID);
				return;
			}
			const version = state.downloadedVersion ?? state.availableVersion ?? "";
			if (isDownloadedVersionDismissed(version)) return;
			toast.custom(
				(id) => (
					<UpdatePromptToast
						title="Update Ready"
						description="A new version of the desktop app has downloaded. The app will relaunch automatically after installing."
						actionLabel="Restart"
						onAction={() => {
							dismissDownloadedVersion(version);
							toast.dismiss(id);
							if (version !== "") saveUpdateResult({ desktopVersion: version, cliVersion: null });
							void installDesktopUpdate(bridge)
								.then((result) => {
									if (result === null || !result.completed) clearSavedUpdateResult();
								})
								.catch(() => clearSavedUpdateResult());
						}}
						onDismiss={() => {
							dismissDownloadedVersion(version);
							toast.dismiss(id);
						}}
					/>
				),
				{ id: UPDATE_TOAST_ID, duration: Number.POSITIVE_INFINITY },
			);
			return;
		}

		if (state.status === "downloading" || state.status === "up-to-date") {
			toast.dismiss(UPDATE_TOAST_ID);
		}
	}, [state, run, installPending]);

	return null;
}

function UpdatePromptToast({
	tone = "info",
	title,
	description,
	actionLabel,
	onAction,
	onDismiss,
}: {
	readonly tone?: "info" | "error";
	readonly title: string;
	readonly description: string;
	readonly actionLabel: string;
	readonly onAction: () => void;
	readonly onDismiss: () => void;
}) {
	return (
		<div className="flex w-full items-start gap-2.5 text-ui font-normal text-ink">
			{tone === "error" ? (
				<AlertCircle size={15} className="mt-0.5 shrink-0 text-destructive" aria-hidden />
			) : (
				<Info size={15} className="mt-0.5 shrink-0 text-info" aria-hidden />
			)}
			<div className="min-w-0 flex-1">
				<div className="flex items-start justify-between gap-2">
					<p className="leading-snug font-medium text-pretty text-ink">{title}</p>
					<button
						type="button"
						aria-label="Dismiss"
						onPointerDown={(event) => event.stopPropagation()}
						onClick={onDismiss}
						className="relative -mt-0.5 -mr-1 grid size-6 shrink-0 place-items-center text-ink-muted outline-none transition-[background-color,color,transform] duration-100 ease-out before:absolute before:-inset-2 hover:bg-selection hover:text-ink motion-safe:active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
					>
						<X size={13} className="pointer-events-none" aria-hidden />
					</button>
				</div>
				<p className="mt-0.5 text-xs leading-relaxed text-pretty text-ink-muted [overflow-wrap:anywhere]">
					{description}
				</p>
				<div className="mt-2.5 flex items-center gap-2">
					<Button
						type="button"
						size="sm"
						variant="primary"
						onPointerDown={(event) => event.stopPropagation()}
						onClick={onAction}
					>
						{actionLabel}
					</Button>
				</div>
			</div>
		</div>
	);
}

/** The clones of each machine one was started on, while that machine is still listed. */
function CloneToasts() {
	const machines = useAtomValue(cloneMachinesAtom);
	const servers = useAtomValue(serversAtom);
	const listed = new Set(AsyncResult.isSuccess(servers) ? servers.value.map((status) => status.id) : []);
	return [...machines]
		.filter((machineId) => machineId === "" || listed.has(machineId))
		.map((machineId) => <MachineCloneToasts key={machineId} machineId={machineId || undefined} />);
}

/**
 * Each clone's progress on a machine as a toast, kept current. A clone whose folder is in front on
 * the start page says it there instead, so from then on it toasts only when it fails or is cancelled.
 */
function MachineCloneToasts({ machineId }: { readonly machineId: string | undefined }) {
	const clones = useClones(machineId);
	const actions = useCloneActions(machineId);
	const rowId = useRowId(machineId);
	const setPicked = useAtomSet(machineAtom);
	const setPlace = useAtomSet(placeAtom);
	const place = useAtomValue(placeAtom);
	const tabs = useAtomValue(tabsListAtom);
	const activeTabId = useAtomValue(activeTabIdAtom);
	const activeTab = tabs.find((t) => t.id === activeTabId);
	const onStart =
		activeTab !== undefined &&
		(findPane(activeTab.layout, activeTab.focused)?.address.startsWith(NEWTAB_ADDRESS) ?? false);
	const rendered = useRef(new Map<string, { key: string; phase: Clone["phase"] }>());
	const silenced = useRef(new Set<string>());

	// Toasts live outside React: each new list renders them again.
	useEffect(() => {
		const shown = rendered.current;
		if (
			onStart &&
			place.kind === "folder" &&
			place.machineId === rowId &&
			clones.some((clone) => clone.path === place.path)
		) {
			silenced.current.add(place.path);
		}
		for (const clone of clones) {
			const id = toastId(machineId, clone.path);
			const quiet = silenced.current.has(clone.path);
			if (quiet && (clone.phase === "running" || clone.phase === "done")) {
				if (shown.get(clone.path)?.phase !== "done") toast.dismiss(id);
				shown.delete(clone.path);
				continue;
			}
			const key = renderKey(clone);
			if (shown.get(clone.path)?.key === key) continue;
			shown.set(clone.path, { key, phase: clone.phase });
			const name = cloneDisplayName(clone);
			switch (clone.phase) {
				case "running":
					toast.loading(`Cloning ${name}`, {
						id,
						description: cloneProgressSummary(clone),
						duration: Number.POSITIVE_INFINITY,
						action: {
							label: "Cancel",
							onClick: () => void actions.cancel(clone.path).catch(failedAction("Failed to cancel clone")),
						},
					});
					break;
				case "done":
					toast.success(`Cloned ${name}`, {
						id,
						description: clone.path,
						duration: DONE_TIMEOUT,
						action: {
							label: "Open project",
							onClick: () => {
								toast.dismiss(id);
								if (rowId !== undefined) {
									setPicked(machineId);
									setPlace({ kind: "folder", path: clone.path, machineId: rowId });
								}
								openInShell(`${NEWTAB_ADDRESS}?project=${encodeURIComponent(clone.path)}`, {
									where: "tab",
									focus: true,
								});
							},
						},
					});
					break;
				case "failed":
				case "cancelled": {
					const failed = clone.phase === "failed";
					(failed ? toast.error : toast.info)(failed ? `Failed to clone ${name}` : `Cancelled cloning ${name}`, {
						id,
						description: failed ? (clone.error ?? "The clone failed.") : clone.path,
						duration: Number.POSITIVE_INFINITY,
						action: {
							label: "Retry",
							onClick: () => void actions.retry(clone.path).catch(failedAction("Failed to retry clone")),
						},
						cancel: {
							label: "Remove project",
							onClick: () => void actions.remove(clone.path).catch(failedAction("Failed to remove project")),
						},
					});
				}
			}
		}
		// A clone gone from the list takes its toast, except a done one, which times out on its own.
		for (const [path, entry] of shown) {
			if (clones.some((clone) => clone.path === path)) continue;
			shown.delete(path);
			if (entry.phase !== "done") toast.dismiss(toastId(machineId, path));
		}
	}, [clones, onStart, place, rowId]);

	return null;
}
