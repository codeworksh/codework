import { Button, cn, Input, toast } from "@codeworksh/ui";
import type {
	ConfirmOptions,
	InputOptions,
	Interact,
	MenuAction,
	NotifyOptions,
	PickOptions,
	PickValue,
	Point,
	PromptResult,
} from "@codeworksh/widget/view";
import { useAtomValue } from "@effect/atom-react";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { Check, Search, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import type { ShellController } from "./store";

export type PendingPrompt =
	| {
			readonly id: string;
			readonly kind: "input";
			readonly options: InputOptions;
			readonly resolve: (result: PromptResult<string>) => void;
	  }
	| {
			readonly id: string;
			readonly kind: "pick";
			readonly options: PickOptions;
			readonly resolve: (result: PromptResult<PickValue>) => void;
	  }
	| {
			readonly id: string;
			readonly kind: "confirm";
			readonly options: ConfirmOptions;
			readonly resolve: (result: PromptResult<boolean>) => void;
	  };

export interface ImperativeMenuRequest {
	readonly id: string;
	readonly items: ReadonlyArray<MenuAction>;
	readonly point: Point;
}

/** App-scoped prompt displayed inside the Command Palette dialog. */
export const appPromptAtom = Atom.make<PendingPrompt | null>(null).pipe(Atom.keepAlive);

/** Session-scoped prompts keyed by `sessionId` — rendered inline in each session's composer seat. */
export const sessionPromptsAtom = Atom.make<ReadonlyMap<string, PendingPrompt>>(new Map()).pipe(Atom.keepAlive);

/** Active imperative `interact.menu(...)` popup request. */
export const imperativeMenuAtom = Atom.make<ImperativeMenuRequest | null>(null).pipe(Atom.keepAlive);

const DEFAULT_TIMEOUT_SEC = 300;
const MAX_TIMEOUT_SEC = 3600;

function clampTimeoutMs(seconds?: number): number {
	const raw = seconds ?? DEFAULT_TIMEOUT_SEC;
	const clamped = Math.max(1, Math.min(MAX_TIMEOUT_SEC, raw));
	return clamped * 1000;
}

function pointFromAnchor(anchor: Point | HTMLElement): Point {
	if ("x" in anchor && "y" in anchor) return anchor;
	const rect = anchor.getBoundingClientRect();
	return { x: rect.left, y: rect.bottom + 4 };
}

export function createInteract(
	atomRegistry: AtomRegistry.AtomRegistry,
	controller: ShellController,
	isSessionReadOnly?: (sessionId: string) => boolean,
): Interact {
	function enqueuePrompt<T>(
		kind: PendingPrompt["kind"],
		options: InputOptions | PickOptions | ConfirmOptions,
	): Promise<PromptResult<T>> {
		const sessionId = options.scope?.sessionId;
		if (sessionId !== undefined && isSessionReadOnly?.(sessionId)) {
			return Promise.resolve({
				ok: false,
				why: "unsupported",
				detail: "Prompts are not supported on read-only workspace sessions.",
			});
		}

		// Mutual exclusivity validation for pick
		if (kind === "pick") {
			const pick = options as PickOptions;
			if (pick.multiple && pick.allowOther) {
				return Promise.resolve({
					ok: false,
					why: "failed",
					detail: "Pick options `multiple` and `allowOther` are mutually exclusive.",
				});
			}
			if (pick.items.length > 2000) {
				return Promise.resolve({
					ok: false,
					why: "failed",
					detail: "Pick supports at most 2,000 items.",
				});
			}
		}

		if (sessionId !== undefined) {
			const existing = atomRegistry.get(sessionPromptsAtom);
			if (existing.has(sessionId)) {
				return Promise.resolve({
					ok: false,
					why: "busy",
					detail: "This session already has an active prompt.",
				});
			}
		} else if (atomRegistry.get(appPromptAtom) !== null) {
			return Promise.resolve({
				ok: false,
				why: "busy",
				detail: "Another prompt is already open.",
			});
		}

		return new Promise<PromptResult<T>>((resolve) => {
			let settled = false;
			const id = `prompt_${crypto.randomUUID().slice(0, 8)}`;
			const clear = () => {
				if (sessionId !== undefined) {
					const next = new Map(atomRegistry.get(sessionPromptsAtom));
					if (next.get(sessionId)?.id === id) {
						next.delete(sessionId);
						atomRegistry.set(sessionPromptsAtom, next);
					}
					controller.api.status.clear({ sessionId }, "prompt");
				} else if (atomRegistry.get(appPromptAtom)?.id === id) {
					atomRegistry.set(appPromptAtom, null);
				}
			};
			const finish = (result: PromptResult<T>) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clear();
				resolve(result);
			};
			const timer = setTimeout(() => {
				finish({ ok: false, why: "timeout", detail: "Prompt timed out." });
			}, clampTimeoutMs(options.timeout));

			const entry = {
				id,
				kind,
				options,
				resolve: finish as (result: PromptResult<unknown>) => void,
			} as PendingPrompt;

			if (sessionId !== undefined) {
				const next = new Map(atomRegistry.get(sessionPromptsAtom));
				next.set(sessionId, entry);
				atomRegistry.set(sessionPromptsAtom, next);
				controller.api.status.set({
					scope: { sessionId },
					id: "prompt",
					state: "blocked",
					kind: kind === "confirm" ? "approval" : "question",
					msg: options.title,
				});
			} else {
				atomRegistry.set(appPromptAtom, entry);
			}
		});
	}

	const notify = (options: NotifyOptions) => {
		const payload = {
			...(options.body === undefined ? {} : { description: options.body }),
			...(options.action === undefined
				? {}
				: {
						action: {
							label: options.action.label,
							onClick: () => options.action?.run(),
						},
					}),
		};
		if (
			typeof document !== "undefined" &&
			document.hidden &&
			typeof Notification !== "undefined" &&
			Notification.permission === "granted"
		) {
			new Notification(options.title, options.body === undefined ? undefined : { body: options.body });
		}
		switch (options.tone ?? "info") {
			case "success":
				toast.success(options.title, payload);
				break;
			case "warning":
				toast.warning(options.title, payload);
				break;
			case "error":
				toast.error(options.title, payload);
				break;
			default:
				toast(options.title, payload);
				break;
		}
	};

	const menu = (items: ReadonlyArray<MenuAction>, anchor: Point | HTMLElement) => {
		atomRegistry.set(imperativeMenuAtom, {
			id: `menu_${crypto.randomUUID().slice(0, 8)}`,
			items,
			point: pointFromAnchor(anchor),
		});
	};

	return {
		input: (options) => enqueuePrompt<string>("input", options),
		pick: (options) => enqueuePrompt<PickValue>("pick", options),
		confirm: (options) => enqueuePrompt<boolean>("confirm", options),
		notify,
		menu,
	};
}

/**
 * Inline session-scoped prompt seat rendered directly above a session's composer so parallel
 * sessions never hijack each other's UI.
 */
export function SessionPromptSeat({ sessionId }: { readonly sessionId: string }) {
	const prompts = useAtomValue(sessionPromptsAtom);
	const prompt = prompts.get(sessionId);
	const [text, setText] = useState("");
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const cancelRef = useRef<HTMLButtonElement>(null);
	const filterRef = useRef<HTMLInputElement>(null);
	const inputId = useId();
	const canAutoFocus =
		typeof window === "undefined" ||
		typeof window.matchMedia !== "function" ||
		!window.matchMedia("(pointer: coarse)").matches;

	useEffect(() => {
		if (prompt === undefined) return;
		if (prompt.kind === "input") {
			setText(prompt.options.value ?? "");
		} else if (prompt.kind === "pick") {
			const init = new Set<string>();
			for (const item of prompt.options.items) {
				if (typeof item !== "string" && item.selected) init.add(item.id);
			}
			setSelected(init);
			setText(prompt.options.value ?? "");
		} else if (prompt.kind === "confirm" && prompt.options.danger) {
			cancelRef.current?.focus();
		}
	}, [prompt?.id]);

	if (prompt === undefined) return null;
	const items =
		prompt.kind === "pick"
			? prompt.options.items
					.map((raw) =>
						typeof raw === "string" ? { id: raw, title: raw, subtitle: undefined, detail: undefined } : raw,
					)
					.filter((item) => {
						const q = text.trim().toLowerCase();
						if (q === "") return true;
						return (
							(item.title ?? item.id).toLowerCase().includes(q) ||
							item.id.toLowerCase().includes(q) ||
							(item.subtitle?.toLowerCase().includes(q) ?? false)
						);
					})
			: [];
	const trimmed = text.trim();
	const dismiss = () => prompt.resolve({ ok: false, why: "cancelled" });
	const showPickFilter =
		prompt.kind === "pick" &&
		(prompt.options.items.length > 6 || prompt.options.allowOther || prompt.options.placeholder);
	const showAllowOther = prompt.kind === "pick" && prompt.options.allowOther && trimmed !== "";

	const hasLabeledInput = prompt.kind === "input" || Boolean(showPickFilter);

	return (
		<div
			data-slot="session-prompt-seat"
			data-escape-scope=""
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					dismiss();
				}
			}}
			className="composer-surface mb-2.5 rounded-xl p-3 shadow-(--cw-composer-shadow) tabular-nums [overflow-wrap:anywhere]"
		>
			<div className="mb-2 flex items-start justify-between gap-3">
				<h2 className="pt-0.5 text-sm leading-snug font-medium text-balance text-ink">
					{hasLabeledInput ? (
						<label htmlFor={inputId} className="cursor-text">
							{prompt.options.title}
						</label>
					) : (
						prompt.options.title
					)}
				</h2>
				<Button
					type="button"
					size="xs"
					variant="ghost"
					className="relative -mr-1 shrink-0 text-ink-muted after:absolute after:-inset-2 hover:text-ink motion-safe:active:scale-[0.96]"
					onClick={dismiss}
				>
					Dismiss
				</Button>
			</div>

			{prompt.kind === "confirm" && (
				<div className="flex flex-col gap-2.5">
					{prompt.options.description && (
						<p className="text-xs leading-relaxed text-pretty text-ink-muted">{prompt.options.description}</p>
					)}
					<div className="flex flex-wrap items-center justify-end gap-2">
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
							onClick={() => prompt.resolve({ ok: true, value: true })}
						>
							{prompt.options.confirm ?? "Confirm"}
						</Button>
					</div>
				</div>
			)}

			{prompt.kind === "input" && (
				<form
					className="flex flex-col gap-2.5"
					onSubmit={(e) => {
						e.preventDefault();
						prompt.resolve({ ok: true, value: text });
					}}
				>
					<Input
						id={inputId}
						type="text"
						autoFocus={canAutoFocus}
						autoComplete="off"
						data-1p-ignore=""
						data-lpignore="true"
						value={text}
						placeholder={prompt.options.placeholder}
						onValueChange={(next) => setText(next)}
					/>
					<div className="flex flex-wrap items-center justify-end gap-2">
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
						<Button type="submit" size="sm" variant="primary" className="max-w-full">
							<span className="truncate">{prompt.options.confirm ?? (text ? `Use “${text}”` : "Confirm")}</span>
						</Button>
					</div>
				</form>
			)}

			{prompt.kind === "pick" && (
				<div className="flex flex-col gap-2">
					{showPickFilter && (
						<div className="relative">
							<Search
								size={14}
								aria-hidden
								className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted select-none"
							/>
							<Input
								ref={filterRef}
								id={inputId}
								type="search"
								autoFocus={canAutoFocus}
								autoComplete="off"
								autoCorrect="off"
								autoCapitalize="none"
								spellCheck={false}
								data-1p-ignore=""
								data-lpignore="true"
								value={text}
								placeholder={
									prompt.options.placeholder ??
									(prompt.options.allowOther ? "Filter or type custom value…" : "Filter…")
								}
								onValueChange={(next) => setText(next)}
								onKeyDown={(event) => {
									if (event.key === "Enter" && showAllowOther && items.length === 0) {
										event.preventDefault();
										prompt.resolve({ ok: true, value: { text: trimmed } });
									}
								}}
								className="pr-8 pl-8"
							/>
							{text !== "" && (
								<button
									type="button"
									aria-label="Clear filter"
									onClick={() => {
										setText("");
										filterRef.current?.focus();
									}}
									className="absolute top-1/2 right-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-ink-muted transition-[background-color,color] duration-150 ease-out outline-none hover:bg-selection-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink/40"
								>
									<X size={12} aria-hidden />
								</button>
							)}
						</div>
					)}
					<div
						role="listbox"
						aria-label={prompt.options.title}
						aria-multiselectable={prompt.options.multiple || undefined}
						className="max-h-48 overflow-y-auto overscroll-contain rounded-lg border border-edge bg-frame/40 p-1 [scrollbar-color:var(--cw-scrollbar)_transparent]"
					>
						{items.length === 0 ? (
							<p
								role="status"
								className="flex min-h-16 items-center justify-center px-3 py-4 text-center text-xs text-ink-muted"
							>
								{showAllowOther ? `Press Enter to use “${trimmed}”` : "No matching options"}
							</p>
						) : (
							<div className="flex flex-col gap-0.5">
								{items.map((item) => {
									const checked = selected.has(item.id);
									return (
										<button
											key={item.id}
											role="option"
											aria-selected={prompt.options.multiple ? checked : undefined}
											type="button"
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
											className="flex min-h-8 w-full cursor-pointer items-center justify-between gap-2.5 rounded-md px-2.5 py-1.5 text-left text-ui text-ink transition-[background-color,color] duration-150 ease-out outline-none hover:bg-selection-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink/40 active:bg-selection-strong aria-selected:bg-selection"
										>
											<span className="min-w-0 flex-1">
												<span className="block truncate">{item.title ?? item.id}</span>
												{item.subtitle && (
													<span className="block truncate text-xs text-ink-muted">{item.subtitle}</span>
												)}
											</span>
											{item.detail && (
												<span className="shrink-0 font-mono text-2xs text-ink-muted">{item.detail}</span>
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
								})}
							</div>
						)}
					</div>
					{(showAllowOther || prompt.options.multiple) && (
						<div className="flex flex-wrap items-center justify-end gap-2">
							{showAllowOther && (
								<Button
									type="button"
									size="sm"
									variant={prompt.options.multiple ? "outline" : "primary"}
									className="max-w-full"
									onClick={() => prompt.resolve({ ok: true, value: { text: trimmed } })}
								>
									<span className="truncate">{prompt.options.confirm ?? `Use “${trimmed}”`}</span>
								</Button>
							)}
							{prompt.options.multiple && (
								<Button
									type="button"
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
		</div>
	);
}
