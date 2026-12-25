import type { TerminalEvent, TerminalID } from "@codeworksh/contract";
import type { VtSearchResult } from "@codeworksh/vt";
import { MessageSquarePlus } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { TerminalCanvasController } from "./canvas";
import type { AttachSubscription, createTerminalClient } from "./data";
import { FindBar } from "./FindBar";
import { createTerminalInputWriter, type TerminalInputWriter } from "./input-writer";
import type { TerminalLinkHit } from "./links";
import type { TerminalSkinPalette } from "./palette";

const RECONNECT_DELAYS_MS = [350, 750, 1500, 3000, 5000] as const;

type TerminalClient = ReturnType<typeof createTerminalClient>;

export interface TerminalPaneHandle {
	readonly focus: () => void;
	readonly getSize: () => { readonly cols: number; readonly rows: number };
	readonly cancelInput: () => void;
	readonly openFind: () => void;
}

export function TerminalPane({
	client,
	terminalId,
	palette,
	focused,
	reconnectCount,
	registerHandle,
	onFocus,
	onTerminalEvent,
	onTerminalNotFound,
	onTerminalDetached,
	onTerminalError,
	onLinkActivate,
	onSendSelectionToChat,
}: {
	readonly client: TerminalClient;
	readonly terminalId: TerminalID;
	readonly palette: TerminalSkinPalette;
	readonly focused: boolean;
	readonly reconnectCount: number;
	readonly registerHandle?: ((id: TerminalID, handle: TerminalPaneHandle | null) => void) | undefined;
	readonly onFocus: () => void;
	readonly onTerminalEvent: (id: TerminalID, event: TerminalEvent) => void;
	readonly onTerminalNotFound: (id: TerminalID) => void;
	readonly onTerminalDetached: (message: string) => void;
	readonly onTerminalError: (message: string | null) => void;
	readonly onLinkActivate: (hit: TerminalLinkHit) => void;
	readonly onSendSelectionToChat?: ((text: string) => void) | undefined;
}) {
	const viewerId = useId();
	const hostRef = useRef<HTMLDivElement>(null);
	const controllerRef = useRef<TerminalCanvasController | null>(null);
	const writerRef = useRef<TerminalInputWriter | null>(null);
	const cursorRef = useRef<{ epoch: number; seq: number } | null>(null);

	const [findOpen, setFindOpen] = useState(false);
	const [findQuery, setFindQuery] = useState("");
	const [findResult, setFindResult] = useState<VtSearchResult>({ total: 0, selectedIndex: null });
	const [selectedText, setSelectedText] = useState("");

	const callbacksRef = useRef({
		onTerminalEvent,
		onTerminalNotFound,
		onTerminalDetached,
		onTerminalError,
		onLinkActivate,
	});
	callbacksRef.current = {
		onTerminalEvent,
		onTerminalNotFound,
		onTerminalDetached,
		onTerminalError,
		onLinkActivate,
	};

	const closeFind = useCallback(() => {
		setFindOpen(false);
		setFindQuery("");
		setFindResult({ total: 0, selectedIndex: null });
		controllerRef.current?.clearSearch();
		controllerRef.current?.focus();
	}, []);

	const handleFindChange = useCallback((next: string) => {
		setFindQuery(next);
		if (next.length === 0) {
			controllerRef.current?.clearSearch();
			setFindResult({ total: 0, selectedIndex: null });
			return;
		}
		const res = controllerRef.current?.search(next, "next") ?? { total: 0, selectedIndex: null };
		setFindResult(res);
	}, []);

	const handleFindNext = useCallback(() => {
		if (findQuery.length === 0) return;
		const res = controllerRef.current?.search(findQuery, "next") ?? { total: 0, selectedIndex: null };
		setFindResult(res);
	}, [findQuery]);

	const handleFindPrev = useCallback(() => {
		if (findQuery.length === 0) return;
		const res = controllerRef.current?.search(findQuery, "prev") ?? { total: 0, selectedIndex: null };
		setFindResult(res);
	}, [findQuery]);

	// Mount imperative Canvas 2D surface + serialized cancellable input writer for this terminal pane.
	useEffect(() => {
		const host = hostRef.current;
		if (host === null) return;
		cursorRef.current = null;

		const writer = createTerminalInputWriter(async (bytes) => {
			const res = await client.write(terminalId, bytes);
			return res.ok;
		});
		writerRef.current = writer;

		const ctrl = new TerminalCanvasController({
			container: host,
			palette,
			onInput: (bytes) => {
				void writer.write(bytes);
			},
			onResize: (cols, rows) => {
				void client.resize(terminalId, cols, rows, viewerId);
			},
			onReady: (size) => {
				void client.resize(terminalId, size.cols, size.rows, viewerId);
			},
			onSelectionChange: (text) => setSelectedText(text),
			onLinkActivate: (hit) => callbacksRef.current.onLinkActivate(hit),
			onFindOpen: () => setFindOpen(true),
		});
		controllerRef.current = ctrl;
		registerHandle?.(terminalId, {
			focus: () => ctrl.focus(),
			getSize: () => ctrl.getSize(),
			cancelInput: () => writer.cancel(),
			openFind: () => setFindOpen(true),
		});
		if (focused) ctrl.focus();

		return () => {
			registerHandle?.(terminalId, null);
			writer.cancel();
			if (writerRef.current === writer) writerRef.current = null;
			ctrl.dispose();
			if (controllerRef.current === ctrl) controllerRef.current = null;
		};
		// Palette changes apply via `setPalette` without tearing down VT state.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [client, terminalId, viewerId]);

	useEffect(() => {
		controllerRef.current?.setPalette(palette);
	}, [palette]);

	useEffect(() => {
		writerRef.current?.cancel();
	}, [reconnectCount]);

	// Attach live VT stream with viewerId-scoped sizing and automatic delta/snapshot reconnect.
	useEffect(() => {
		let cancelled = false;
		let attempt = 0;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let sub: AttachSubscription | null = null;

		const connect = () => {
			if (cancelled) return;
			const cursor = cursorRef.current;
			const size = controllerRef.current?.getSize();
			sub = client.attach(
				{
					terminalId,
					viewerId,
					...(size === undefined ? {} : { cols: size.cols, rows: size.rows }),
					...(cursor === null ? {} : { afterEpoch: cursor.epoch, afterSeq: cursor.seq }),
				},
				{
					onEvent: (event) => {
						attempt = 0;
						callbacksRef.current.onTerminalError(null);
						switch (event._tag) {
							case "Snapshot":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								controllerRef.current?.applySnapshot(event.data, event.cols, event.rows);
								break;
							case "Output":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								controllerRef.current?.write(event.data);
								break;
							case "Cleared":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								controllerRef.current?.clear();
								break;
							case "Exited":
								cursorRef.current = { epoch: event.epoch, seq: event.seq };
								break;
						}
						callbacksRef.current.onTerminalEvent(terminalId, event);
					},
					onEnd: () => undefined,
					onError: (err) => {
						if (cancelled) return;
						if (err.reason === "not_found") {
							callbacksRef.current.onTerminalNotFound(terminalId);
							return;
						}
						if (err.reason === "detached") {
							callbacksRef.current.onTerminalDetached(err.message);
							return;
						}
						if (err.reason === "unsupported") {
							callbacksRef.current.onTerminalError(err.message);
							return;
						}
						const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]!;
						attempt += 1;
						callbacksRef.current.onTerminalError("Reconnecting to terminal…");
						retryTimer = setTimeout(() => {
							retryTimer = null;
							connect();
						}, delay);
					},
				},
			);
		};

		connect();

		return () => {
			cancelled = true;
			if (retryTimer !== null) clearTimeout(retryTimer);
			sub?.close();
		};
	}, [client, terminalId, viewerId, reconnectCount]);

	return (
		<div
			className={cn("relative min-h-0 min-w-0 flex-1 overflow-hidden", focused && "ring-1 ring-inset ring-ink/15")}
			style={{ backgroundColor: palette.backgroundHex }}
			onMouseDown={onFocus}
		>
			<div
				ref={hostRef}
				data-terminal-surface="true"
				data-testid="terminal-surface"
				className="relative h-full w-full overflow-hidden"
				style={{ backgroundColor: palette.backgroundHex }}
				onClick={() => {
					onFocus();
					controllerRef.current?.focus();
				}}
			/>

			{findOpen && (
				<FindBar
					query={findQuery}
					result={findResult}
					onQueryChange={handleFindChange}
					onNext={handleFindNext}
					onPrev={handleFindPrev}
					onClose={closeFind}
				/>
			)}

			{selectedText.trim().length > 0 && onSendSelectionToChat !== undefined && (
				<button
					type="button"
					data-testid="terminal-add-to-chat"
					className="absolute right-3 bottom-2 z-20 flex items-center gap-1.5 rounded-md border border-edge bg-[var(--cw-desktop)] px-2 py-1 text-2xs font-medium text-ink shadow-md hover:bg-selection-subtle"
					onMouseDown={(e) => e.preventDefault()}
					onClick={() => {
						const text = controllerRef.current?.getSelectedText() ?? selectedText;
						if (text.trim().length > 0) {
							onSendSelectionToChat(text);
							controllerRef.current?.clearSelection();
							setSelectedText("");
						}
					}}
				>
					<MessageSquarePlus className="size-3" aria-hidden />
					<span>Add to Chat</span>
				</button>
			)}
		</div>
	);
}
