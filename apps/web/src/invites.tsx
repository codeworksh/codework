import type { Relay } from "@codeworksh/schema/relay";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { PlusIcon, UsersIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { type CSSProperties, useEffect, useState } from "react";

import { Monogram } from "@/components/monogram";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useNowMinute } from "@/hooks/now";
import { Frame } from "./frame";
import { Account } from "./join";
import { acceptInviteAtom, declineInviteAtom, meAtom, myInvitesAtom, relayFailure } from "./kernel/relay";

type Role = typeof Relay.Role.Type;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const ROLE_LABELS: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member" };
const ROLE_INK: Record<Role, string> = {
	owner: "light-dark(#b45309, #fbbf24)",
	admin: "light-dark(#4f46e5, #a5b4fc)",
	member: "var(--cw-ink-muted)",
};

const formatMembers = (count: number) => (count === 1 ? "1 member" : `${count.toLocaleString()} members`);

const formatInviter = (invitedBy: Relay.PendingInvite["invitedBy"]) => invitedBy.name?.trim() || invitedBy.email;

const formatExpiry = (iso: string, now: number) => {
	const ms = Date.parse(iso) - now;
	const soon = ms < DAY;
	if (Number.isNaN(ms)) return { label: "", soon: false };
	if (ms <= 0) return { label: "Expired", soon: true };
	const days = Math.floor(ms / DAY);
	if (days >= 1) return { label: `Expires in ${days}d`, soon };
	return { label: `Expires in ${Math.max(1, Math.ceil(ms / HOUR))}h`, soon };
};

/** Full-window page listing pending workspace invites the signed-in account can join or decline. */
export function InvitesPage() {
	const navigate = useNavigate();
	const now = useNowMinute();
	const invitesResult = useAtomValue(myInvitesAtom);
	const refreshInvites = useAtomRefresh(myInvitesAtom);
	const meResult = useAtomValue(meAtom);
	const accept = useAtomSet(acceptInviteAtom, { mode: "promise" });
	const decline = useAtomSet(declineInviteAtom, { mode: "promise" });
	const [busy, setBusy] = useState<{ readonly id: string; readonly action: "join" | "decline" } | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		refreshInvites();
	}, [refreshInvites]);

	// Keep showing cached results while a background refresh is in flight so revisiting never flashes skeletons.
	const loading =
		AsyncResult.isInitial(invitesResult) ||
		(AsyncResult.isWaiting(invitesResult) && !AsyncResult.isSuccess(invitesResult));
	const invites = AsyncResult.isSuccess(invitesResult) ? invitesResult.value : [];
	const email = AsyncResult.isSuccess(meResult) ? meResult.value.account.email : null;
	const hasInvites = invites.length > 0;

	const handleJoin = (inviteId: string) => {
		if (busy !== null) return;
		setBusy({ id: inviteId, action: "join" });
		setError(null);
		accept(inviteId)
			.then(() => navigate({ to: "/", replace: true }))
			.catch((cause: unknown) => {
				setError(relayFailure(cause));
				setBusy(null);
			});
	};

	const handleDecline = (inviteId: string) => {
		if (busy !== null) return;
		setBusy({ id: inviteId, action: "decline" });
		setError(null);
		decline(inviteId)
			.then(() => setBusy(null))
			.catch((cause: unknown) => {
				setError(relayFailure(cause));
				setBusy(null);
			});
	};

	return (
		<Frame end={<Account />}>
			<main className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-12 pb-20 sm:px-8">
				<div className="mx-auto my-auto flex w-full max-w-[520px] flex-col gap-5 text-ui">
					<header className="flex flex-col gap-1.5">
						<div className="flex items-baseline gap-2.5">
							<h1 className="text-2xl/8 font-medium tracking-[-0.02em] text-balance text-ink">
								Join a Workspace
							</h1>
							{!loading && hasInvites && (
								<span className="text-base font-normal text-ink-muted tabular-nums select-none">
									{invites.length}
								</span>
							)}
						</div>
						<p className="max-w-prose font-book text-pretty text-ink-muted wrap-break-word">
							{hasInvites && email !== null ? (
								<>
									Invitations sent to <span className="text-ink-secondary">{email}</span>
								</>
							) : (
								"Accept an invitation to join a team, or start a new workspace."
							)}
						</p>
					</header>

					{error !== null && (
						<div
							role="alert"
							className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/8 px-4 py-3 text-xs text-destructive"
						>
							<WarningCircleIcon size={15} weight="fill" className="mt-px shrink-0" aria-hidden />
							<span className="text-pretty wrap-break-word">{error}</span>
						</div>
					)}

					<div className="flex flex-col gap-3">
						{loading ? (
							<div
								aria-hidden
								className="flex min-h-[156px] flex-col justify-between gap-3.5 rounded-xl bg-frame-top p-4 shadow-(--cw-card-shadow)"
							>
								<div className="flex items-center gap-3.5">
									<Skeleton className="size-10 shrink-0 rounded-lg" />
									<div className="flex min-w-0 flex-1 flex-col gap-2">
										<Skeleton className="h-4 w-44 max-w-full" />
										<Skeleton className="h-3 w-56 max-w-full" />
									</div>
									<Skeleton className="h-5 w-14 rounded-md" />
								</div>
								<div className="flex items-center justify-between border-t border-edge/50 pt-3">
									<Skeleton className="h-3 w-28" />
									<div className="flex items-center gap-2">
										<Skeleton className="h-8 w-16 rounded-full" />
										<Skeleton className="h-8 w-20 rounded-full" />
									</div>
								</div>
							</div>
						) : !hasInvites ? (
							<div className="flex min-h-[212px] flex-col items-center justify-center gap-3 rounded-xl bg-frame-top px-6 py-9 text-center shadow-(--cw-card-shadow)">
								<div className="pointer-events-none grid size-10 place-items-center rounded-lg bg-selection-subtle text-ink-muted select-none">
									<UsersIcon size={18} aria-hidden />
								</div>
								<div className="flex flex-col gap-1">
									<p className="text-ui font-medium text-ink">No pending invitations</p>
									<p className="max-w-sm text-xs font-book text-pretty text-ink-muted wrap-break-word">
										{email !== null ? (
											<>
												Invitations sent to <span className="text-ink-secondary">{email}</span> will appear
												here. Ask a workspace admin to invite you, or create your own.
											</>
										) : (
											"Invitations sent to your account will appear here. Ask a workspace admin to invite you, or create your own."
										)}
									</p>
								</div>
								<Button
									type="button"
									variant="default"
									size="default"
									onClick={() => void navigate({ to: "/workspaces/join" })}
									className="relative mt-1 touch-manipulation gap-1.5 pr-3.5 pl-3 text-xs before:absolute before:-inset-y-1.5 before:inset-x-0 active:scale-[0.96]"
								>
									<PlusIcon size={13} aria-hidden />
									Create Workspace
								</Button>
							</div>
						) : (
							invites.map((invite) => {
								const active = busy?.id === invite.id;
								const exp = formatExpiry(invite.expiresAt, now);
								const inviter = formatInviter(invite.invitedBy);
								return (
									<article
										key={invite.id}
										className="flex flex-col gap-3.5 rounded-xl bg-frame-top p-4 shadow-(--cw-card-shadow)"
									>
										<div className="flex items-start gap-3.5">
											<Monogram
												id={invite.workspaceId}
												name={invite.workspaceName}
												className="pointer-events-none size-10 rounded-lg text-xs shadow-[inset_0_0_0_1px_color-mix(in_oklab,currentColor_16%,transparent)]"
											/>
											<div className="flex min-w-0 flex-1 flex-col gap-1">
												<div className="flex items-start justify-between gap-3">
													<h2
														className="line-clamp-2 min-w-0 text-section font-medium text-ink wrap-break-word"
														title={invite.workspaceName}
													>
														{invite.workspaceName}
													</h2>
													<RoleBadge role={invite.role} />
												</div>
												<p
													className="truncate text-xs font-book text-ink-muted"
													title={`Invited by ${inviter}`}
												>
													Invited by <span className="text-ink-secondary">{inviter}</span>
												</p>
											</div>
										</div>

										<div className="flex flex-wrap items-center justify-between gap-3 border-t border-edge/50 pt-3">
											<div className="flex items-center gap-1.5 text-xs font-book text-ink-muted tabular-nums">
												<span>{formatMembers(invite.memberCount)}</span>
												{exp.label !== "" && (
													<>
														<span aria-hidden className="opacity-50 select-none">
															·
														</span>
														<span className={exp.soon ? "text-warning" : ""}>{exp.label}</span>
													</>
												)}
											</div>

											<div className="flex items-center gap-1.5">
												<Button
													type="button"
													variant="ghost"
													size="default"
													disabled={busy !== null}
													onClick={() => handleDecline(invite.id)}
													className="relative touch-manipulation px-3 text-xs text-ink-muted before:absolute before:-inset-y-1.5 before:inset-x-0 hover:text-ink active:scale-[0.96]"
												>
													{active && busy.action === "decline" ? "Declining…" : "Decline"}
												</Button>
												<Button
													type="button"
													variant="default"
													size="default"
													disabled={busy !== null}
													onClick={() => handleJoin(invite.id)}
													className="relative min-w-[78px] touch-manipulation px-4 text-xs before:absolute before:-inset-y-1.5 before:inset-x-0 active:scale-[0.96]"
												>
													{active && busy.action === "join" ? "Joining…" : "Join"}
												</Button>
											</div>
										</div>
									</article>
								);
							})
						)}
					</div>

					{hasInvites && (
						<div className="flex flex-col gap-3 rounded-xl border-[0.5px] border-edge bg-frame px-4 py-3.5 shadow-(--cw-panel-shadow) sm:flex-row sm:items-center sm:justify-between">
							<div className="flex min-w-0 flex-col gap-0.5">
								<span className="text-ui font-medium text-ink">Start a new workspace</span>
								<span className="text-xs font-book text-pretty text-ink-muted">
									Create a shared space for your team and linked machines.
								</span>
							</div>
							<Button
								type="button"
								variant="outline"
								size="default"
								onClick={() => void navigate({ to: "/workspaces/join" })}
								className="relative shrink-0 touch-manipulation gap-1.5 self-start pr-3.5 pl-3 text-xs before:absolute before:-inset-y-1.5 before:inset-x-0 active:scale-[0.96] sm:self-auto"
							>
								<PlusIcon size={13} aria-hidden />
								Create Workspace
							</Button>
						</div>
					)}
				</div>
			</main>
		</Frame>
	);
}

function RoleBadge({ role }: { readonly role: Role }) {
	const ink = ROLE_INK[role];
	return (
		<span
			style={{ color: ink, backgroundColor: `color-mix(in oklab, ${ink} 11%, transparent)` } as CSSProperties}
			className="pointer-events-none inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-2xs font-medium whitespace-nowrap select-none"
		>
			{ROLE_LABELS[role]}
		</span>
	);
}
