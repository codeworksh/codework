import {
	createTokenInputController,
	createTriggerMenuController,
	fromText,
	Kbd,
	KbdGroup,
	MiddleTruncate,
	TokenInput,
	TokenInputEditor,
	TokenInputToken,
	TokenInputTokenRemove,
	toText,
	type Token,
	type TokenInputValue,
	type TokenInsert,
	TriggerMenu,
	TriggerMenuContent,
	TriggerMenuEmpty,
	TriggerMenuItem,
	TriggerMenuList,
	type TriggerDefinition,
} from "@codeworksh/ui";
import { isMac } from "@codeworksh/widget/view";
import { ArrowUp, Box, X } from "lucide-react";
import {
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { cn } from "@/lib/utils";
import { fileMentionLabel } from "./draft";
import { FileEntryGlyph } from "./file-glyph";
import {
	type ComposerFileMatch,
	type ComposerFileTarget,
	decodeFileMentionDragPayload,
	FILE_MENTION_DRAG_MIME,
	FileMentionBadge,
	hasFileMentionDrag,
	splitRelativePath,
	useComposerFileSearch,
} from "./file-mention";
import { filterSkills, type SkillOption } from "./skill";

/** How a send was asked for: `alternate` is Mod+Enter, which a caller may give its own meaning. */
export interface Submit {
	readonly alternate: boolean;
}

export interface ComposerHandle {
	readonly focus: () => void;
	/** Focuses the editor with the caret just after token `id`, or at the end when it is gone. */
	readonly focusAfterToken: (id: string | undefined) => void;
	readonly insertToken: (token: TokenInsert) => void;
}

const emptySkills: ReadonlyArray<SkillOption> = [];

/** Leading blank lines and blank-only drafts carry nothing, so they're neither shown nor persisted. */
const normalizeDraft = (text: string) => (text.trim() === "" ? "" : text.replace(/^\n+/, ""));

/**
 * The prompt card: an inline token editor that grows with its text, a full-width command rail
 * triggered by `$` for skills and `@` for workspace files/folders, actions at its bottom right,
 * and an optional tray tucked under it. Enter sends, Shift+Enter breaks the line, Mod+Enter sends
 * with `alternate`.
 */
export function Composer({
	value,
	onChange,
	onSubmit,
	placeholder,
	skills = emptySkills,
	filesTarget,
	onOpenFile,
	autoFocus,
	compact = false,
	controls,
	actions,
	tray,
	renderToken: renderCustomToken,
	inputRef,
	onEscape,
	className,
}: {
	readonly value: string;
	readonly onChange: (value: string) => void;
	readonly onSubmit: (submit: Submit) => void;
	readonly placeholder: string;
	readonly skills?: ReadonlyArray<SkillOption>;
	readonly filesTarget?: ComposerFileTarget | undefined;
	/** Called when the user clicks an inline file/folder mention chip inside the editor. */
	readonly onOpenFile?: ((path: string, kind: "file" | "directory") => void) | undefined;
	readonly autoFocus?: boolean;
	/** One line that grows with its text, for a composer sharing a frame with what it talks to. */
	readonly compact?: boolean;
	/** Pickers at the bottom left, such as the model; `actions` sit at the bottom right. */
	readonly controls?: ReactNode;
	readonly actions: ReactNode;
	readonly tray?: ReactNode;
	/** Optional override for custom token types; return `undefined` to use the default pill token. */
	readonly renderToken?: (token: Token) => ReactNode | undefined;
	readonly inputRef?: Ref<ComposerHandle>;
	readonly onEscape?: () => void;
	readonly className?: string;
}) {
	const [controller] = useState(createTokenInputController);
	const [menuController] = useState(createTriggerMenuController);
	const [formEl, setFormEl] = useState<HTMLFormElement | null>(null);
	const [initialValue] = useState<TokenInputValue>(() => fromText(normalizeDraft(value)));
	const [activeTrigger, setActiveTrigger] = useState<"$" | "@" | null>(null);
	const [query, setQuery] = useState("");
	const [dragActive, setDragActive] = useState(false);
	const lastTextRef = useRef(value);
	const lastSelectionRef = useRef<{ readonly start: number; readonly end: number } | null>(null);

	// Escape can cancel a drag without firing dragleave; clear highlight on window dragend.
	useEffect(() => {
		if (!dragActive) return;
		const onDragEnd = () => setDragActive(false);
		window.addEventListener("dragend", onDragEnd);
		return () => window.removeEventListener("dragend", onDragEnd);
	}, [dragActive]);

	useEffect(
		() =>
			controller.editor.subscribe(() => {
				const sel = controller.editor.selection();
				if (sel !== null) lastSelectionRef.current = sel;
			}),
		[controller],
	);

	const focusAfterToken = useCallback(
		(id: string | undefined) => {
			const el = controller.editor.element;
			const host = el && id !== undefined ? el.querySelector(`[data-token-id="${CSS.escape(id)}"]`) : null;
			if (!el || host?.nextSibling?.nodeType !== Node.TEXT_NODE) {
				controller.focus({ at: "end" });
				return;
			}
			el.focus({ preventScroll: true });
			const textNode = host.nextSibling as Text;
			const data = textNode.data;
			let offset = data.startsWith("\u200B") ? 1 : 0;
			if (data[offset] === " ") offset += 1;
			el.ownerDocument.getSelection()?.setBaseAndExtent(textNode, offset, textNode, offset);
		},
		[controller],
	);

	const insertToken = useCallback(
		(token: TokenInsert) => {
			const el = controller.editor.element;
			const alreadyFocused = el != null && el.ownerDocument.activeElement === el;
			const current = controller.getValue();
			const flat = current.map((segment) => (typeof segment === "string" ? segment : "\uFFFC")).join("");
			const docLen = flat.length;
			const rawRange = (alreadyFocused ? controller.editor.selection() : null) ?? lastSelectionRef.current;
			const range =
				rawRange === null
					? { start: docLen, end: docLen }
					: {
							start: Math.max(0, Math.min(rawRange.start, docLen)),
							end: Math.max(0, Math.min(rawRange.end, docLen)),
						};
			const charBefore = range.start > 0 ? flat[range.start - 1] : undefined;
			const charAfter = range.end < docLen ? flat[range.end] : undefined;
			const needsLeadingSpace = charBefore !== undefined && !/\s/.test(charBefore);
			const needsTrailingSpace = charAfter === undefined || !/\s/.test(charAfter);
			const prevIds = new Set(current.flatMap((segment) => (typeof segment === "string" ? [] : [segment.id])));
			const content: TokenInsert | TokenInputValue = needsLeadingSpace
				? [" ", token, ...(needsTrailingSpace ? [" "] : [])]
				: token;
			controller.insert(content, { at: range });
			const caret = range.start + (needsLeadingSpace ? 1 : 0) + 1 + (needsTrailingSpace ? 1 : 0);
			lastSelectionRef.current = { start: caret, end: caret };
			if (alreadyFocused || el == null) return;
			const next = controller.getValue();
			const idx = next.findIndex((segment) => typeof segment !== "string" && !prevIds.has(segment.id));
			const atEnd =
				idx === -1 || idx === next.length - 1 || (idx === next.length - 2 && next[next.length - 1] === " ");
			if (atEnd) {
				controller.focus({ at: "end" });
				return;
			}
			const inserted = next[idx];
			focusAfterToken(typeof inserted === "object" ? inserted.id : undefined);
		},
		[controller, focusAfterToken],
	);

	useImperativeHandle(
		inputRef,
		() => ({
			focus: () => controller.focus({ at: "end" }),
			focusAfterToken,
			insertToken,
		}),
		[controller, focusAfterToken, insertToken],
	);

	useEffect(() => {
		if (autoFocus) controller.focus({ at: "end" });
	}, [autoFocus, controller]);

	// Keep TokenInput uncontrolled while the user types so token IDs and caret never churn;
	// sync imperatively only when the parent writes a different draft (clear, restore, KV load).
	useLayoutEffect(() => {
		if (value === lastTextRef.current) return;
		lastTextRef.current = value;
		lastSelectionRef.current = null;
		controller.setValue(fromText(value), { reason: "imperative" });
	}, [value, controller]);

	const hiddenSkills = useMemo(() => {
		const set = new Set<string>();
		for (const skill of skills) {
			if (skill.hidden) set.add(skill.name);
		}
		return set;
	}, [skills]);

	const filteredSkills = useMemo(
		() => (activeTrigger === "$" ? filterSkills(skills, query) : skills),
		[activeTrigger, skills, query],
	);
	const fileSearch = useComposerFileSearch(filesTarget, activeTrigger === "@", query);

	const hasFilesTarget = filesTarget !== undefined;
	const triggers = useMemo<TriggerDefinition<string>[]>(() => {
		const list: TriggerDefinition<string>[] = [];
		if (skills.length > 0) {
			list.push({ char: "$", type: "skill", boundary: "word", filter: () => true });
		}
		if (hasFilesTarget) {
			list.push({
				char: "@",
				type: "file",
				boundary: "word",
				pattern: /[^\s]/u,
				maxLength: 200,
				filter: () => true,
				insert: (item) => {
					const raw = String(item.value);
					const isDir = raw.startsWith("directory:");
					const path = isDir
						? raw.slice("directory:".length)
						: raw.startsWith("file:")
							? raw.slice("file:".length)
							: raw;
					return {
						type: isDir ? "directory" : "file",
						value: path,
						label: fileMentionLabel(path),
					};
				},
			});
		}
		return list;
	}, [skills.length, hasFilesTarget]);

	const handleValueChange = useCallback(
		(next: TokenInputValue) => {
			const serialized = normalizeDraft(toText(next));
			if (serialized === lastTextRef.current) return;
			lastTextRef.current = serialized;
			onChange(serialized);
		},
		[onChange],
	);

	const renderToken = useCallback(
		(token: Token) => {
			const custom = renderCustomToken?.(token);
			if (custom !== undefined) return custom;
			if (token.type === "file" || token.type === "directory") {
				return (
					<TokenInputToken
						variant="inline"
						title={token.value}
						data-file-mention={token.value}
						className="text-info-foreground"
					>
						<FileMentionBadge
							path={token.value}
							entryKind={token.type}
							label={token.label}
							onOpen={onOpenFile}
							inEditor
						/>
					</TokenInputToken>
				);
			}
			const hidden = token.type === "skill" && hiddenSkills.has(token.value);
			return (
				<TokenInputToken {...(hidden ? { className: "border-dashed text-muted-foreground" } : {})}>
					{token.type === "skill" && <Box className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
					<MiddleTruncate value={token.label} className="min-w-0" />
					<TokenInputTokenRemove>
						<X className="size-2.5" aria-hidden />
					</TokenInputTokenRemove>
				</TokenInputToken>
			);
		},
		[hiddenSkills, onOpenFile, renderCustomToken],
	);

	const renderSkillItem = (skill: SkillOption) => (
		<TriggerMenuItem key={skill.name} value={skill.name} label={skill.name} className="gap-2.5 px-2.5">
			<span
				className={cn(
					"max-w-[260px] shrink-0 truncate font-mono text-xs font-medium",
					skill.hidden ? "text-muted-foreground" : "text-foreground",
				)}
			>
				${skill.name}
			</span>
			<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{skill.description}</span>
		</TriggerMenuItem>
	);

	const renderFileItem = (match: ComposerFileMatch) => {
		const { base, dir } = splitRelativePath(match.path);
		const itemValue = `${match.kind}:${match.path}`;
		return (
			<TriggerMenuItem key={itemValue} value={itemValue} label={base} className="gap-2 px-2.5">
				<FileEntryGlyph path={match.path} kind={match.kind} />
				<span className="max-w-[45%] shrink-0 truncate font-sans text-xs font-medium text-foreground">{base}</span>
				{dir !== "" && (
					<span
						dir="ltr"
						title={match.path}
						className="min-w-0 flex-1 truncate text-left font-mono text-xs text-muted-foreground"
					>
						{dir}
					</span>
				)}
			</TriggerMenuItem>
		);
	};

	const liveTrigger = menuController.getMatch()?.trigger;
	const currentTrigger = activeTrigger ?? (liveTrigger === "@" ? "@" : liveTrigger === "$" ? "$" : null);
	const isFileMenu = currentTrigger === "@";
	const isSkillMenu = currentTrigger === "$";

	return (
		<div className="w-full">
			<form
				ref={setFormEl}
				data-file-drop-active={dragActive ? "true" : undefined}
				className={cn(
					"composer-surface relative z-10 flex flex-col rounded-xl shadow-(--cw-composer-shadow)",
					className,
				)}
				onDragEnterCapture={(event) => {
					if (!hasFileMentionDrag(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					setDragActive(true);
				}}
				onDragOverCapture={(event) => {
					if (!hasFileMentionDrag(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					event.dataTransfer.dropEffect = "move";
					if (!dragActive) setDragActive(true);
				}}
				onDragLeaveCapture={(event) => {
					if (!hasFileMentionDrag(event.dataTransfer)) return;
					event.stopPropagation();
					const nextTarget = event.relatedTarget;
					if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
					setDragActive(false);
				}}
				onDropCapture={(event) => {
					if (!hasFileMentionDrag(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					event.nativeEvent.stopPropagation();
					setDragActive(false);
					const items = decodeFileMentionDragPayload(event.dataTransfer.getData(FILE_MENTION_DRAG_MIME));
					for (const item of items) {
						insertToken({
							type: item.kind,
							value: item.path,
							label: fileMentionLabel(item.path),
						});
					}
				}}
				onSubmit={(event) => {
					event.preventDefault();
					onSubmit({ alternate: false });
				}}
			>
				<div
					className={cn(
						"flex flex-col rounded-[inherit] motion-safe:transition-[background-color,box-shadow] motion-safe:duration-200",
						dragActive && "bg-accent/45 ring-1 ring-inset ring-primary/70",
					)}
				>
					<div className={compact ? "px-3 pt-2.5 pb-1" : "px-3 pt-3.5 pb-1.5"}>
						<TokenInput
							controller={controller}
							defaultValue={initialValue}
							onValueChange={handleValueChange}
							onSubmit={() => {
								if (!menuController.isOpen()) onSubmit({ alternate: false });
							}}
							submitShortcut="enter"
							tokenDeletion="whole"
							copy="label"
							renderToken={renderToken}
						>
							<TriggerMenu
								controller={menuController}
								triggers={triggers}
								status={isFileMenu && fileSearch.loading ? "loading" : "idle"}
								autoHighlight
								loop
								onQueryChange={(nextQuery, details) => {
									setQuery(nextQuery);
									if (details.trigger === "@" || details.trigger === "$") {
										setActiveTrigger(details.trigger);
									}
								}}
								onOpenChange={(open, details) => {
									if (open) {
										if (details.trigger === "@" || details.trigger === "$") {
											setActiveTrigger(details.trigger);
										}
									} else {
										setActiveTrigger(null);
										setQuery("");
									}
								}}
							>
								<TokenInputEditor
									placeholder={placeholder}
									aria-label="Prompt"
									onKeyDown={(event) => {
										if (
											event.key === "Escape" &&
											!event.defaultPrevented &&
											!menuController.isOpen() &&
											onEscape !== undefined
										) {
											event.preventDefault();
											event.stopPropagation();
											onEscape();
											return;
										}
										// TokenInput only triggers onSubmit for unmodified Enter when submitShortcut="enter".
										const mod = isMac ? event.metaKey : event.ctrlKey;
										if (
											event.key === "Enter" &&
											mod &&
											!event.shiftKey &&
											!event.nativeEvent.isComposing &&
											!menuController.isOpen()
										) {
											event.preventDefault();
											onSubmit({ alternate: true });
										}
									}}
									className={cn(
										"max-h-40 overflow-y-auto leading-5.5 text-ink data-empty:before:text-ink-muted",
										compact ? "min-h-5.5" : "min-h-11",
									)}
								/>
								{triggers.length > 0 && (
									<TriggerMenuContent
										anchor={formEl}
										side="top"
										align="start"
										sideOffset={6}
										className="w-(--anchor-width)"
									>
										<TriggerMenuList
											aria-label={isFileMenu ? "Files and folders" : "Skills"}
											className="max-h-64 p-1.5 empty:hidden"
										>
											{isFileMenu
												? fileSearch.matches.map(renderFileItem)
												: isSkillMenu
													? filteredSkills.map(renderSkillItem)
													: null}
										</TriggerMenuList>
										{isFileMenu && (
											<TriggerMenuEmpty className="px-3 py-3 text-left text-xs text-muted-foreground empty:hidden">
												{(state) => {
													if (fileSearch.matches.length > 0) return null;
													if (fileSearch.error !== null) {
														return <span className="text-destructive">{fileSearch.error}</span>;
													}
													if (state.loading || fileSearch.loading) return "Searching workspace files…";
													if (state.empty) return "No matching files or folders.";
													return null;
												}}
											</TriggerMenuEmpty>
										)}
										<div className="flex items-center justify-between gap-3 border-t border-border bg-muted/40 px-3 py-1.5 text-3xs text-muted-foreground">
											<div className="flex items-center gap-3">
												<span className="inline-flex items-center gap-1">
													<KbdGroup className="gap-0.5">
														<Kbd className="h-4 min-w-4 bg-frame-top text-3xs">↑</Kbd>
														<Kbd className="h-4 min-w-4 bg-frame-top text-3xs">↓</Kbd>
													</KbdGroup>
													Navigate
												</span>
												<span className="inline-flex items-center gap-1">
													<Kbd className="h-4 min-w-4 bg-frame-top text-3xs">↵</Kbd>
													Insert
												</span>
												<span className="inline-flex items-center gap-1">
													<Kbd className="h-4 min-w-4 bg-frame-top text-3xs">Esc</Kbd>
													Close
												</span>
											</div>
											<span className="tabular-nums">
												{isFileMenu
													? fileSearch.loading && fileSearch.matches.length === 0
														? "Searching…"
														: `${fileSearch.matches.length}${fileSearch.partial ? "+" : ""} matching`
													: `${filteredSkills.length} matching`}
											</span>
										</div>
									</TriggerMenuContent>
								)}
							</TriggerMenu>
						</TokenInput>
					</div>
					<div className="flex items-center gap-2 px-3 pb-3">
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-2xs text-ink">{controls}</div>
						<div className="flex shrink-0 items-center gap-1">{actions}</div>
					</div>
				</div>
			</form>
			{tray !== undefined && (
				<div className="flex min-w-0 items-center gap-2.5 overflow-hidden px-3 py-1.5 text-ui text-ink-muted">
					{tray}
				</div>
			)}
		</div>
	);
}

const actionClass =
	"grid size-8 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground outline-none enabled:hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ink/35 focus-visible:ring-offset-2 focus-visible:ring-offset-frame motion-safe:transition-[scale,background-color] motion-safe:duration-150 motion-safe:ease-out motion-safe:enabled:active:scale-[0.97] disabled:bg-selection-strong disabled:text-ink-muted pointer-coarse:size-11";

export function ComposerSubmit({
	label,
	disabled,
	title,
}: {
	readonly label: string;
	readonly disabled?: boolean;
	readonly title?: string;
}) {
	return (
		<button
			type="submit"
			aria-label={label}
			disabled={disabled}
			className={actionClass}
			title={title ?? `${label} (Enter)`}
		>
			<ArrowUp className="size-4" strokeWidth={2.25} aria-hidden />
		</button>
	);
}

/** The primary action at the composer's corner. */
export function ComposerButton({
	label,
	disabled,
	onClick,
	children,
}: {
	readonly label: string;
	readonly disabled?: boolean;
	/** Without it the button submits the form. */
	readonly onClick?: () => void;
	readonly children: ReactNode;
}) {
	return (
		<button
			type={onClick === undefined ? "submit" : "button"}
			aria-label={label}
			title={label}
			disabled={disabled}
			onClick={onClick}
			className={actionClass}
		>
			{children}
		</button>
	);
}
