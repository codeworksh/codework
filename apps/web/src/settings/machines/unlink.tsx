import { Relay } from "@codeworksh/schema/relay";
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
import { relayFailure, removeMachineAtom, unlinkMachineAtom } from "../../kernel/relay";

import { disconnectAtom, useMachineAtom } from "../../shell/connect";
import { Failure } from "./shared";

/** A machine's link to a workspace (or personal registration), and who ends it. */
export interface Target {
	readonly name: string;
	readonly workspace: Relay.Workspace;
	readonly machineId: string;
	readonly keyId: string;
	/**
	 * For a shared workspace, unlinking always goes directly to Relay. For the personal workspace,
	 * this machine or a paired one deregisters itself, else Relay removes it.
	 */
	readonly via:
		| { readonly kind: "local" }
		| { readonly kind: "paired"; readonly serverId: string }
		| { readonly kind: "relay"; readonly serverId?: string };
}

const descriptionOf = ({ workspace, via }: Target) => {
	if (Relay.isPersonalWorkspace(workspace)) {
		switch (via.kind) {
			case "local":
				return "It disconnects from Relay and leaves any linked workspaces. Connect it again from here.";
			case "paired":
				return "It disconnects from Relay and leaves any linked workspaces. This computer stays paired with it.";
			case "relay":
				return via.serverId === undefined
					? "It disconnects from Relay and leaves any linked workspaces. It can register again with codework machine register."
					: "It disconnects from Relay and leaves any linked workspaces.";
		}
	}
	switch (via.kind) {
		case "local":
			return `It leaves ${workspace.name}. Link it again from here.`;
		case "paired":
			return `It leaves ${workspace.name}. This computer stays paired with it.`;
		case "relay":
			return via.serverId === undefined
				? `It leaves ${workspace.name}. It can join again with codework machine register.`
				: `It leaves ${workspace.name}.`;
	}
};

/** Ends a link once confirmed. It stays open with the failure until the link is gone. */
export function UnlinkDialog({
	target,
	onClose,
	onDone,
	returnFocus,
}: {
	readonly target: Target | null;
	readonly onClose: () => void;
	readonly onDone?: () => void;
	/** Where focus goes when it closes: the control that opened it, or what took its place. */
	readonly returnFocus: () => HTMLElement | null | undefined;
}) {
	const disconnect = useAtomSet(disconnectAtom, { mode: "promise" });
	const remove = useAtomSet(removeMachineAtom, { mode: "promise" });
	const unlink = useAtomSet(unlinkMachineAtom, { mode: "promise" });

	const refreshLocal = useAtomRefresh(useMachineAtom());
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Kept while it closes, so its text doesn't blank out mid-exit.
	const [shown, setShown] = useState(target);
	if (target !== null && target !== shown) {
		setShown(target);
		setError(null);
	}
	const confirm = (target: Target) => {
		const { workspace, machineId, via } = target;
		const removeAsPerson = (afterDisconnect: boolean) => remove({ machineId, afterDisconnect });
		const left = !Relay.isPersonalWorkspace(workspace)
			? unlink({ workspaceId: workspace.id, machineId })
			: via.kind === "relay"
				? // A paired machine's registration may be gone from the relay already.
					removeAsPerson(via.serverId !== undefined)
				: disconnect({
						payload: via.kind === "paired" ? { serverId: via.serverId } : {},
					})
						// The machine couldn't reach the relay: remove it as the signed-in person instead.
						.then(({ revoked }) => (revoked ? undefined : removeAsPerson(true).catch(() => undefined)))
						.finally(() => {
							if (via.kind === "local") refreshLocal();
						});
		setBusy(true);
		setError(null);
		left
			.then(() => {
				onClose();
				onDone?.();
			})
			.catch((cause: unknown) => setError(relayFailure(cause)))
			.finally(() => setBusy(false));
	};
	const personal = shown !== null && Relay.isPersonalWorkspace(shown.workspace);
	return (
		<AlertDialog open={target !== null} onOpenChange={(next) => !next && !busy && onClose()}>
			<AlertDialogContent
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					requestAnimationFrame(() => returnFocus()?.focus());
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle className="wrap-break-word">
						{personal ? "Disconnect" : "Unlink"} {shown?.name}?
					</AlertDialogTitle>
					<AlertDialogDescription>{shown === null ? "" : descriptionOf(shown)}</AlertDialogDescription>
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
							if (target !== null) confirm(target);
						}}
					>
						{busy ? (personal ? "Disconnecting…" : "Unlinking…") : personal ? "Disconnect" : "Unlink"}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
