import { useAuth, useClerk } from "@clerk/electron/react";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { RotateCw } from "lucide-react";
import { Effect, Exit } from "effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import { isSignedOut, isTransient, meAtom, reachAtom } from "../kernel/relay";
import { useSignOut } from "./relay-sync";

type Connection = "ok" | "offline" | "unreachable" | "unavailable" | "signedOut";

const STATUS_GRACE_MS = 4_500;
const SIGNED_OUT_RETRY_MS = 1_500;

const LABELS: Record<Exclude<Connection, "ok">, { readonly label: string; readonly detail: string }> = {
	offline: { label: "Offline", detail: "This device is offline. Workspaces show Relay’s last status." },
	unreachable: {
		label: "Can’t Reach Relay",
		detail: "Relay servers aren’t answering. Workspaces show their last status.",
	},
	unavailable: {
		label: "Sign-In Unavailable",
		detail: "CodeWork’s sign-in service isn’t responding. Workspaces show Relay’s last status.",
	},
	signedOut: { label: "Signed Out", detail: "Your sign-in expired." },
};

const subscribeOnline = (notify: () => void) => {
	window.addEventListener("online", notify);
	window.addEventListener("offline", notify);
	return () => {
		window.removeEventListener("online", notify);
		window.removeEventListener("offline", notify);
	};
};

/** Whether CodeWork's servers can be used now, from the device's network, the last relay call and the account. */
function useConnection(): Connection {
	const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine);
	const reach = useAtomValue(reachAtom);
	const me = useAtomValue(meAtom);
	if (!online) return "offline";
	if (AsyncResult.isFailure(me) && isSignedOut(me.cause)) return "signedOut";
	if (reach !== "ok") return reach;
	if (AsyncResult.isFailure(me) && isTransient(me.cause)) return "unavailable";
	return "ok";
}

/**
 * The one place the app says CodeWork's servers can't be used: a dot, the state, and Reconnect. Nothing
 * while they can. While they can't, it asks again every few seconds, when the window comes back and when
 * the network does; the rest of the app keeps what it last heard.
 */
export function ConnectionStatus() {
	const connection = useConnection();
	const refreshMe = useAtomRefresh(meAtom);
	const clerk = useClerk();
	const { isSignedIn, getToken, userId } = useAuth();
	const signOut = useSignOut();
	const registry = useContext(RegistryContext);
	const [checking, setChecking] = useState(false);
	const signIn = async () => {
		if (isSignedIn === undefined) return;
		if (!isSignedIn) return signOut();
		setChecking(true);
		try {
			const token = await getToken({ skipCache: true }).catch(() => undefined);
			if (clerk.user?.id !== userId) return;
			if (token === null) {
				await signOut();
				return;
			}
			refreshMe();
			const result = await Effect.runPromiseExit(
				AtomRegistry.getResult(registry, meAtom, { suspendOnWaiting: true }),
			);
			if (token && Exit.isFailure(result) && isSignedOut(result.cause) && clerk.user?.id === userId) await signOut();
		} finally {
			setChecking(false);
		}
	};
	const [reconnecting, setReconnecting] = useState(false);
	const degraded = connection !== "ok";
	const down = degraded && connection !== "signedOut";
	const [visible, setVisible] = useState(false);

	// Keep the badge hidden during a short grace window while background retries run so transient
	// wake-from-sleep or timing blips self-heal without flashing in the sidebar.
	useEffect(() => {
		if (!degraded) return;
		const timer = setTimeout(() => setVisible(true), STATUS_GRACE_MS);
		return () => {
			clearTimeout(timer);
			setVisible(false);
		};
	}, [degraded]);

	useEffect(() => {
		if (!down && !(connection === "signedOut" && isSignedIn)) return;
		window.addEventListener("focus", refreshMe);
		window.addEventListener("online", refreshMe);
		const timer = down ? setInterval(refreshMe, 3_000) : undefined;
		const retry = connection === "signedOut" && isSignedIn ? setTimeout(refreshMe, SIGNED_OUT_RETRY_MS) : undefined;
		return () => {
			window.removeEventListener("focus", refreshMe);
			window.removeEventListener("online", refreshMe);
			clearInterval(timer);
			clearTimeout(retry);
		};
	}, [connection, down, isSignedIn, refreshMe]);

	// "Reconnecting…" holds long enough to read, then the slot shows what the attempt found.
	useEffect(() => {
		if (!reconnecting) return;
		const timer = setTimeout(() => setReconnecting(false), 1_500);
		return () => clearTimeout(timer);
	}, [reconnecting]);

	if (!degraded || !visible) return null;
	const { label, detail } = LABELS[connection];
	return (
		<div role="status" className="flex min-w-0 items-center gap-1.5 pl-1.5 text-xs" title={detail}>
			<span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
			<span className="truncate font-mono font-medium text-destructive">{label}</span>
			{connection === "signedOut" ? (
				<button
					type="button"
					disabled={checking}
					onClick={() => void signIn()}
					className="shrink-0 rounded-md px-1.5 py-1 font-medium text-ink outline-none hover:bg-selection-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:text-ink-muted"
				>
					Sign In
				</button>
			) : (
				<button
					type="button"
					disabled={reconnecting}
					onClick={() => {
						setReconnecting(true);
						refreshMe();
					}}
					className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 font-medium text-ink outline-none hover:bg-selection-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:text-ink-muted"
				>
					<RotateCw size={12} aria-hidden />
					{reconnecting ? "Reconnecting…" : "Reconnect"}
				</button>
			)}
		</div>
	);
}
