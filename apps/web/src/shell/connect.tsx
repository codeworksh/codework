import { Relay } from "@codeworksh/schema/relay";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Effect, Stream } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";

import {
	approveAtom,
	linkMachineAtom,
	machinesAtom,
	machinesKey,
	relayFailure,
	requestChallenge,
} from "../kernel/relay";
import { Server } from "../kernel/rpc";
import { defaultServerAtom, serversAtom } from "../kernel/servers";

/** This machine (the default CodeWork server) and its Relay registration. */
export function useMachineAtom() {
	const home = useAtomValue(defaultServerAtom)?.home.path;
	return Server.query("machine.info", undefined, { reactivityKeys: ["codework", home] });
}

/** Deregisters this machine, or a paired one by its `serverId`, from Relay. */
export const disconnectAtom = Server.mutation("machine.disconnect");

/**
 * A registration of a machine with Relay, running while something reads it: requests a single-use
 * account-bound challenge from Relay, passes it to `machine.connect` so the machine signs it into
 * its registration JWS, then emits the code and registration alongside that challenge.
 */
const connectAtom = Atom.family((serverId: string) =>
	Server.runtime.atom(
		Stream.unwrap(
			Effect.gen(function* () {
				const { challenge } = yield* requestChallenge;
				const payload = serverId === "" ? { challenge } : { serverId, challenge };
				const stream = yield* Server.use((client) => Effect.succeed(client("machine.connect", payload)));
				return stream.pipe(Stream.map((event) => ({ event, challenge })));
			}),
		),
	),
);

/**
 * Registers this machine, or the paired machine `serverId`, with Relay while mounted, approves its
 * code as the signed-in account, and links it to `workspace` if it is a shared workspace.
 */
export function useConnect(workspace: Relay.Workspace, serverId?: string) {
	const progress = useAtomValue(connectAtom(serverId ?? ""));
	const restart = useAtomRefresh(connectAtom(serverId ?? ""));
	const servers = useAtomValue(serversAtom);
	const refreshMachine = useAtomRefresh(useMachineAtom());
	const refreshMachines = useAtomRefresh(machinesAtom(machinesKey(workspace)));
	const approve = useAtomSet(approveAtom, { mode: "promise" });
	const linkMachine = useAtomSet(linkMachineAtom, { mode: "promise" });
	// For a paired remote server whose key fingerprint is already pinned, echo its keyId so a
	// compromised paired host cannot forward our challenge to a third machine.
	const pinnedServer =
		serverId !== undefined && AsyncResult.isSuccess(servers)
			? servers.value.find((server) => server.kind === "remote" && server.id === serverId)
			: undefined;
	const pinnedKeyId =
		pinnedServer?.kind === "remote" && pinnedServer.fingerprint?.startsWith("SHA256:")
			? pinnedServer.fingerprint.slice("SHA256:".length)
			: undefined;
	const [sent, setSent] = useState<"approving" | "approved" | "linked" | null>(null);
	// The approved code stays on screen once the stream moves past it, until the registration finishes.
	const [approved, setApproved] = useState<string | undefined>(undefined);
	const [error, setError] = useState<string | null>(null);
	const result = AsyncResult.isSuccess(progress) ? progress.value : undefined;
	const event = result?.event;
	const challenge = result?.challenge;
	const failure = AsyncResult.isFailure(progress) ? relayFailure(progress.cause) : null;
	const registered = event?._tag === "Connected" ? event.connected : undefined;
	const code = event?._tag === "Code" ? event.userCode : approved;
	const shared = !Relay.isPersonalWorkspace(workspace);
	useEffect(() => {
		if (registered === undefined) return;
		if (!shared) {
			refreshMachine();
			refreshMachines();
			return;
		}
		linkMachine({ workspaceId: workspace.id, machineId: registered.machineId }).then(
			() => {
				setSent("linked");
				refreshMachine();
				refreshMachines();
			},
			(cause: unknown) => setError(relayFailure(cause)),
		);
	}, [registered, shared, workspace.id, linkMachine, refreshMachine, refreshMachines]);
	const connected = registered !== undefined && (!shared || sent === "linked");
	const phase = connected
		? "connected"
		: failure !== null
			? "failed"
			: ((sent === "linked" ? "approved" : sent) ?? (code === undefined ? "starting" : "code"));
	return {
		phase,
		code,
		/** Whether Cancel can still stop it: not once approved. */
		cancellable: phase !== "approved" && phase !== "connected",
		linked: connected ? registered : undefined,
		error: failure ?? error,
		/** Approves the code, or after a failure starts the connect again for a new one. */
		act: () => {
			if (failure !== null) {
				setSent(null);
				setApproved(undefined);
				setError(null);
				restart();
				return;
			}
			if (code === undefined || challenge === undefined || sent !== null) return;
			setSent("approving");
			setApproved(code);
			setError(null);
			approve({
				userCode: code,
				challenge,
				...(pinnedKeyId === undefined ? {} : { keyId: pinnedKeyId }),
			}).then(
				() => setSent("approved"),
				(cause: unknown) => {
					setError(relayFailure(cause));
					setSent(null);
				},
			);
		},
	};
}

/** What the approve button says in each phase; its width is held so the row doesn't move. */
export const approveLabel = (phase: ReturnType<typeof useConnect>["phase"]) =>
	phase === "approving"
		? "Approving…"
		: phase === "approved"
			? "Linking…"
			: phase === "connected"
				? "Linked"
				: phase === "failed"
					? "Try Again"
					: "Approve";

/** Whether the approve button does anything now: Approve with a code, or Try Again after a failure. */
export const canAct = (phase: ReturnType<typeof useConnect>["phase"]) => phase === "code" || phase === "failed";

/** A code's slot: dots until the code comes, at the same width, so nothing shifts when it does. */
export function CodeSlot({ code }: { readonly code: string | undefined }) {
	return (
		<code
			aria-live="polite"
			aria-label={code === undefined ? "Getting a code" : `Code ${code}`}
			className={`font-mono text-base tracking-widest ${code === undefined ? "text-ink-muted/40" : "text-ink"}`}
		>
			{code ?? "····-····"}
		</code>
	);
}
