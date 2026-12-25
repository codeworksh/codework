import { Badge, Button, MiddleTruncate, Popover, PopoverContent, PopoverTrigger } from "@codeworksh/ui";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { Box, EyeOff } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import { skillsAtom } from "../widgets/session/skills";

export { draftFromPrompt, extractPrompt, isDraftEmpty, splitSkillMentions } from "./draft";

export interface SkillOption {
	readonly name: string;
	readonly description: string;
	readonly hidden: boolean;
}

const emptySkills: ReadonlyArray<SkillOption> = [];
const emptySpacesAtom = Atom.make(AsyncResult.initial<ReadonlyArray<never>, never>());

/**
 * Returns the cached skills for a project's space without waking stopped sandboxes.
 * Prefers the exact `spaceId` when provided, otherwise the primary checkout (or first space with skills).
 */
export function useSpaceSkills(
	machineId: string | undefined,
	projectId: string | undefined,
	spaceId?: string,
): ReadonlyArray<SkillOption> {
	const atom = useMemo(
		() => (machineId && projectId ? skillsAtom(`${machineId}/${projectId}`) : emptySpacesAtom),
		[machineId, projectId],
	);
	const result = useAtomValue(atom);
	return useMemo(() => {
		if (!AsyncResult.isSuccess(result) || result.value.length === 0) return emptySkills;
		const spaces = result.value;
		const chosen =
			(spaceId !== undefined ? spaces.find((entry) => entry.space.id === spaceId) : undefined) ??
			spaces.find((entry) => entry.space.kind === "primary" && (entry.skills?.length ?? 0) > 0) ??
			spaces.find((entry) => (entry.skills?.length ?? 0) > 0);
		return chosen?.skills ?? emptySkills;
	}, [result, spaceId]);
}

/** Ranks skills by name prefix, name substring, then description substring. */
export function filterSkills(skills: ReadonlyArray<SkillOption>, rawQuery: string): ReadonlyArray<SkillOption> {
	const query = rawQuery.trim().toLowerCase();
	if (query === "") return skills;
	const prefix: SkillOption[] = [];
	const nameMatch: SkillOption[] = [];
	const descMatch: SkillOption[] = [];
	for (const skill of skills) {
		const name = skill.name.toLowerCase();
		if (name.startsWith(query)) prefix.push(skill);
		else if (name.includes(query)) nameMatch.push(skill);
		else if (skill.description.toLowerCase().includes(query)) descMatch.push(skill);
	}
	return [...prefix, ...nameMatch, ...descMatch];
}

const skillBadgeClass =
	"mx-0.5 inline-flex h-5.5 max-w-[240px] items-center gap-1 rounded-md border border-border bg-background px-1.5 text-xs leading-none font-medium whitespace-nowrap text-foreground align-middle shadow-2xs not-dark:bg-clip-padding dark:bg-input/80";

function SkillBadge({
	name,
	hidden = false,
	interactive = false,
	className,
}: {
	readonly name: string;
	readonly hidden?: boolean;
	readonly interactive?: boolean;
	readonly className?: string;
}) {
	return (
		<span
			className={cn(
				skillBadgeClass,
				hidden && "border-dashed text-muted-foreground",
				interactive &&
					"cursor-pointer transition-colors duration-150 hover:border-foreground/40 hover:bg-accent/60",
				className,
			)}
		>
			<Box className="size-3 shrink-0 text-muted-foreground" aria-hidden />
			<MiddleTruncate value={name} className="min-w-0" />
		</span>
	);
}

export function SkillInspectPopover({
	skill,
	name,
	trigger,
	onViewInstructions,
}: {
	readonly skill: SkillOption | undefined;
	readonly name: string;
	readonly trigger?: ReactNode;
	readonly onViewInstructions?: () => void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				{trigger ?? (
					<button
						type="button"
						className="inline rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						<SkillBadge name={name} hidden={skill?.hidden === true} interactive />
					</button>
				)}
			</PopoverTrigger>
			<PopoverContent align="start" side="bottom" className="w-80 p-3">
				<div className="flex items-start justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5">
						<Box className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
						<span className="truncate text-xs font-semibold text-foreground">{name}</span>
					</div>
					{skill?.hidden === true && (
						<Badge variant="secondary" size="sm">
							<EyeOff className="size-2.5" aria-hidden />
							Manual
						</Badge>
					)}
				</div>
				<p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
					{skill?.description ?? "Attached skill."}
				</p>
				{onViewInstructions !== undefined && (
					<div className="mt-2.5 flex justify-end border-t border-border pt-2">
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={() => {
								setOpen(false);
								onViewInstructions();
							}}
						>
							View instructions
						</Button>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
