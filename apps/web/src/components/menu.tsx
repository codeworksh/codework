import type { ReactNode } from "react";

import { MenuItem, MenuSeparator, MenuSub, MenuSubContent, MenuSubTrigger } from "@codeworksh/ui";
import { Check } from "lucide-react";

/** Menu rows read as an OS menu's: 13px text and a 15px leading mark. */
export const MENU_ROW = "text-[13px] [&_svg:not([class*='size-'])]:size-[15px]";

/** Options named with an icon, as `MenuChoice` takes them: each icon drawn as its mark. */
export const marked = <A extends string>(
	options: ReadonlyArray<{ readonly value: A; readonly label: string; readonly icon: typeof Check }>,
) => options.map(({ icon: Icon, ...option }) => ({ ...option, mark: <Icon aria-hidden /> }));

/** The current pick of a list, at the end of its row. */
export function MenuCheck() {
	return <Check strokeWidth={2.25} className="ml-auto size-3.5" aria-label="Current" />;
}

/**
 * One choice of a menu: its mark and name, opening its picks beside it with the current one checked.
 * `current` names the pick on the row itself, before the chevron. `after` holds actions rather than
 * picks, such as clearing it, below a separator.
 */
export function MenuChoice<A extends string>({
	label,
	mark,
	value,
	current,
	options,
	onChange,
	after,
}: {
	readonly label: string;
	readonly mark: ReactNode;
	readonly value: A | undefined;
	readonly current?: string | undefined;
	readonly options: ReadonlyArray<{ readonly value: A; readonly label: string; readonly mark: ReactNode }>;
	readonly onChange: (value: A) => void;
	readonly after?: ReactNode;
}) {
	return (
		<MenuSub>
			<MenuSubTrigger
				className={`${MENU_ROW} [&>svg:last-child]:size-3.5 ${current === undefined ? "" : "[&>svg:last-child]:ml-0"}`}
			>
				{/* One width for every mark, so a dot's label lines up with an icon's. */}
				<span className="grid size-[15px] shrink-0 place-items-center">{mark}</span>
				{label}
				{current !== undefined && (
					<span className="ml-auto max-w-28 truncate pl-4 text-[12px] text-ink-muted">{current}</span>
				)}
			</MenuSubTrigger>
			{/* Shifted up by its padding and border, so its first row lines up with the trigger. */}
			<MenuSubContent alignOffset={-5} className="min-w-40">
				{options.map((option) => (
					<MenuItem
						key={option.value}
						role="menuitemradio"
						aria-checked={option.value === value}
						onSelect={() => onChange(option.value)}
						className={MENU_ROW}
					>
						<span className="grid size-[15px] shrink-0 place-items-center">{option.mark}</span>
						{option.label}
						{option.value === value && <MenuCheck />}
					</MenuItem>
				))}
				{after !== undefined && (
					<>
						<MenuSeparator />
						{after}
					</>
				)}
			</MenuSubContent>
		</MenuSub>
	);
}
