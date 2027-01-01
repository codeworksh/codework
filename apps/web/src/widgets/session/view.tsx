import { ArrowDown, ArrowUpRight, ChevronRight, Clock, Eye, Folder, Forward, X } from "lucide-react";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { type HistoryEntry, type LiveDelta, Part, type QueuedPrompt, type ToolCall } from "@codeworksh/widget/codework";
import { Slot, useBus, useEvents, useKv, useShell, useViewMeta, type ViewRenderProps } from "@codeworksh/widget/view";
import { Option, Schema } from "effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { LegendList, type LegendListRenderItemProps } from "@legendapp/list/react";
import {
	createContext,
	lazy,
	memo,
	type ReactNode,
	Suspense,
	use,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { Logo } from "@/components/logo";
import {
	type AlertItem,
	cleanAlertMessage,
	ComposerAlertStack,
	isUnreachableMessage,
	type Notice,
	useDismissibleNotice,
} from "@/components/banner";
import { splitFileMentions } from "@/components/draft";
import { FileMentionBadge } from "@/components/file-mention";
import { useModelNameResolver, useModelsNotice } from "@/components/model";
import { SkillInspectPopover, type SkillOption, splitSkillMentions, useSpaceSkills } from "@/components/skill";
import { parsePromptTerminalContexts, splitTerminalContextMentions } from "../terminal/context";
import { TerminalContextPopover } from "../terminal/TerminalContextPopover";
import { sessionAddress, threadAddress, threadRef } from "./address";
import { SessionComposer } from "./composer";
import { useFollow } from "./follow";
import { Markdown } from "./markdown";
import { changesAtom, inspectedSkillAtom, useSettings } from "./menu";
import { changesAddress } from "../changes/address";
import { spaceAtom } from "../changes/data";
import { filesAddress } from "../files/address";
import { filesTargetAtom, requestOpenFile } from "../files/data";
import { joinPosix } from "../files/navigation";
import { createTerminalClient, terminalCapabilityAtom, terminalSpaceKey, terminalTargetAtom } from "../terminal/data";
import { Message } from "./message";
import { Queue } from "./queue";
import { buildWorktreeRecoveryAlert } from "./recovery";
import { type Handoff, handoffs } from "./handoff";

const LazyProjectSettings = lazy(() => import("./settings").then((m) => ({ default: m.ProjectSettings })));
import { type Display, displayLabel, usePendingPrompts, useRunDisplay, useSent } from "./display";
import { secondClock, useTickText } from "../../lib/clock";
import { observeResize, observeVisibleAnimation } from "../../lib/observers";
import { makeHost } from "../../kernel/host";
import { machineReadOnlyAtom } from "../../kernel/servers";
import { SessionPromptSeat } from "../../shell/interact";
import { handoffProvenanceAtom, type HandoffProvenance } from "../../shell/uimcp";
import { useTabActive } from "../../shell/pane";
import { useStableCallback } from "../../hooks/stable";
import { useListedSession } from "./projects";
import { type Info, Json, type ThreadRef, threadKey, topics, type Update } from "./schema";

const decodeFollowReply = Schema.decodeUnknownOption(Json.FollowReply);
const decodeForked = Schema.decodeUnknownOption(Json.Forked);
const encodeFork = Schema.encodeSync(Json.Fork);
const decodeWindow = Schema.decodeUnknownOption(Json.Window);
const decodeUpdate = Schema.decodeUnknownOption(Json.Update);
const samePart = Schema.toEquivalence(Part);

/** The composer overlay's height as last measured, by any conversation. */
let lastInset = 0;

/** Messages per page: the newest on open, then older ones as the reader scrolls up. */
const PAGE = 60;

// Shared reading width for the transcript and floating composer.
const contentWidth = "mx-auto w-full max-w-conversation";

export function Session({ address, paneId, compact = false }: ViewRenderProps) {
	const thread = threadRef(address);
	const key = thread === undefined ? (address ?? "") : threadKey(thread);
	// The thread this pane showed before, so a switch can keep it in view while the next one loads.
	const [shown, setShown] = useState<{ readonly key: string; readonly previous?: string }>({ key });
	if (shown.key !== key) setShown({ key, previous: shown.key });
	const [settings, setSettings] = useSettings(paneId);
	if (thread === undefined) return <p className="p-3 text-ink-muted">Not a session: {address}</p>;
	// The thread stays mounted under its project's settings, so it comes back as it was left.
	return (
		<>
			<div
				hidden={settings}
				inert={settings || undefined}
				className={settings ? "paused-animations h-full" : "h-full"}
			>
				<Conversation key={key} thread={thread} paneId={paneId} compact={compact} previous={shown.previous} />
			</div>
			{settings && (
				<Suspense fallback={null}>
					<LazyProjectSettings sessionId={thread.sessionId} onBack={() => setSettings(false)} />
				</Suspense>
			)}
		</>
	);
}

type State =
	| { readonly status: "loading" }
	| { readonly status: "failed"; readonly message: string }
	| {
			readonly status: "ready";
			readonly info: Info;
			/** The loaded window of the conversation, oldest first. */
			readonly messages: readonly HistoryEntry[];
			/** Whether older messages remain to be paged in. */
			readonly more: boolean;
			/** Prompts sent but not yet in the conversation, oldest first. */
			readonly queued: readonly QueuedPrompt[];
			/** The first page's seq: updates are read from after it. */
			readonly after: number;
			/** Parts streamed into replies not in `messages` yet, by entry id; merged in once each lands. */
			readonly early?: ReadonlyMap<string, readonly Part[]>;
	  };

type Ready = Extract<State, { readonly status: "ready" }>;

const isRunning = (state: Ready) => state.info.runState !== "idle";

/*
 * The threads opened lately, as last shown: switching back to one renders it on the first frame
 * while it catches up, instead of an empty frame until its first page loads.
 */
const RECENT = 16;
const RECENT_FOR_MS = 5 * 60_000;
const recent = new Map<string, { state: Ready; at: number }>();
let recentTailKey: string | undefined;

function remembered(key: string): State {
	const entry = recent.get(key);
	if (entry === undefined || Date.now() - entry.at > RECENT_FOR_MS) return { status: "loading" };
	return entry.state;
}

function remember(key: string, state: Ready) {
	const existing = recent.get(key);
	if (existing !== undefined && recentTailKey === key) {
		existing.state = state;
		existing.at = Date.now();
		return;
	}
	recent.delete(key);
	recent.set(key, { state, at: Date.now() });
	recentTailKey = key;
	for (const oldest of recent.keys()) {
		if (recent.size <= RECENT) break;
		recent.delete(oldest);
	}
}

const inFlightPrefetch = new Set<string>();

/** Hover/pointerdown intent prefetcher: warms `recent` in 1 RTT so clicking opens on frame 1. */
export function prefetchSession(registry: AtomRegistry.AtomRegistry, thread: ThreadRef): void {
	const key = threadKey(thread);
	if (inFlightPrefetch.has(key)) return;
	const existing = recent.get(key);
	if (existing !== undefined && Date.now() - existing.at < 5_000) return;
	inFlightPrefetch.add(key);
	const host = makeHost({ registry, package: "codework", instanceId: "sidebar-prefetch" });
	void host.bus
		.request({ topic: topics.follow, payload: { ...thread, limit: PAGE } })
		.then((res) => {
			const reply = decodeFollowReply(res.payload);
			if (Option.isSome(reply) && reply.value._tag === "Done" && reply.value.window?._tag === "Window") {
				const { info, messages, more, queued, seq } = reply.value.window;
				remember(key, { status: "ready", info, messages, more, queued, after: seq });
			}
		})
		.catch(() => {})
		.finally(() => {
			inFlightPrefetch.delete(key);
		});
}

/** How long a load runs before it says so, so a quick one never flashes a status line. */
const LOADING_AFTER_MS = 300;

/** What a failed run reads as: in the reader's words, never CodeWork's internal ids. */
const noticeOf = (kind: string, message: string): Notice => {
	switch (kind) {
		// The session's sandbox is gone, so it can't run; its conversation is still saved and readable.
		case "sandbox-mount-error":
			return {
				title: "Expired",
				description: "This session can't be picked up again. Start a new session to keep going.",
				tone: "expired",
			};
		case "no-model-error":
			return { title: "No Model", description: "Configure a provider, or set a model in settings.", tone: "error" };
		case "turn_limit":
			return { title: "Turn Limit Reached", description: cleanAlertMessage(message), tone: "error" };
		default:
			return { title: "Something Went Wrong", description: cleanAlertMessage(message), tone: "error" };
	}
};

/** Whether `held` already has `part`'s text and more, streamed in after that checkpoint. */
const streamedPast = (held: Part, part: Part) =>
	(held.type === "text" &&
		part.type === "text" &&
		held.text.length > part.text.length &&
		held.text.startsWith(part.text)) ||
	(held.type === "thinking" &&
		part.type === "thinking" &&
		held.thinking.length > part.thinking.length &&
		held.thinking.startsWith(part.thinking));

const streamedText = (part: Part | undefined) =>
	part?.type === "text" ? part.text : part?.type === "thinking" ? part.thinking : undefined;

/**
 * `parts` with a delta folded in where it continues the held text exactly: at the held length, or
 * at 0 for a part not held yet, which it starts. Undefined drops it until the next checkpoint. A
 * part index past the held ones (a tool call between is not streamed) is padded with blank text.
 */
const foldDelta = (
	parts: readonly Part[],
	{ partIndex, kind, offset, delta }: LiveDelta,
	mutable = false,
): Part[] | undefined => {
	const part = parts[partIndex];
	const held = streamedText(part);
	const starts = offset === 0 && (part === undefined || held === "");
	if (!starts && (part?.type !== kind || held?.length !== offset)) return undefined;
	const text = (starts ? "" : held) + delta;
	const next: Part =
		kind === "text"
			? { ...(part?.type === "text" ? part : { type: "text" as const }), text }
			: { ...(part?.type === "thinking" ? part : { type: "thinking" as const }), thinking: text };
	const padded = mutable ? (parts as Part[]) : [...parts];
	while (padded.length < partIndex) padded.push({ type: "text", text: "" });
	padded[partIndex] = next;
	return padded;
};

// Records the single replaced index between two message arrays so quiet checks and O(1) lookups skip scanning.
const arrayReplacements = new WeakMap<readonly HistoryEntry[], WeakMap<readonly HistoryEntry[], number>>();

function recordReplacement(prev: readonly HistoryEntry[], next: readonly HistoryEntry[], index: number) {
	let map = arrayReplacements.get(prev);
	if (map === undefined) {
		map = new WeakMap();
		arrayReplacements.set(prev, map);
	}
	map.set(next, index);
}

const replacementIndexOf = (prev: readonly HistoryEntry[], next: readonly HistoryEntry[]) =>
	arrayReplacements.get(prev)?.get(next);

/** Applies a frame's update batch with at most one message-array copy and tail-first lookup. */
const applyBatch = (state: State, batch: readonly Update[]): State => {
	if (state.status !== "ready" || batch.length === 0) return state;
	let info = state.info;
	let queued = state.queued;
	let early: ReadonlyMap<string, readonly Part[]> | undefined = state.early;
	let earlyMutable: Map<string, readonly Part[]> | undefined;
	let messages: HistoryEntry[] | undefined;
	let clonedDrafts: WeakSet<HistoryEntry> | undefined;
	let changed = false;
	let replacedIndex: number | "many" = -1;
	let lastHitId: string | undefined;
	let lastHitIndex = -1;

	const currentMessages = () => messages ?? state.messages;
	const findIndex = (id: string) => {
		const list = currentMessages();
		if (id === lastHitId && list[lastHitIndex]?.id === id) return lastHitIndex;
		for (let i = list.length - 1; i >= 0; i--) {
			if (list[i]!.id === id) {
				lastHitId = id;
				lastHitIndex = i;
				return i;
			}
		}
		return -1;
	};
	const noteReplace = (index: number) => {
		if (replacedIndex === -1 || replacedIndex === index) replacedIndex = index;
		else replacedIndex = "many";
	};
	const ensureMessages = () => {
		messages ??= [...state.messages];
		return messages;
	};
	const ensureEarly = () => {
		if (earlyMutable === undefined) {
			earlyMutable = new Map(early);
			early = earlyMutable;
		}
		return earlyMutable;
	};

	for (const update of batch) {
		switch (update._tag) {
			case "Info":
				if (update.info !== info) {
					info = update.info;
					changed = true;
				}
				break;
			case "Queue":
				if (update.queued !== queued) {
					queued = update.queued;
					changed = true;
				}
				break;
			case "Delta": {
				const { entryId } = update.delta;
				const list = currentMessages();
				const index = findIndex(entryId);
				const draft = index === -1 ? undefined : list[index];
				if (draft === undefined) {
					// The reply's row has not landed yet: its first deltas wait for it here.
					const parts = foldDelta(early?.get(entryId) ?? [], update.delta);
					if (parts !== undefined) {
						ensureEarly().set(entryId, parts);
						changed = true;
					}
					break;
				}
				if (draft.state !== "draft") break;
				const owned = clonedDrafts?.has(draft) === true;
				const parts = foldDelta(draft.parts, update.delta, owned);
				if (parts !== undefined) {
					if (!owned) {
						const nextDraft: HistoryEntry = { ...draft, parts };
						ensureMessages()[index] = nextDraft;
						clonedDrafts ??= new WeakSet();
						clonedDrafts.add(nextDraft);
					}
					noteReplace(index);
					changed = true;
				}
				break;
			}
			case "Message": {
				const { id } = update.message;
				const list = currentMessages();
				const index = findIndex(id);
				const oldest = list[0];
				// A message older than the window has not been paged in; its page will carry it.
				if (index === -1 && state.more && oldest !== undefined && update.message.seq < oldest.seq) break;
				// A streamed draft can land just after the reply it belongs to ended; an ended reply stays ended.
				const previous = index === -1 ? undefined : list[index];
				if (previous !== undefined && update.message.state === "draft" && previous.state !== "draft") break;
				const held = previous?.parts ?? early?.get(id);
				const streaming =
					update.message.state === "draft" && (previous === undefined || previous.state === "draft");
				const merged =
					held === undefined
						? update.message.parts
						: update.message.parts.map((part, at) => {
								const old = held[at];
								if (old === undefined) return part;
								return samePart(old, part) || (streaming && streamedPast(old, part)) ? old : part;
							});
				const message = {
					...update.message,
					parts: streaming && held !== undefined ? [...merged, ...held.slice(merged.length)] : merged,
				};
				if (early?.has(id) === true) ensureEarly().delete(id);
				const target = ensureMessages();
				if (previous === undefined) {
					lastHitId = id;
					lastHitIndex = target.length;
					target.push(message);
					replacedIndex = "many";
				} else {
					target[index] = message;
					noteReplace(index);
				}
				if (queued.some((prompt) => prompt.id === id)) {
					queued = queued.filter((prompt) => prompt.id !== id);
				}
				changed = true;
				break;
			}
		}
	}

	if (!changed) return state;
	const nextMessages = messages ?? state.messages;
	if (typeof replacedIndex === "number" && replacedIndex >= 0 && nextMessages.length === state.messages.length) {
		recordReplacement(state.messages, nextMessages, replacedIndex);
	}
	return {
		...state,
		info,
		queued,
		...(early === undefined ? {} : { early }),
		messages: nextMessages,
	};
};

// Short-circuits on the first non-whitespace char instead of allocating a trimmed copy of a long streaming draft.
const hasNonSpace = (text: string) => /\S/.test(text);

/** Whether `next` only grows text a draft already had: the same parts, each as blank as before. */
const streamedInto = (previous: HistoryEntry, next: HistoryEntry) =>
	previous.id === next.id &&
	previous.state === "draft" &&
	next.state === "draft" &&
	previous.error === next.error &&
	previous.parts.length === next.parts.length &&
	previous.parts.every((part, at) => {
		const other = next.parts[at]!;
		if (part === other) return true;
		if (part.type === "text" && other.type === "text") return hasNonSpace(part.text) === hasNonSpace(other.text);
		return (
			part.type === "thinking" &&
			other.type === "thinking" &&
			part.redacted === other.redacted &&
			hasNonSpace(part.thinking) === hasNonSpace(other.thinking)
		);
	});

/** Whether `next` differs from `previous` only by text streamed into its drafts. */
const sameStructure = (previous: State, next: State) => {
	if (previous === next) return true;
	if (
		previous.status !== "ready" ||
		next.status !== "ready" ||
		previous.info !== next.info ||
		previous.more !== next.more ||
		previous.queued !== next.queued ||
		previous.after !== next.after ||
		previous.messages.length !== next.messages.length
	)
		return false;
	const replaced = replacementIndexOf(previous.messages, next.messages);
	if (replaced !== undefined) {
		const a = previous.messages[replaced]!;
		const b = next.messages[replaced]!;
		return a === b || streamedInto(a, b);
	}
	return previous.messages.every(
		(message, at) => message === next.messages[at] || streamedInto(message, next.messages[at]!),
	);
};

/**
 * A conversation as it streams. `quiet` holds while only a draft's text grows, so the transcript
 * re-renders on structure alone; a streaming row reads its own text in O(1) through `message`.
 */
function conversationStore(initial: State) {
	const live = Atom.make<State>(initial);
	const quiet = Atom.make((get) => get(live)).pipe(Atom.withEquality(sameStructure));
	let indexedMessages: readonly HistoryEntry[] | undefined;
	const indexById = new Map<string, number>();
	const lookup = (messages: readonly HistoryEntry[], id: string): HistoryEntry | undefined => {
		if (indexedMessages !== messages) {
			const replaced = indexedMessages === undefined ? undefined : replacementIndexOf(indexedMessages, messages);
			if (replaced !== undefined && indexedMessages![replaced]?.id === messages[replaced]?.id) {
				indexedMessages = messages;
			} else if (replaced !== undefined) {
				const prevId = indexedMessages![replaced]?.id;
				if (prevId !== undefined) indexById.delete(prevId);
				indexById.set(messages[replaced]!.id, replaced);
				indexedMessages = messages;
			} else {
				indexById.clear();
				for (let i = 0; i < messages.length; i++) indexById.set(messages[i]!.id, i);
				indexedMessages = messages;
			}
		}
		const at = indexById.get(id);
		return at === undefined ? undefined : messages[at];
	};
	const message = Atom.family((id: string) =>
		Atom.make((get) => {
			const state = get(live);
			return state.status === "ready" ? lookup(state.messages, id) : undefined;
		}).pipe(Atom.setIdleTTL(0)),
	);
	return { live, quiet, message };
}

/** Forks the conversation at an entry; undefined for view-only member sessions. */
const ForkContext = createContext<
	| {
			readonly fork: (entry: HistoryEntry) => void;
			readonly forkWorktree?: ((entry: HistoryEntry) => void) | undefined;
	  }
	| undefined
>(undefined);

/** An entry a fork can start at: committed, so its place in the line is final. */
const forkable = (entry: HistoryEntry | undefined): entry is HistoryEntry => entry?.state === "committed";

const noMessage = Atom.make<HistoryEntry | undefined>(undefined);
const StreamedContext = createContext<(id: string) => Atom.Atom<HistoryEntry | undefined>>(() => noMessage);

/** A reply's answer (its text parts, as one), or the text of its part `at`. */
function textOf(reply: HistoryEntry, at?: number) {
	if (at !== undefined) {
		const part = reply.parts[at];
		return part?.type === "thinking" ? part.thinking : part?.type === "text" ? part.text : "";
	}
	// Fast path for the common 0- or 1-text-part reply: avoids allocating arrays on every streaming delta.
	let first: string | undefined;
	let joined: string[] | undefined;
	for (const part of reply.parts) {
		if (part.type !== "text") continue;
		if (first === undefined) {
			first = part.text;
		} else {
			joined ??= [first];
			joined.push(part.text);
		}
	}
	return joined === undefined ? (first ?? "") : joined.join("\n\n");
}

/**
 * `textOf` a reply as it streams: a draft reads its live message, so a streamed update re-renders
 * only the row showing it. A settled reply, or one this conversation does not hold, reads as given.
 */
function useStreamed(reply: HistoryEntry, at?: number) {
	const message = use(StreamedContext);
	const select = (entry: HistoryEntry | undefined) => (entry === undefined ? undefined : textOf(entry, at));
	return useAtomValue(reply.state === "draft" ? message(reply.id) : noMessage, select) ?? textOf(reply, at);
}

/**
 * Asks the session backend to follow the thread, loads its newest page, then applies every update
 * published after that page. Older pages load on demand. A dropped connection resumes where it
 * left off.
 */
function useConversation(thread: ThreadRef) {
	const bus = useBus();
	const registry = use(RegistryContext);
	const [store] = useState(() => conversationStore(remembered(threadKey(thread))));
	const state = useAtomValue(store.quiet);
	const setState = useAtomSet(store.live);
	const paging = useRef(false);

	// As last streamed, not as last quiet: the next thread's first render may stand this one in.
	useEffect(
		() =>
			registry.subscribe(store.live, (latest) => {
				if (latest.status === "ready") remember(threadKey(thread), latest);
			}),
		[registry, store, thread],
	);

	const page = async (before: number | undefined) => {
		const reply = decodeWindow(
			(
				await bus.request({
					topic: topics.page,
					payload: { ...thread, limit: PAGE, ...(before === undefined ? {} : { before }) },
				})
			).payload,
		);
		return Option.getOrUndefined(reply);
	};

	useEffect(() => {
		let active = true;
		const fail = (message: string) => {
			if (active) setState({ status: "failed", message });
		};
		void (async () => {
			const reply = decodeFollowReply(
				(await bus.request({ topic: topics.follow, payload: { ...thread, limit: PAGE } })).payload,
			);
			if (Option.isSome(reply) && reply.value._tag === "Failed") return fail(reply.value.message);
			// 1-RTT fast path: follow reply embeds the initial Window when the backend supports `limit`.
			const embedded = Option.isSome(reply) && reply.value._tag === "Done" ? reply.value.window : undefined;
			const window = embedded ?? (await page(undefined));
			if (window === undefined) return fail(`Could not load session ${threadKey(thread)}.`);
			if (window._tag === "Failed") return fail(window.message);
			const { info, messages, more, queued, seq } = window;
			if (active) setState({ status: "ready", info, messages, more, queued, after: seq });
		})().catch(() => fail("The CodeWork server is not reachable."));
		return () => {
			active = false;
		};
	}, [bus, thread, page]);

	const after = state.status === "ready" ? state.after : undefined;
	const tabActive = useTabActive();
	const tabActiveRef = useRef(tabActive);
	useLayoutEffect(() => {
		tabActiveRef.current = tabActive;
	}, [tabActive]);

	// Updates that arrive within a frame apply together in one render.
	// While a tab is hidden in the LRU cache (or window hidden), deltas buffer with 0 rAF / 0 React commits
	// and flush atomically in a single frame the instant the tab becomes active again.
	const pending = useRef<Update[]>([]);
	const scheduled = useRef<() => void>(undefined);

	const flushPending = useStableCallback(() => {
		scheduled.current?.();
		scheduled.current = undefined;
		const batch = pending.current;
		if (batch.length === 0) return;
		pending.current = [];
		setState((current) => applyBatch(current, batch));
	});

	useEffect(() => () => scheduled.current?.(), []);

	// Flush buffered deltas immediately when this tab is revealed or the window becomes visible.
	useEffect(() => {
		if (tabActive && !document.hidden && pending.current.length > 0) {
			flushPending();
		}
		if (!tabActive) return;
		const onVisibility = () => {
			if (!document.hidden && tabActiveRef.current && pending.current.length > 0) {
				flushPending();
			}
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, [tabActive, flushPending]);

	useEvents(after === undefined ? undefined : { topics: [topics.thread(threadKey(thread))], after }, (item) => {
		if ("_tag" in item) return;
		const update = decodeUpdate(item.payload);
		if (Option.isNone(update)) return;
		pending.current.push(update.value);
		// Inactive background tabs stay completely idle (0 rAF, 0 React renders) while buffering every update.
		if (!tabActiveRef.current) return;
		// When the OS window is occluded/hidden, skip high-frequency text deltas (0 streaming GPU/CPU work),
		// but still commit low-frequency durable updates (`Message`, `Info`, `Queue`, `Removed`) via timer.
		if (document.hidden) {
			if (update.value._tag === "Delta") return;
			if (scheduled.current !== undefined) return;
			const timer = setTimeout(flushPending, 0);
			scheduled.current = () => clearTimeout(timer);
			return;
		}
		if (scheduled.current !== undefined) return;
		const frame = requestAnimationFrame(flushPending);
		scheduled.current = () => cancelAnimationFrame(frame);
	});

	const oldest = state.status === "ready" && state.more ? state.messages[0]?.seq : undefined;
	const loadOlder = () => {
		if (oldest === undefined || paging.current) return;
		paging.current = true;
		void page(oldest)
			.then((window) => {
				if (window?._tag !== "Window") return;
				setState((current) => {
					if (current.status !== "ready") return current;
					const known = new Set(current.messages.map((message) => message.id));
					const older = window.messages.filter((message) => !known.has(message.id));
					return { ...current, messages: [...older, ...current.messages], more: window.more };
				});
			})
			.finally(() => {
				paging.current = false;
			});
	};

	return { state, loadOlder, message: store.message };
}

const emptySkillMap: ReadonlyMap<string, SkillOption> = new Map();
const emptySpaceAtom: ReturnType<typeof spaceAtom> = Atom.make(AsyncResult.initial()) as ReturnType<typeof spaceAtom>;
const SkillsContext = createContext<ReadonlyMap<string, SkillOption>>(emptySkillMap);
const InspectSkillContext = createContext<((entryId: string, name: string, hidden: boolean) => void) | undefined>(
	undefined,
);
const OpenFileContext = createContext<((path: string, kind: "file" | "directory") => void) | undefined>(undefined);

/** A sent prompt as the conversation shows it until the backend echoes it. */
const standIn = (thread: ThreadRef, prompt: Handoff): HistoryEntry => ({
	id: prompt.id,
	threadId: thread.threadId ?? thread.sessionId,
	seq: Number.MAX_SAFE_INTEGER,
	role: "user",
	state: "committed",
	createdAt: prompt.createdAt,
	updatedAt: prompt.createdAt,
	parts: [
		...(prompt.skills ?? []).map((name) => ({ type: "skill" as const, name })),
		{ type: "text", text: prompt.text },
	],
	size: 0,
});

function Conversation({
	thread,
	paneId,
	compact,
	previous,
}: {
	readonly thread: ThreadRef;
	readonly paneId: string;
	readonly compact: boolean;
	/** The thread shown before this one; its last state stands in, inert, while this one loads. */
	readonly previous: string | undefined;
}) {
	const { state: loaded, loadOlder, message } = useConversation(thread);
	const slow = useSlow(loaded.status === "loading");
	// Prompts sent while idle, shown before the backend echoes them: it queues a prompt before the
	// conversation takes it in, which would otherwise flash a queue row. Each leaves once echoed.
	// The start page's first prompt arrives the same way, handed over with the new session.
	const [sent, setSent] = useState<readonly HistoryEntry[]>(() => {
		const handoff = thread.threadId === undefined ? handoffs.get(thread.sessionId) : undefined;
		return handoff === undefined ? [] : [standIn(thread, handoff)];
	});
	useEffect(() => void handoffs.delete(thread.sessionId), [thread.sessionId]);
	if (loaded.status === "ready" && sent.length > 0) {
		const echoed = new Set(loaded.messages.map((message) => message.id));
		if (sent.some((message) => echoed.has(message.id))) setSent(sent.filter((message) => !echoed.has(message.id)));
		// A parked prompt waits for the next message as a queue row, with its actions, whichever page shows it first.
		const parked = new Set(loaded.info.parked ? loaded.queued.map((prompt) => prompt.id) : []);
		if (sent.some((message) => parked.has(message.id))) setSent(sent.filter((message) => !parked.has(message.id)));
	}
	// A run that stops or fails before taking a prompt in leaves it queued for the next wake: its
	// stand-in goes, so the queue row and its actions show again.
	const run = loaded.status === "ready" ? loaded : undefined;
	const failure = run?.info.failure;
	const machineId = run?.info.machineId;
	const projectId = run?.info.project?.id;
	const spaceId = run?.info.spaceId;
	const skills = useSpaceSkills(machineId, projectId, spaceId);
	const skillMap = useMemo(() => new Map(skills.map((skill) => [skill.name, skill] as const)), [skills]);
	const spaceKey = machineId !== undefined && spaceId !== undefined ? `${machineId}/${spaceId}` : undefined;
	const currentSpaceAtom = useMemo(() => (spaceKey === undefined ? emptySpaceAtom : spaceAtom(spaceKey)), [spaceKey]);
	const space = Option.getOrNull(AsyncResult.value(useAtomValue(currentSpaceAtom)));
	const spaceRoot = space?.location;
	const atomRegistry = use(RegistryContext);
	const shell = useShell();
	const setChanges = useAtomSet(changesAtom(threadKey(thread)));
	const setFilesTarget = useAtomSet(filesTargetAtom(threadKey(thread)));
	const setTerminalTarget = useAtomSet(terminalTargetAtom(threadKey(thread)));
	const setInspectedSkill = useAtomSet(inspectedSkillAtom(threadKey(thread)));
	const directory = run?.info.directory;
	const hostDir = run?.info.hostDir;
	const openFile = useCallback(
		(relPath: string, entryKind: "file" | "directory") => {
			if (machineId === undefined || spaceId === undefined || spaceKey === undefined) return;
			const base = directory ?? spaceRoot ?? hostDir ?? "/";
			const resolved = joinPosix(base, relPath);
			requestOpenFile(atomRegistry, { spaceKey, paneId, path: resolved, kind: entryKind });
			shell.open(filesAddress(machineId, spaceId), { focus: false });
		},
		[atomRegistry, directory, hostDir, machineId, paneId, shell, spaceId, spaceKey, spaceRoot],
	);
	useEffect(() => {
		if (machineId !== undefined && spaceId !== undefined) {
			setChanges(changesAddress(machineId, spaceId));
			const target = {
				machineId,
				spaceId,
				...(directory === undefined ? {} : { directory }),
			};
			setFilesTarget(target);
			setTerminalTarget(target);
		}
	}, [machineId, spaceId, directory, setChanges, setFilesTarget, setTerminalTarget]);
	useEffect(() => {
		if (machineId === undefined || spaceId === undefined) return;
		const key = terminalSpaceKey(machineId, spaceId);
		if (atomRegistry.get(terminalCapabilityAtom(key)) !== undefined) return;
		let cancelled = false;
		void createTerminalClient(atomRegistry, machineId, spaceId)
			.capability()
			.then((res) => {
				if (!cancelled && res.ok) atomRegistry.set(terminalCapabilityAtom(key), res.data);
			});
		return () => {
			cancelled = true;
		};
	}, [machineId, spaceId, atomRegistry]);
	const outcome = `${run?.info.runState}|${failure?.kind ?? ""}|${failure?.message ?? ""}`;
	const [seenOutcome, setSeenOutcome] = useState(outcome);
	if (outcome !== seenOutcome) {
		setSeenOutcome(outcome);
		// The first state read is no change of run: a new session's row can land idle before its run
		// takes the first prompt, and dropping its stand-in then would flash an empty conversation.
		const changed = !seenOutcome.startsWith("undefined|");
		if (sent.length > 0 && ((changed && run?.info.runState === "idle") || failure !== undefined)) setSent([]);
	}
	let state: State = loaded;
	if (loaded.status === "ready" && sent.length > 0) {
		const ids = new Set(sent.map((message) => message.id));
		state = {
			...loaded,
			messages: [...loaded.messages, ...sent],
			queued: loaded.queued.some((prompt) => ids.has(prompt.id))
				? loaded.queued.filter((prompt) => !ids.has(prompt.id))
				: loaded.queued,
		};
	}
	const sending = (prompt: Handoff) => setSent((current) => [...current, standIn(thread, prompt)]);
	// A prompt this window sent is pending until it lands in app.db, as a message or a queued prompt.
	const key = threadKey(thread);
	const inFlight = usePendingPrompts(key);
	const { landed, forget, stop } = useSent();
	// A stop CodeWork accepted, from any window or before a reload, shows as this window's own until the run ends.
	const stopAccepted = loaded.status === "ready" && loaded.info.stopping;
	useEffect(() => {
		if (stopAccepted) stop(key);
	}, [stopAccepted, key, stop]);
	useEffect(() => {
		if (loaded.status !== "ready" || inFlight.size === 0) return;
		const known = new Set([...loaded.messages, ...loaded.queued].map((item) => item.id));
		landed(
			key,
			[...inFlight].filter((id) => known.has(id)),
		);
	}, [loaded, inFlight, key, landed]);
	// Only this view hears the thread's rows land, so what it sent goes with it.
	useEffect(() => () => forget(key), [key, forget]);
	const phase = useRunDisplay([{ key, runState: loaded.status === "ready" ? loaded.info.runState : "idle" }]);
	const unsent = (id: string) => setSent((current) => current.filter((message) => message.id !== id));
	// A fork opens in a frame of its own once the backend answers, by then in app.db.
	const bus = useBus();
	const inspectSkill = useStableCallback((entryId: string, name: string, hidden: boolean) => {
		if (sent.some((message) => message.id === entryId)) return;
		setInspectedSkill({
			sessionId: thread.sessionId,
			...(thread.threadId === undefined ? {} : { threadId: thread.threadId }),
			entryId,
			name,
			hidden,
		});
		shell.open("codework://skill", { where: "right", focus: true });
	});
	const [forkError, setForkError] = useState<string>();
	const forkAt = useStableCallback((entry: HistoryEntry, inWorktree = false) => {
		// A prompt this window sent and app.db holds only as a stand-in has no place to fork at yet.
		if (sent.some((message) => message.id === entry.id)) return;
		setForkError(undefined);
		void bus
			.request({
				topic: topics.fork,
				payload: encodeFork({ ...thread, entryId: entry.id, ...(inWorktree ? { worktree: {} } : {}) }),
			})
			.then((reply) => Option.getOrUndefined(decodeForked(reply.payload)))
			.catch(() => undefined)
			.then((forked) => {
				if (forked?._tag === "Forked")
					shell.open(threadAddress({ sessionId: thread.sessionId, threadId: forked.threadId }), {
						where: "split-right",
						focus: true,
					});
				else setForkError(forked?.message ?? "The CodeWork server is not reachable.");
			});
	});
	// Named from the sessions list at once, so the frame never shows its default title while loading.
	const listed = useListedSession(thread.sessionId);
	const title = state.status === "ready" ? state.info.title : listed?.title;
	// The list follows a rename; the loaded thread keeps the name it was opened with.
	const project = listed?.project ?? (state.status === "ready" ? state.info.project : undefined);
	const projectName = project?.name;

	const [settings] = useSettings(paneId);
	const computedTitle = settings
		? projectName === undefined
			? "Settings"
			: `${projectName} / Settings`
		: title === undefined
			? undefined
			: projectName === undefined
				? title
				: `${projectName} / ${title}`;
	useViewMeta({
		...(computedTitle === undefined ? {} : { title: computedTitle }),
		icon: Folder,
	});

	const models = useDismissibleNotice(
		`models:${thread.sessionId}`,
		useModelsNotice(
			state.status === "ready" ? state.info.hostDir : undefined,
			state.status === "ready" ? state.info.machineId : undefined,
		),
	);
	const [sendError, setSendError] = useState<string>();
	const [relinkError, setRelinkError] = useState<string>();
	const [dismissedRecoverySpace, setDismissedRecoverySpace] = useState<string>();
	// A queued prompt taken back to edit; the composer puts its text above the draft.
	const [restored, setRestored] = useState<{
		readonly text: string;
		readonly skills?: ReadonlyArray<string>;
		readonly key: number;
	}>();
	const restore = (prompt: { readonly text: string; readonly skills?: ReadonlyArray<string> }) =>
		setRestored((current) => ({ ...prompt, key: (current?.key ?? 0) + 1 }));
	const [dismissedRunFailure, setDismissedRunFailure] = useState<string>();
	const runFailureNotice: Notice | undefined =
		// A failed reply already says why where it failed; the notice is for a run that failed before replying.
		state.status === "ready" &&
		state.info.failure !== undefined &&
		state.messages.at(-1)?.error !== state.info.failure.message
			? noticeOf(state.info.failure.kind, state.info.failure.message)
			: undefined;
	const runFailureKey =
		runFailureNotice === undefined ? undefined : `${runFailureNotice.title}|${runFailureNotice.description ?? ""}`;

	const composer = useRef<HTMLDivElement>(null);
	// The last composer's height, so a conversation opens at its end with the composer already
	// counted and the list does not scroll again once it is measured.
	const [inset, setInset] = useState(lastInset);
	// Before paint, so the first frame is laid out with the composer's height.
	useLayoutEffect(() => {
		const element = composer.current;
		if (element === null) return;
		const sync = () => {
			const height = element.getBoundingClientRect().height;
			// Hidden LRU tabs report height === 0; guard so `lastInset` never collapses.
			if (height === 0) return;
			const next = Math.ceil(height);
			if (next !== lastInset) lastInset = next;
			setInset(next);
		};
		sync();
		return observeResize(element, sync);
	}, [state.status]);

	// A thread not shown lately keeps the one before it in view, inert, for a quick load.
	const stand =
		state.status === "loading" && !slow && previous !== undefined ? recent.get(previous)?.state : undefined;
	const view = stand ?? state;
	const viewMachineId = view.status === "ready" ? view.info.machineId : "";
	const readOnly = useAtomValue(machineReadOnlyAtom(viewMachineId));
	if (view.status === "loading") return <Loading prompt={sent[0]} />;
	if (view.status === "failed") return <p className="p-3 text-ink-muted">{view.message}</p>;
	const running = isRunning(view);

	const recoveryAlert = buildWorktreeRecoveryAlert({
		thread,
		info: view.info,
		onError: setRelinkError,
		onDismiss: () => {
			setDismissedRecoverySpace(view.info.spaceId);
			setRelinkError(undefined);
		},
	});

	// Build unified composer alert stack: persistent states behind, newest action failure at front.
	const alerts: AlertItem[] = [];
	if (models !== undefined) {
		alerts.push(models);
	}
	// Skip duplicate "Sandbox directory not found" run failure when Worktree Recovery already explains it.
	const redundantMissingWorktreeFailure =
		recoveryAlert !== undefined &&
		view.info.failure !== undefined &&
		/enoent|no longer exists|not found|missing|worktree directory/i.test(
			`${view.info.failure.kind} ${view.info.failure.message}`,
		);
	if (runFailureNotice !== undefined && runFailureKey !== dismissedRunFailure && !redundantMissingWorktreeFailure) {
		alerts.push({
			id: `run-failure:${runFailureKey}`,
			...runFailureNotice,
			onDismiss: () => setDismissedRunFailure(runFailureKey),
		});
	}
	if (recoveryAlert !== undefined && dismissedRecoverySpace !== view.info.spaceId) alerts.push(recoveryAlert);
	if (forkError !== undefined) {
		const unreachable = isUnreachableMessage(forkError);
		alerts.push({
			id: "fork-error",
			title: "Not Forked",
			description: unreachable ? forkError : cleanAlertMessage(forkError),
			tone: unreachable ? "warning" : "error",
			onDismiss: () => setForkError(undefined),
		});
	}
	if (relinkError !== undefined) {
		const unreachable = isUnreachableMessage(relinkError);
		alerts.push({
			id: "relink-error",
			title: "Relink Failed",
			description: unreachable ? relinkError : cleanAlertMessage(relinkError),
			tone: unreachable ? "warning" : "error",
			onDismiss: () => setRelinkError(undefined),
		});
	}
	if (sendError !== undefined) {
		const unreachable = isUnreachableMessage(sendError);
		alerts.push({
			id: "send-error",
			title: "Not Sent",
			description: unreachable ? sendError : cleanAlertMessage(sendError),
			tone: unreachable ? "warning" : "error",
			onDismiss: () => setSendError(undefined),
		});
	}

	return (
		<div inert={stand !== undefined} className="relative flex h-full flex-col">
			{!compact && (
				<div className="flex h-pane shrink-0 items-center justify-between gap-2 border-b border-edge px-3 select-none">
					<div className="flex min-w-0 items-center gap-1.5 text-xs">
						{projectName !== undefined && (
							<>
								<Folder size={13} className="shrink-0 text-ink-muted" aria-hidden />
								<span className="max-w-44 shrink-0 truncate text-ink-muted">{projectName}</span>
								<span className="shrink-0 text-ink-muted/45">/</span>
							</>
						)}
						<span className="min-w-0 truncate font-medium text-ink">{title ?? "Session"}</span>
					</div>
					<div className="flex shrink-0 items-center gap-1">
						<Slot
							name="session.header"
							props={{
								sessionId: thread.sessionId,
								...(thread.threadId === undefined ? {} : { threadId: thread.threadId }),
								...(view.info.machineId === undefined ? {} : { machineId: view.info.machineId }),
								...(view.info.project?.id === undefined ? {} : { projectId: view.info.project.id }),
								...(view.info.spaceId === undefined ? {} : { spaceId: view.info.spaceId }),
								compact: false,
								readOnly,
							}}
						/>
					</div>
				</div>
			)}
			<SkillsContext value={skillMap}>
				<InspectSkillContext value={inspectSkill}>
					<OpenFileContext value={openFile}>
						<StreamedContext value={message}>
							<ForkContext
								value={
									readOnly
										? undefined
										: {
												fork: (entry) => forkAt(entry, false),
												...(view.info.hostDir === undefined
													? {}
													: { forkWorktree: (entry) => forkAt(entry, true) }),
											}
								}
							>
								<Transcript
									key={stand === undefined ? "own" : "stand"}
									state={view}
									running={running}
									phase={stand === undefined ? phase : view.info.runState}
									loadOlder={loadOlder}
									inset={inset}
								/>
							</ForkContext>
						</StreamedContext>
					</OpenFileContext>
				</InspectSkillContext>
			</SkillsContext>
			{/* Feathered fade behind the docked composer without backdrop-filter so live streaming never re-blurs every frame. */}
			<div
				aria-hidden
				style={{ height: inset + 40 }}
				className="pointer-events-none absolute inset-x-0 bottom-0 z-[5] bg-linear-to-t from-frame from-68% via-frame/92 via-84% to-transparent"
			/>
			<div
				ref={composer}
				className={`${contentWidth} pointer-events-none absolute inset-x-0 bottom-0 z-10 px-3 pb-3 *:pointer-events-auto`}
			>
				{readOnly ? (
					<div className="flex items-center justify-center gap-2 rounded-md border border-edge bg-frame-top px-4 py-2.5 text-xs text-ink-muted">
						<Eye size={14} aria-hidden />
						<span>View-only session from a shared workspace machine</span>
					</div>
				) : (
					<>
						<SessionPromptSeat sessionId={thread.sessionId} />
						{/* Idle too: prompts left waiting by a stop or a failure run with the next message, so they stay in view. */}
						{view.queued.length > 0 && (
							<Queue
								thread={thread}
								queued={view.queued}
								running={running}
								parked={view.info.parked}
								behind={alerts.length > 0}
								onError={setSendError}
								onRestore={restore}
							/>
						)}
						{/* Unified subtle alert stack (stacks like playing cards when > 2 alerts are active). */}
						<ComposerAlertStack items={alerts} className="mx-2" />
						<SessionComposer
							thread={thread}
							paneId={paneId}
							running={running}
							stopping={phase === "stopping"}
							info={view.info}
							onError={setSendError}
							onSending={sending}
							onUnsent={unsent}
							restored={restored}
							skills={skills}
							spaceRoot={spaceRoot}
							onOpenFile={openFile}
						/>
					</>
				)}
			</div>
		</div>
	);
}

/** True once something has been loading for a while, so a quick load keeps the thread before it in view. */
function useSlow(loading: boolean) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		if (!loading) return;
		const timer = setTimeout(() => setSlow(true), LOADING_AFTER_MS);
		return () => clearTimeout(timer);
	}, [loading]);
	return loading && slow;
}

/**
 * The frame while a thread it hasn't shown lately loads. A new session already has its first
 * prompt, so it shows in place at once; the caret below stands where the reply will be.
 */
function Loading({ prompt }: { readonly prompt: HistoryEntry | undefined }) {
	const text = prompt === undefined ? "" : textOf(prompt);
	return (
		<div className="flex h-full flex-col overflow-hidden pt-3">
			<div className={`${contentWidth} px-3`}>
				{prompt !== undefined && (
					<Message role="user" at={prompt.createdAt}>
						{text !== "" && <p className="min-w-0 whitespace-pre-wrap wrap-break-word line-clamp-4">{text}</p>}
					</Message>
				)}
				<div className="px-4 pt-1">
					<LoadingCaret />
				</div>
			</div>
		</div>
	);
}

/**
 * A typing caret: hidden for its first second, so a quick load never shows it, then a slow blink
 * (see `.loading-caret`). It runs only while on screen and its window is shown.
 */
function LoadingCaret() {
	return <span role="status" aria-label="Loading messages" className="block h-4 w-2 bg-ink-muted" />;
}

const turnKey = (turn: Turn) => turn.user?.id ?? turn.replies[0]?.id ?? "empty";
const createTurnKeyExtractor = () => (turn: Turn) => turnKey(turn);

function entryWeight(entry: HistoryEntry): number {
	let weight = 0;
	for (const part of entry.parts) {
		if (part.type === "text") weight += part.text.length;
		else if (part.type === "thinking") weight += part.thinking.length;
		else if (part.type === "toolCall") weight += 240;
	}
	return weight;
}

// LegendList averages sizes by type; bucket short/medium turns and isolate large ones (>= 4k) so they don't skew averages.
function turnType(turn: Turn) {
	let length = turn.user === undefined ? 0 : entryWeight(turn.user);
	for (const reply of turn.replies) length += entryWeight(reply);
	const bucket = Math.max(0, Math.floor(Math.log2(length / 1000)));
	return bucket < 2 ? `turn:${bucket}` : `turn:${turnKey(turn)}`;
}

const PROMPT_JUST_SENT_MS = 1500;
const PROMPT_RECENT_MS = 5000;

const TRANSCRIPT_HEADER = <div className="h-5" />;
const MAINTAIN_VISIBLE_CONTENT_POSITION = { data: true, size: true };

/**
 * The conversation as a list of turns. Sending a prompt anchors the new turn to the top of the
 * viewport, so older turns scroll above the screen unless the reader scrolls up.
 */
function Transcript({
	state,
	running,
	phase,
	loadOlder,
	inset,
}: {
	readonly state: Ready;
	readonly running: boolean;
	/** The run as drawn: the stored run state joined by a prompt or stop on its way. */
	readonly phase: Display;
	readonly loadOlder: () => void;
	/** The composer overlay's height. */
	readonly inset: number;
}) {
	// Per-mount keyExtractor lets LegendList's WeakMap size cache GC unmounted conversations.
	const [keyExtractor] = useState(createTurnKeyExtractor);
	const resolveModelName = useModelNameResolver(state.info.hostDir, state.info.machineId);
	const fallbackModelName = resolveModelName(state.info.model);
	const turns = useTurns(state.messages);
	const lastUser = turns.at(-1)?.user;
	// oxlint-disable-next-line react/purity -- useFollow reads what this decides on mount only.
	const sentAgo = lastUser === undefined ? Infinity : Date.now() - lastUser.createdAt;
	const { ref, onLoad, onScroll, following, scrollToBottom, anchoredEndSpace, maintainScrollAtEnd, pending, settled } =
		useFollow({
			lastUserId: lastUser?.id,
			anchored: running || sentAgo < PROMPT_RECENT_MS,
			// The start page's first prompt, handed over with the new session.
			rise: running && turns.length === 1 && sentAgo < PROMPT_JUST_SENT_MS,
			running,
			inset,
			anchorIndex: (promptId) => turns.findLastIndex((turn) => turn.user?.id === promptId),
		});
	// Debounce showing the scroll-to-bottom pill (150ms) so momentary bumps never flash; hide immediately.
	const [showJump, setShowJump] = useState(false);
	useEffect(() => {
		if (following || !settled) {
			setShowJump(false);
			return;
		}
		const timer = setTimeout(() => setShowJump(true), 150);
		return () => clearTimeout(timer);
	}, [following, settled]);
	const extraData = useMemo(() => ({ phase, fallbackModelName, pending }), [phase, fallbackModelName, pending]);

	if (turns.length === 0)
		return (
			<div className="flex min-h-0 flex-1 items-center justify-center p-3">
				<p className="text-center text-body text-ink-muted">Send a message to start the conversation.</p>
			</div>
		);
	const renderItem = ({ item, index }: LegendListRenderItemProps<Turn>) => {
		const turnModel = item.replies.find((reply) => reply.model !== undefined)?.model;
		const turnModelName = turnModel !== undefined ? resolveModelName(turnModel) : fallbackModelName;
		return (
			<TurnView
				turn={item}
				phase={index === turns.length - 1 ? phase : "idle"}
				pending={item.user !== undefined && item.user.id === pending}
				modelName={turnModelName}
			/>
		);
	};
	return (
		<>
			<LegendList<Turn>
				ref={ref}
				data={turns}
				extraData={extraData}
				keyExtractor={keyExtractor}
				getItemType={turnType}
				renderItem={renderItem}
				estimatedItemSize={90}
				recycleItems={false}
				showsHorizontalScrollIndicator={false}
				initialScrollAtEnd
				onLoad={onLoad}
				{...(anchoredEndSpace === undefined ? {} : { anchoredEndSpace })}
				contentInsetEndAdjustment={anchoredEndSpace === undefined ? 0 : inset}
				maintainScrollAtEnd={maintainScrollAtEnd}
				maintainScrollAtEndThreshold={1}
				maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
				onStartReached={state.more ? loadOlder : undefined}
				onScroll={onScroll}
				tabIndex={0}
				aria-label="Conversation"
				data-settled={settled}
				className={`min-h-0 flex-1 overflow-x-hidden overscroll-y-contain outline-none focus-visible:inset-ring focus-visible:inset-ring-edge [overflow-anchor:none] ${settled ? "" : "invisible"}`}
				ListHeaderComponent={TRANSCRIPT_HEADER}
				ListFooterComponent={
					<div aria-hidden style={{ height: (anchoredEndSpace === undefined ? inset : 0) + 24 }} />
				}
			/>
			{showJump && (
				<button
					type="button"
					aria-label="Scroll to bottom"
					title="Scroll to bottom"
					onClick={scrollToBottom}
					style={{ bottom: inset + 12 }}
					className="absolute left-1/2 z-[8] grid size-8 -translate-x-1/2 place-items-center rounded-full border border-edge bg-frame-top text-ink shadow-(--cw-menu-shadow) outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					<ArrowDown className="size-4" aria-hidden />
				</button>
			)}
		</>
	);
}

/** A user message and the agent's replies to it, up to the next user message. */
interface Turn {
	readonly user: HistoryEntry | undefined;
	readonly replies: readonly HistoryEntry[];
}

// Messages are the same objects unless they changed, so an unchanged turn keeps its object too.
const sameMessages = (a: Turn, b: Turn) =>
	a.user === b.user &&
	a.replies.length === b.replies.length &&
	a.replies.every((reply, index) => reply === b.replies[index]);

function turnsOf(entries: readonly HistoryEntry[], previous: readonly Turn[]): Turn[] {
	const turns: { user: HistoryEntry | undefined; replies: HistoryEntry[] }[] = [];
	for (const entry of entries) {
		const current = turns.at(-1);
		if (entry.role === "user" || current === undefined) turns.push({ user: undefined, replies: [] });
		const turn = turns.at(-1)!;
		if (entry.role === "user") turn.user = entry;
		else turn.replies.push(entry);
	}
	const known = new Map(previous.map((turn) => [turnKey(turn), turn]));
	return turns.map((turn) => {
		const old = known.get(turnKey(turn));
		return old !== undefined && sameMessages(old, turn) ? old : turn;
	});
}

/** Turns rebuilt on every structural update, keeping the objects of those that didn't change. */
function useTurns(messages: readonly HistoryEntry[]) {
	const [state, setState] = useState(() => ({ messages, turns: turnsOf(messages, []) }));
	if (state.messages === messages) return state.turns;
	const turns = turnsOf(messages, state.turns);
	setState({ messages, turns });
	return turns;
}

interface TurnProps {
	readonly turn: Turn;
	/** The run as drawn, for the last turn; idle for every other. */
	readonly phase: Display;
	/** Hidden until its prompt rises into its anchor. */
	readonly pending: boolean;
	readonly modelName: string | undefined;
}

const sameTurn = (a: TurnProps, b: TurnProps) =>
	a.turn === b.turn && a.phase === b.phase && a.pending === b.pending && a.modelName === b.modelName;

/**
 * What the work log can show: a tool call, readable thinking, or a note between calls. Thinking a
 * provider withholds (redacted, or reasoning sent without a summary) has nothing to show.
 */
const isWork = (part: Part) =>
	part.type === "toolCall" ||
	(part.type === "thinking" && part.redacted !== true && part.thinking.trim() !== "") ||
	(part.type === "text" && part.text.trim() !== "");

/**
 * The answer is the last reply's text; everything before it (thinking, tool calls, notes between
 * calls) is the work that led there, folded under one line.
 */
const TurnView = memo(function TurnView({ turn, phase, pending, modelName }: TurnProps) {
	const active = phase !== "idle";
	const last = turn.replies.at(-1);
	const answer = last?.parts.some((part) => part.type === "text") === true;
	const work = turn.replies.flatMap((reply) =>
		reply.parts.flatMap((part, at) =>
			(reply === last && part.type === "text") || !isWork(part) ? [] : [{ part, reply, at }],
		),
	);
	const interrupted = last?.state === "aborted";
	const failed = last?.error !== undefined;
	// While the agent works and no final answer is streaming yet (or a tool is still running), keep the work open.
	const toolRunning = work.some(
		({ part }) => part.type === "toolCall" && (part.status === "pending" || part.status === "running"),
	);
	const working = active && (last?.state !== "draft" || !answer || toolRunning);
	const started = turn.user?.createdAt ?? turn.replies[0]?.createdAt;
	const forkActions = use(ForkContext);
	const user = turn.user;
	const ended = active ? undefined : endOf(turn.replies);

	return (
		<section data-prompt-pending={pending || undefined} className={`${contentWidth} flex flex-col pt-2 pb-4`}>
			{user !== undefined && <UserMessage entry={user} />}
			{(work.length > 0 || working || answer || interrupted || failed) && (
				<Message
					role="assistant"
					at={turn.replies[0]?.createdAt}
					ended={ended}
					copyText={last === undefined ? "" : textOf(last)}
					onFork={forkActions !== undefined && forkable(last) ? () => forkActions.fork(last) : undefined}
					onForkWorktree={
						forkActions?.forkWorktree !== undefined && forkable(last)
							? () => forkActions.forkWorktree!(last)
							: undefined
					}
				>
					<WorkLog
						steps={work}
						started={started}
						ended={ended}
						working={working}
						phase={phase}
						modelName={modelName}
					/>
					{answer && last !== undefined && <Answer reply={last} />}
					{last?.error !== undefined ? (
						<p className="px-4 py-1 text-xs text-destructive">{last.error}</p>
					) : (
						interrupted && (
							<p className="flex items-center gap-1.5 px-4 py-1 text-xs text-ink-muted before:size-1.5 before:rounded-full before:bg-warning">
								Interrupted
							</p>
						)
					)}
				</Message>
			)}
		</section>
	);
}, sameTurn);

function Answer({ reply }: { readonly reply: HistoryEntry }) {
	const text = useStreamed(reply);
	return (
		<div className="min-w-0 px-4 pt-1 pb-1">
			<Markdown text={text} streaming={reply.state === "draft"} streamId={reply.id} />
		</div>
	);
}

function UserMessage({ entry }: { readonly entry: HistoryEntry }) {
	const kv = useKv();
	const shell = useShell();
	const skillMap = use(SkillsContext);
	const inspectSkill = use(InspectSkillContext);
	const openFile = use(OpenFileContext);
	const canInspectSkill = inspectSkill !== undefined && entry.seq !== Number.MAX_SAFE_INTEGER;
	const liveProvenance = useAtomValue(handoffProvenanceAtom, (map) => map.get(entry.id));
	const [storedProvenance, setStoredProvenance] = useState<HandoffProvenance | undefined>(undefined);
	const [expanded, setExpanded] = useState(false);
	const [overflows, setOverflows] = useState(false);
	const textRef = useRef<HTMLParagraphElement>(null);
	const text = entry.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
	const skillNames = useMemo(
		() => entry.parts.flatMap((part) => (part.type === "skill" ? [part.name] : [])),
		[entry.parts],
	);
	const parsedTerminal = useMemo(() => parsePromptTerminalContexts(text), [text]);
	const displayText = parsedTerminal.body;
	const terminalMentions = useMemo(
		() => splitTerminalContextMentions(displayText, parsedTerminal.entries),
		[displayText, parsedTerminal.entries],
	);
	const mentions = useMemo(() => splitSkillMentions(displayText, skillNames), [displayText, skillNames]);
	const images = entry.parts.filter((part) => part.type === "image").length;
	useEffect(() => {
		if (liveProvenance !== undefined) return;
		let active = true;
		void kv.get(`handoff/${entry.id}`).then((raw) => {
			if (!active || raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
			const rec = raw as Record<string, unknown>;
			if (typeof rec.fromSessionId === "string" && typeof rec.fromTitle === "string") {
				setStoredProvenance({
					fromSessionId: rec.fromSessionId,
					fromTitle: rec.fromTitle,
					hop: typeof rec.hop === "number" ? rec.hop : 1,
				});
			}
		});
		return () => {
			active = false;
		};
	}, [kv, entry.id, liveProvenance]);
	const provenance = liveProvenance ?? storedProvenance;
	useEffect(() => {
		const element = textRef.current;
		if (element === null || displayText === "") {
			setOverflows(false);
			return;
		}
		const measure = () => {
			if (!expanded) setOverflows(element.scrollHeight > element.clientHeight + 1);
		};
		measure();
		return observeResize(element, measure);
	}, [displayText, expanded]);
	return (
		<Message role="user" promptId={entry.id} at={entry.createdAt} copyText={text}>
			{provenance !== undefined && (
				<HandoffQuote
					provenance={provenance}
					onOpen={(split) =>
						shell.open(sessionAddress(provenance.fromSessionId), {
							where: split ? "split-right" : "tab",
							focus: true,
						})
					}
				/>
			)}
			{(mentions.unmatched.length > 0 || terminalMentions.unmatched.length > 0) && (
				<div className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${displayText !== "" ? "mb-1.5" : ""}`}>
					{mentions.unmatched.map((name) => {
						const skill = skillMap.get(name);
						return (
							<SkillInspectPopover
								key={name}
								name={name}
								skill={skill}
								{...(canInspectSkill
									? { onViewInstructions: () => inspectSkill(entry.id, name, skill?.hidden === true) }
									: {})}
							/>
						);
					})}
					{terminalMentions.unmatched.map((item, index) => (
						<TerminalContextPopover key={`unmatched-term-${item.label}-${index}`} item={item} />
					))}
				</div>
			)}
			{displayText !== "" && (
				<p
					ref={textRef}
					className={`min-w-0 whitespace-pre-wrap wrap-break-word ${expanded ? "" : "line-clamp-4"}`}
				>
					{terminalMentions.segments.map((segment, segIndex) => {
						if (segment.kind === "terminal") {
							return (
								<TerminalContextPopover key={`term-${segment.entry.label}-${segIndex}`} item={segment.entry} />
							);
						}
						const nested = splitSkillMentions(segment.value, skillNames);
						return nested.segments.map((part, partIndex) => {
							if (part.kind === "skill") {
								const skill = skillMap.get(part.name);
								return (
									<SkillInspectPopover
										key={`${part.name}-${segIndex}-${partIndex}`}
										name={part.name}
										skill={skill}
										{...(canInspectSkill
											? {
													onViewInstructions: () =>
														inspectSkill(entry.id, part.name, skill?.hidden === true),
												}
											: {})}
									/>
								);
							}
							const files = splitFileMentions(part.value);
							return files.map((filePart, fileIndex) => {
								if (filePart.kind === "text") return filePart.value;
								return (
									<FileMentionBadge
										key={`${filePart.path}-${segIndex}-${partIndex}-${fileIndex}`}
										path={filePart.path}
										entryKind={filePart.entryKind}
										onOpen={openFile}
									/>
								);
							});
						});
					})}
				</p>
			)}
			{overflows && (
				<button
					type="button"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
					className="mt-1 rounded-sm px-1 py-0.5 text-xs text-message-ink/65 transition-[transform,background-color,color] duration-150 ease-out hover:bg-message-ink/10 hover:text-message-ink active:scale-[0.97]"
				>
					{expanded ? "See Less" : "See More"}
				</button>
			)}
			{images > 0 && <p className="text-xs text-message-ink/65">{images === 1 ? "1 image" : `${images} images`}</p>}
		</Message>
	);
}

/** Concentric inset reference card shown above a user prompt handed off from another session. */
function HandoffQuote({
	provenance,
	onOpen,
}: {
	readonly provenance: HandoffProvenance;
	readonly onOpen: (split: boolean) => void;
}) {
	const hopLabel = provenance.hop > 1 ? ` · Hop ${provenance.hop}` : "";
	return (
		<button
			type="button"
			data-slot="handoff-provenance"
			onClick={(event) => onOpen(event.shiftKey)}
			title={`Open source session: ${provenance.fromTitle}${hopLabel} (Shift-click to split right)`}
			aria-label={`Handoff from ${provenance.fromTitle}${hopLabel}. Open source session.`}
			// Outer bubble is rounded-2xl (16px) with px-3.5 (14px) / py-2.5 (10px); pulling in by 8px/4px leaves a 6px gap → 10px concentric radius.
			className="group relative -mx-2 -mt-1 mb-2 flex w-[calc(100%+1rem)] cursor-pointer touch-manipulation items-center gap-2 overflow-hidden rounded-[10px] bg-ink/[0.045] py-1.5 pr-2.5 pl-3 text-left outline-none transition-[background-color,scale] duration-150 ease-out hover:bg-ink/[0.075] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:active:scale-[0.99]"
		>
			<span
				aria-hidden
				className="absolute inset-y-1.5 left-1 w-[2.5px] rounded-full bg-ink/30 transition-colors duration-150 ease-out group-hover:bg-ink/55"
			/>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5 pl-1">
				<span className="flex items-center gap-1 text-2xs leading-tight font-medium text-ink-muted">
					<Forward className="size-2.5 shrink-0" aria-hidden />
					<span>Handoff</span>
					{provenance.hop > 1 && <span className="tabular-nums opacity-80">· Hop {provenance.hop}</span>}
				</span>
				<span className="min-w-0 truncate text-xs leading-snug text-ink/85 group-hover:text-ink">
					{provenance.fromTitle}
				</span>
			</span>
			<ArrowUpRight
				className="size-3.5 shrink-0 text-ink-muted opacity-0 transition-[opacity,color] duration-150 ease-out group-hover:text-ink group-hover:opacity-100 group-focus-visible:opacity-100"
				aria-hidden
			/>
		</button>
	);
}

/** When a settled turn ended: its last reply's last change, or a tool's last update if later. */
function endOf(replies: readonly HistoryEntry[]) {
	return Math.max(
		0,
		...replies.flatMap((reply) => [
			reply.updatedAt,
			...reply.parts.flatMap((part) => (part.type === "toolCall" && part.time ? [part.time.end] : [])),
		]),
	);
}

function formatElapsed(elapsedMs: number | undefined): string | undefined {
	if (elapsedMs === undefined || elapsedMs < 0) return undefined;
	const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const minutes = Math.floor(totalSec / 60);
	const seconds = totalSec % 60;
	if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatWorkingDuration(elapsedMs: number | undefined, modelName: string | undefined, done: boolean): string {
	const who = modelName?.trim();
	const elapsed = formatElapsed(elapsedMs);
	if (who) {
		if (elapsed === undefined) return done ? who : `${who}…`;
		return `${who} · ${elapsed}`;
	}
	if (elapsed === undefined) return done ? "Worked" : "Working…";
	return done ? elapsed : `Working · ${elapsed}`;
}

function WorkLabel({
	started,
	ended,
	phase,
	modelName,
}: {
	readonly started: number | undefined;
	readonly ended: number | undefined;
	readonly phase: Display;
	readonly modelName: string | undefined;
}) {
	// Before the run takes the prompt in, and while a stop reaches it, the state says more than the time.
	if (phase === "pending" || phase === "starting" || phase === "stopping") return `${displayLabel[phase]}…`;
	if (ended === undefined) return <LiveWorkLabel started={started} modelName={modelName} />;
	return formatWorkingDuration(
		started !== undefined && ended >= started ? ended - started : undefined,
		modelName,
		true,
	);
}

// Imperative DOM text updater backed by the shared second clock: ZERO React re-renders per second while running.
function LiveWorkLabel({
	started,
	modelName,
}: {
	readonly started: number | undefined;
	readonly modelName: string | undefined;
}) {
	const format = (now: number) =>
		formatWorkingDuration(started === undefined ? undefined : Math.max(0, now - started), modelName, false);
	const tickRef = useTickText<HTMLSpanElement>(format, true, secondClock);
	const shineRef = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const el = shineRef.current;
		if (el === null) return;
		return observeVisibleAnimation(el);
	}, []);
	return (
		<span ref={shineRef} className="cw-live-shine">
			<span ref={tickRef}>{format(secondClock.getSnapshot())}</span>
		</span>
	);
}

function nestedScrollAbsorbsWheel(
	el: { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number },
	deltaY: number,
) {
	if (el.scrollHeight <= el.clientHeight + 1) return false;
	const atTop = el.scrollTop <= 0;
	const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
	return (deltaY < 0 && !atTop) || (deltaY > 0 && !atBottom);
}

/**
 * Keeps the open work scroller pinned to its newest step while live; scrolling up with the wheel
 * pauses auto-follow until the reader scrolls back to the bottom.
 */
function useLivePhaseScroll(el: HTMLDivElement | null, enabled: boolean, steps: readonly Step[]) {
	const stickToBottom = useRef(true);
	const lastScrollTop = useRef(0);
	const wasEnabled = useRef(false);

	const pin = () => {
		if (el === null) return;
		const maxScroll = el.scrollHeight - el.clientHeight;
		const top = el.scrollTop;
		const nearBottom = maxScroll - top <= 16;
		if (top < lastScrollTop.current - 1 && !nearBottom) {
			stickToBottom.current = false;
			lastScrollTop.current = top;
			return;
		}
		if (nearBottom) stickToBottom.current = true;
		if (stickToBottom.current && maxScroll > top) {
			el.scrollTo({ top: maxScroll });
			lastScrollTop.current = maxScroll;
		} else {
			lastScrollTop.current = top;
		}
	};

	useLayoutEffect(() => {
		if (!enabled) {
			wasEnabled.current = false;
			return;
		}
		if (!wasEnabled.current) {
			stickToBottom.current = true;
			lastScrollTop.current = el?.scrollTop ?? 0;
			wasEnabled.current = true;
		}
		pin();
	}, [el, enabled, pin, steps]);

	useEffect(() => {
		if (el === null || !enabled) return;
		const onScroll = () => {
			const nearBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 16;
			if (el.scrollTop < lastScrollTop.current - 1 && !nearBottom) {
				stickToBottom.current = false;
			} else if (nearBottom) {
				stickToBottom.current = true;
			}
			lastScrollTop.current = el.scrollTop;
		};
		const onWheel = (event: WheelEvent) => {
			if (!nestedScrollAbsorbsWheel(el, event.deltaY)) return;
			if (event.deltaY < 0) stickToBottom.current = false;
			event.stopPropagation();
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		el.addEventListener("wheel", onWheel, { passive: true });
		const inner = el.firstElementChild;
		const stopResize = inner !== null ? observeResize(inner, pin) : undefined;
		pin();
		return () => {
			el.removeEventListener("scroll", onScroll);
			el.removeEventListener("wheel", onWheel);
			stopResize?.();
		};
	}, [el, enabled, pin]);
}

/** A part the work log shows, with the reply it is from and where. */
interface Step {
	readonly part: Part;
	readonly reply: HistoryEntry;
	readonly at: number;
}

function WorkLog({
	steps,
	started,
	ended,
	working,
	phase,
	modelName,
}: {
	readonly steps: readonly Step[];
	readonly started: number | undefined;
	/** Absent while the turn is still running. */
	readonly ended: number | undefined;
	/** True while the agent is in its work phase (thinking or running tools before the answer). */
	readonly working: boolean;
	readonly phase: Display;
	readonly modelName: string | undefined;
}) {
	const [override, setOverride] = useState<boolean | null>(null);
	const [liveScroller, setLiveScroller] = useState<HTMLDivElement | null>(null);
	const live = ended === undefined;
	const expandable = steps.length > 0;
	const open = expandable && (override ?? working);
	useLivePhaseScroll(liveScroller, open, steps);
	const label = <WorkLabel started={started} ended={ended} phase={phase} modelName={modelName} />;
	const icon = (
		<span className="relative flex size-3.5 shrink-0 items-center justify-center">
			<Logo
				className={
					expandable
						? `transition-[opacity,scale,rotate] duration-150 ease-out group-hover:scale-90 group-hover:opacity-0 group-focus-visible:scale-90 group-focus-visible:opacity-0 ${
								open ? "scale-90 opacity-0" : ""
							}`
						: ""
				}
			/>
			{expandable && (
				<ChevronRight
					className={`absolute size-3.5 text-ink-muted transition-[opacity,scale,rotate] duration-150 ease-out ${
						open
							? "scale-100 rotate-90 opacity-100"
							: "scale-90 opacity-0 group-hover:scale-100 group-hover:opacity-100 group-focus-visible:scale-100 group-focus-visible:opacity-100"
					}`}
					aria-hidden
				/>
			)}
		</span>
	);
	const text = live ? (
		<span data-work-label="" className="min-w-0 truncate text-body text-ink-muted tabular-nums">
			{label}
		</span>
	) : (
		<span
			data-work-label=""
			className={`min-w-0 flex-1 truncate text-body text-ink-muted tabular-nums ${expandable ? "transition-colors duration-150 ease-out group-hover:text-ink" : ""}`}
		>
			{label}
		</span>
	);
	if (!expandable) {
		return (
			<div className="flex w-full min-w-0 items-center gap-1.5 px-4 py-1 text-left">
				{icon}
				{text}
			</div>
		);
	}
	return (
		<div className="flex min-w-0 flex-col">
			<button
				type="button"
				aria-expanded={open}
				aria-label={open ? "Hide the work" : "Show the work"}
				onClick={() => setOverride(!open)}
				className="group flex w-full min-w-0 items-center gap-1.5 px-4 py-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
			>
				{icon}
				{text}
			</button>
			<div className="zen-phase-body" data-open={open} inert={!open || undefined}>
				{open && (
					<div ref={setLiveScroller} className="zen-phase-live">
						<div className="flex min-w-0 flex-col pb-1">
							{steps.map((step, index) => (
								<div key={`${step.reply.id}:${step.at}`} className="flow-root pr-4 pb-1 pl-9 last:pb-0">
									<WorkRow {...step} live={working && index === steps.length - 1} />
								</div>
							))}
						</div>
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * The first paragraph with text, code fences blanked: fences are blanked one at a time and only
 * until that paragraph ends, so a long streaming block isn't scanned whole on every delta.
 */
function firstParagraph(text: string) {
	const separator = /\n\s*\n/g;
	let body = "";
	for (let at = 0; ;) {
		const open = text.indexOf("```", at);
		body += open === -1 ? text.slice(at) : `${text.slice(at, open)} `;
		const start = body.search(/\S/);
		separator.lastIndex = Math.max(start, 0);
		const end = start === -1 ? undefined : separator.exec(body)?.index;
		if (end !== undefined) return body.slice(start, end).trim();
		// An unclosed fence runs to the end.
		const close = open === -1 ? -1 : text.indexOf("```", open + 3);
		if (close === -1) return body.trim();
		at = close + 3;
	}
}

/** First paragraph of a folded block, stripped to one plain line. */
function proseSummary(text: string) {
	return firstParagraph(text)
		.replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__)(.+?)\1/g, "$2")
		.replace(/(\*|_)(.+?)\1/g, "$2")
		.replace(/\s+/g, " ")
		.trim();
}

const WorkRow = memo(function WorkRow({ part, reply, at, live = false }: Step & { readonly live?: boolean }) {
	switch (part.type) {
		case "toolCall":
			return <ToolRow call={part} />;
		case "thinking":
			return part.redacted === true || part.thinking === "" ? null : (
				<ThinkingWorkRow reply={reply} at={at} live={live} />
			);
		case "text":
			return <NoteWorkRow text={part.text} />;
		case "image":
			return null;
	}
});

function WorkStepDetail({ open, children }: { readonly open: boolean; readonly children: ReactNode }) {
	return open ? <div className="min-w-0">{children}</div> : null;
}

function StepChevron({ open }: { readonly open: boolean }) {
	return (
		<ChevronRight
			className={`size-3.5 shrink-0 text-ink-muted transition-[rotate,opacity] duration-150 ease-out ${
				open
					? "rotate-90 opacity-100"
					: "pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-visible:opacity-100"
			}`}
			aria-hidden
		/>
	);
}

function ThinkingWorkRow({
	reply,
	at,
	live = false,
}: {
	readonly reply: HistoryEntry;
	readonly at: number;
	readonly live?: boolean;
}) {
	const text = useStreamed(reply, at);
	const [open, setOpen] = useState(false);
	const label = open ? "Thinking" : proseSummary(text) || "Thinking";
	return (
		<div className="flex min-w-0 flex-col">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="group flex w-full min-w-0 items-center gap-1.5 py-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
			>
				<span className="min-w-0 flex-1 truncate text-body text-ink-muted group-hover:text-ink-secondary">
					{label}
				</span>
				<StepChevron open={open} />
			</button>
			<WorkStepDetail open={open}>
				<div className="min-w-0 pb-2 text-ink-muted">
					<Markdown text={text} streaming={live || reply.state === "draft"} streamId={`${reply.id}:${at}`} />
				</div>
			</WorkStepDetail>
		</div>
	);
}

function NoteWorkRow({ text }: { readonly text: string }) {
	const [open, setOpen] = useState(false);
	const summary = proseSummary(text);
	return (
		<div className="flex min-w-0 flex-col">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="group flex w-full min-w-0 items-center gap-1.5 py-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
			>
				<span className="min-w-0 flex-1 truncate text-body text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink">
					{summary}
				</span>
				<StepChevron open={open} />
			</button>
			<WorkStepDetail open={open}>
				<div className="min-w-0 pb-2">
					<Markdown text={text} />
				</div>
			</WorkStepDetail>
		</div>
	);
}

const TOOL_PREVIEW_CHARS = 100_000;

function ToolRow({ call }: { readonly call: ToolCall }) {
	const [open, setOpen] = useState(false);
	const [showFull, setShowFull] = useState(false);
	const running = call.status === "pending" || call.status === "running";
	const failed =
		call.status === "error" ||
		call.status === "aborted" ||
		call.status === "skipped" ||
		call.result?.isError === true;
	const { action, target, chip } = describeTool(call, running);
	const output = open
		? call.result?.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
		: undefined;
	const argsText = open ? JSON.stringify(call.arguments, null, 2) : undefined;
	const outputTruncated = output !== undefined && !showFull && output.length > TOOL_PREVIEW_CHARS;
	const argsTruncated = argsText !== undefined && !showFull && argsText.length > TOOL_PREVIEW_CHARS;
	return (
		<div className="flex min-w-0 flex-col">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="group flex w-full min-w-0 items-center gap-1.5 py-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
			>
				<span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-code">
					<span className={`shrink-0 font-sans text-body ${failed ? "text-destructive" : "text-ink-muted"}`}>
						{action}
					</span>
					{target !== undefined &&
						(chip ? (
							<span
								title={target}
								className={`max-w-full min-w-0 truncate rounded-sm bg-muted px-1.5 py-0.5 transition-colors duration-150 ease-out ${
									failed ? "text-destructive" : "text-ink-secondary group-hover:bg-ink/10 group-hover:text-ink"
								}`}
							>
								{target}
							</span>
						) : (
							<span
								title={target}
								className={`min-w-0 flex-1 truncate pl-1 transition-colors duration-150 ease-out ${
									failed ? "text-destructive" : "text-ink-secondary group-hover:text-ink"
								}`}
							>
								{target}
							</span>
						))}
				</span>
				{running ? (
					<Clock className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
				) : (
					failed && <X className="size-3.5 shrink-0 text-destructive" strokeWidth={2.25} aria-hidden />
				)}
				<StepChevron open={open} />
			</button>
			<WorkStepDetail open={open}>
				<div className="flex flex-col gap-2 py-1.5 font-mono text-code">
					{argsText !== undefined && (
						<pre className="max-h-64 overflow-auto overscroll-contain whitespace-pre-wrap text-ink-muted">
							{argsTruncated ? `${argsText.slice(0, TOOL_PREVIEW_CHARS)}\n…` : argsText}
						</pre>
					)}
					{output && (
						<pre
							className={`max-h-64 overflow-auto overscroll-contain rounded-lg border border-ink/10 bg-muted px-3 py-2 whitespace-pre-wrap ${
								failed ? "text-destructive" : "text-ink-secondary"
							}`}
						>
							{outputTruncated ? `${output.slice(0, TOOL_PREVIEW_CHARS)}\n…` : output}
						</pre>
					)}
					{(argsTruncated || outputTruncated) && (
						<button
							type="button"
							onClick={() => setShowFull(true)}
							className="self-start font-sans text-xs text-ink-muted underline underline-offset-2 hover:text-ink"
						>
							Show full output ({Math.round(((output?.length ?? 0) + (argsText?.length ?? 0)) / 1000)}k chars)
						</button>
					)}
				</div>
			</WorkStepDetail>
		</div>
	);
}

function firstString(args: Record<string, unknown>, keys?: readonly string[]): string | undefined {
	if (keys !== undefined) {
		for (const key of keys) {
			const value = args[key];
			if (typeof value === "string" && value !== "") return value;
		}
	}
	const found = Object.values(args).find((value) => typeof value === "string" && value !== "");
	return typeof found === "string" ? found : undefined;
}

/** Splits a tool call into its action verb and target chip, as in the activity trail. */
function describeTool(
	call: ToolCall,
	running: boolean,
): { readonly action: string; readonly target: string | undefined; readonly chip: boolean } {
	switch (call.name) {
		case "bash":
		case "shell":
		case "exec":
			return {
				action: running ? "Running" : "Ran",
				target: firstString(call.arguments, ["command", "cmd"]),
				chip: true,
			};
		case "read":
			return { action: "Read", target: firstString(call.arguments, ["path", "file", "filePath"]), chip: true };
		case "write":
			return { action: "Write", target: firstString(call.arguments, ["path", "file", "filePath"]), chip: true };
		case "edit":
		case "multiedit":
		case "patch":
			return { action: "Edit", target: firstString(call.arguments, ["path", "file", "filePath"]), chip: true };
		case "ls":
		case "list":
			return { action: "List", target: firstString(call.arguments, ["path", "dir", "directory"]), chip: true };
		case "grep":
		case "glob":
		case "find":
		case "search":
		case "toolsearch":
			return {
				action: "Find",
				target: firstString(call.arguments, ["pattern", "query", "glob", "path"]),
				chip: false,
			};
		default:
			return { action: call.name, target: firstString(call.arguments), chip: false };
	}
}
