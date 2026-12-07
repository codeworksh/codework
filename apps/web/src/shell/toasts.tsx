import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { Clone } from "@codeworksh/contract";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef } from "react";
import { toast, Toaster } from "sonner";

import { useRowId } from "@/components/machine";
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

const DONE_TIMEOUT = 8_000;

const toastId = (machineId: string | undefined, path: string) => `project-clone:${machineId ?? ""}:${path}`;
const renderKey = (clone: Clone) =>
	`${clone.phase}:${clone.stage}:${clone.percent ?? ""}:${clone.detail ?? ""}:${clone.stalled}:${clone.error ?? ""}`;

/** The app's toasts, and the clones they follow. */
export function Toasts() {
	return (
		<>
			<Toaster
				position="bottom-right"
				toastOptions={{
					// The menus' surface, so a toast reads as one more floating panel; only the icon carries colour.
					classNames: {
						toast: "gap-2.5! rounded-[12px]! border-edge! bg-popover! px-3.5! py-3! text-ui! text-ink! shadow-(--cw-menu-shadow)! duration-[250ms]! ease-(--ease-out)! motion-reduce:transition-none!",
						title: "font-medium!",
						description: "text-xs! text-ink-muted!",
						// The app's own extra-small buttons, primary and quiet.
						actionButton: "h-6! rounded-md! bg-primary! px-2! text-xs! font-medium! text-primary-foreground!",
						cancelButton: "h-6! rounded-md! bg-ink/6! px-2! text-xs! font-medium! text-ink!",
						success: "[&_[data-icon]]:text-success",
						error: "[&_[data-icon]]:text-destructive",
						warning: "[&_[data-icon]]:text-warning",
						info: "[&_[data-icon]]:text-ink-muted",
					},
				}}
			/>
			<CloneToasts />
		</>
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
	const navigate = useNavigate();
	const place = useAtomValue(placeAtom);
	const onStart = useLocation({ select: (location) => location.pathname === "/" });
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
								void navigate({ to: "/" });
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
