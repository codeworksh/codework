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

function runningDescription(state: MigrationStatus): string {
	const count =
		state.total > 0 ? `${state.completed.toLocaleString()} of ${state.total.toLocaleString()}` : "In progress";
	return `${count}. You can keep working while this finishes.`;
}

/** Non-blocking toast following background `app.db` data migrations, with retry on per-session failures. */
export function MigrationToasts() {
	const result = useAtomValue(migrationAtom);
	const retry = useAtomSet(retryMigrationAtom, { mode: "promise" });
	const previousStatus = useRef<MigrationStatus["status"]>("idle");

	useEffect(() => {
		if (!AsyncResult.isSuccess(result)) return;
		const state = result.value;
		const prev = previousStatus.current;
		previousStatus.current = state.status;

		if (state.status === "running") {
			toast.loading(state.label ?? "Updating Local Data", {
				id: MIGRATION_TOAST_ID,
				description: runningDescription(state),
				duration: Number.POSITIVE_INFINITY,
				className: "tabular-nums",
				action: undefined,
			});
			return;
		}

		if (state.status === "failed") {
			const failedText =
				state.failed === 1
					? "1 item could not be updated."
					: `${state.failed.toLocaleString()} items could not be updated.`;
			toast.error("Some Data Could Not Update", {
				id: MIGRATION_TOAST_ID,
				description: state.error ? `${failedText} ${state.error}` : failedText,
				duration: Number.POSITIVE_INFINITY,
				action: {
					label: "Retry",
					onClick: (event) => {
						event.preventDefault();
						void retry({ payload: undefined }).catch(() => undefined);
					},
				},
			});
			return;
		}

		if (prev === "running" || prev === "failed") {
			toast.success("Local Data Updated", {
				id: MIGRATION_TOAST_ID,
				description: "All sessions are ready.",
				duration: DONE_TIMEOUT_MS,
				action: undefined,
			});
			return;
		}

		toast.dismiss(MIGRATION_TOAST_ID);
	}, [result, retry]);

	return null;
}
