import { Relay } from "@codeworksh/schema/relay";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { CaretDownIcon, CheckIcon, PlusIcon, UsersIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";

import { Monogram } from "@/components/monogram";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { chooseWorkspaceAtom, meAtom, myInvitesAtom, workspaceAtom } from "../kernel/relay";
import { useSignOut } from "./relay-sync";

/**
 * The workspace menu at the top of the sidebar: settings, members, switching workspaces and signing out.
 * Out of reach it shows what the relay last said; with nothing remembered yet it reads CodeWork, since it is
 * also the way to settings. The status slot in the sidebar says when CodeWork can't be reached.
 */
export function WorkspaceSwitcher() {
	const navigate = useNavigate();
	const current = useAtomValue(workspaceAtom);
	const invitesResult = useAtomValue(myInvitesAtom);
	const refreshInvites = useAtomRefresh(myInvitesAtom);
	const inviteCount = AsyncResult.isSuccess(invitesResult) ? invitesResult.value.length : 0;
	const workspace = AsyncResult.isSuccess(current) ? current.value : undefined;
	const id = workspace?.id ?? Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG;
	const name = workspace?.name ?? Relay.DEFAULT_PERSONAL_WORKSPACE_NAME;
	const personal = workspace === undefined || Relay.isPersonalWorkspace(workspace);
	return (
		<DropdownMenu onOpenChange={(open) => open && refreshInvites()}>
			<DropdownMenuTrigger className="flex h-8 max-w-full items-center gap-2 self-start rounded-md px-1.5 text-left text-ui text-ink outline-none transition-colors duration-150 ease-out hover:bg-selection-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-[state=open]:bg-selection-subtle data-[state=open]:duration-0">
				<Monogram id={id} name={name} />
				<span className="min-w-0 truncate font-medium">{name}</span>
				{inviteCount > 0 && (
					<span
						aria-label={`${inviteCount} workspace ${inviteCount === 1 ? "invite" : "invites"} available`}
						className="size-1.5 shrink-0 rounded-full bg-brand"
					/>
				)}
				<CaretDownIcon size={11} className="shrink-0 text-ink-muted" aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-56">
				<DropdownMenuItem onSelect={() => void navigate({ to: "/settings" })}>Settings</DropdownMenuItem>
				{personal ? (
					<DropdownMenuLabel className="text-xs font-normal text-ink-muted">Personal · Only you</DropdownMenuLabel>
				) : (
					<DropdownMenuItem
						onSelect={() =>
							void navigate({
								to: "/workspaces/$workspaceId/settings/members",
								params: { workspaceId: workspace.id },
							})
						}
					>
						Invite &amp; Manage Members
					</DropdownMenuItem>
				)}
				<DropdownMenuSeparator />
				<SwitchWorkspace current={workspace?.id} inviteCount={inviteCount} />
				<SignOut />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The account's workspaces in a submenu, the current one checked, joining invited ones, and creating another. */
function SwitchWorkspace({
	current,
	inviteCount,
}: {
	readonly current: string | undefined;
	readonly inviteCount: number;
}) {
	const navigate = useNavigate();
	const me = useAtomValue(meAtom);
	const choose = useAtomSet(chooseWorkspaceAtom);
	if (!AsyncResult.isSuccess(me)) {
		return <DropdownMenuItem disabled>Switch Workspace</DropdownMenuItem>;
	}
	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger>
				<span className="flex-1">Switch Workspace</span>
				{inviteCount > 0 && (
					<span className="mr-1 text-2xs font-medium text-ink-muted tabular-nums">{inviteCount}</span>
				)}
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent className="w-60">
				<DropdownMenuLabel className="truncate">{me.value.account.email}</DropdownMenuLabel>
				{me.value.workspaces.map((option) => (
					<DropdownMenuItem key={option.id} onSelect={() => choose(option.id)}>
						<Monogram id={option.id} name={option.name} />
						<span className="min-w-0 flex-1 truncate">{option.name}</span>
						{Relay.isPersonalWorkspace(option) && (
							<span className="shrink-0 text-2xs text-ink-muted">Personal</span>
						)}
						{option.id === current && <CheckIcon size={13} className="shrink-0" aria-hidden />}
					</DropdownMenuItem>
				))}
				<DropdownMenuSeparator />
				<DropdownMenuItem onSelect={() => void navigate({ to: "/workspaces/invites" })}>
					<UsersIcon size={15} aria-hidden />
					<span className="min-w-0 flex-1 truncate">Join Workspace</span>
					{inviteCount > 0 && (
						<span className="shrink-0 text-2xs text-ink-muted tabular-nums">{inviteCount} available</span>
					)}
				</DropdownMenuItem>
				<DropdownMenuItem onSelect={() => void navigate({ to: "/workspaces/join" })}>
					<PlusIcon size={15} aria-hidden />
					Create Workspace
				</DropdownMenuItem>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}

function SignOut() {
	const signOut = useSignOut();
	return <DropdownMenuItem onSelect={() => void signOut()}>Sign Out</DropdownMenuItem>;
}
