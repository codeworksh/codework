import { Button, Input, toast } from "@codeworksh/ui";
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
import { useEffect, useRef, useState } from "react";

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
					.map((raw) => (typeof raw === "string" ? { id: raw, title: raw } : raw))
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

	return (
		<div
			data-slot="session-prompt-seat"
			className="mb-2 border border-edge bg-frame-top p-3 tabular-nums [overflow-wrap:anywhere]"
		>
			<div className="mb-2 flex items-center justify-between gap-2">
				<h2 className="text-ui font-medium text-ink">{prompt.options.title}</h2>
				<Button size="xs" variant="ghost" onClick={() => prompt.resolve({ ok: false, why: "cancelled" })}>
					Dismiss
				</Button>
			</div>

			{prompt.kind === "confirm" && (
				<div className="flex flex-col gap-2">
					{prompt.options.description && (
						<p className="text-[12.5px] text-[var(--cw-ink-muted)]">{prompt.options.description}</p>
					)}
					<div className="flex items-center justify-end gap-2">
						<button
							ref={cancelRef}
							type="button"
							onClick={() => prompt.resolve({ ok: true, value: false })}
							className="h-7 rounded-[var(--cw-radius-sm)] border border-[var(--cw-edge)] bg-[var(--cw-selection-subtle)] px-2.5 text-[12px] font-medium text-[var(--cw-ink)] hover:bg-[var(--cw-selection-hover)]"
						>
							{prompt.options.cancel ?? "Cancel"}
						</button>
						<Button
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
					className="flex flex-col gap-2"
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
					<div className="flex items-center justify-end gap-2">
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
						<Button type="submit" size="sm" variant="primary">
							{prompt.options.confirm ?? (text ? `Use “${text}”` : "Confirm")}
						</Button>
					</div>
				</form>
			)}

			{prompt.kind === "pick" && (
				<div className="flex flex-col gap-2">
					{(prompt.options.items.length > 6 || prompt.options.allowOther || prompt.options.placeholder) && (
						<Input
							aria-label={prompt.options.title}
							autoFocus
							value={text}
							placeholder={
								prompt.options.placeholder ??
								(prompt.options.allowOther ? "Filter or type custom value…" : "Filter…")
							}
							onValueChange={(next) => setText(next)}
						/>
					)}
					<div className="max-h-48 overflow-y-auto [scrollbar-color:var(--cw-scrollbar)_transparent] border border-edge p-1">
						{items.length === 0 && (
							<p role="status" className="p-3 text-center text-xs text-ink-muted">
								No matches
							</p>
						)}
						{items.map((item) => {
							const checked = selected.has(item.id);
							return (
								<button
									key={item.id}
									aria-pressed={prompt.options.multiple ? checked : undefined}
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
									className="flex min-h-8 w-full items-center justify-between gap-2 px-2 text-left text-ui text-ink hover:bg-selection-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-pressed:bg-selection"
								>
									<span className="truncate">{item.title ?? item.id}</span>
									{prompt.options.multiple && (
										<span className="shrink-0 text-2xs text-ink-muted">{checked ? "Selected" : ""}</span>
									)}
								</button>
							);
						})}
					</div>
					{prompt.options.allowOther && text.trim() !== "" && (
						<div className="flex justify-end">
							<Button
								size="sm"
								variant="primary"
								onClick={() => prompt.resolve({ ok: true, value: { text: text.trim() } })}
							>
								{prompt.options.confirm ?? `Use “${text.trim()}”`}
							</Button>
						</div>
					)}
					{prompt.options.multiple && (
						<div className="flex justify-end">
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
						</div>
					)}
				</div>
			)}
		</div>
	);
}
