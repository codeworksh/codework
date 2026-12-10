import { useAtomRefresh, useAtomSet } from "@effect/atom-react";
import { useState } from "react";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { relayFailure, removeMachineAtom } from "../../kernel/relay";
import { disconnectAtom, useMachineAtom } from "../../shell/connect";
import { Failure } from "./shared";

/** Who ends a registration: this machine or a paired one itself, else Relay as the signed-in person. */
export type Deregister =
	| { readonly kind: "local" }
	| { readonly kind: "paired"; readonly serverId: string }
	| { readonly kind: "relay"; readonly serverId?: string | undefined };

/** Takes a machine off your account, which also ends its links to every workspace. */
export function useDeregister() {
	const disconnect = useAtomSet(disconnectAtom, { mode: "promise" });
	const remove = useAtomSet(removeMachineAtom, { mode: "promise" });
	const refreshLocal = useAtomRefresh(useMachineAtom());
	return (machineId: string, via: Deregister): Promise<unknown> => {
		const asPerson = (afterDisconnect: boolean) => remove({ machineId, afterDisconnect });
		// A paired machine's registration may be gone from Relay already.
		if (via.kind === "relay") return asPerson(via.serverId !== undefined);
		return (
			disconnect({ payload: via.kind === "paired" ? { serverId: via.serverId } : {} })
				// The machine couldn't reach Relay: remove it as the signed-in person instead.
				.then(({ revoked }) => (revoked ? undefined : asPerson(true).catch(() => undefined)))
				.finally(() => {
					if (via.kind === "local") refreshLocal();
				})
		);
	};
}

/** The Remove… button a Remove row holds. */
export function RemoveButton({ onClick }: { readonly onClick: () => void }) {
	return (
		<Button size="sm" variant="outline" className="text-destructive hover:text-destructive" onClick={onClick}>
			Remove…
		</Button>
	);
}

/** Asks before removing; it stays open with the failure until the removal is done. */
export function ConfirmRemove({
	open,
	title,
	description,
	run,
	onClose,
	onDone,
}: {
	readonly open: boolean;
	readonly title: string;
	/** None when the title says it all. */
	readonly description?: string | undefined;
	readonly run: () => Promise<unknown>;
	readonly onClose: () => void;
	readonly onDone: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Kept while it closes, so its text doesn't blank out mid-exit.
	const [shown, setShown] = useState({ title, description });
	if (open && (shown.title !== title || shown.description !== description)) setShown({ title, description });
	const confirm = () => {
		setBusy(true);
		setError(null);
		run()
			.then(() => {
				onClose();
				onDone();
			})
			.catch((cause: unknown) => setError(relayFailure(cause)))
			.finally(() => setBusy(false));
	};
	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => {
				if (next || busy) return;
				setError(null);
				onClose();
			}}
		>
			<AlertDialogContent {...(shown.description === undefined && { "aria-describedby": undefined })}>
				<AlertDialogHeader>
					<AlertDialogTitle className="wrap-break-word">{shown.title}</AlertDialogTitle>
					{shown.description !== undefined && <AlertDialogDescription>{shown.description}</AlertDialogDescription>}
					{error !== null && <Failure>{error}</Failure>}
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						disabled={busy}
						onClick={(event) => {
							// Held open until the call returns, so a failure shows here.
							event.preventDefault();
							confirm();
						}}
					>
						{busy ? "Removing…" : "Remove"}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
