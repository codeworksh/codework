import {
	Button,
	cn,
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	Dialog,
	DialogBackdrop,
	DialogContent,
	DialogTitle,
	Input,
} from "@codeworksh/ui";
import { useRegistry, useShell } from "@codeworksh/widget/view";
import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Check, ChevronRight, FolderPlus, Palette as PaletteIcon, Search } from "lucide-react";
import { Atom } from "effect/reactivity";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { type MachineEntry, useStartMachine } from "@/components/machine";
import { captureFocusTarget, restoreFocusTarget, useModalPresence } from "../lib/focus";
import {
	COLOR_SCHEMES,
	colorSchemeAtom,
	isColorScheme,
	isSkin,
	previewColorScheme,
	previewSkin,
	resolveColorScheme,
	resolvedThemeAtom,
	SKINS,
	skinAtom,
} from "../theme";
import { appPromptAtom, type PendingPrompt } from "./interact";
import { formatShortcut } from "./shortcuts";
import type { View } from "./sources";
import { Swatch } from "./swatch";

const LazyAddProject = lazy(() => import("./sources").then((m) => ({ default: m.AddProject })));
const PALETTE_LIST = "max-h-none min-h-0 flex-1";

const ADD_PROJECT = "projects:add";
const THEME_SETTINGS = "settings:themes";

export const paletteAtom = Atom.make<{
	readonly open: boolean;
	readonly stack: ReadonlyArray<{ readonly view: View; readonly query: string }>;
	readonly machine?: MachineEntry | undefined;
}>({
	open: false,
	stack: [],
}).pipe(Atom.keepAlive);

/** Opens the palette directly at Add Project's sources step. */
export function useAddProject() {
	const setPalette = useAtomSet(paletteAtom);
	const { machine } = useStartMachine();
	return () => setPalette({ open: true, stack: [{ view: { kind: "sources" }, query: "" }], machine });
}

const VIRTUAL_ROW_HEIGHT = 48;
const VIRTUAL_VIEWPORT_HEIGHT = 288;
const VIRTUAL_OVERSCAN = 6;

/**
 * Command Palette (`⌘K`) + Rex app-scoped `interact.input` / `interact.pick` / `interact.confirm` host.
 * Virtualizes `pick` lists up to 2,000 items, disables filtering during `input`, and focuses Cancel
 * by default on `danger: true` confirmations.
 */
export function Palette() {
	const prompt = useAtomValue(appPromptAtom);
	if (prompt !== null) {
		return <PromptPaletteDialog key={prompt.id} prompt={prompt} />;
	}
	return <CommandPaletteDialog />;
}

function PromptPaletteDialog({ prompt }: { readonly prompt: PendingPrompt }) {
	const [text, setText] = useState(() =>
		prompt.kind === "input"
			? (prompt.options.value ?? "")
			: prompt.kind === "pick"
				? (prompt.options.value ?? "")
				: "",
	);
	const [selected, setSelected] = useState<ReadonlySet<string>>(() => {
		const init = new Set<string>();
		if (prompt.kind === "pick") {
			for (const item of prompt.options.items) {
				if (typeof item !== "string" && item.selected) init.add(item.id);
			}
		}
		return init;
	});
	const [activeIdx, setActiveIdx] = useState(0);
	const [scrollTop, setScrollTop] = useState(0);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const listboxRef = useRef<HTMLDivElement>(null);

	useModalPresence(true);

	useLayoutEffect(() => {
		const previous = captureFocusTarget();
		return () => {
			requestAnimationFrame(() => {
				restoreFocusTarget(previous);
			});
		};
	}, []);

	useEffect(() => {
		if (prompt.kind !== "pick") return;
		const el = listboxRef.current;
		if (el === null) return;
		const itemTop = activeIdx * VIRTUAL_ROW_HEIGHT;
		const itemBottom = itemTop + VIRTUAL_ROW_HEIGHT;
		if (itemTop < el.scrollTop) {
			el.scrollTop = itemTop;
		} else if (itemBottom > el.scrollTop + el.clientHeight) {
			el.scrollTop = Math.max(0, itemBottom - el.clientHeight);
		}
	}, [activeIdx, prompt.kind]);

	useEffect(() => {
		if (prompt.kind === "confirm" && prompt.options.danger) {
			requestAnimationFrame(() => cancelRef.current?.focus());
		}
	}, [prompt]);

	const normalizedItems = useMemo(() => {
		if (prompt.kind !== "pick") return [];
		const needle = text.trim().toLowerCase();
		const all = prompt.options.items.map((raw) =>
			typeof raw === "string"
				? { id: raw, title: raw, subtitle: undefined, detail: undefined }
				: { id: raw.id, title: raw.title ?? raw.id, subtitle: raw.subtitle, detail: raw.detail },
		);
		if (needle === "") return all;
		return all.filter(
			(item) =>
				item.title.toLowerCase().includes(needle) ||
				item.id.toLowerCase().includes(needle) ||
				(item.subtitle?.toLowerCase().includes(needle) ?? false),
		);
	}, [prompt, text]);

	const dismiss = () => prompt.resolve({ ok: false, why: "cancelled" });

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) dismiss();
			}}
		>
			<DialogBackdrop />
			<DialogContent className="w-full max-w-lg gap-0 overflow-y-auto p-0 tabular-nums">
				<div className="flex flex-col gap-2 px-5 pt-5">
					<DialogTitle className="text-base font-semibold tracking-tight text-balance wrap-anywhere">
						{prompt.options.title}
					</DialogTitle>
					{prompt.kind === "confirm" && prompt.options.description && (
						<p className="text-ui leading-relaxed text-pretty wrap-anywhere text-ink-muted">
							{prompt.options.description}
						</p>
					)}
				</div>

				{prompt.kind === "input" && (
					<form
						className="flex flex-col gap-4 px-5 pt-3 pb-5"
						onSubmit={(e) => {
							e.preventDefault();
							prompt.resolve({ ok: true, value: text });
						}}
					>
						<Input
							aria-label={prompt.options.title}
							autoFocus
							value={text}
							placeholder={prompt.options.placeholder}
							onValueChange={(next) => setText(next)}
						/>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div>
								{prompt.options.restoreDefault && (
									<Button
										type="button"
										size="sm"
										variant="ghost"
										onClick={() => prompt.resolve({ ok: true, value: prompt.options.restoreDefault!.value })}
									>
										{prompt.options.restoreDefault.label}
									</Button>
								)}
							</div>
							<div className="flex items-center gap-2">
								<Button type="button" size="sm" variant="ghost" onClick={dismiss}>
									Cancel
								</Button>
								<Button type="submit" size="sm" variant="primary">
									{prompt.options.confirm ?? "Confirm"}
								</Button>
							</div>
						</div>
					</form>
				)}

				{prompt.kind === "confirm" && (
					<div className="mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-edge bg-muted/40 px-5 py-3">
						<button
							ref={cancelRef}
							type="button"
							onClick={() => prompt.resolve({ ok: true, value: false })}
							className="h-9 rounded-[var(--cw-radius-md)] border border-[var(--cw-edge)] bg-[var(--cw-selection-subtle)] px-3 text-[13px] font-medium text-[var(--cw-ink)] hover:bg-[var(--cw-selection-hover)] focus-visible:outline-2 focus-visible:outline-[var(--cw-brand)]"
						>
							{prompt.options.cancel ?? "Cancel"}
						</button>
						<Button
							size="default"
							variant={prompt.options.danger ? "destructive" : "primary"}
							autoFocus={!prompt.options.danger}
							onClick={() => prompt.resolve({ ok: true, value: true })}
						>
							{prompt.options.confirm ?? "Confirm"}
						</Button>
					</div>
				)}

				{prompt.kind === "pick" && (
					<div className="flex flex-col">
						<div className="border-b border-edge px-5 pt-3 pb-4">
							<Input
								aria-label={prompt.options.title}
								autoFocus
								value={text}
								placeholder={prompt.options.placeholder ?? "Filter options…"}
								onValueChange={(next) => {
									setText(next);
									setActiveIdx(0);
								}}
								onKeyDown={(e) => {
									if (e.key === "ArrowDown") {
										e.preventDefault();
										setActiveIdx((i) => Math.min(Math.max(0, normalizedItems.length - 1), i + 1));
									} else if (e.key === "ArrowUp") {
										e.preventDefault();
										setActiveIdx((i) => Math.max(0, i - 1));
									} else if (e.key === "Enter") {
										e.preventDefault();
										const hit = normalizedItems[activeIdx];
										if (hit !== undefined && !prompt.options.multiple) {
											prompt.resolve({ ok: true, value: hit.id });
										} else if (prompt.options.allowOther && text.trim() !== "") {
											prompt.resolve({ ok: true, value: { text: text.trim() } });
										}
									}
								}}
							/>
						</div>

						{/* Virtualized viewport (supports up to 2,000 items cleanly) */}
						<div
							ref={listboxRef}
							role="listbox"
							aria-multiselectable={prompt.options.multiple || undefined}
							onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
							style={{
								height: Math.min(
									VIRTUAL_VIEWPORT_HEIGHT,
									Math.max(VIRTUAL_ROW_HEIGHT * 2, normalizedItems.length * VIRTUAL_ROW_HEIGHT + 8),
								),
							}}
							aria-label={prompt.options.title}
							className="relative overflow-y-auto p-1"
						>
							{normalizedItems.length === 0 ? (
								<div className="flex h-full items-center justify-center text-[12.5px] text-[var(--cw-ink-muted)]">
									{prompt.options.allowOther && text.trim() !== ""
										? `Press Enter to use “${text.trim()}”`
										: "No matching items"}
								</div>
							) : (
								<div style={{ height: normalizedItems.length * VIRTUAL_ROW_HEIGHT, position: "relative" }}>
									{(() => {
										const start = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
										const end = Math.min(
											normalizedItems.length,
											Math.ceil((scrollTop + VIRTUAL_VIEWPORT_HEIGHT) / VIRTUAL_ROW_HEIGHT) +
												VIRTUAL_OVERSCAN,
										);
										return normalizedItems.slice(start, end).map((item, offset) => {
											const idx = start + offset;
											const checked = selected.has(item.id);
											return (
												<button
													key={item.id}
													type="button"
													role="option"
													aria-selected={prompt.options.multiple ? checked : idx === activeIdx}
													style={{
														position: "absolute",
														top: idx * VIRTUAL_ROW_HEIGHT,
														left: 0,
														right: 0,
														height: VIRTUAL_ROW_HEIGHT,
													}}
													onMouseEnter={() => setActiveIdx(idx)}
													onClick={() => {
														if (prompt.options.multiple) {
															setSelected((prev) => {
																const next = new Set(prev);
																if (next.has(item.id)) next.delete(item.id);
																else next.add(item.id);
																return next;
															});
														} else {
															prompt.resolve({ ok: true, value: item.id });
														}
													}}
													className={cn(
														"flex flex-wrap items-center justify-between gap-2 rounded-[var(--cw-radius-sm)] px-2.5 text-left text-[13px]",
														idx === activeIdx
															? "bg-[var(--cw-selection-hover)] text-[var(--cw-ink)]"
															: "text-[var(--cw-ink-secondary)]",
													)}
												>
													<div className="min-w-0 flex-1">
														<div className="truncate font-medium">{item.title}</div>
														{item.subtitle && (
															<div className="truncate text-xs text-ink-muted">{item.subtitle}</div>
														)}
													</div>
													{prompt.options.multiple && checked && (
														<Check size={14} className="shrink-0 text-[var(--cw-brand)]" aria-hidden />
													)}
												</button>
											);
										});
									})()}
								</div>
							)}
						</div>

						{(prompt.options.multiple || prompt.options.allowOther) && (
							<div className="flex items-center justify-end gap-2 border-t border-[var(--cw-edge)] p-[var(--cw-space-2)]">
								{prompt.options.allowOther && text.trim() !== "" && (
									<Button
										size="sm"
										variant="secondary"
										onClick={() => prompt.resolve({ ok: true, value: { text: text.trim() } })}
									>
										Use “{text.trim()}”
									</Button>
								)}
								<Button size="sm" variant="ghost" onClick={dismiss}>
									Cancel
								</Button>
								{prompt.options.multiple && (
									<Button
										size="sm"
										variant="primary"
										onClick={() => {
											const ordered = prompt.options.items
												.map((raw) => (typeof raw === "string" ? raw : raw.id))
												.filter((id) => selected.has(id));
											prompt.resolve({ ok: true, value: ordered });
										}}
									>
										{prompt.options.confirm ?? `Confirm (${selected.size})`}
									</Button>
								)}
							</div>
						)}
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}

function CommandPaletteDialog() {
	const shell = useShell();
	const registry = useRegistry();
	const [{ open, stack, machine }, setPalette] = useAtom(paletteAtom);
	const start = useStartMachine().machine;
	const step = stack.at(-1);
	const [savedScheme, setScheme] = useAtom(colorSchemeAtom);
	const [savedSkin, setSkin] = useAtom(skinAtom);
	const resolvedTheme = useAtomValue(resolvedThemeAtom);
	const [value, setValue] = useState<string | null>("");
	const [rootQuery, setRootQuery] = useState("");
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const wasOpenRef = useRef(false);

	useModalPresence(open);

	useLayoutEffect(() => {
		if (open && !wasOpenRef.current) {
			previousFocusRef.current = captureFocusTarget();
		} else if (!open && wasOpenRef.current) {
			const target = previousFocusRef.current;
			previousFocusRef.current = null;
			requestAnimationFrame(() => {
				restoreFocusTarget(target);
			});
		}
		wasOpenRef.current = open;
	}, [open]);

	const commands = registry.commands();
	const groups = useMemo(() => {
		const grouped = new Map<string, Array<(typeof commands)[number]>>();
		for (const cmd of commands) {
			const group = cmd.group ?? "Commands";
			const list = grouped.get(group) ?? [];
			list.push(cmd);
			grouped.set(group, list);
		}
		return [...grouped.entries()];
	}, [commands]);

	const show = (next: boolean) => {
		if (!next) {
			previewColorScheme(savedScheme);
			previewSkin(savedSkin);
			setRootQuery("");
		}
		setPalette({ open: next, stack: [] });
	};
	const close = () => show(false);

	const push = (view: View, query = "") => {
		setValue("");
		setPalette({ open, stack: [...stack, { view, query }], machine: stack.length === 0 ? start : machine });
	};
	const pop = () => {
		setValue(stack.length === 1 ? ADD_PROJECT : "");
		setPalette({ open, stack: stack.slice(0, -1), machine });
	};
	const setQuery = (query: string) =>
		setPalette({
			open,
			stack: stack.map((entry, index) => (index === stack.length - 1 ? { ...entry, query } : entry)),
			machine,
		});

	const run = (action: () => void) => {
		setRootQuery("");
		setPalette({ open: false, stack: [] });
		action();
	};

	return (
		<CommandDialog
			open={open}
			onOpenChange={show}
			title={step === undefined ? "Command Palette" : "Add Project"}
			className={cn(
				"cw-palette max-h-[min(500px,80dvh)] tabular-nums",
				step?.view.kind !== "create" && step?.view.kind !== "remote" && "h-[min(500px,80dvh)]",
			)}
			command={{
				value,
				query: step === undefined ? rootQuery : step.query,
				onQueryChange: (next) => {
					if (step === undefined) setRootQuery(next);
				},
				filter: step === undefined || step.view.kind === "sources" ? "fuzzy" : false,
				onValueChange: (next) => {
					setValue(next);
					if (next !== null && next.startsWith("scheme:")) {
						const id = next.slice("scheme:".length);
						previewColorScheme(isColorScheme(id) ? id : savedScheme);
						previewSkin(savedSkin);
					} else if (next !== null && next.startsWith("skin:")) {
						const id = next.slice("skin:".length);
						previewColorScheme(savedScheme);
						previewSkin(isSkin(id) ? id : savedSkin);
					} else {
						previewColorScheme(savedScheme);
						previewSkin(savedSkin);
					}
				},
			}}
		>
			{step !== undefined ? (
				<Suspense fallback={null}>
					<LazyAddProject
						key={stack.length}
						machine={machine}
						step={step}
						setQuery={setQuery}
						push={push}
						pop={pop}
						close={close}
					/>
				</Suspense>
			) : (
				<>
					<CommandInput
						autoFocus
						start={<Search size={16} className="shrink-0 text-ink-muted" aria-hidden />}
						aria-label="Search commands"
						placeholder="Search commands…"
					/>
					<CommandList className={PALETTE_LIST}>
						<CommandEmpty>No matching commands</CommandEmpty>
						{groups.map(([heading, items]) => (
							<CommandGroup key={heading} heading={heading}>
								{items.map((cmd) => {
									const Icon = cmd.icon;
									return (
										<CommandItem
											key={cmd.id}
											value={cmd.id}
											keywords={[cmd.title, ...(cmd.subtitle ? [cmd.subtitle] : []), heading]}
											onSelect={() => run(() => void cmd.run())}
										>
											{Icon !== undefined && (
												<Icon size={16} className="size-4 shrink-0 text-ink-muted" aria-hidden />
											)}
											<span className="min-w-0 flex-1 truncate">{cmd.title}</span>
											{cmd.shortcut !== undefined && (
												<kbd className="ml-auto shrink-0 font-sans text-xs text-ink-muted">
													{formatShortcut(cmd.shortcut)}
												</kbd>
											)}
										</CommandItem>
									);
								})}
							</CommandGroup>
						))}
						<CommandGroup heading="Projects">
							<CommandItem
								value={ADD_PROJECT}
								keywords={[
									"add project",
									"open project",
									"open folder",
									"new project",
									"folder",
									"directory",
									"browse",
									"clone",
									"repository",
									"github",
								]}
								onSelect={() => push({ kind: "sources" })}
							>
								<FolderPlus size={16} className="size-4 shrink-0 text-ink-muted" aria-hidden />
								Add Project…
							</CommandItem>
						</CommandGroup>
						<CommandGroup heading="Appearance">
							<CommandItem
								value={THEME_SETTINGS}
								keywords={["appearance", "change theme", "colors", "skin", "settings"]}
								onSelect={() => run(() => shell.open("codework://settings/appearance", { focus: true }))}
							>
								<PaletteIcon size={16} className="size-4 shrink-0 text-ink-muted" aria-hidden />
								Appearance Settings…
							</CommandItem>
							{SKINS.map((skin) => (
								<CommandItem
									key={skin.id}
									value={`skin:${skin.id}`}
									keywords={["theme", "skin", "design system", skin.name]}
									onSelect={() => run(() => setSkin(skin.id))}
								>
									<Swatch theme={resolvedTheme} skin={skin.id} />
									<span className="text-ink-muted">Theme</span>
									<ChevronRight className="-mx-1 size-3.5! text-ink-muted" aria-hidden />
									{skin.name}
									{skin.id === savedSkin && (
										<Check className="ml-auto text-ink-muted" aria-label="Current theme" />
									)}
								</CommandItem>
							))}
							{COLOR_SCHEMES.map((scheme) => (
								<CommandItem
									key={scheme.id}
									value={`scheme:${scheme.id}`}
									keywords={["color scheme", "appearance", scheme.name]}
									onSelect={() => run(() => setScheme(scheme.id))}
								>
									<Swatch theme={resolveColorScheme(scheme.id)} skin={savedSkin} />
									<span className="text-ink-muted">Color scheme</span>
									<ChevronRight className="-mx-1 size-3.5! text-ink-muted" aria-hidden />
									{scheme.name}
									{scheme.id === savedScheme && (
										<Check className="ml-auto text-ink-muted" aria-label="Current color scheme" />
									)}
								</CommandItem>
							))}
						</CommandGroup>
					</CommandList>
				</>
			)}
		</CommandDialog>
	);
}
