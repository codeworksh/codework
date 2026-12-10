import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { MigrationStatus } from "@codeworksh/contract";
import { Effect, Schedule, Stream } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef } from "react";
import { toast } from "sonner";

import { Server } from "../kernel/rpc";

const MIGRATION_TOAST_ID = "app-data-migration";
const DONE_TIMEOUT_MS = 4_000;

const migrationAtom = Server.runtime
	.atom(
		Stream.unwrap(Server.use((client) => Effect.succeed(client("migration.watch", undefined)))).pipe(
			Stream.retry(Schedule.spaced("1 second")),
		),
	)
	.pipe(Atom.keepAlive);

const retryMigrationAtom = Server.mutation("migration.retry");

function runningTitle(state: MigrationStatus): string {
	const base = state.label ?? "Updating Local Data";
	return state.total > 0 ? `${base} — ${state.completed.toLocaleString()} of ${state.total.toLocaleString()}` : base;
}

/** Non-blocking toast following background `app.db` data migrations, with retry on per-session failures. */
export function MigrationToasts() {
	const result = useAtomValue(migrationAtom);
	const retry = useAtomSet(retryMigrationAtom, { mode: "promise" });
	const previousStatus = useRef<MigrationStatus["status"]>("idle");
	const dismissedStatus = useRef<MigrationStatus["status"] | null>(null);
	const showingSuccess = useRef(false);

	useEffect(() => {
		if (!AsyncResult.isSuccess(result)) return;
		const state = result.value;
		const prev = previousStatus.current;
		previousStatus.current = state.status;

		if (prev !== state.status) {
			dismissedStatus.current = null;
		}

		if (state.status === "running") {
			showingSuccess.current = false;
			if (dismissedStatus.current === "running") return;
			toast.loading(runningTitle(state), {
				id: MIGRATION_TOAST_ID,
				description: "Syncing local data… Keep working.",
				duration: Number.POSITIVE_INFINITY,
				className: "tabular-nums",
				action: undefined,
				onDismiss: () => {
					if (previousStatus.current === "running") {
						dismissedStatus.current = "running";
					}
				},
			});
			return;
		}

		if (state.status === "failed") {
			showingSuccess.current = false;
			if (dismissedStatus.current === "failed") return;
			const failedText = state.failed === 1 ? "1 item failed." : `${state.failed.toLocaleString()} items failed.`;
			toast.error("Some Data Could Not Update", {
				id: MIGRATION_TOAST_ID,
				description: failedText,
				duration: Number.POSITIVE_INFINITY,
				onDismiss: () => {
					if (previousStatus.current === "failed") {
						dismissedStatus.current = "failed";
					}
				},
				action: {
					label: "Retry",
					onClick: (event) => {
						event.preventDefault();
						dismissedStatus.current = null;
						void retry({ payload: undefined }).catch(() => {
							toast.error("Retry Failed", { description: "Try again in a moment." });
						});
					},
				},
			});
			return;
		}

		if (prev === "running" || prev === "failed") {
			showingSuccess.current = true;
			toast.success("Local Data Updated", {
				id: MIGRATION_TOAST_ID,
				description: "Sync complete. You're all set.",
				duration: DONE_TIMEOUT_MS,
				action: undefined,
				onDismiss: () => {
					showingSuccess.current = false;
				},
				onAutoClose: () => {
					showingSuccess.current = false;
				},
			});
			return;
		}

		if (!showingSuccess.current) {
			toast.dismiss(MIGRATION_TOAST_ID);
		}
	}, [result, retry]);

	return null;
}
