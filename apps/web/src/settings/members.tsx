import { Relay } from "@codeworksh/schema/relay";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { CaretDownIcon, CheckIcon, DotsThreeIcon, EnvelopeSimpleIcon, UsersIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import globe from "@/assets/globe.svg";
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
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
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
import { Group, Page, Placeholder, quietField, Section } from "./blocks";
import { EmptyState, SearchField } from "./controls";

type Role = typeof Relay.Role.Type;
type Filter = "all" | Role | "pending";

const ROLE_LABELS: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member" };
const ROLE_ORDER: Record<Role, number> = { owner: 0, admin: 1, member: 2 };
/** Each role's ink, light then dark; the pill's tint is mixed from it. */
const ROLE_INK: Record<Role, string> = {
	owner: "light-dark(#b45309, #fbbf24)",
	admin: "light-dark(#4f46e5, #a5b4fc)",
	member: "var(--cw-ink-muted)",
};

const FILTERS: Record<Filter, string> = {
	all: "All",
	owner: "Owners",
	admin: "Admins",
	member: "Members",
	pending: "Pending Invites",
};

/** The globe is a one-colour alpha mask, so a theme token paints it in light and dark. */
const GLOBE = {
	maskImage: `url("${globe}")`,
	maskSize: "contain",
	maskRepeat: "no-repeat",
	maskPosition: "center",
} as const;

const DAY = 24 * 60 * 60 * 1000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const nameOf = (member: Relay.Member) => member.name?.trim() || member.email.split("@")[0] || member.email;

const byRoleThenName = (a: Relay.Member, b: Relay.Member) =>
	ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || nameOf(a).localeCompare(nameOf(b));

const matches = (query: string, ...fields: ReadonlyArray<string | null>) => {
	const q = query.trim().toLowerCase();
	return q === "" || fields.some((field) => field?.toLowerCase().includes(q));
};

/** An invite's time left, and whether it runs out within a day. */
const expiry = (iso: string) => {
	const ms = new Date(iso).getTime() - Date.now();
	const soon = ms < DAY;
	if (Number.isNaN(ms)) return { label: "", soon: false };
	if (ms <= 0) return { label: "Expired", soon };
	const days = Math.floor(ms / DAY);
	if (days >= 1) return { label: `Expires in ${days}d`, soon };
	return { label: `Expires in ${Math.max(1, Math.ceil(ms / (60 * 60 * 1000)))}h`, soon };
};

/** Addresses as typed or pasted from a mail client, where they arrive as `Name <address>`. */
const parseEmails = (raw: string) => [
	...new Set(
		raw
			.replace(/[^,;<>]*<([^<>]*)>/g, " $1 ")
			.split(/[\s,;]+/)
			.map((part) => part.trim().toLowerCase())
			.filter(Boolean),
	),
];

/** A failed change, with Relay's reason; it stays up longer than a success, since it asks something of the reader. */
const failed = (title: string, cause: unknown) =>
	toast.error(title, { description: relayFailure(cause), duration: 8_000 });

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

type Confirming =
	| { readonly kind: "remove" | "leave"; readonly member: Relay.Member }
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
	// The list fades in only after the viewer picks a view, never on the page's first paint.
	const [switched, setSwitched] = useState(false);
	const [confirming, setConfirming] = useState<Confirming | null>(null);
	// One change at a time: each Relay call is an Atom.fn, which interrupts its own earlier call.
	const [busy, setBusy] = useState<string | null>(null);
	// The role picked while Relay confirms it, so the pill changes at once and snaps back on failure.
	const [pendingRole, setPendingRole] = useState<{ readonly accountId: string; readonly role: Role } | null>(null);

	const members = AsyncResult.isSuccess(membersResult) ? membersResult.value : [];
	const invites = invitesResult !== undefined && AsyncResult.isSuccess(invitesResult) ? invitesResult.value : [];
	const membersLoading =
		(AsyncResult.isInitial(membersResult) || AsyncResult.isWaiting(membersResult)) && members.length === 0;
	const membersFailed = AsyncResult.isFailure(membersResult);

	const shown = members.map((member) =>
		pendingRole?.accountId === member.accountId
			? new Relay.Member({
					accountId: member.accountId,
					email: member.email,
					name: member.name,
					createdAt: member.createdAt,
					role: pendingRole.role,
				})
			: member,
	);
	const ownerCount = members.filter((m) => m.role === "owner").length;
	const filters = (Object.keys(FILTERS) as Filter[]).filter((option) => option !== "pending" || canManage);
	const shownMembers =
		filter === "pending"
			? []
			: shown
					.toSorted(byRoleThenName)
					.filter((m) => (filter === "all" || m.role === filter) && matches(query, m.name, m.email));
	const shownInvites =
		canManage && (filter === "all" || filter === "pending") ? invites.filter((i) => matches(query, i.email)) : [];
	const nothing = shownMembers.length === 0 && shownInvites.length === 0;

	const changeRole = (member: Relay.Member, role: Role) => {
		if (member.role === role || busy !== null) return;
		setBusy(member.accountId);
		setPendingRole({ accountId: member.accountId, role });
		// A role change shows in its pill, so only a failure toasts.
		updateRole({ workspaceId: workspace.id, accountId: member.accountId, role })
			.catch((cause: unknown) => failed("Couldn’t Change Role", cause))
			.finally(() => {
				setPendingRole(null);
				setBusy(null);
			});
	};

	const resend = (invite: Relay.Invite) => {
		if (busy !== null) return;
		setBusy(invite.id);
		resendInvite({ workspaceId: workspace.id, inviteId: invite.id })
			.then(() => toast.success("Invite Resent", { description: invite.email }))
			.catch((cause: unknown) => failed("Couldn’t Resend Invite", cause))
			.finally(() => setBusy(null));
	};

	const confirm = () => {
		if (confirming === null || busy !== null) return;
		const current = confirming;
		setConfirming(null);
		if (current.kind === "revoke") {
			setBusy(current.invite.id);
			revokeInvite({ workspaceId: workspace.id, inviteId: current.invite.id })
				.then(() => toast.success("Invite Revoked", { description: current.invite.email }))
				.catch((cause: unknown) => failed("Couldn’t Revoke Invite", cause))
				.finally(() => setBusy(null));
			return;
		}
		const leaving = current.kind === "leave";
		setBusy(current.member.accountId);
		removeMember({ workspaceId: workspace.id, accountId: current.member.accountId })
			.then(() => {
				if (leaving) {
					toast.success("Left Workspace", { description: workspace.name });
					void navigate({ to: "/", replace: true });
				} else {
					toast.success("Member Removed", { description: nameOf(current.member) });
				}
			})
			.catch((cause: unknown) => failed(leaving ? "Couldn’t Leave Workspace" : "Couldn’t Remove Member", cause))
			.finally(() => setBusy(null));
	};

	const permissions = (member: Relay.Member) => {
		const me = workspace.role;
		const isSelf = member.accountId === selfAccountId;
		const lastOwner = member.role === "owner" && ownerCount <= 1;
		return {
			canChangeRole: canManage && !(isSelf && lastOwner) && !(me === "admin" && member.role === "owner"),
			roles: (me === "owner" ? ["owner", "admin", "member"] : ["admin", "member"]) as readonly Role[],
			canRemove: !isSelf && (me === "owner" || (me === "admin" && member.role === "member")),
			canLeave: isSelf && !lastOwner,
		};
	};

	return (
		<Page title="Members" description={`People in ${workspace.name}`}>
			{canManage && <InviteForm workspace={workspace} />}

			<Section
				title="People"
				count={membersLoading ? undefined : shownMembers.length + shownInvites.length}
				action={
					<div className="flex items-center gap-2">
						<div className="w-52">
							<SearchField value={query} onChange={setQuery} label="Search people" placeholder="Search" />
						</div>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="outline"
									size="sm"
									// Wide enough for the longest view, so picking one never moves the search beside it.
									className="h-8 w-34 justify-between gap-1.5 border-edge bg-frame-top pr-2 pl-2.5 shadow-none"
									aria-label={`Show: ${FILTERS[filter]}`}
								>
									{FILTERS[filter]}
									<CaretDownIcon size={11} className="text-ink-muted" aria-hidden />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-0">
								{filters.map((option) => (
									<DropdownMenuItem
										key={option}
										onSelect={() => {
											if (option === filter) return;
											setFilter(option);
											setSwitched(true);
										}}
										className={MENU_ITEM}
									>
										<span className="flex-1">{FILTERS[option]}</span>
										<span className="flex w-3.5 justify-end">
											{filter === option && <CheckIcon size={13} aria-hidden />}
										</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				}
			>
				{membersLoading ? (
					<RowsPlaceholder rows={3} />
				) : membersFailed ? (
					<EmptyState
						icon={<UsersIcon size={24} />}
						title="Couldn’t load members"
						description={relayFailure(membersResult.cause)}
					/>
				) : (
					<div
						key={filter}
						className={
							switched
								? "animate-in duration-[180ms] ease-(--ease-out) fade-in-0 slide-in-from-bottom-1 motion-reduce:animate-none"
								: undefined
						}
					>
						{nothing ? (
							<div
								// As tall as the full list, up to five rows, so a view with nobody in it doesn't collapse the page.
								style={{ minHeight: Math.min(members.length + (canManage ? invites.length : 0), 5) * 64 + 2 }}
								className="flex flex-col items-center justify-center gap-3 rounded-[10px] border border-edge/60 px-5 py-8"
							>
								<span aria-hidden className="size-18 bg-ink-muted" style={GLOBE} />
								<p className="text-ink-muted">
									No matching {filter === "all" ? "people" : FILTERS[filter].toLowerCase()}
								</p>
							</div>
						) : (
							<Group>
								{shownMembers.map((member) => {
									const can = permissions(member);
									return (
										<MemberRow
											key={member.accountId}
											member={member}
											isSelf={member.accountId === selfAccountId}
											busy={busy === member.accountId}
											locked={busy !== null}
											roles={can.canChangeRole ? can.roles : undefined}
											onRole={(role) => changeRole(member, role)}
											onRemove={can.canRemove ? () => setConfirming({ kind: "remove", member }) : undefined}
											onLeave={can.canLeave ? () => setConfirming({ kind: "leave", member }) : undefined}
										/>
									);
								})}
								{shownInvites.map((invite) => (
									<InviteRow
										key={invite.id}
										invite={invite}
										busy={busy === invite.id}
										locked={busy !== null}
										onResend={() => resend(invite)}
										onRevoke={() => setConfirming({ kind: "revoke", invite })}
									/>
								))}
							</Group>
						)}
					</div>
				)}
				{canManage && !membersLoading && members.length === 1 && invites.length === 0 && (
					<p className="px-1 text-xs text-ink-muted">Just you so far. Invite teammates by email above.</p>
				)}
			</Section>

			<AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirming?.kind === "revoke"
								? "Revoke Invite?"
								: confirming?.kind === "leave"
									? `Leave ${workspace.name}?`
									: `Remove ${confirming === null ? "" : nameOf(confirming.member)}?`}
						</AlertDialogTitle>
						<AlertDialogDescription className="wrap-anywhere">
							{confirming?.kind === "revoke"
								? `The invite link sent to ${confirming.invite.email} stops working.`
								: confirming?.kind === "leave"
									? "You lose access, and machines you linked to it are unlinked."
									: "They lose access, and machines they linked to it are unlinked."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction variant="destructive" onClick={confirm}>
							{confirming?.kind === "revoke" ? "Revoke" : confirming?.kind === "leave" ? "Leave" : "Remove"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Page>
	);
}

type Failure = { readonly email: string; readonly message: string };

/** Emails in one field, sent one at a time; what failed stays behind, with why. */
function InviteForm({ workspace }: { readonly workspace: Relay.Workspace }) {
	const createInvite = useAtomSet(createInviteAtom, { mode: "promise" });
	const field = useRef<HTMLInputElement>(null);
	const [raw, setRaw] = useState("");
	const [sending, setSending] = useState(false);
	const [failures, setFailures] = useState<ReadonlyArray<Failure>>([]);
	const emails = parseEmails(raw);

	const edit = (next: string) => {
		setRaw(next);
		// An error goes as soon as its address is fixed or removed; the others wait for theirs.
		if (failures.length > 0) {
			const still = new Set(parseEmails(next));
			setFailures(failures.filter((item) => still.has(item.email)));
		}
	};

	const send = async () => {
		if (emails.length === 0 || sending) return;
		setSending(true);
		setFailures([]);
		const sent: string[] = [];
		const missed: Failure[] = [];
		// One at a time: Atom.fn interrupts an earlier in-flight call if invoked concurrently.
		for (const email of emails) {
			if (!EMAIL.test(email)) {
				missed.push({ email, message: "Not an email address" });
				continue;
			}
			try {
				await createInvite({ workspaceId: workspace.id, email });
				sent.push(email);
			} catch (cause: unknown) {
				missed.push({ email, message: relayFailure(cause) });
			}
		}
		setSending(false);
		if (sent.length === 1) toast.success("Invite Sent", { description: sent[0] });
		else if (sent.length > 1) toast.success(`${sent.length} Invites Sent`);
		setRaw(missed.map((item) => item.email).join(", "));
		setFailures(missed);
		// The button goes disabled once the field empties, so focus comes back here for the next address.
		field.current?.focus();
	};

	return (
		<form
			className="-mt-2 flex flex-col gap-2.5"
			onSubmit={(event) => {
				event.preventDefault();
				void send();
			}}
		>
			<label htmlFor="invite-emails" className="text-xs font-medium text-ink-secondary">
				Invite by Email
			</label>
			<div className="flex gap-2">
				<Input
					ref={field}
					id="invite-emails"
					value={raw}
					readOnly={sending}
					onChange={(event) => edit(event.target.value)}
					onPaste={(event) => {
						// A one-line field drops line breaks, which would run a pasted column of addresses together.
						const text = event.clipboardData.getData("text/plain");
						if (!/[\r\n]/.test(text)) return;
						event.preventDefault();
						const input = event.currentTarget;
						const list = text
							.trim()
							.split(/\s*[\r\n]+\s*/)
							.join(", ");
						input.setRangeText(list, input.selectionStart ?? 0, input.selectionEnd ?? 0, "end");
						edit(input.value);
					}}
					placeholder="name@company.com, another@company.com"
					inputMode="email"
					enterKeyHint="send"
					autoComplete="off"
					spellCheck={false}
					data-1p-ignore
					data-lpignore="true"
					aria-invalid={failures.length > 0 || undefined}
					aria-describedby="invite-emails-note"
					className={`h-9 flex-1 bg-frame-top ${quietField}`}
				/>
				<Button type="submit" className="h-9 min-w-28 tabular-nums" disabled={emails.length === 0 || sending}>
					{sending ? "Sending…" : emails.length > 1 ? `Send ${emails.length} Invites` : "Send Invite"}
				</Button>
			</div>
			{failures.length > 0 ? (
				<ul id="invite-emails-note" role="alert" className="flex flex-col gap-1 text-xs text-destructive">
					{failures.map((item) => (
						<li key={item.email} className="wrap-anywhere">
							<span className="font-medium">{item.email}</span> — {item.message}
						</li>
					))}
				</ul>
			) : (
				<p id="invite-emails-note" className="text-xs text-ink-muted">
					Invites join as Member. Separate several with commas.
				</p>
			)}
		</form>
	);
}

/** A row's frame: a capped identity column, then the role and actions columns at fixed widths so every row lines up. */
const ROW = "flex min-h-16 items-center gap-4 py-3 pr-3 pl-5 transition-opacity duration-150 ease-out";
const MENU_ITEM = "min-h-7 gap-3 py-0.5 pr-2 whitespace-nowrap";
const PILL =
	"inline-flex h-6 items-center gap-1 rounded-md bg-[color-mix(in_oklab,currentColor_12%,transparent)] px-2 text-xs font-medium";

function MemberRow({
	member,
	isSelf,
	busy,
	locked,
	roles,
	onRole,
	onRemove,
	onLeave,
}: {
	readonly member: Relay.Member;
	readonly isSelf: boolean;
	readonly busy: boolean;
	/** Another change is on its way, so this row waits. */
	readonly locked: boolean;
	/** The roles the viewer may give; none when they may not change it. */
	readonly roles: readonly Role[] | undefined;
	readonly onRole: (role: Role) => void;
	readonly onRemove: (() => void) | undefined;
	readonly onLeave: (() => void) | undefined;
}) {
	const name = nameOf(member);
	const ink = { color: ROLE_INK[member.role] };
	return (
		<div className={`${ROW} ${busy ? "opacity-50" : ""}`}>
			<div className="flex min-w-0 flex-1 items-center gap-3">
				<Monogram large id={member.accountId} name={name} />
				<div className="flex max-w-72 min-w-0 flex-col gap-0.5">
					<span className="truncate font-medium text-ink" title={name}>
						{name}
						{isSelf && <span className="ml-1.5 font-normal text-ink-muted">(you)</span>}
					</span>
					<span className="truncate text-xs text-ink-muted" title={member.email}>
						{member.email}
					</span>
				</div>
			</div>
			<div className="flex w-24 shrink-0">
				{roles === undefined ? (
					<span style={ink} className={PILL}>
						{ROLE_LABELS[member.role]}
					</span>
				) : (
					<DropdownMenu>
						<DropdownMenuTrigger
							aria-label={`Role of ${name}: ${ROLE_LABELS[member.role]}`}
							disabled={locked}
							style={ink}
							// The pill is 24px; its click target bleeds to 40px tall without reaching the row's other controls.
							className={`${PILL} relative pr-1.5 outline-none transition-[background-color,transform] duration-150 ease-out before:absolute before:-inset-x-1 before:-inset-y-2 hover:bg-[color-mix(in_oklab,currentColor_20%,transparent)] focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97] disabled:pointer-events-none data-[state=open]:bg-[color-mix(in_oklab,currentColor_20%,transparent)]`}
						>
							{ROLE_LABELS[member.role]}
							<CaretDownIcon size={10} weight="bold" className="opacity-60" aria-hidden />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-0">
							{roles.map((role) => (
								<DropdownMenuItem key={role} onSelect={() => onRole(role)} className={MENU_ITEM}>
									<span className="flex-1">{ROLE_LABELS[role]}</span>
									<span className="flex w-3.5 justify-end">
										{member.role === role && <CheckIcon size={13} aria-hidden />}
									</span>
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
			<div className="flex w-7 shrink-0 justify-end">
				{(onRemove !== undefined || onLeave !== undefined) && (
					<DropdownMenu>
						<MoreTrigger label={`More for ${name}`} disabled={locked} />
						<DropdownMenuContent align="end" className="min-w-0">
							{onRemove !== undefined ? (
								<DropdownMenuItem variant="destructive" className={MENU_ITEM} onSelect={onRemove}>
									Remove from Workspace
								</DropdownMenuItem>
							) : (
								<DropdownMenuItem variant="destructive" className={MENU_ITEM} onSelect={onLeave}>
									Leave Workspace
								</DropdownMenuItem>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
		</div>
	);
}

function InviteRow({
	invite,
	busy,
	locked,
	onResend,
	onRevoke,
}: {
	readonly invite: Relay.Invite;
	readonly busy: boolean;
	readonly locked: boolean;
	readonly onResend: () => void;
	readonly onRevoke: () => void;
}) {
	const { label, soon } = expiry(invite.expiresAt);
	const by = invite.invitedBy.name ?? invite.invitedBy.email;
	return (
		<div className={`${ROW} ${busy ? "opacity-50" : ""}`}>
			<div className="flex min-w-0 flex-1 items-center gap-3">
				<span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-md bg-ink/6 text-ink-muted">
					<EnvelopeSimpleIcon size={13} />
				</span>
				<div className="flex max-w-72 min-w-0 flex-col gap-0.5">
					<span className="truncate text-ink-secondary" title={invite.email}>
						{invite.email}
					</span>
					<span className="truncate text-xs text-ink-muted" title={`Invited by ${by}`}>
						<span className={`tabular-nums ${soon ? "text-warning" : ""}`}>{label}</span> · Invited by {by}
					</span>
				</div>
			</div>
			<div className="flex w-24 shrink-0">
				{/* Outlined rather than filled, so it never reads as the grey Member pill. */}
				<span className="inline-flex h-6 items-center rounded-md border border-dashed border-ink-muted/40 px-2 text-xs font-medium text-ink-muted">
					Pending
				</span>
			</div>
			<div className="flex w-7 shrink-0 justify-end">
				<DropdownMenu>
					<MoreTrigger label={`More for ${invite.email}`} disabled={locked} />
					<DropdownMenuContent align="end" className="min-w-0">
						<DropdownMenuItem className={MENU_ITEM} onSelect={onResend}>
							Resend Invite
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive" className={MENU_ITEM} onSelect={onRevoke}>
							Revoke Invite
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</div>
	);
}

/** A row's "…" button; its 28px face takes clicks across 40px. */
function MoreTrigger({ label, disabled }: { readonly label: string; readonly disabled: boolean }) {
	return (
		<DropdownMenuTrigger asChild>
			<Button
				variant="ghost"
				size="icon-sm"
				disabled={disabled}
				aria-label={label}
				className="relative text-ink-muted before:absolute before:-inset-1.5 hover:text-ink"
			>
				<DotsThreeIcon size={16} weight="bold" aria-hidden />
			</Button>
		</DropdownMenuTrigger>
	);
}

/** Rows the height of real ones while the list loads, so nothing jumps when it lands. */
function RowsPlaceholder({ rows }: { readonly rows: number }) {
	return (
		<Group>
			{Array.from({ length: rows }, (_, index) => (
				<div key={index} aria-hidden className={ROW}>
					<div className="flex min-w-0 flex-1 items-center gap-3">
						<Skeleton className="size-6 rounded-md" />
						<div className="flex flex-col gap-1.5">
							<Skeleton className="h-3.5 w-36" />
							<Skeleton className="h-3 w-52" />
						</div>
					</div>
					<div className="w-24 shrink-0">
						<Skeleton className="h-6 w-16 rounded-md" />
					</div>
					<div className="w-7 shrink-0" />
				</div>
			))}
		</Group>
	);
}
