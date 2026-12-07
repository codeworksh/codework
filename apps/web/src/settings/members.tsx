import { Relay } from "@codeworksh/schema/relay";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
	CaretDownIcon,
	CheckIcon,
	DotsThreeIcon,
	EnvelopeSimpleIcon,
	PaperPlaneTiltIcon,
	PlusIcon,
	SignOutIcon,
	TrashIcon,
	UserMinusIcon,
	UsersIcon,
} from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Monogram } from "@/components/monogram";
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
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	createInviteAtom,
	meAtom,
	relayFailure,
	removeMemberAtom,
	resendInviteAtom,
	revokeInviteAtom,
	updateMemberRoleAtom,
	workspaceInvitesAtom,
	workspaceMembersAtom,
} from "../kernel/relay";
import { Group, Page, Placeholder, Section } from "./blocks";
import { EmptyState, SearchField } from "./controls";

type Role = typeof Relay.Role.Type;
type Filter = "all" | Role | "pending";

const ROLE_LABELS: Record<Role, string> = {
	owner: "Owner",
	admin: "Admin",
	member: "Member",
};

const ROLE_PILL: Record<Role, string> = {
	owner: "bg-brand/12 text-brand",
	admin: "bg-info/12 text-info",
	member: "bg-ink/8 text-ink-secondary",
};

const FILTER_LABELS: Record<Filter, string> = {
	all: "All",
	owner: "Owner",
	admin: "Admin",
	member: "Member",
	pending: "Pending",
};

const formatDate = (iso: string) => {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
};

const formatExpires = (iso: string) => {
	const ms = new Date(iso).getTime() - Date.now();
	if (Number.isNaN(ms)) return "";
	if (ms <= 0) return "Expired";
	const days = Math.ceil(ms / (24 * 60 * 60 * 1000));
	if (days >= 1) return `Expires in ${days}d`;
	const hours = Math.max(1, Math.ceil(ms / (60 * 60 * 1000)));
	return `Expires in ${hours}h`;
};

const displayNameOf = (member: Relay.Member) => {
	const trimmed = member.name?.trim();
	if (trimmed && trimmed.length > 0) return trimmed;
	return member.email.split("@")[0] ?? member.email;
};

const parseEmails = (raw: string): string[] => {
	const seen = new Set<string>();
	const emails: string[] = [];
	for (const part of raw.split(/[\s,;]+/)) {
		const email = part.trim().toLowerCase();
		if (email === "" || seen.has(email)) continue;
		seen.add(email);
		emails.push(email);
	}
	return emails;
};

/** Workspace members and pending invites management page. */
export function MembersSettings({ workspaceId }: { readonly workspaceId: string }) {
	const navigate = useNavigate();
	const me = useAtomValue(meAtom);
	const refreshMe = useAtomRefresh(meAtom);

	useEffect(() => {
		refreshMe();
	}, [refreshMe]);

	if (AsyncResult.isInitial(me) || (AsyncResult.isWaiting(me) && !AsyncResult.isSuccess(me))) {
		return (
			<Page title="Members">
				<Placeholder rows={4} />
			</Page>
		);
	}

	if (!AsyncResult.isSuccess(me)) {
		return (
			<Page title="Members">
				<EmptyState
					icon={<UsersIcon size={24} />}
					title="Couldn’t load workspace"
					description={relayFailure(me.cause)}
				/>
			</Page>
		);
	}

	const workspace = me.value.workspaces.find((item) => item.id === workspaceId);
	if (workspace === undefined || Relay.isPersonalWorkspace(workspace)) {
		return (
			<Page title="Members">
				<EmptyState
					icon={<UsersIcon size={24} />}
					title="Personal workspace"
					description="Personal workspaces are only for you. Create a shared workspace to invite teammates."
					action={
						<Button size="sm" className="rounded-full" onClick={() => void navigate({ to: "/workspaces/join" })}>
							Create workspace
						</Button>
					}
				/>
			</Page>
		);
	}

	const canManage = workspace.role === "owner" || workspace.role === "admin";
	return canManage ? (
		<ManagedMembers workspace={workspace} selfAccountId={me.value.account.id} />
	) : (
		<ReadOnlyMembers workspace={workspace} selfAccountId={me.value.account.id} />
	);
}

/** Owners and admins load both members and pending invites. */
function ManagedMembers({
	workspace,
	selfAccountId,
}: {
	readonly workspace: Relay.Workspace;
	readonly selfAccountId: string;
}) {
	const membersAtom = workspaceMembersAtom(workspace.id);
	const invitesAtom = workspaceInvitesAtom(workspace.id);
	const membersResult = useAtomValue(membersAtom);
	const invitesResult = useAtomValue(invitesAtom);
	const refreshMembers = useAtomRefresh(membersAtom);
	const refreshInvites = useAtomRefresh(invitesAtom);

	useEffect(() => {
		refreshMembers();
		refreshInvites();
	}, [refreshMembers, refreshInvites]);

	return (
		<MembersView
			workspace={workspace}
			selfAccountId={selfAccountId}
			canManage
			membersResult={membersResult}
			invitesResult={invitesResult}
		/>
	);
}

/** Regular members load only the active members list (avoids 403 on `/invites`). */
function ReadOnlyMembers({
	workspace,
	selfAccountId,
}: {
	readonly workspace: Relay.Workspace;
	readonly selfAccountId: string;
}) {
	const membersAtom = workspaceMembersAtom(workspace.id);
	const membersResult = useAtomValue(membersAtom);
	const refreshMembers = useAtomRefresh(membersAtom);

	useEffect(() => {
		refreshMembers();
	}, [refreshMembers]);

	return (
		<MembersView
			workspace={workspace}
			selfAccountId={selfAccountId}
			canManage={false}
			membersResult={membersResult}
			invitesResult={undefined}
		/>
	);
}

type ConfirmState =
	| { readonly kind: "remove"; readonly member: Relay.Member }
	| { readonly kind: "leave"; readonly member: Relay.Member }
	| { readonly kind: "revoke"; readonly invite: Relay.Invite };

function MembersView({
	workspace,
	selfAccountId,
	canManage,
	membersResult,
	invitesResult,
}: {
	readonly workspace: Relay.Workspace;
	readonly selfAccountId: string;
	readonly canManage: boolean;
	readonly membersResult: AsyncResult.AsyncResult<ReadonlyArray<Relay.Member>, unknown>;
	readonly invitesResult: AsyncResult.AsyncResult<ReadonlyArray<Relay.Invite>, unknown> | undefined;
}) {
	const navigate = useNavigate();
	const updateRole = useAtomSet(updateMemberRoleAtom, { mode: "promise" });
	const removeMember = useAtomSet(removeMemberAtom, { mode: "promise" });
	const resendInvite = useAtomSet(resendInviteAtom, { mode: "promise" });
	const revokeInvite = useAtomSet(revokeInviteAtom, { mode: "promise" });

	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [inviteOpen, setInviteOpen] = useState(false);
	const [confirm, setConfirm] = useState<ConfirmState | null>(null);
	const [busyKey, setBusyKey] = useState<string | null>(null);

	const members = AsyncResult.isSuccess(membersResult) ? membersResult.value : [];
	const invites = invitesResult !== undefined && AsyncResult.isSuccess(invitesResult) ? invitesResult.value : [];
	const membersLoading =
		(AsyncResult.isInitial(membersResult) || AsyncResult.isWaiting(membersResult)) && members.length === 0;
	const membersFailed = AsyncResult.isFailure(membersResult);

	const ownerCount = useMemo(() => members.filter((m) => m.role === "owner").length, [members]);
	const q = query.trim().toLowerCase();

	const filteredMembers = useMemo(() => {
		if (filter === "pending") return [];
		return members.filter((member) => {
			if (filter !== "all" && member.role !== filter) return false;
			if (q === "") return true;
			const name = (member.name ?? "").toLowerCase();
			return name.includes(q) || member.email.toLowerCase().includes(q);
		});
	}, [members, filter, q]);

	const filteredInvites = useMemo(() => {
		if (!canManage) return [];
		if (filter !== "all" && filter !== "pending") return [];
		return invites.filter((invite) => {
			if (q === "") return true;
			return invite.email.toLowerCase().includes(q);
		});
	}, [canManage, invites, filter, q]);

	const filterOptions: readonly Filter[] = canManage
		? ["all", "owner", "admin", "member", "pending"]
		: ["all", "owner", "admin", "member"];

	const totalCount = members.length + (canManage ? invites.length : 0);

	const handleRoleChange = (member: Relay.Member, role: Role) => {
		if (member.role === role || busyKey !== null) return;
		const key = `role:${member.accountId}`;
		setBusyKey(key);
		updateRole({ workspaceId: workspace.id, accountId: member.accountId, role })
			.then(() => {
				toast.success(`Updated ${displayNameOf(member)} to ${ROLE_LABELS[role]}`);
			})
			.catch((cause: unknown) => {
				toast.error("Couldn’t update role", { description: relayFailure(cause) });
			})
			.finally(() => setBusyKey(null));
	};

	const handleResend = (invite: Relay.Invite) => {
		if (busyKey !== null) return;
		const key = `resend:${invite.id}`;
		setBusyKey(key);
		resendInvite({ workspaceId: workspace.id, inviteId: invite.id })
			.then(() => {
				toast.success("Invite resent", { description: invite.email });
			})
			.catch((cause: unknown) => {
				toast.error("Couldn’t resend invite", { description: relayFailure(cause) });
			})
			.finally(() => setBusyKey(null));
	};

	const handleConfirm = () => {
		if (confirm === null || busyKey !== null) return;
		const current = confirm;
		setConfirm(null);
		if (current.kind === "revoke") {
			setBusyKey(`revoke:${current.invite.id}`);
			revokeInvite({ workspaceId: workspace.id, inviteId: current.invite.id })
				.then(() => {
					toast.success("Invite revoked", { description: current.invite.email });
				})
				.catch((cause: unknown) => {
					toast.error("Couldn’t revoke invite", { description: relayFailure(cause) });
				})
				.finally(() => setBusyKey(null));
			return;
		}
		const target = current.member;
		const leaving = current.kind === "leave";
		setBusyKey(`remove:${target.accountId}`);
		removeMember({ workspaceId: workspace.id, accountId: target.accountId })
			.then(() => {
				if (leaving) {
					toast.success(`Left ${workspace.name}`);
					void navigate({ to: "/", replace: true });
				} else {
					toast.success(`Removed ${displayNameOf(target)} from ${workspace.name}`);
				}
			})
			.catch((cause: unknown) => {
				toast.error(leaving ? "Couldn’t leave workspace" : "Couldn’t remove member", {
					description: relayFailure(cause),
				});
			})
			.finally(() => setBusyKey(null));
	};

	return (
		<Page
			title="Members"
			count={membersLoading ? undefined : totalCount}
			description={`Manage who has access to ${workspace.name}.`}
		>
			<div className="-mt-4 flex flex-col gap-6">
				<div className="flex flex-wrap items-center gap-2">
					<div className="min-w-48 flex-1">
						<SearchField
							value={query}
							onChange={setQuery}
							label="Search members by name or email"
							placeholder="Search by name or email"
						/>
					</div>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="h-8 gap-1.5 rounded-lg border-edge bg-frame-top px-2.5 text-ui font-medium shadow-none"
							>
								<span className="text-ink-muted">Role:</span>
								<span>{FILTER_LABELS[filter]}</span>
								<CaretDownIcon size={12} className="text-ink-muted" aria-hidden />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-36">
							{filterOptions.map((option) => (
								<DropdownMenuItem key={option} onSelect={() => setFilter(option)}>
									<span className="flex-1">{FILTER_LABELS[option]}</span>
									{filter === option && <CheckIcon size={13} aria-hidden />}
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
					{canManage && (
						<Button
							type="button"
							size="sm"
							onClick={() => setInviteOpen(true)}
							className="h-8 gap-1.5 rounded-full px-3.5 text-ui font-medium"
						>
							<PlusIcon size={13} weight="bold" aria-hidden />
							Invite
						</Button>
					)}
				</div>

				{membersLoading ? (
					<Placeholder rows={3} />
				) : membersFailed ? (
					<EmptyState
						icon={<UsersIcon size={24} />}
						title="Couldn’t load members"
						description={relayFailure(membersResult.cause)}
					/>
				) : (
					<div className="flex flex-col gap-8">
						{filter !== "pending" && (
							<Section title="Active" count={filteredMembers.length}>
								{filteredMembers.length === 0 ? (
									q === "" && filter === "all" ? (
										<EmptyState title="No active members" />
									) : (
										<EmptyState
											title="No matching members"
											description="Try a different search query or role filter."
										/>
									)
								) : (
									<Group>
										{filteredMembers.map((member) => {
											const isSelf = member.accountId === selfAccountId;
											const myRole = workspace.role;
											const canChangeRole =
												canManage &&
												!(isSelf && member.role === "owner" && ownerCount <= 1) &&
												!(myRole === "admin" && member.role === "owner");
											const assignableRoles: readonly Role[] =
												myRole === "owner" ? ["owner", "admin", "member"] : ["admin", "member"];
											const canRemoveOther =
												!isSelf && (myRole === "owner" || (myRole === "admin" && member.role === "member"));
											const canLeave = isSelf && !(member.role === "owner" && ownerCount <= 1);
											const hasActions = canChangeRole || canRemoveOther || canLeave;
											const displayName = displayNameOf(member);

											return (
												<div
													key={member.accountId}
													className="flex min-h-14 items-center gap-3 px-4 py-2.5"
												>
													<Monogram large id={member.accountId} name={displayName} />
													<div className="flex min-w-0 flex-1 flex-col">
														<div className="flex items-center gap-1.5">
															<span className="truncate font-medium text-ink">{displayName}</span>
															{isSelf && (
																<span className="shrink-0 rounded-full bg-ink/8 px-1.5 py-0.5 text-3xs font-medium text-ink-muted">
																	You
																</span>
															)}
														</div>
														<span className="truncate text-xs text-ink-muted">{member.email}</span>
													</div>
													<span
														className={`shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium ${ROLE_PILL[member.role]}`}
													>
														{ROLE_LABELS[member.role]}
													</span>
													<span className="hidden w-24 shrink-0 text-right text-xs text-ink-muted tabular-nums @min-[520px]:inline">
														{formatDate(member.createdAt)}
													</span>
													<div className="flex w-7 shrink-0 justify-end">
														{hasActions && (
															<DropdownMenu>
																<DropdownMenuTrigger asChild>
																	<Button
																		type="button"
																		variant="ghost"
																		size="icon"
																		aria-label={`Actions for ${displayName}`}
																		disabled={busyKey !== null}
																		className="size-7 rounded-md text-ink-muted hover:text-ink"
																	>
																		<DotsThreeIcon size={16} weight="bold" aria-hidden />
																	</Button>
																</DropdownMenuTrigger>
																<DropdownMenuContent align="end" className="w-48">
																	{canChangeRole && (
																		<DropdownMenuSub>
																			<DropdownMenuSubTrigger>Change role</DropdownMenuSubTrigger>
																			<DropdownMenuSubContent className="w-36">
																				{assignableRoles.map((role) => (
																					<DropdownMenuItem
																						key={role}
																						onSelect={() => handleRoleChange(member, role)}
																					>
																						<span className="flex-1">{ROLE_LABELS[role]}</span>
																						{member.role === role && (
																							<CheckIcon size={13} aria-hidden />
																						)}
																					</DropdownMenuItem>
																				))}
																			</DropdownMenuSubContent>
																		</DropdownMenuSub>
																	)}
																	{canChangeRole && (canRemoveOther || canLeave) && (
																		<DropdownMenuSeparator />
																	)}
																	{canRemoveOther && (
																		<DropdownMenuItem
																			variant="destructive"
																			onSelect={() => setConfirm({ kind: "remove", member })}
																		>
																			<UserMinusIcon size={14} aria-hidden />
																			Remove from workspace
																		</DropdownMenuItem>
																	)}
																	{canLeave && (
																		<DropdownMenuItem
																			variant="destructive"
																			onSelect={() => setConfirm({ kind: "leave", member })}
																		>
																			<SignOutIcon size={14} aria-hidden />
																			Leave workspace
																		</DropdownMenuItem>
																	)}
																</DropdownMenuContent>
															</DropdownMenu>
														)}
													</div>
												</div>
											);
										})}
									</Group>
								)}
							</Section>
						)}

						{canManage && (filter === "pending" || (filter === "all" && filteredInvites.length > 0)) && (
							<Section title="Pending" count={filteredInvites.length}>
								{filteredInvites.length === 0 ? (
									<EmptyState
										icon={<EnvelopeSimpleIcon size={22} />}
										title="No pending invites"
										description="Invited teammates appear here until they accept or the invite expires."
									/>
								) : (
									<Group>
										{filteredInvites.map((invite) => (
											<div key={invite.id} className="flex min-h-14 items-center gap-3 px-4 py-2.5">
												<span
													aria-hidden
													className="grid size-6 shrink-0 place-items-center rounded-md bg-ink/6 text-ink-muted"
												>
													<EnvelopeSimpleIcon size={13} />
												</span>
												<div className="flex min-w-0 flex-1 flex-col">
													<span className="truncate font-medium text-ink">{invite.email}</span>
													<span className="truncate text-xs text-ink-muted">
														{invite.invitedBy.name
															? `Invited by ${invite.invitedBy.name}`
															: `Invited by ${invite.invitedBy.email}`}
													</span>
												</div>
												<span
													className={`shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium ${ROLE_PILL[invite.role]}`}
												>
													{ROLE_LABELS[invite.role]}
												</span>
												<span className="hidden w-24 shrink-0 text-right text-xs text-ink-muted tabular-nums @min-[520px]:inline">
													{formatExpires(invite.expiresAt)}
												</span>
												<div className="flex w-7 shrink-0 justify-end">
													<DropdownMenu>
														<DropdownMenuTrigger asChild>
															<Button
																type="button"
																variant="ghost"
																size="icon"
																aria-label={`Actions for ${invite.email}`}
																disabled={busyKey !== null}
																className="size-7 rounded-md text-ink-muted hover:text-ink"
															>
																<DotsThreeIcon size={16} weight="bold" aria-hidden />
															</Button>
														</DropdownMenuTrigger>
														<DropdownMenuContent align="end" className="w-44">
															<DropdownMenuItem onSelect={() => handleResend(invite)}>
																<PaperPlaneTiltIcon size={14} aria-hidden />
																Resend invite
															</DropdownMenuItem>
															<DropdownMenuSeparator />
															<DropdownMenuItem
																variant="destructive"
																onSelect={() => setConfirm({ kind: "revoke", invite })}
															>
																<TrashIcon size={14} aria-hidden />
																Revoke invite
															</DropdownMenuItem>
														</DropdownMenuContent>
													</DropdownMenu>
												</div>
											</div>
										))}
									</Group>
								)}
							</Section>
						)}
					</div>
				)}
			</div>

			{canManage && (
				<InviteDialog
					open={inviteOpen}
					onOpenChange={setInviteOpen}
					workspace={workspace}
					canAssignOwner={workspace.role === "owner"}
				/>
			)}

			<AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirm?.kind === "revoke"
								? "Revoke invite?"
								: confirm?.kind === "leave"
									? `Leave ${workspace.name}?`
									: `Remove ${confirm === null ? "" : displayNameOf(confirm.member)}?`}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm?.kind === "revoke"
								? `${confirm.invite.email} will no longer be able to join ${workspace.name} with this invite.`
								: confirm?.kind === "leave"
									? `You’ll lose access to ${workspace.name} and any machines you linked to it will be unlinked.`
									: `They’ll lose access to ${workspace.name} and any machines they linked to it will be unlinked.`}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction variant="destructive" onClick={handleConfirm}>
							{confirm?.kind === "revoke" ? "Revoke" : confirm?.kind === "leave" ? "Leave" : "Remove"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Page>
	);
}

function InviteDialog({
	open,
	onOpenChange,
	workspace,
	canAssignOwner,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly workspace: Relay.Workspace;
	readonly canAssignOwner: boolean;
}) {
	const createInvite = useAtomSet(createInviteAtom, { mode: "promise" });
	const [rawEmails, setRawEmails] = useState("");
	const [role, setRole] = useState<Role>("member");
	const [submitting, setSubmitting] = useState(false);
	const [failures, setFailures] = useState<ReadonlyArray<{ readonly email: string; readonly message: string }>>([]);

	const emails = useMemo(() => parseEmails(rawEmails), [rawEmails]);
	const availableRoles: readonly Role[] = canAssignOwner ? ["member", "admin", "owner"] : ["member", "admin"];

	const resetAndClose = (nextOpen: boolean) => {
		if (!nextOpen) {
			setRawEmails("");
			setRole("member");
			setFailures([]);
		}
		onOpenChange(nextOpen);
	};

	const submit = (event: React.FormEvent) => {
		event.preventDefault();
		if (emails.length === 0 || submitting) return;
		setSubmitting(true);
		setFailures([]);
		// Send sequentially: Atom.fn interrupts an earlier in-flight call if invoked concurrently.
		void (async () => {
			let sent = 0;
			const failed: { readonly email: string; readonly message: string }[] = [];
			for (const email of emails) {
				try {
					await createInvite({ workspaceId: workspace.id, email, role });
					sent += 1;
				} catch (cause: unknown) {
					failed.push({ email, message: relayFailure(cause) });
				}
			}
			setSubmitting(false);
			if (sent > 0) {
				toast.success(sent === 1 ? "Invite sent" : `${sent} invites sent`);
			}
			if (failed.length === 0) {
				resetAndClose(false);
				return;
			}
			setRawEmails(failed.map((item) => item.email).join(", "));
			setFailures(failed);
		})();
	};

	return (
		<Dialog open={open} onOpenChange={resetAndClose}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle className="text-base font-medium">Invite to {workspace.name}</DialogTitle>
					<DialogDescription className="text-xs text-ink-muted">
						Enter one or more email addresses separated by commas or new lines.
					</DialogDescription>
				</DialogHeader>
				<form onSubmit={submit} className="flex flex-col gap-4">
					<div className="flex flex-col gap-1.5">
						<label htmlFor="invite-emails" className="text-xs font-medium text-ink-secondary">
							Email
						</label>
						<textarea
							id="invite-emails"
							rows={3}
							autoFocus
							value={rawEmails}
							onChange={(event) => {
								setRawEmails(event.target.value);
								if (failures.length > 0) setFailures([]);
							}}
							placeholder="name@company.com, teammate@company.com"
							className="w-full resize-none rounded-lg border border-edge bg-frame-top px-3 py-2 text-ui text-ink outline-none placeholder:text-ink-muted focus-visible:border-edge-focus focus-visible:ring-2 focus-visible:ring-ring"
						/>
					</div>
					<div className="flex items-center justify-between gap-3">
						<span className="text-xs font-medium text-ink-secondary">Role</span>
						<div className="inline-flex rounded-lg border border-edge bg-frame-top p-0.5">
							{availableRoles.map((option) => (
								<button
									key={option}
									type="button"
									onClick={() => setRole(option)}
									className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
										role === option ? "bg-selection-current text-ink" : "text-ink-muted hover:text-ink"
									}`}
								>
									{ROLE_LABELS[option]}
								</button>
							))}
						</div>
					</div>
					{failures.length > 0 && (
						<ul
							role="alert"
							className="flex flex-col gap-1 rounded-lg bg-destructive/8 px-3 py-2 text-xs text-destructive"
						>
							{failures.map((item) => (
								<li key={item.email}>
									<span className="font-medium">{item.email}:</span> {item.message}
								</li>
							))}
						</ul>
					)}
					<DialogFooter>
						<Button type="button" variant="ghost" size="sm" onClick={() => resetAndClose(false)}>
							Cancel
						</Button>
						<Button
							type="submit"
							size="sm"
							disabled={emails.length === 0 || submitting}
							className="rounded-full px-4"
						>
							{submitting ? "Sending…" : emails.length > 1 ? `Send ${emails.length} invites` : "Send invite"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
