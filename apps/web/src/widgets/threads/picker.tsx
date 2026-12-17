import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandShortcut,
	Popover,
	PopoverContent,
} from "@codeworksh/ui";
import { Plus } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { MENU_ROW, MenuCheck } from "@/components/menu";

/** Rows as the menus' are: dense, 13px, one height. */
const PICKER_ROW = `${MENU_ROW} min-h-7 rounded-sm px-2 py-1`;
const CREATE_VALUE = "__create__";

export interface Option {
	readonly value: string;
	readonly label: string;
	readonly mark: ReactNode;
}

/**
 * The list's one picker, as Linear's: a search field, then the options, the current one checked.
 * It opens at `anchor`, the row button it belongs to, so no row mounts a popover of its own. With
 * `digits`, 1-9 pick while the field is empty; with `onCreate`, a name no option has offers to
 * create it.
 */
export function Picker({
	anchor,
	placeholder,
	value,
	options,
	heading,
	onPick,
	onCreate,
	digits = false,
	instant = false,
	onClose,
}: {
	readonly anchor: HTMLElement;
	readonly placeholder: string;
	readonly value: string;
	readonly options: ReadonlyArray<Option>;
	readonly heading?: string | undefined;
	readonly onPick: (value: string) => void;
	readonly onCreate?: { readonly noun: string; readonly create: (name: string) => void } | undefined;
	readonly digits?: boolean;
	/** Skip the enter transition (e.g. when opened by a keyboard shortcut). */
	readonly instant?: boolean;
	readonly onClose: () => void;
}) {
	const [search, setSearch] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	// Focus without scrolling: native autoFocus can scroll an ancestor container before showPopover() promotes to top layer.
	useLayoutEffect(() => {
		inputRef.current?.focus({ preventScroll: true });
	}, []);
	const name = search.trim();
	const creatable =
		onCreate !== undefined &&
		name !== "" &&
		!options.some((option) => option.label.toLowerCase() === name.toLowerCase());
	const create = () => {
		onCreate?.create(name);
		onClose();
	};
	const pick = (option: Option) => {
		if (option.value !== value) onPick(option.value);
		onClose();
	};
	return (
		<Popover open onOpenChange={(open) => !open && onClose()}>
			<PopoverContent
				anchor={anchor}
				align="start"
				finalFocus="none"
				data-instant={instant ? "" : undefined}
				className="w-52 overflow-hidden p-0 transition-[opacity,scale] duration-150 ease-out data-starting-style:scale-[0.96] data-starting-style:opacity-0 data-ending-style:scale-[0.96] data-ending-style:opacity-0 data-ending-style:duration-100 data-instant:transition-none motion-reduce:transition-none"
				onMouseDown={(event) => event.stopPropagation()}
			>
				<Command
					loop
					query={search}
					onQueryChange={setSearch}
					filter={(item, query) => {
						if (item.value === CREATE_VALUE) return true;
						const q = query.trim().toLowerCase();
						if (q === "") return true;
						return (item.label ?? item.value).toLowerCase().includes(q);
					}}
				>
					<CommandInput
						ref={inputRef}
						placeholder={placeholder}
						aria-label={placeholder}
						onKeyDown={(event) => {
							const option =
								digits && search === "" && /^[1-9]$/.test(event.key)
									? options[Number(event.key) - 1]
									: undefined;
							if (option === undefined) return;
							event.preventDefault();
							pick(option);
						}}
						className="h-9 text-[13px]"
					/>
					<CommandList className="p-1 scroll-py-1 [scrollbar-color:var(--cw-scrollbar)_transparent]">
						<CommandEmpty className="py-4 text-center text-xs text-ink-muted">No Results</CommandEmpty>
						<CommandGroup heading={heading}>
							{options.map((option, index) => (
								<CommandItem
									key={option.value}
									value={option.value}
									label={option.label}
									onSelect={() => pick(option)}
									className={PICKER_ROW}
								>
									<span className="grid size-[15px] shrink-0 place-items-center">{option.mark}</span>
									<span className="truncate">{option.label}</span>
									{option.value === value && <MenuCheck />}
									{digits && index < 9 && (
										<CommandShortcut
											className={option.value === value ? "ml-1.5 tabular-nums" : "tabular-nums"}
										>
											{index + 1}
										</CommandShortcut>
									)}
								</CommandItem>
							))}
						</CommandGroup>
						{creatable && (
							<CommandGroup>
								<CommandItem
									value={CREATE_VALUE}
									label={`Create ${onCreate.noun} ${name}`}
									onSelect={create}
									className={PICKER_ROW}
								>
									<span className="grid size-[15px] shrink-0 place-items-center">
										<Plus aria-hidden />
									</span>
									<span className="truncate">
										Create {onCreate.noun} <span className="text-ink-muted">“{name}”</span>
									</span>
								</CommandItem>
							</CommandGroup>
						)}
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}
