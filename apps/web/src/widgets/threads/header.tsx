import { ChevronRight, GripVertical, Ellipsis, Palette, Pencil, Trash2 } from "lucide-react";
import { useAtomSet } from "@effect/atom-react";
import type { Grouping } from "@codeworksh/contract";
import type { DragEvent, ReactNode } from "react";

import { MENU_ROW, MenuChoice } from "@/components/menu";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@codeworksh/ui";
import { failed } from "./common";
import { deleteGroup, updateGroup } from "./data";
import { COLORS, Dot, PRIORITY, PriorityIcon, STATUS, StatusIcon } from "./marks";
import type { Section } from "./options";

/** What a section is called and how it is marked. */
export const heading = (section: Section, groups: ReadonlyMap<string, Grouping>): { name: string; mark: ReactNode } => {
	const list = section.list;
	if (list === undefined) return { name: "Threads", mark: null };
	if (list._tag === "Status") return { name: STATUS[list.status].label, mark: <StatusIcon status={list.status} /> };
	if (list._tag === "Priority")
		return { name: PRIORITY[list.priority].label, mark: <PriorityIcon priority={list.priority} /> };
	const group = list.groupingId === null ? undefined : groups.get(list.groupingId);
	return { name: group?.name ?? "No Group", mark: <Dot color={group?.color ?? null} /> };
};

export function SectionHeader({
	section,
	groups,
	collapsed,
	onCollapse,
	renaming,
	onRename,
	onRenamed,
	onDragStart,
	onDragOver,
	onDrop,
}: {
	readonly section: Section;
	readonly groups: ReadonlyMap<string, Grouping>;
	readonly collapsed: boolean;
	readonly onCollapse: () => void;
	readonly renaming: string | undefined;
	readonly onRename: (groupingId: string) => void;
	readonly onRenamed: () => void;
	readonly onDragStart: () => void;
	readonly onDragOver: (event: DragEvent) => void;
	readonly onDrop: (event: DragEvent) => void;
}) {
	const update = useAtomSet(updateGroup, { mode: "promise" });
	const remove = useAtomSet(deleteGroup, { mode: "promise" });
	const { name, mark } = heading(section, groups);
	const list = section.list;
	const group = list?._tag === "Grouping" && list.groupingId !== null ? groups.get(list.groupingId) : undefined;
	const rename = (value: string) => {
		onRenamed();
		if (group !== undefined && value.trim() !== "" && value.trim() !== group.name)
			void update({ payload: { groupingId: group.id, name: value } }).catch(failed);
	};
	return (
		<div
			draggable={group !== undefined && renaming !== group.id}
			onDragStart={(event) => {
				event.dataTransfer.effectAllowed = "move";
				onDragStart();
			}}
			onDragOver={onDragOver}
			onDrop={onDrop}
			className="group/header sticky top-0 z-20 flex h-9 items-center gap-2 border-b border-edge/50 bg-[color-mix(in_oklab,var(--color-frame),var(--color-ink)_4%)] pr-2 pl-1 text-xs font-medium"
		>
			<button
				type="button"
				tabIndex={-1}
				aria-label={collapsed ? `Expand ${name}` : `Collapse ${name}`}
				aria-expanded={!collapsed}
				onClick={onCollapse}
				className="grid size-7 place-items-center rounded-md text-ink-muted transition-[background-color,color] duration-150 ease-out hover:bg-ink/8 hover:text-ink"
			>
				<ChevronRight
					className={`size-3.5 transition-transform duration-150 ease-out ${collapsed ? "" : "rotate-90"}`}
					aria-hidden
				/>
			</button>
			{mark}
			{group !== undefined && renaming === group.id ? (
				<input
					// A new or renamed group is named at once. Focused a frame after mount: picked from its menu,
					// the field appears while the closing menu still holds focus.
					ref={(input) => {
						if (input !== null)
							requestAnimationFrame(() => {
								input.focus();
								input.select();
							});
					}}
					defaultValue={group.name}
					aria-label="Group name"
					onBlur={(event) => {
						if (event.currentTarget.dataset.cancelled === "true") return;
						rename(event.currentTarget.value);
					}}
					onKeyDown={(event) => {
						event.stopPropagation();
						if (event.key === "Enter") event.currentTarget.blur();
						if (event.key === "Escape") {
							event.currentTarget.dataset.cancelled = "true";
							onRenamed();
						}
					}}
					className="min-w-0 rounded-sm bg-ink/5 px-1 outline-none focus-visible:ring-1 focus-visible:ring-ring"
				/>
			) : (
				<span className="truncate" onDoubleClick={() => group !== undefined && onRename(group.id)}>
					{name}
				</span>
			)}
			<span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-sm bg-selection px-1.5 text-2xs leading-none text-ink-muted tabular-nums">
				{section.threads.length}
			</span>
			{group !== undefined && (
				<>
					<GripVertical
						strokeWidth={2.25}
						className="ml-auto size-3.5 cursor-grab text-ink-muted opacity-0 transition-opacity duration-150 ease-out group-hover/header:opacity-100"
						aria-hidden
					/>
					<Menu>
						<MenuTrigger
							aria-label={`${group.name} actions`}
							className="grid size-7 place-items-center rounded-md text-ink-muted opacity-0 transition-[opacity,background-color,color] duration-150 ease-out group-hover/header:opacity-100 hover:bg-ink/8 hover:text-ink focus-visible:opacity-100 data-open:opacity-100 data-open:bg-ink/8 data-open:text-ink"
						>
							<Ellipsis className="size-3.5" aria-hidden />
						</MenuTrigger>
						<MenuContent
							align="end"
							className="min-w-40"
							// Rename opens a field that takes focus; the menu must not take it back as it closes.
							finalFocus="none"
						>
							<MenuItem className={MENU_ROW} onSelect={() => onRename(group.id)}>
								<Pencil aria-hidden />
								Rename
							</MenuItem>
							<MenuChoice
								label="Color"
								mark={<Palette aria-hidden />}
								value={group.color ?? undefined}
								options={COLORS.map(({ name, hex }) => ({
									value: hex,
									label: name,
									mark: <Dot color={hex} />,
								}))}
								onChange={(color) => void update({ payload: { groupingId: group.id, color } }).catch(failed)}
								after={
									group.color === null ? undefined : (
										<MenuItem
											className={MENU_ROW}
											onSelect={() =>
												void update({ payload: { groupingId: group.id, color: null } }).catch(failed)
											}
										>
											<Dot color={null} />
											Remove
										</MenuItem>
									)
								}
							/>
							{/* Apart from the rest, so a delete is never one row away from a rename. */}
							<MenuSeparator />
							<MenuItem
								variant="destructive"
								className={MENU_ROW}
								onSelect={() => void remove({ payload: { groupingId: group.id } }).catch(failed)}
							>
								<Trash2 aria-hidden />
								Delete
							</MenuItem>
						</MenuContent>
					</Menu>
				</>
			)}
		</div>
	);
}
