import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Popover, PopoverContent, PopoverTrigger } from "@codeworksh/ui";
import { useBus, useKv } from "@codeworksh/widget/view";
import { Option, Schema } from "effect";
import { Copy, Square, Terminal as TerminalIcon, X } from "lucide-react";
import { memo, useContext, useEffect, useRef, useState } from "react";

import { Composer, ComposerButton, type ComposerHandle, ComposerSubmit, type Submit } from "@/components/composer";
import { ModelPicker, type ModelRef, ThinkingPicker } from "@/components/model";
import { draftFromPrompt, extractPrompt, isDraftEmpty, type SkillOption } from "@/components/skill";
import type { Delivery, ThinkingLevel } from "@codeworksh/widget/codework";
import { registerPaneComposer } from "../../shell/store";
import { DRAFT_SYNC_EVENT } from "../../shell/uimcp";
import {
	formatPromptWithTerminalContexts,
	formatTerminalChipLabel,
	removeTerminalContext,
	setTerminalContexts,
	terminalContextsAtom,
} from "../terminal/context";
import { useSent } from "./display";
import { SessionPlace } from "./place";
import { type Info, Json, type ThreadRef, threadKey, topics } from "./schema";

const decodeReply = Schema.decodeUnknownOption(Json.Reply);
const encodePrompt = Schema.encodeSync(Json.Prompt);
const encodeConfigure = Schema.encodeSync(Json.Configure);

const draftKey = (key: string) => `draft/${key}`;
const localDraftKey = (key: string) => `codework:draft:${key}`;

function readLocalDraft(key: string): string | undefined {
	try {
		const raw = localStorage.getItem(localDraftKey(key));
		return raw === null ? undefined : raw;
	} catch {
		return undefined;
	}
}

function writeLocalDraft(key: string, value: string): void {
	try {
		if (value === "") localStorage.removeItem(localDraftKey(key));
		else localStorage.setItem(localDraftKey(key), value);
	} catch {
		// Storage unavailable; KV still handles persistence.
	}
}

/** While the agent works, a prompt steers its turn, and Mod+Enter queues it for after. */
const deliveryFor = (running: boolean, submit: Submit): Delivery | undefined =>
	running ? (submit.alternate ? "followUp" : "steer") : undefined;

const unreachable = "The CodeWork server is not reachable.";

/**
 * The Session widget's prompt box. A send is a request on the session backend's prompt topic, with
 * an id the view chooses for the user message it becomes; the message itself arrives as an update.
 * The text stays until the backend accepts it, and the unsent draft survives a remount.
 *
 * The model and reasoning pickers show the thread's own choice, which CodeWork keeps with the
 * thread; a pick shows at once and is sent as a configure request, applying from the next exchange.
 */
export const SessionComposer = memo(function SessionComposer({
	thread,
	paneId,
	running,
	stopping,
	info,
	onError,
	onSending,
	onUnsent,
	restored,
	skills,
}: {
	readonly thread: ThreadRef;
	readonly paneId: string;
	readonly running: boolean;
	/** A stop is drawn on its way: the run has not ended yet. */
	readonly stopping: boolean;
	readonly info: Info;
	/** A send or configure the backend refused, or undefined as a new one starts; the view shows it. */
	readonly onError: (message: string | undefined) => void;
	/** A prompt sent while idle, so the view shows it before the backend echoes it. */
	readonly onSending: (prompt: {
		readonly id: string;
		readonly text: string;
		readonly skills?: ReadonlyArray<string>;
		readonly createdAt: number;
	}) => void;
	/** That prompt was refused; the view drops it again. */
	readonly onUnsent: (id: string) => void;
	/** A queued prompt taken back: its text goes above the draft, once per `key`. */
	readonly restored?:
		| { readonly text: string; readonly skills?: ReadonlyArray<string>; readonly key: number }
		| undefined;
	readonly skills: ReadonlyArray<SkillOption>;
}) {
	const input = useRef<ComposerHandle>(null);
	const registry = useContext(RegistryContext);
	const bus = useBus();
	const inFlight = useSent();
	const key = threadKey(thread);
	const kv = useKv();
	const terminalContexts = useAtomValue(terminalContextsAtom(key));
	const [text, setText] = useState(() => readLocalDraft(key) ?? "");
	const [loaded, setLoaded] = useState(false);
	const latestRef = useRef({ kv, key, text, loaded });
	useEffect(() => {
		latestRef.current = { kv, key, text, loaded };
	});
	// Prompts on their way: the same text twice is a double press, a different one is a new prompt.
	const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
	// Picks not yet reflected in the session's info; the info wins once it carries them.
	const [picked, setPicked] = useState<{ model?: ModelRef; thinkingLevel?: ThinkingLevel }>({});
	const model = picked.model ?? info.model;
	const thinkingLevel = picked.thinkingLevel ?? info.thinkingLevel;

	useEffect(() => {
		let active = true;
		const local = readLocalDraft(key);
		if (local !== undefined) setText((current) => (current === "" ? local : current));
		void kv
			.get(draftKey(key))
			.then((draft) => {
				if (active && typeof draft === "string" && local === undefined) {
					setText((current) => (current === "" ? draft : current));
				}
			})
			.finally(() => {
				if (active) setLoaded(true);
			});
		return () => {
			active = false;
		};
	}, [kv, key]);

	useEffect(() => {
		const onDraftSync = (event: Event) => {
			const detail = (
				event as CustomEvent<{
					readonly key?: string;
					readonly text?: string;
					readonly focus?: boolean;
				}>
			).detail;
			if (detail?.key !== key) return;
			if (typeof detail.text === "string") {
				setText(detail.text);
			}
			if (detail.focus) input.current?.focus();
		};
		window.addEventListener(DRAFT_SYNC_EVENT, onDraftSync);
		return () => window.removeEventListener(DRAFT_SYNC_EVENT, onDraftSync);
	}, [key]);

	useEffect(() => {
		if (restored === undefined) return;
		const draft = draftFromPrompt(restored.text, restored.skills);
		setText((current) => (current.trim() === "" ? draft : `${draft}\n\n${current}`));
		input.current?.focus();
	}, [restored]);

	// Saved only once loaded, with synchronous localStorage fallback on unmount and beforeunload so drafts survive eviction/quit.
	useEffect(() => {
		if (!loaded) return;
		const timer = setTimeout(() => {
			writeLocalDraft(key, text);
			void kv.set(draftKey(key), text);
		}, 400);
		return () => {
			clearTimeout(timer);
		};
	}, [kv, key, loaded, text]);

	useEffect(() => {
		const flush = () => {
			const cur = latestRef.current;
			if (!cur.loaded) return;
			writeLocalDraft(cur.key, cur.text);
			void cur.kv.set(draftKey(cur.key), cur.text);
		};
		window.addEventListener("beforeunload", flush);
		window.addEventListener("pagehide", flush);
		return () => {
			window.removeEventListener("beforeunload", flush);
			window.removeEventListener("pagehide", flush);
			flush();
		};
	}, []);

	const ask = async (topic: string, payload: Schema.Json) => {
		onError(undefined);
		try {
			const reply = decodeReply((await bus.request({ topic, payload })).payload);
			if (Option.isSome(reply) && reply.value._tag === "Failed") {
				onError(reply.value.message);
				return false;
			}
			return true;
		} catch {
			onError(unreachable);
			return false;
		}
	};

	const send = async (submit: Submit) => {
		const rawDraft = text;
		const attachedContexts = terminalContexts;
		const { text: basePrompt, skills: attachedSkills } = extractPrompt(rawDraft);
		const prompt = formatPromptWithTerminalContexts(attachedContexts, basePrompt);
		if (prompt === "" || sending.has(prompt)) return;
		const delivery = deliveryFor(running, submit);
		const messageId = crypto.randomUUID();
		// An idle send shows in the conversation at once, so it moves out of the composer with it; a
		// steer or follow-up waits in the queue, so its text stays until the backend accepts it.
		const immediate = delivery === undefined;
		if (immediate) {
			onSending({
				id: messageId,
				text: prompt,
				...(attachedSkills.length === 0 ? {} : { skills: attachedSkills }),
				createdAt: Date.now(),
			});
			setText("");
			if (attachedContexts.length > 0) {
				setTerminalContexts(registry, key, []);
			}
		}
		setSending((current) => new Set(current).add(prompt));
		inFlight.prompt(key, messageId);
		const sent = await ask(
			topics.prompt,
			encodePrompt({
				...thread,
				messageId,
				text: prompt,
				...(attachedSkills.length === 0 ? {} : { skills: attachedSkills }),
				...(delivery === undefined ? {} : { delivery }),
			}),
		);
		setSending((current) => {
			const next = new Set(current);
			next.delete(prompt);
			return next;
		});
		if (sent) {
			// Only what was sent leaves: anything typed while it was on its way stays.
			if (!immediate) {
				setText((current) => (extractPrompt(current).text === basePrompt ? "" : current));
				if (attachedContexts.length > 0) {
					const sentIds = new Set(attachedContexts.map((c) => c.id));
					setTerminalContexts(
						registry,
						key,
						registry.get(terminalContextsAtom(key)).filter((c) => !sentIds.has(c.id)),
					);
				}
			}
			return;
		}
		// Refused: never pending again.
		inFlight.landed(key, [messageId]);
		if (immediate) {
			onUnsent(messageId);
			setText((current) => (current.trim() === "" ? rawDraft : `${rawDraft}\n\n${current}`));
			if (attachedContexts.length > 0) {
				const current = registry.get(terminalContextsAtom(key));
				setTerminalContexts(registry, key, [...attachedContexts, ...current]);
			}
		}
	};

	const stop = async () => {
		inFlight.stop(key);
		if (!(await ask(topics.interrupt, { ...thread }))) inFlight.unstop(key);
	};

	const configure = (change: { model?: ModelRef; thinkingLevel?: ThinkingLevel }) => {
		setPicked((current) => ({ ...current, ...change }));
		void ask(topics.configure, encodeConfigure({ ...thread, ...change }));
	};

	const sendRef = useRef(send);
	useEffect(() => {
		sendRef.current = send;
	});
	useEffect(
		() =>
			registerPaneComposer(paneId, {
				available: true,
				quote: (snippet) => {
					setText((current) => (current.trim() === "" ? snippet : `${current}\n\n${snippet}`));
				},
				attach: (filePath) => {
					setText((current) => (current.trim() === "" ? `@${filePath} ` : `${current} @${filePath} `));
				},
				send: (promptText) => {
					setText(promptText);
					queueMicrotask(() => void sendRef.current({ alternate: false }));
				},
				focus: () => {
					input.current?.focus();
				},
			}),
		[paneId],
	);

	const empty = isDraftEmpty(text) && terminalContexts.length === 0;
	const currentPromptText = empty
		? ""
		: formatPromptWithTerminalContexts(terminalContexts, isDraftEmpty(text) ? "" : extractPrompt(text).text);

	return (
		<Composer
			inputRef={input}
			value={text}
			onChange={setText}
			skills={skills}
			onSubmit={(submit) => void send(submit)}
			placeholder={
				running ? "Steer the agent, or queue a follow-up…" : "Ask anything, @ files, $ skills, / commands"
			}
			header={
				terminalContexts.length === 0 ? undefined : (
					<div className="flex flex-wrap items-center gap-1.5 border-b border-edge/50 px-3 py-2">
						{terminalContexts.map((chip) => {
							const label = formatTerminalChipLabel(chip);
							return (
								<div
									key={chip.id}
									data-testid="terminal-context-chip"
									className="inline-flex max-w-full items-center gap-0.5 rounded-md border border-edge/70 bg-[var(--cw-desktop)] text-2xs text-ink"
								>
									<Popover>
										<PopoverTrigger
											type="button"
											title="Preview captured terminal output"
											className="flex min-w-0 cursor-pointer items-center gap-1.5 py-1 ps-2 pe-1 hover:text-ink"
										>
											<TerminalIcon className="size-3 shrink-0 text-success-foreground" aria-hidden />
											<span className="max-w-48 truncate font-medium">{label}</span>
										</PopoverTrigger>
										<PopoverContent
											side="top"
											align="start"
											className="w-[min(32rem,90vw)] overflow-hidden p-0"
										>
											<div className="flex items-center gap-2 border-b border-edge/60 px-3 py-2 text-xs">
												<TerminalIcon className="size-3.5 shrink-0 text-success-foreground" aria-hidden />
												<span className="min-w-0 truncate font-medium text-ink">{chip.terminalLabel}</span>
												<span className="ml-auto shrink-0 text-2xs text-ink-muted">
													{chip.lineCount === 1 ? "1 line" : `${chip.lineCount} lines`}
												</span>
												<button
													type="button"
													aria-label="Copy terminal excerpt"
													title="Copy excerpt"
													className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-ink-muted hover:bg-selection-subtle hover:text-ink"
													onClick={() =>
														void navigator.clipboard?.writeText(chip.text).catch(() => undefined)
													}
												>
													<Copy className="size-3" aria-hidden />
												</button>
											</div>
											<pre
												className="max-h-72 overflow-auto whitespace-pre bg-[var(--cw-frame)] p-3 font-mono text-2xs leading-relaxed text-ink outline-none [tab-size:4]"
												tabIndex={0}
											>
												{chip.text}
											</pre>
										</PopoverContent>
									</Popover>
									<button
										type="button"
										aria-label={`Remove ${label}`}
										className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-e-md text-ink-muted hover:bg-selection-subtle hover:text-ink"
										onClick={() => removeTerminalContext(registry, key, chip.id)}
									>
										<X className="size-3" aria-hidden />
									</button>
								</div>
							);
						})}
					</div>
				)
			}
			tray={<SessionPlace thread={thread} info={info} />}
			controls={
				<>
					<ModelPicker
						hostDir={info.hostDir}
						machineId={info.machineId}
						value={model}
						onChange={(next) => configure({ model: next })}
					/>
					<ThinkingPicker
						hostDir={info.hostDir}
						machineId={info.machineId}
						model={model}
						value={thinkingLevel}
						onChange={(level) => configure({ thinkingLevel: level })}
					/>
				</>
			}
			actions={
				running && empty ? (
					<ComposerButton label={stopping ? "Stopping" : "Stop"} disabled={stopping} onClick={() => void stop()}>
						<Square className="size-3.5" fill="currentColor" aria-hidden />
					</ComposerButton>
				) : (
					<ComposerSubmit
						label={running ? "Steer" : "Reply"}
						disabled={empty || sending.has(currentPromptText)}
						title={running ? "Steer now; Mod+Enter queues a follow-up" : "Reply (Enter)"}
					/>
				)
			}
		/>
	);
});
