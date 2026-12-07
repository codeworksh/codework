import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { PlusIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";

import { Monogram } from "@/components/monogram";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Frame } from "./frame";
import { Account } from "./join";
import { acceptInviteAtom, declineInviteAtom, meAtom, myInvitesAtom, relayFailure } from "./kernel/relay";

/** Full-window page listing pending workspace invites the signed-in account can join or decline. */
export function InvitesPage() {
	const navigate = useNavigate();
	const invitesResult = useAtomValue(myInvitesAtom);
	const refreshInvites = useAtomRefresh(myInvitesAtom);
	const meResult = useAtomValue(meAtom);
	const accept = useAtomSet(acceptInviteAtom, { mode: "promise" });
	const decline = useAtomSet(declineInviteAtom, { mode: "promise" });
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		refreshInvites();
	}, [refreshInvites]);

	const loading = AsyncResult.isInitial(invitesResult) || AsyncResult.isWaiting(invitesResult);
	const invites = AsyncResult.isSuccess(invitesResult) ? invitesResult.value : [];
	const email = AsyncResult.isSuccess(meResult) ? meResult.value.account.email : null;

	const handleJoin = (inviteId: string) => {
		if (busyId !== null) return;
		setBusyId(inviteId);
		setError(null);
		accept(inviteId)
			.then(() => navigate({ to: "/", replace: true }))
			.catch((cause: unknown) => {
				setError(relayFailure(cause));
				setBusyId(null);
			});
	};

	const handleDecline = (inviteId: string) => {
		if (busyId !== null) return;
		setBusyId(inviteId);
		setError(null);
		decline(inviteId)
			.then(() => setBusyId(null))
			.catch((cause: unknown) => {
				setError(relayFailure(cause));
				setBusyId(null);
			});
	};

	return (
		<Frame end={<Account />}>
			<main className="flex flex-1 flex-col items-center overflow-auto px-4 pb-24">
				<div className="my-auto flex w-full max-w-md flex-col items-center gap-6">
					<h1 className="text-center text-lg font-medium tracking-tight text-balance text-ink">
						You have access to these workspaces
					</h1>
					<div className="composer-surface flex w-full flex-col overflow-hidden">
						<div className="flex flex-col divide-y divide-edge/60">
							{loading && invites.length === 0 ? (
								<div className="flex items-center gap-3 px-4 py-3.5">
									<Skeleton className="size-7 rounded-md" />
									<div className="flex flex-1 flex-col gap-1.5">
										<Skeleton className="h-3.5 w-32" />
										<Skeleton className="h-3 w-20" />
									</div>
									<Skeleton className="h-7 w-14 rounded-full" />
								</div>
							) : invites.length === 0 ? (
								<div className="px-4 py-5 text-center text-ui text-ink-muted">
									{email === null
										? "No pending workspace invites."
										: `No pending workspace invites for ${email}.`}
								</div>
							) : (
								invites.map((invite) => {
									const busy = busyId === invite.id;
									const membersLabel = invite.memberCount === 1 ? "1 member" : `${invite.memberCount} members`;
									return (
										<div key={invite.id} className="flex items-center gap-3 px-4 py-3.5">
											<Monogram large id={invite.workspaceId} name={invite.workspaceName} />
											<div className="flex min-w-0 flex-1 flex-col">
												<span className="truncate text-ui font-medium text-ink">
													{invite.workspaceName}
												</span>
												<span className="truncate text-xs text-ink-muted">{membersLabel}</span>
											</div>
											<div className="flex shrink-0 items-center gap-1.5">
												<Button
													type="button"
													variant="ghost"
													size="sm"
													disabled={busyId !== null}
													onClick={() => handleDecline(invite.id)}
													className="h-7 rounded-full px-2.5 text-xs text-ink-muted hover:text-ink"
												>
													Decline
												</Button>
												<Button
													type="button"
													variant="secondary"
													size="sm"
													disabled={busyId !== null}
													onClick={() => handleJoin(invite.id)}
													className="h-7 rounded-full px-3.5 text-xs font-medium"
												>
													{busy ? "Joining…" : "Join"}
												</Button>
											</div>
										</div>
									);
								})
							)}
						</div>
						<div className="border-t border-edge/60 px-4 py-3">
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => void navigate({ to: "/workspaces/join" })}
								className="h-7 gap-1.5 rounded-full px-3 text-xs font-medium"
							>
								<PlusIcon size={13} aria-hidden />
								Create new workspace
							</Button>
						</div>
					</div>
					{error !== null && (
						<p role="alert" className="text-center text-xs text-destructive">
							{error}
						</p>
					)}
				</div>
			</main>
		</Frame>
	);
}
