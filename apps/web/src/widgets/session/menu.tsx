import type { Priority } from "@codeworksh/contract";
import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";

import { MENU_ROW, MenuChoice } from "@/components/menu";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@codeworksh/ui";
import { useScreen, useShell } from "@codeworksh/widget/view";
import { MessageSquareText, Ellipsis, Settings, Diff, FolderTree } from "lucide-react";
import { useState } from "react";
import { filesAddress } from "../files/address";
import { filesTargetAtom } from "../files/data";
import { failed } from "../threads/common";
import { setColor, setGroup, setPriority, setStatus, threadsAtom } from "../threads/data";
import {
	COLORS,
	colorName,
	Dot,
	isManual,
	MANUAL_STATUSES,
	PRIORITIES,
	PRIORITY,
	PriorityIcon,
	STATUS,
	StatusIcon,
} from "../threads/marks";
import { threadAddress, threadRef } from "./address";
import { threadKey } from "./schema";

/**
 * The list the menu reads its thread from. Its frame keeps it mounted, so the menu opens with its
 * rows instead of growing by them a read later.
 */
const menuThreads = threadsAtom("status");

/** The session frames showing their project's settings in place of their thread, by instance id. */
const settingsAtom = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);

/**
 * The address of the changes in each thread's space, by thread key: known once a view has loaded the
 * thread, which the menu, outside the view, cannot do itself.
 */
export const changesAtom = Atom.family((_key: string) =>
	Atom.make<string | undefined>(undefined).pipe(Atom.setIdleTTL("30 seconds")),
);

interface InspectedSkill {
	readonly sessionId: string;
	readonly threadId?: string | undefined;
	readonly entryId: string;
	readonly name: string;
	readonly hidden: boolean;
}

/** The skill snapshot currently open in the Right Panel for a thread, by thread key. */
export const inspectedSkillAtom = Atom.family((_key: string) =>
	Atom.make<InspectedSkill | undefined>(undefined).pipe(Atom.keepAlive),
);

/** Whether a session frame shows its project's settings, and the switch between them and its thread. */
export function useSettings(instanceId: string) {
	const [frames, setFrames] = useAtom(settingsAtom);
	const set = (shown: boolean) =>
		setFrames((current) => [...current.filter((id) => id !== instanceId), ...(shown ? [instanceId] : [])]);
	return [frames.includes(instanceId), set] as const;
}

/**
 * Slot contribution for `session.header`: hosts the `⋯` Session menu (ThreadMenu: status/priority/group/color,
 * Changes, and Project Settings) without cluttering the MP header with standalone icon buttons.
 */
export function SessionHeaderSlot({
	sessionId,
	threadId,
}: {
	readonly sessionId: string;
	readonly threadId?: string;
	readonly compact: boolean;
}) {
	const screen = useScreen();
	const shell = useShell();
	const address = threadAddress({ sessionId, ...(threadId === undefined ? {} : { threadId }) });
	const [menuOpen, setMenuOpen] = useState(false);

	return (
		<div className="flex items-center">
			<Menu open={menuOpen} onOpenChange={setMenuOpen}>
				<MenuTrigger
					aria-label="Session menu"
					className="inline-flex size-7 items-center justify-center rounded-md text-ink-muted hover:bg-selection hover:text-ink data-open:bg-selection data-open:text-ink"
				>
					<Ellipsis size={15} strokeWidth={2.25} aria-hidden />
				</MenuTrigger>
				<MenuContent align="end" className="w-52">
					{menuOpen && (
						<ThreadMenu
							address={address}
							instanceId={screen.paneId}
							onOpen={(target) => shell.open(target, { where: "right", focus: true })}
						/>
					)}
				</MenuContent>
			</Menu>
		</div>
	);
}

/**
 * A session frame's menu rows: its thread's, then its space's changes and its project's settings
 * below a divider. `onOpen` opens an address beside the frame.
 */
function ThreadMenu({
	address,
	instanceId,
	onOpen,
}: {
	readonly address: string | undefined;
	readonly instanceId: string;
	readonly onOpen: (address: string) => void;
}) {
	const [settings, setSettings] = useSettings(instanceId);
	const ref = threadRef(address);
	const key = ref === undefined ? "" : threadKey(ref);
	const changes = useAtomValue(changesAtom(key));
	const filesTarget = useAtomValue(filesTargetAtom(key));
	return (
		<>
			<ThreadRows address={address} />
			<MenuSeparator />
			{changes !== undefined && (
				<MenuItem className={MENU_ROW} onSelect={() => onOpen(changes)}>
					<span className="grid size-[15px] shrink-0 place-items-center">
						<Diff aria-hidden />
					</span>
					Changes
				</MenuItem>
			)}
			{filesTarget !== undefined && (
				<MenuItem
					className={MENU_ROW}
					onSelect={() => onOpen(filesAddress(filesTarget.machineId, filesTarget.spaceId))}
				>
					<span className="grid size-[15px] shrink-0 place-items-center">
						<FolderTree aria-hidden />
					</span>
					Files
				</MenuItem>
			)}
			<MenuItem className={MENU_ROW} onSelect={() => setSettings(!settings)}>
				<span className="grid size-[15px] shrink-0 place-items-center">
					{settings ? <MessageSquareText aria-hidden /> : <Settings aria-hidden />}
				</span>
				{settings ? "Back to Thread" : "Settings"}
			</MenuItem>
		</>
	);
}

/** The thread's status, priority, group and color, each showing the current one. */
function ThreadRows({ address }: { readonly address: string | undefined }) {
	const ref = threadRef(address);
	const result = useAtomValue(menuThreads);
	const status = useAtomSet(setStatus, { mode: "promise" });
	const priority = useAtomSet(setPriority, { mode: "promise" });
	const group = useAtomSet(setGroup, { mode: "promise" });
	const color = useAtomSet(setColor, { mode: "promise" });
	const board = AsyncResult.isSuccess(result) ? result.value : undefined;
	const thread =
		ref === undefined
			? undefined
			: board?.lists
					.flatMap((list) => list.threads)
					.find(
						(candidate) =>
							candidate.sessionId === ref.sessionId &&
							(ref.threadId === undefined ? candidate.originKind === "main" : candidate.id === ref.threadId),
					);
	if (board === undefined || thread === undefined) return null;
	const threadId = thread.id;
	const grouping = board.groups.find((candidate) => candidate.id === thread.groupingId);
	return (
		<>
			<MenuChoice
				label="Status"
				mark={<StatusIcon status={thread.status} />}
				value={isManual(thread.status) ? thread.status : undefined}
				current={STATUS[thread.status].label}
				options={MANUAL_STATUSES.map((value) => ({
					value,
					label: STATUS[value].label,
					mark: <StatusIcon status={value} />,
				}))}
				onChange={(next) => void status({ payload: { threadId, status: next } }).catch(failed)}
			/>
			<MenuChoice
				label="Priority"
				mark={<PriorityIcon priority={thread.priority} />}
				value={String(thread.priority)}
				current={PRIORITY[thread.priority].label}
				options={PRIORITIES.map((value: Priority) => ({
					value: String(value),
					label: PRIORITY[value].label,
					mark: <PriorityIcon priority={value} />,
				}))}
				onChange={(next) => void priority({ payload: { threadId, priority: Number(next) } }).catch(failed)}
			/>
			<MenuChoice
				label="Group"
				mark={<Dot color={grouping?.color ?? null} />}
				value={thread.groupingId ?? "none"}
				current={grouping?.name ?? "—"}
				options={[
					...board.groups.map((candidate) => ({
						value: candidate.id,
						label: candidate.name,
						mark: <Dot color={candidate.color} />,
					})),
					{ value: "none", label: "No Group", mark: <Dot color={null} /> },
				]}
				onChange={(next) =>
					void group({ payload: { threadId, groupingId: next === "none" ? null : next } }).catch(failed)
				}
			/>
			<MenuChoice
				label="Color"
				mark={<Dot color={thread.color} />}
				value={thread.color ?? undefined}
				current={thread.color === null ? "—" : colorName(thread.color)}
				options={COLORS.map(({ name, hex }) => ({ value: hex, label: name, mark: <Dot color={hex} /> }))}
				onChange={(next) => void color({ payload: { threadId, color: next } }).catch(failed)}
				after={
					thread.color === null ? undefined : (
						<MenuItem
							className={MENU_ROW}
							onSelect={() => void color({ payload: { threadId, color: null } }).catch(failed)}
						>
							<Dot color={null} />
							Remove
						</MenuItem>
					)
				}
			/>
		</>
	);
}
