import { Relay } from "@codeworksh/schema/relay";
import {
	Button,
	cn,
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandShortcut,
	Dialog,
	DialogBackdrop,
	DialogContent,
	DialogTitle,
	Input,
	Kbd,
} from "@codeworksh/ui";
import { useRegistry, useShell } from "@codeworksh/widget/view";
import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
	ArrowLeft,
	Check,
	ChevronRight,
	Folder,
	MessageSquare,
	Monitor,
	Moon,
	Palette as PaletteIcon,
	Plus,
	Search,
	Sun,
} from "lucide-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { type MachineEntry, useStartMachine } from "@/components/machine";
import { workspaceAtom } from "../kernel/relay";
import { defaultMachineIdAtom } from "../kernel/servers";
import { machineAtom, type Place, placeAtom } from "../landing/place";
import { captureFocusTarget, restoreFocusTarget, useModalPresence } from "../lib/focus";
import { search as searchSettings } from "../settings/sections";
import {
	COLOR_SCHEMES,
	colorSchemeAtom,
	type ColorSchemeId,
	resolveColorScheme,
	resolvedThemeAtom,
	SKINS,
	skinAtom,
} from "../theme";
import { sessionAddress } from "../widgets/session/address";
import { projectsAtom } from "../widgets/session/projects";
import { Ago } from "../widgets/time";
import { appPromptAtom, type PendingPrompt } from "./interact";
import { formatShortcut } from "./shortcuts";
import { AddProject, type View } from "./sources";
import { NEWTAB_ADDRESS } from "./store";
import { Swatch } from "./swatch";

const PALETTE_LIST = "max-h-none min-h-0 flex-1";

const ADD_PROJECT = "projects:add";
const APPEARANCE_SUBMENU = "appearance:menu";
const RECENT_SESSION_LIMIT = 6;
const RECENT_PROJECT_LIMIT = 3;

type PaletteView = View | { readonly kind: "appearance" };

type FolderPlace = Extract<Place, { kind: "folder" }>;

export const paletteAtom = Atom.make<{
	readonly open: boolean;
	readonly stack: ReadonlyArray<{ readonly view: PaletteView; readonly query: string }>;
	readonly machine?: MachineEntry | undefined;
	readonly onProjectPicked?: ((place: FolderPlace) => void) | undefined;
}>({
	open: false,
	stack: [],
}).pipe(Atom.keepAlive);

/** Opens the palette directly at Add Project's sources step. */
export function useAddProject(onProjectPicked?: (place: FolderPlace) => void) {
	const setPalette = useAtomSet(paletteAtom);
	const { machine } = useStartMachine();
	return () =>
		setPalette({
			open: true,
			stack: [{ view: { kind: "sources" }, query: "" }],
			machine,
			onProjectPicked,
		});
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
			<DialogContent className="w-full max-w-md gap-0 overflow-hidden p-0 tabular-nums">
				<div className="flex flex-col gap-1.5 px-5 pt-5 pb-3.5">
					<DialogTitle className="text-[15px] leading-snug font-semibold tracking-tight text-balance wrap-anywhere">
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
						className="flex flex-col"
						onSubmit={(e) => {
							e.preventDefault();
							prompt.resolve({ ok: true, value: text });
						}}
					>
						<div className="px-5 pb-4">
							<Input
								aria-label={prompt.options.title}
								autoFocus
								value={text}
								placeholder={prompt.options.placeholder}
								onValueChange={(next) => setText(next)}
							/>
						</div>
						<div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge bg-muted/35 px-5 py-3">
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
								<Button type="button" size="sm" variant="outline" onClick={dismiss}>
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
					<div className="flex flex-wrap items-center justify-end gap-2 border-t border-edge bg-muted/35 px-5 py-3">
						<Button
							ref={cancelRef}
							type="button"
							size="sm"
							variant="outline"
							onClick={() => prompt.resolve({ ok: true, value: false })}
						>
							{prompt.options.cancel ?? "Cancel"}
						</Button>
						<Button
							type="button"
							size="sm"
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
						<div className="border-y border-edge px-3.5">
							<div className="flex items-center gap-2.5">
								<Search
									size={14}
									className="pointer-events-none shrink-0 text-ink-muted select-none"
									aria-hidden
								/>
								<input
									type="search"
									aria-label={prompt.options.title}
									autoFocus={
										typeof window === "undefined" ||
										typeof window.matchMedia !== "function" ||
										!window.matchMedia("(pointer: coarse)").matches
									}
									autoComplete="off"
									autoCorrect="off"
									autoCapitalize="none"
									spellCheck={false}
									data-1p-ignore=""
									data-lpignore="true"
									value={text}
									placeholder={prompt.options.placeholder ?? "Filter options…"}
									onChange={(e) => {
										setText(e.currentTarget.value);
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
									className="h-10 min-w-0 flex-1 border-0 bg-transparent text-base text-ink outline-none placeholder:text-ink-muted sm:text-ui [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
								/>
							</div>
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
									Math.max(VIRTUAL_ROW_HEIGHT * 2, normalizedItems.length * VIRTUAL_ROW_HEIGHT + 12),
								),
							}}
							aria-label={prompt.options.title}
							className="relative overflow-y-auto overscroll-contain p-1.5 [scrollbar-color:var(--cw-scrollbar)_transparent]"
						>
							{normalizedItems.length === 0 ? (
								<div className="flex h-full items-center justify-center px-4 text-center text-ui text-ink-muted">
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
														"flex items-center justify-between gap-3 rounded-md px-3 text-left text-ui transition-[background-color,color] duration-150 ease-out outline-none",
														idx === activeIdx ? "bg-selection text-ink" : "text-ink-secondary",
													)}
												>
													<div className="min-w-0 flex-1">
														<div className="truncate font-medium">{item.title}</div>
														{item.subtitle && (
															<div className="truncate text-xs text-ink-muted">{item.subtitle}</div>
														)}
													</div>
													{item.detail && (
														<span className="shrink-0 font-mono text-2xs text-ink-muted">
															{item.detail}
														</span>
													)}
													{prompt.options.multiple && (
														<span
															aria-hidden
															className={cn(
																"grid size-4 shrink-0 place-items-center rounded-sm border transition-[background-color,border-color,color] duration-150 ease-out",
																checked
																	? "border-primary bg-primary text-primary-foreground"
																	: "border-edge bg-transparent",
															)}
														>
															{checked && <Check size={11} strokeWidth={2.5} />}
														</span>
													)}
												</button>
											);
										});
									})()}
								</div>
							)}
						</div>

						<div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge bg-muted/35 px-4 py-2.5">
							<span className="text-2xs text-ink-muted">
								{prompt.options.multiple ? `${selected.size} selected` : "↑↓ Navigate · ↵ Select"}
							</span>
							<div className="flex items-center gap-2">
								{prompt.options.allowOther && text.trim() !== "" && (
									<Button
										size="sm"
										variant="secondary"
										onClick={() => prompt.resolve({ ok: true, value: { text: text.trim() } })}
									>
										Use “{text.trim()}”
									</Button>
								)}
								<Button size="sm" variant="outline" onClick={dismiss}>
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
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}

function SchemeIcon({ scheme }: { readonly scheme: ColorSchemeId }) {
	if (scheme === "light") return <Sun size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />;
	if (scheme === "dark") return <Moon size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />;
	return <Monitor size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />;
}

function claimDialogInputFocus(input: HTMLInputElement | null) {
	if (input === null || input.disabled) return;
	const active = input.ownerDocument.activeElement;
	const dialog = input.closest<HTMLElement>('[role="dialog"], [data-slot="dialog-content"]');
	if (active === null || active === input.ownerDocument.body || dialog?.contains(active)) {
		input.focus();
	}
}

function PaletteFooter({
	items,
}: {
	readonly items: ReadonlyArray<{ readonly keys: readonly string[]; readonly label: string }>;
}) {
	return (
		<div className="flex shrink-0 items-center justify-between gap-3 border-t border-edge bg-muted/35 px-3.5 py-2 text-2xs text-ink-muted">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				{items.slice(0, -1).map((item) => (
					<span key={item.label} className="inline-flex items-center gap-1">
						<span className="inline-flex items-center gap-0.5">
							{item.keys.map((key) => (
								<Kbd key={key} className="h-4 min-w-4 bg-frame-top py-px text-3xs">
									{key}
								</Kbd>
							))}
						</span>
						<span>{item.label}</span>
					</span>
				))}
			</div>
			{items.length > 0 && (
				<span className="inline-flex shrink-0 items-center gap-1">
					<span className="inline-flex items-center gap-0.5">
						{items[items.length - 1]!.keys.map((key) => (
							<Kbd key={key} className="h-4 min-w-4 bg-frame-top py-px text-3xs">
								{key}
							</Kbd>
						))}
					</span>
					<span>{items[items.length - 1]!.label}</span>
				</span>
			)}
		</div>
	);
}

function CommandPaletteDialog() {
	const shell = useShell();
	const registry = useRegistry();
	const [{ open, stack, machine, onProjectPicked }, setPalette] = useAtom(paletteAtom);
	const start = useStartMachine().machine;
	const step = stack.at(-1);
	const [savedScheme, setScheme] = useAtom(colorSchemeAtom);
	const [savedSkin, setSkin] = useAtom(skinAtom);
	const resolvedTheme = useAtomValue(resolvedThemeAtom);
	const projectsResult = useAtomValue(projectsAtom);
	const workspaceResult = useAtomValue(workspaceAtom);
	const defaultMachineId = useAtomValue(defaultMachineIdAtom);
	const setMachine = useAtomSet(machineAtom);
	const setPlace = useAtomSet(placeAtom);
	const [rootQuery, setRootQuery] = useState("");
	const deferredQuery = useDeferredValue(rootQuery);
	const searching = deferredQuery.trim() !== "";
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
	const { groups, openSettingsCmd } = useMemo(() => {
		const grouped = new Map<string, Array<(typeof commands)[number]>>();
		let openSettings: (typeof commands)[number] | undefined;
		for (const cmd of commands) {
			if (cmd.id === "settings.open") {
				openSettings = cmd;
				continue;
			}
			// Individual settings sections come from `searchSettings` below with richer keywords and one unified group.
			if (cmd.id.startsWith("settings.")) continue;
			const group = cmd.group ?? "Commands";
			const list = grouped.get(group) ?? [];
			list.push(cmd);
			grouped.set(group, list);
		}
		return { groups: [...grouped.entries()], openSettingsCmd: openSettings };
	}, [commands]);

	const { allSessions, allProjects } = useMemo(() => {
		if (!AsyncResult.isSuccess(projectsResult)) {
			return { allSessions: [], allProjects: [] };
		}
		const projects = projectsResult.value;
		const sessions = projects
			.flatMap((project) =>
				project.sessions.map((session) => ({
					session,
					projectName: project.name,
					machineName: project.machine.name,
				})),
			)
			.toSorted((a, b) => b.session.updated - a.session.updated);
		const sortedProjects = projects
			.filter((project) => project.onHost)
			.toSorted(
				(a, b) =>
					Math.max(b.created, ...b.sessions.map((s) => s.updated)) -
					Math.max(a.created, ...a.sessions.map((s) => s.updated)),
			);
		return { allSessions: sessions, allProjects: sortedProjects };
	}, [projectsResult]);

	const visibleSessions = searching ? allSessions : allSessions.slice(0, RECENT_SESSION_LIMIT);
	const visibleProjects = searching ? allProjects : allProjects.slice(0, RECENT_PROJECT_LIMIT);

	const settingsItems = useMemo(() => {
		const workspace = AsyncResult.isSuccess(workspaceResult) ? workspaceResult.value : undefined;
		const isShared = workspace !== undefined && !Relay.isPersonalWorkspace(workspace);
		return searchSettings("").filter(
			(section) => (!section.needsWorkspace || workspace !== undefined) && (!section.sharedOnly || isShared),
		);
	}, [workspaceResult]);

	const show = (next: boolean) => {
		if (!next) {
			setRootQuery("");
		}
		setPalette({ open: next, stack: [] });
	};
	const close = () => show(false);

	const push = (view: PaletteView, query = "") => {
		setPalette({
			open,
			stack: [...stack, { view, query }],
			machine: stack.length === 0 ? start : machine,
			onProjectPicked,
		});
	};
	const pop = () => {
		setPalette({ open, stack: stack.slice(0, -1), machine, onProjectPicked });
	};
	const setQuery = (query: string) =>
		setPalette({
			open,
			stack: stack.map((entry, index) => (index === stack.length - 1 ? { ...entry, query } : entry)),
			machine,
			onProjectPicked,
		});

	const run = (action: () => void) => {
		setRootQuery("");
		setPalette({ open: false, stack: [] });
		action();
	};

	const isAddProjectStep = step !== undefined && step.view.kind !== "appearance";
	const fixedHeight = step === undefined || step.view.kind === "browse" || step.view.kind === "destination";
	const savedSchemeName = COLOR_SCHEMES.find((scheme) => scheme.id === savedScheme)?.name ?? "System";

	return (
		<CommandDialog
			open={open}
			onOpenChange={show}
			title={step === undefined ? "Command Palette" : step.view.kind === "appearance" ? "Appearance" : "Add Project"}
			className={cn("cw-palette max-h-[min(26.25rem,76dvh)] tabular-nums", fixedHeight && "h-[min(26.25rem,76dvh)]")}
			command={{
				query: step === undefined ? rootQuery : step.query,
				onQueryChange: (next) => {
					if (step === undefined) setRootQuery(next);
					else if (step.view.kind === "appearance") setQuery(next);
				},
				filter:
					step === undefined || step.view.kind === "sources" || step.view.kind === "appearance" ? "fuzzy" : false,
			}}
		>
			{isAddProjectStep ? (
				<AddProject
					key={stack.length}
					machine={machine}
					onProjectPicked={onProjectPicked}
					step={{ view: step.view as View, query: step.query }}
					setQuery={setQuery}
					push={push}
					pop={pop}
					close={close}
				/>
			) : step?.view.kind === "appearance" ? (
				<>
					<div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-edge bg-muted/30 px-2.5 text-xs">
						<div className="flex min-w-0 items-center gap-1">
							<button
								type="button"
								aria-label="Back"
								title="Back"
								onClick={pop}
								className="relative grid size-6 shrink-0 place-items-center text-ink-muted transition-[background-color,color,transform] duration-100 ease-out before:absolute before:-inset-1 hover:bg-selection hover:text-ink focus-visible:outline-2 focus-visible:outline-ring motion-safe:active:scale-[0.95]"
							>
								<ArrowLeft size={13} aria-hidden />
							</button>
							<span className="truncate text-ink-muted">Command Palette</span>
							<ChevronRight size={11} className="shrink-0 text-ink-muted opacity-60" aria-hidden />
							<span className="truncate font-medium text-ink">Appearance</span>
						</div>
					</div>
					<CommandInput
						ref={claimDialogInputFocus}
						autoFocus
						start={<PaletteIcon size={15} className="shrink-0 text-ink-muted" aria-hidden />}
						aria-label="Search appearance"
						placeholder="Search appearance…"
						onKeyDown={(event) => {
							if (event.key === "Backspace" && step.query === "") {
								event.preventDefault();
								pop();
							}
						}}
					/>
					<CommandList className={PALETTE_LIST}>
						<CommandEmpty>No matching appearance options.</CommandEmpty>
						<CommandGroup heading="Color Scheme">
							{COLOR_SCHEMES.map((scheme) => (
								<CommandItem
									key={scheme.id}
									value={`scheme:${scheme.id}`}
									keywords={["color scheme", "appearance", "mode", scheme.name]}
									onSelect={() => run(() => setScheme(scheme.id))}
								>
									<SchemeIcon scheme={scheme.id} />
									<span className="min-w-0 flex-1 truncate">{scheme.name}</span>
									{scheme.id === savedScheme && (
										<span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-2xs text-ink-muted">
											<span>Current</span>
											<Check size={13} className="text-ink" aria-hidden />
										</span>
									)}
								</CommandItem>
							))}
						</CommandGroup>
						<CommandGroup heading="Theme">
							{SKINS.map((skin) => (
								<CommandItem
									key={skin.id}
									value={`skin:${skin.id}`}
									keywords={["theme", "skin", "design system", skin.name]}
									onSelect={() => run(() => setSkin(skin.id))}
								>
									<Swatch theme={resolvedTheme} skin={skin.id} />
									<span className="min-w-0 flex-1 truncate">{skin.name}</span>
									{skin.id === savedSkin && (
										<span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-2xs text-ink-muted">
											<span>Current</span>
											<Check size={13} className="text-ink" aria-hidden />
										</span>
									)}
								</CommandItem>
							))}
						</CommandGroup>
					</CommandList>
					<PaletteFooter
						items={[
							{ keys: ["↑", "↓"], label: "Navigate" },
							{ keys: ["↵"], label: "Select" },
							{ keys: ["⌫"], label: "Back" },
							{ keys: ["Esc"], label: "Close" },
						]}
					/>
				</>
			) : (
				<>
					<CommandInput
						ref={claimDialogInputFocus}
						autoFocus
						start={<Search size={15} className="shrink-0 text-ink-muted" aria-hidden />}
						aria-label="Search commands, sessions, projects, or settings"
						placeholder="Search commands, sessions, projects, or settings…"
					/>
					<CommandList className={PALETTE_LIST}>
						<CommandEmpty>No matching commands, sessions, or projects.</CommandEmpty>
						{visibleSessions.length > 0 && (
							<CommandGroup heading={searching ? "Sessions" : "Recent Sessions"}>
								{visibleSessions.map(({ session, projectName, machineName }) => (
									<CommandItem
										key={session.id}
										value={`session:${session.id}`}
										keywords={[session.title, projectName, machineName, "session"]}
										onSelect={() => run(() => shell.open(sessionAddress(session.id), { focus: true }))}
									>
										<MessageSquare size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
										<span className="min-w-0 flex-1 truncate">{session.title}</span>
										<span className="max-w-[30%] shrink-0 truncate text-xs text-ink-muted">
											{projectName}
										</span>
										<span className="min-w-7 shrink-0 text-right text-2xs text-ink-muted tabular-nums">
											<Ago time={session.updated} />
										</span>
									</CommandItem>
								))}
							</CommandGroup>
						)}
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
												<Icon size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
											)}
											<span className="min-w-0 flex-1 truncate">{cmd.title}</span>
											{cmd.shortcut !== undefined && (
												<CommandShortcut>{formatShortcut(cmd.shortcut)}</CommandShortcut>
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
								<Plus size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
								<span className="min-w-0 flex-1 truncate">Add Project…</span>
								<ChevronRight size={13} className="ml-auto shrink-0 text-ink-muted opacity-65" aria-hidden />
							</CommandItem>
							{visibleProjects.map((project) => (
								<CommandItem
									key={project.id}
									value={`project:${project.id}`}
									keywords={[project.name, project.path, project.machine.name, "project", "new session"]}
									onSelect={() =>
										run(() => {
											setMachine(project.machine.id === defaultMachineId ? undefined : project.machine.id);
											setPlace({
												kind: "folder",
												path: project.path,
												name: project.name,
												machineId: project.machine.id,
											});
											shell.open(`${NEWTAB_ADDRESS}?project=${encodeURIComponent(project.path)}`, {
												where: "tab",
												focus: true,
											});
										})
									}
								>
									<Folder size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
									<span className="min-w-0 flex-1 truncate">{project.name}</span>
									<span className="shrink-0 text-xs text-ink-muted">New Session</span>
								</CommandItem>
							))}
						</CommandGroup>
						<CommandGroup heading="Appearance">
							<CommandItem
								value={APPEARANCE_SUBMENU}
								keywords={["appearance", "color scheme", "theme", "light", "dark", "system", "mode"]}
								onSelect={() => push({ kind: "appearance" })}
							>
								<SchemeIcon scheme={savedScheme} />
								<span className="min-w-0 flex-1 truncate">Change Appearance</span>
								<span className="shrink-0 text-xs text-ink-muted">{savedSchemeName}</span>
								<ChevronRight size={13} className="ml-1 shrink-0 text-ink-muted opacity-65" aria-hidden />
							</CommandItem>
							{searching &&
								COLOR_SCHEMES.map((scheme) => (
									<CommandItem
										key={scheme.id}
										value={`scheme:${scheme.id}`}
										keywords={["color scheme", "appearance", "mode", scheme.name]}
										onSelect={() => run(() => setScheme(scheme.id))}
									>
										<Swatch theme={resolveColorScheme(scheme.id)} skin={savedSkin} />
										<span className="text-ink-muted">Color scheme</span>
										<ChevronRight
											size={12}
											className="-mx-1 shrink-0 text-ink-muted opacity-65"
											aria-hidden
										/>
										<span>{scheme.name}</span>
										{scheme.id === savedScheme && (
											<Check
												size={14}
												className="ml-auto shrink-0 text-ink"
												aria-label="Current color scheme"
											/>
										)}
									</CommandItem>
								))}
						</CommandGroup>
						{(openSettingsCmd !== undefined || (searching && settingsItems.length > 0)) && (
							<CommandGroup heading="Settings">
								{openSettingsCmd !== undefined &&
									(() => {
										const Icon = openSettingsCmd.icon;
										return (
											<CommandItem
												key={openSettingsCmd.id}
												value={openSettingsCmd.id}
												keywords={[openSettingsCmd.title, "preferences", "settings"]}
												onSelect={() => run(() => void openSettingsCmd.run())}
											>
												{Icon !== undefined && (
													<Icon size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
												)}
												<span className="min-w-0 flex-1 truncate">{openSettingsCmd.title}</span>
												{openSettingsCmd.shortcut !== undefined && (
													<CommandShortcut>{formatShortcut(openSettingsCmd.shortcut)}</CommandShortcut>
												)}
											</CommandItem>
										);
									})()}
								{searching &&
									settingsItems.map((section) => {
										const Icon = section.icon;
										return (
											<CommandItem
												key={section.id}
												value={`settings:${section.id}`}
												keywords={[section.label, section.group, "settings", ...section.keywords]}
												onSelect={() => run(() => shell.open(section.address, { focus: true }))}
											>
												<Icon size={14} className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
												<span className="min-w-0 flex-1 truncate">{section.label}</span>
												<span className="ml-auto shrink-0 text-xs text-ink-muted">{section.group}</span>
											</CommandItem>
										);
									})}
							</CommandGroup>
						)}
					</CommandList>
					<PaletteFooter
						items={[
							{ keys: ["↑", "↓"], label: "Navigate" },
							{ keys: ["↵"], label: "Select" },
							{ keys: ["Esc"], label: "Close" },
						]}
					/>
				</>
			)}
		</CommandDialog>
	);
}
