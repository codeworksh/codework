import type { PtyHandle } from "@codeworksh/plugin/sandbox/pty";
import { AbsolutePath } from "@codeworksh/schema/common";
import {
	TerminalError,
	type TerminalEvent,
	TerminalID,
	type TerminalInfo,
	type TerminalReadResult,
} from "@codeworksh/schema/terminal";
import type { VtTerminal } from "@codeworksh/vt";
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as SandboxController from "../sandbox/control.ts";
import { SandboxInstance } from "../sandbox/instance.ts";
import { SandboxIO } from "../sandbox/io.ts";
import * as HostPty from "../sandbox/pty/host.ts";
import { loadHostVt } from "./vt.ts";

export { TerminalError, TerminalID };
export type { TerminalEvent, TerminalInfo };

export interface OpenInput {
	readonly spaceId: string;
	readonly cwd?: string | undefined;
	readonly cols: number;
	readonly rows: number;
	readonly shell?: string | undefined;
}

export interface AttachInput {
	readonly terminalId: TerminalID;
	readonly afterEpoch?: number | undefined;
	readonly afterSeq?: number | undefined;
	readonly viewerId?: string | undefined;
	readonly cols?: number | undefined;
	readonly rows?: number | undefined;
}

export interface WriteInput {
	readonly terminalId: TerminalID;
	readonly data: Uint8Array;
}

export interface ReadInput {
	readonly terminalId: TerminalID;
	readonly tailLines?: number | undefined;
	readonly maxChars?: number | undefined;
	readonly waitMs?: number | undefined;
	readonly idleMs?: number | undefined;
	readonly afterSeq?: number | undefined;
}

export interface ResizeInput {
	readonly terminalId: TerminalID;
	readonly cols: number;
	readonly rows: number;
	readonly viewerId?: string | undefined;
}

export interface RestartInput {
	readonly terminalId: TerminalID;
	readonly cols?: number | undefined;
	readonly rows?: number | undefined;
}

export interface Options {
	/** Detached terminal TTL before killing its PTY. Default: 30 minutes. */
	readonly orphanTimeout?: Duration.Input;
	/** How long a woken remote sandbox stays held with 0 open terminals. Default: 5 minutes. */
	readonly idleHoldDuration?: Duration.Input;
	/** Output coalescing window in milliseconds. Default: 12ms. */
	readonly coalesceMs?: number;
	/** Flush coalesced PTY output immediately when buffered bytes reach this limit. Default: 48 KiB. */
	readonly coalesceMaxBytes?: number;
	/** Maximum raw bytes retained in the per-terminal delta tail ring. Default: 1 MiB. */
	readonly tailMaxBytes?: number;
	/** Maximum queued events per subscriber before switching to VT snapshot resync. Default: 64. */
	readonly subscriberQueueCap?: number;
	/** Host VT scrollback line limit. Default: 5000. */
	readonly maxScrollbackLines?: number;
}

export interface Interface {
	/** Wake a space's remote sandbox and acquire a renewable hold. Never wakes unsupported sandboxes. */
	readonly wake: (spaceId: string) => Effect.Effect<void, TerminalError>;
	/** Open a new interactive terminal in `spaceId`. Never wakes a stopped remote sandbox. */
	readonly open: (input: OpenInput) => Effect.Effect<TerminalInfo, TerminalError>;
	/** List running/exited terminals, optionally filtered by `spaceId`. */
	readonly list: (spaceId?: string) => Effect.Effect<ReadonlyArray<TerminalInfo>>;
	/** Attach to a terminal event stream, starting from delta cursor or a fresh VT snapshot. */
	readonly attach: (input: AttachInput) => Stream.Stream<TerminalEvent, TerminalError>;
	/** Write raw input bytes to a running terminal. */
	readonly write: (input: WriteInput) => Effect.Effect<void, TerminalError>;
	/** Read rendered plain-text output from the host VT buffer, optionally waiting in-memory for output to settle. */
	readonly read: (input: ReadInput) => Effect.Effect<TerminalReadResult, TerminalError>;
	/** Resize a running terminal's PTY and host VT state. */
	readonly resize: (input: ResizeInput) => Effect.Effect<void, TerminalError>;
	/** Clear host VT state + scrollback and advance `clearEpoch`. */
	readonly clear: (terminalId: TerminalID) => Effect.Effect<void, TerminalError>;
	/** Kill the current PTY process and spawn a fresh shell in the same terminal slot. */
	readonly restart: (input: RestartInput) => Effect.Effect<TerminalInfo, TerminalError>;
	/** Kill and remove a terminal slot. Returns true if a live slot was closed. */
	readonly close: (terminalId: TerminalID) => Effect.Effect<boolean>;
	/** Close all terminals belonging to `spaceId` (e.g. before worktree removal). */
	readonly stopSpace: (spaceId: string) => Effect.Effect<void>;
	/** Orderly host shutdown: close every terminal and release every standalone env hold. */
	readonly shutdown: Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/terminal/manager/Service") {}

const isTerminalError = Schema.is(TerminalError);

interface EnvHold {
	readonly env: SandboxInstance.ID;
	readonly gen: number;
	readonly scope: Scope.Closeable;
	timerSeq: number;
	timer: Fiber.Fiber<void> | undefined;
}

interface TailEntry {
	readonly seq: number;
	readonly data: Uint8Array;
}

interface Subscriber {
	readonly id: number;
	readonly viewerId?: string | undefined;
	cols?: number | undefined;
	rows?: number | undefined;
	readonly buffer: Array<TerminalEvent>;
	needsResync: boolean;
	exitedEvent: Extract<TerminalEvent, { readonly _tag: "Exited" }> | undefined;
	closed: boolean;
	waiter: Deferred.Deferred<void> | undefined;
}

type SlotPhase = "opening" | "running" | "restarting" | "exited";

interface Slot {
	readonly id: TerminalID;
	readonly spaceId: string;
	readonly env: SandboxInstance.ID;
	readonly cwd: AbsolutePath;
	readonly shell: string;
	readonly createdAt: number;
	readonly scope: Scope.Closeable;
	readonly vt: VtTerminal;
	readonly subscribers: Map<number, Subscriber>;
	readonly readWaiters: Set<() => void>;
	ptyWriteBatch: Array<Uint8Array> | undefined;
	ptyWriteBatchBytes: number;
	cols: number;
	rows: number;
	phase: SlotPhase;
	token: symbol;
	holdGen: number;
	abort: AbortController;
	ptyScope: Scope.Closeable | undefined;
	handle: PtyHandle | undefined;
	readerFiber: Fiber.Fiber<void> | undefined;
	exitFiber: Fiber.Fiber<void> | undefined;
	procFiber: Fiber.Fiber<void> | undefined;
	discardPending: (() => void) | undefined;
	orphanTimer: Fiber.Fiber<void> | undefined;
	clearEpoch: number;
	headSeq: number;
	tail: Array<TailEntry>;
	tailBytes: number;
	tailFloor: number;
	title: string | undefined;
	liveCwd: string | undefined;
	busy: boolean;
	processName: string | undefined;
	exitCode: number | undefined;
	exitSignal: number | undefined;
}

const MAX_COLS = 500;
const MAX_ROWS = 200;
const MAX_PTY_WRITE_REPLIES_PER_BATCH = 32;
const MAX_PTY_WRITE_BYTES_PER_BATCH = 4096;
const DEFAULT_READ_LINES = 120;
const MAX_READ_LINES = 500;
const DEFAULT_READ_CHARS = 16_000;
const MAX_READ_CHARS = 64_000;
const MAX_READ_WAIT_MS = 30_000;
const DEFAULT_READ_IDLE_MS = 400;
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const slicePlainText = (
	raw: Uint8Array,
	options: { readonly tailLines?: number | undefined; readonly maxChars?: number | undefined },
): Pick<TerminalReadResult, "text" | "lineStart" | "lineEnd" | "totalLines" | "truncated"> => {
	const decoded = raw.byteLength === 0 ? "" : utf8Decoder.decode(raw);
	const lines =
		decoded.length === 0
			? []
			: decoded
					.replace(/\r\n/g, "\n")
					.split("\n")
					.map((line) => line.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	const totalLines = lines.length;
	const tailLines = Math.max(1, Math.min(MAX_READ_LINES, Math.floor(options.tailLines ?? DEFAULT_READ_LINES)));
	const maxChars = Math.max(256, Math.min(MAX_READ_CHARS, Math.floor(options.maxChars ?? DEFAULT_READ_CHARS)));
	const sliceStart = Math.max(0, totalLines - tailLines);
	let visible = lines.slice(sliceStart);
	let truncated = sliceStart > 0;
	let text = visible.join("\n");
	let lineStart = totalLines === 0 ? 0 : sliceStart + 1;
	const lineEnd = totalLines;

	if (text.length > maxChars) {
		truncated = true;
		const kept: Array<string> = [];
		let budget = maxChars;
		for (let idx = visible.length - 1; idx >= 0; idx--) {
			const line = visible[idx]!;
			const cost = kept.length === 0 ? line.length : line.length + 1;
			if (cost > budget) {
				if (kept.length === 0) kept.push(line.slice(line.length - budget));
				break;
			}
			kept.push(line);
			budget -= cost;
		}
		kept.reverse();
		visible = kept;
		text = visible.join("\n");
		lineStart = Math.max(1, lineEnd - visible.length + 1);
	}

	return { text, lineStart, lineEnd, totalLines, truncated };
};
const clampCols = (cols: number) => Math.max(2, Math.min(MAX_COLS, Math.floor(cols)));
const clampRows = (rows: number) => Math.max(1, Math.min(MAX_ROWS, Math.floor(rows)));

const POSIX_ERRNO = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "EEXIST", "ENOTEMPTY", "EINVAL"]);
const TRANSPORT_ERRNO = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EPIPE",
	"ENOTFOUND",
	"EHOSTUNREACH",
	"UND_ERR_SOCKET",
	"ERR_NETWORK",
]);
const DEAD_TRANSPORT_NAMES = new Set([
	"DaytonaConnectionError",
	"DaytonaConnectionTimeoutError",
	"DaytonaBadGatewayError",
	"DaytonaServiceUnavailableError",
	"DaytonaGoneError",
	"DaytonaTimeoutError",
]);
const DEAD_TRANSPORT_PATTERN =
	/sandbox.*(?:not running|not started|stopped|archived|offline|gone|unavailable|destroyed|deleted)|is the sandbox started|failed to resolve container ip|no ip address found|toolbox.*(?:not running|unavailable|stopped|failed)|failed to proxy|bad gateway|service unavailable|socket hang up|502|503|504|fetch failed|ECONNRESET|ECONNREFUSED|SandboxNotHeldError/i;

const formatMessage = (error: unknown, depth = 0): string => {
	if (depth > 6) return String(error);
	if (error instanceof Error && error.message !== "") return error.message;
	if (typeof error === "object" && error !== null) {
		const record = error as Record<string, unknown>;
		if (typeof record.message === "string" && record.message !== "") return record.message;
		if (typeof record.reason === "string" && record.reason !== "") return record.reason;
		if (record.error !== undefined) return formatMessage(record.error, depth + 1);
		if (record.cause !== undefined) return formatMessage(record.cause, depth + 1);
		try {
			const json = JSON.stringify(record);
			if (json && json !== "{}") return json;
		} catch {
			// Fall through to String(error).
		}
	}
	return String(error);
};

const isDeadRemoteTransport = (cause: unknown): boolean => {
	let current: unknown = cause;
	for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
		if (typeof current === "object") {
			const record = current as Record<string, unknown>;
			if (record._tag === "SandboxNotHeldError" || record._tag === "SandboxUnavailError") return true;
			if (typeof record.code === "string") {
				if (POSIX_ERRNO.has(record.code)) return false;
				if (TRANSPORT_ERRNO.has(record.code)) return true;
			}
			if (typeof record.name === "string" && DEAD_TRANSPORT_NAMES.has(record.name)) return true;
			const status =
				typeof record.statusCode === "number"
					? record.statusCode
					: typeof record.status === "number"
						? record.status
						: undefined;
			if (status === 502 || status === 503 || status === 504 || status === 410) return true;
			if (
				(record.source === "DAYTONA_PROXY" || record.source === "DAYTONA_API") &&
				status !== undefined &&
				status >= 400
			) {
				return true;
			}
			const text =
				current instanceof Error
					? current.message
					: typeof record.message === "string"
						? record.message
						: undefined;
			if (text !== undefined && DEAD_TRANSPORT_PATTERN.test(text)) return true;
			current = record.cause ?? record.error;
		} else if (typeof current === "string") {
			return DEAD_TRANSPORT_PATTERN.test(current);
		} else {
			break;
		}
	}
	return false;
};

const concatBytes = (chunks: ReadonlyArray<Uint8Array>, total: number): Uint8Array => {
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
};

const wakeSubscriber = (sub: Subscriber): void => {
	const w = sub.waiter;
	if (w !== undefined) {
		sub.waiter = undefined;
		Deferred.doneUnsafe(w, Effect.void);
	}
};

export const layer = (options: Options = {}) =>
	Layer.effect(
		Service,
		Effect.gen(function* () {
			const controller = yield* SandboxController.Controller;
			const sql = yield* SqlClient.SqlClient;
			const root = yield* Effect.scope;
			const ctx = yield* Effect.context();
			const runFork = Effect.runForkWith(ctx);

			const closeScopeBounded = (scope: Scope.Closeable, duration: Duration.Input = "3 seconds") =>
				Effect.forkDetach(Scope.close(scope, Exit.void).pipe(Effect.ignore)).pipe(
					Effect.flatMap((fiber) => Fiber.await(fiber).pipe(Effect.timeoutOption(duration), Effect.ignore)),
				);

			const orphanTimeout = Duration.fromInputUnsafe(options.orphanTimeout ?? "30 minutes");
			const idleHoldDuration = Duration.fromInputUnsafe(options.idleHoldDuration ?? "5 minutes");
			const coalesceMs = Math.max(1, options.coalesceMs ?? 12);
			const coalesceMaxBytes = Math.max(1024, options.coalesceMaxBytes ?? 48 * 1024);
			const tailMaxBytes = Math.max(4096, options.tailMaxBytes ?? 1024 * 1024);
			const subscriberQueueCap = Math.max(4, options.subscriberQueueCap ?? 64);
			const maxScrollbackLines = Math.max(100, options.maxScrollbackLines ?? 5000);

			const slots = new Map<TerminalID, Slot>();
			const envHolds = new Map<SandboxInstance.ID, EnvHold>();
			const wakes = new Map<string, Deferred.Deferred<void, TerminalError>>();
			let nextHoldGen = 0;
			let nextSubId = 0;
			let shuttingDown = false;

			const toInfo = (slot: Slot): TerminalInfo => ({
				id: slot.id,
				spaceId: slot.spaceId,
				cwd: slot.cwd,
				shell: slot.shell,
				cols: slot.cols,
				rows: slot.rows,
				status: slot.phase === "exited" ? "exited" : "running",
				...(slot.title === undefined ? {} : { title: slot.title }),
				...(slot.phase === "running" ? { busy: slot.busy } : { busy: false }),
				...(slot.phase === "running" && slot.processName !== undefined ? { process: slot.processName } : {}),
				...(slot.phase === "exited" && slot.exitCode !== undefined ? { exitCode: slot.exitCode } : {}),
				clearEpoch: slot.clearEpoch,
				createdAt: slot.createdAt,
			});

			const applySlotSize = (slot: Slot, cols: number, rows: number): Effect.Effect<void, TerminalError> =>
				Effect.gen(function* () {
					if (slots.get(slot.id) !== slot) return;
					if (slot.cols === cols && slot.rows === rows) return;
					slot.cols = cols;
					slot.rows = rows;
					slot.vt.resize(cols, rows);
					const handle = slot.handle;
					if (slot.phase === "running" && handle !== undefined) {
						yield* handle.resize(cols, rows).pipe(
							Effect.mapError((error) => {
								if (slot.env !== SandboxInstance.ID.local && isDeadRemoteTransport(error)) {
									return new TerminalError({ reason: "detached", message: "Sandbox disconnected" });
								}
								return new TerminalError({ reason: "failed", message: formatMessage(error) });
							}),
							Effect.tapError((error) => (error.reason === "detached" ? revokeEnv(slot.env) : Effect.void)),
						);
					}
					if (slots.get(slot.id) === slot && slot.cols === cols && slot.rows === rows) {
						broadcast(slot, { _tag: "Resized", cols, rows });
					}
				});

			/** Sizes a shared PTY to the smallest attached viewer so narrow devices never clip TUIs. */
			const reconcileViewerSize = (slot: Slot): Effect.Effect<void, TerminalError> => {
				let minCols = MAX_COLS;
				let minRows = MAX_ROWS;
				let any = false;
				for (const sub of slot.subscribers.values()) {
					if (sub.cols === undefined || sub.rows === undefined) continue;
					any = true;
					if (sub.cols < minCols) minCols = sub.cols;
					if (sub.rows < minRows) minRows = sub.rows;
				}
				if (!any) return Effect.void;
				return applySlotSize(slot, minCols, minRows);
			};

			const countSlotsForEnv = (env: SandboxInstance.ID): number => {
				let n = 0;
				for (const slot of slots.values()) {
					if (slot.env === env) n++;
				}
				return n;
			};

			const cancelHoldTimer = (hold: EnvHold): Effect.Effect<void> => {
				const timer = hold.timer;
				hold.timerSeq += 1;
				hold.timer = undefined;
				return timer === undefined ? Effect.void : Fiber.interrupt(timer);
			};

			const closeEnvHold = (env: SandboxInstance.ID, expected?: EnvHold): Effect.Effect<void> =>
				Effect.gen(function* () {
					const hold = envHolds.get(env);
					if (hold === undefined) return;
					if (expected !== undefined && hold !== expected) return;
					envHolds.delete(env);
					yield* cancelHoldTimer(hold);
					yield* Scope.close(hold.scope, Exit.void).pipe(Effect.ignore);
				});

			/** Closes `env`'s hold and tears down every terminal slot on that dead/revoked sandbox. */
			const revokeEnv = (env: SandboxInstance.ID, expected?: EnvHold): Effect.Effect<void> =>
				Effect.gen(function* () {
					yield* closeEnvHold(env, expected);
					const targets = [...slots.values()].filter((slot) => slot.env === env);
					yield* Effect.forEach(targets, (slot) => destroySlot(slot, 129, 1).pipe(Effect.ignore), {
						concurrency: "unbounded",
						discard: true,
					});
				});

			const armHoldIdleTimerIfEmpty = (env: SandboxInstance.ID): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (env === SandboxInstance.ID.local) return;
					const hold = envHolds.get(env);
					if (hold === undefined) return;
					if (countSlotsForEnv(env) > 0) {
						yield* cancelHoldTimer(hold);
						return;
					}
					yield* cancelHoldTimer(hold);
					if (envHolds.get(env) !== hold) return;
					const seq = ++hold.timerSeq;
					hold.timer = yield* Effect.sleep(idleHoldDuration).pipe(
						Effect.andThen(
							Effect.suspend(() =>
								envHolds.get(env) === hold && hold.timerSeq === seq && countSlotsForEnv(env) === 0
									? closeEnvHold(env, hold)
									: Effect.void,
							),
						),
						Effect.forkIn(hold.scope),
					);
				});

			const pushEventToSub = (sub: Subscriber, event: TerminalEvent): void => {
				if (sub.closed) return;
				if (event._tag === "Cleared") {
					sub.buffer.length = 0;
					sub.needsResync = false;
					sub.exitedEvent = undefined;
					sub.buffer.push(event);
					wakeSubscriber(sub);
					return;
				}
				if (event._tag === "Exited") {
					sub.exitedEvent = event;
					wakeSubscriber(sub);
					return;
				}
				if (sub.needsResync) return;
				if (event._tag === "Output" && sub.buffer.length >= subscriberQueueCap) {
					sub.buffer.length = 0;
					sub.needsResync = true;
					wakeSubscriber(sub);
					return;
				}
				if (sub.buffer.length >= subscriberQueueCap) {
					// Preserve latest control events by collapsing into a VT resync snapshot.
					sub.buffer.length = 0;
					sub.needsResync = true;
					wakeSubscriber(sub);
					return;
				}
				sub.buffer.push(event);
				wakeSubscriber(sub);
			};

			const broadcast = (slot: Slot, event: TerminalEvent): void => {
				for (const sub of slot.subscribers.values()) {
					pushEventToSub(sub, event);
				}
				if (event._tag === "Output" || event._tag === "Exited" || event._tag === "Cleared") {
					for (const wake of slot.readWaiters) wake();
				}
			};

			const notifyClosed = (slot: Slot, exitCode: number, signal?: number): void => {
				const exited: Extract<TerminalEvent, { readonly _tag: "Exited" }> = {
					_tag: "Exited",
					epoch: slot.clearEpoch,
					seq: slot.headSeq,
					exitCode,
					...(signal === undefined ? {} : { signal }),
				};
				for (const sub of slot.subscribers.values()) {
					sub.exitedEvent = exited;
					sub.closed = true;
					wakeSubscriber(sub);
				}
				slot.subscribers.clear();
				for (const wake of slot.readWaiters) wake();
				slot.readWaiters.clear();
			};

			const cancelOrphanTimer = (slot: Slot): Effect.Effect<void> => {
				const timer = slot.orphanTimer;
				slot.orphanTimer = undefined;
				return timer === undefined ? Effect.void : Fiber.interrupt(timer);
			};

			const destroySlot = (slot: Slot, exitCode = 129, signal?: number): Effect.Effect<void> =>
				Effect.gen(function* () {
					const wasPresent = slots.get(slot.id) === slot;
					if (wasPresent) slots.delete(slot.id);
					slot.abort.abort();
					yield* cancelOrphanTimer(slot);
					const activeHandle = slot.handle;
					slot.handle = undefined;
					const reader = slot.readerFiber;
					slot.readerFiber = undefined;
					const exitF = slot.exitFiber;
					slot.exitFiber = undefined;
					const procF = slot.procFiber;
					slot.procFiber = undefined;
					if (slot.phase !== "exited") {
						slot.phase = "exited";
						slot.busy = false;
						slot.processName = undefined;
						slot.exitCode = exitCode;
						slot.exitSignal = signal;
					}
					notifyClosed(slot, slot.exitCode ?? exitCode, slot.exitSignal);
					if (activeHandle !== undefined) {
						yield* activeHandle.kill("SIGHUP").pipe(Effect.ignore);
					}
					if (procF !== undefined) yield* Fiber.interrupt(procF).pipe(Effect.ignore);
					if (reader !== undefined) yield* Fiber.interrupt(reader).pipe(Effect.ignore);
					if (exitF !== undefined) yield* Fiber.interrupt(exitF).pipe(Effect.ignore);
					const ptyScope = slot.ptyScope;
					slot.ptyScope = undefined;
					if (ptyScope !== undefined) {
						yield* closeScopeBounded(ptyScope);
					}
					yield* closeScopeBounded(slot.scope);
					slot.vt.dispose();
					yield* armHoldIdleTimerIfEmpty(slot.env);
				});

			const armOrphanTimer = (slot: Slot): Effect.Effect<void> =>
				Effect.gen(function* () {
					yield* cancelOrphanTimer(slot);
					if (slots.get(slot.id) !== slot || slot.subscribers.size > 0) return;
					slot.orphanTimer = yield* Effect.sleep(orphanTimeout).pipe(
						Effect.andThen(
							Effect.suspend(() =>
								slots.get(slot.id) === slot && slot.subscribers.size === 0
									? destroySlot(slot, 129, 1)
									: Effect.void,
							),
						),
						Effect.forkIn(slot.scope),
					);
				});

			const acquireEnvHold = (env: SandboxInstance.ID): Effect.Effect<EnvHold | undefined> =>
				Effect.gen(function* () {
					if (env === SandboxInstance.ID.local) return undefined;
					const existing = envHolds.get(env);
					if (existing !== undefined) {
						if (yield* controller.held(env)) return existing;
						yield* closeEnvHold(env, existing);
					}
					const scope = Scope.forkUnsafe(root, "sequential");
					const revoked = Deferred.makeUnsafe<void>();
					const hold: EnvHold = {
						env,
						gen: ++nextHoldGen,
						scope,
						timerSeq: 0,
						timer: undefined,
					};
					const taken = yield* controller
						.hold(env, {
							// Runs synchronously inside SandboxController.stop()'s gate when holds.delete(env) executes.
							onRevoke: () => {
								if (envHolds.get(env) !== hold) return;
								envHolds.delete(env);
								Deferred.doneUnsafe(revoked, Effect.void);
								for (const slot of slots.values()) {
									if (slot.env !== env) continue;
									slot.abort.abort();
									slots.delete(slot.id);
									const activeHandle = slot.handle;
									slot.handle = undefined;
									if (slot.phase !== "exited") {
										slot.phase = "exited";
										slot.exitCode = 129;
										slot.exitSignal = 1;
									}
									notifyClosed(slot, slot.exitCode ?? 129, slot.exitSignal);
									if (activeHandle !== undefined) {
										runFork(activeHandle.kill("SIGHUP").pipe(Effect.ignore));
									}
									runFork(
										closeScopeBounded(slot.scope).pipe(
											Effect.ensuring(Effect.sync(() => slot.vt.dispose())),
											Effect.ignore,
										),
									);
								}
							},
						})
						.pipe(
							Scope.provide(scope),
							Effect.as(true),
							Effect.catchCause(() => Effect.succeed(false)),
						);
					if (!taken) {
						yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
						return undefined;
					}
					yield* Effect.addFinalizer(() => Effect.sync(() => Deferred.doneUnsafe(revoked, Effect.void))).pipe(
						Scope.provide(scope),
					);
					yield* Deferred.await(revoked).pipe(
						Effect.andThen(Scope.close(scope, Exit.void).pipe(Effect.ignore)),
						Effect.forkIn(root),
					);
					envHolds.set(env, hold);
					return hold;
				});

			const lookupActiveSpace = (spaceId: string) =>
				Effect.gen(function* () {
					const rows = yield* sql<{ id: string; location: string; env: string | null }>`
						SELECT id, location, env FROM space WHERE id = ${spaceId} AND status = 'active'
					`.pipe(Effect.orDie);
					const row = rows[0];
					if (row === undefined) {
						return yield* new TerminalError({
							reason: "not_found",
							message: `Space ${spaceId} is not active`,
						});
					}
					const env = SandboxInstance.ID.make(row.env ?? SandboxInstance.ID.local);
					return { id: row.id, location: row.location, env };
				});

			const singleFlightWake = (spaceId: string, run: Effect.Effect<void, TerminalError>) =>
				Effect.suspend(() => {
					const existing = wakes.get(spaceId);
					if (existing !== undefined) return Deferred.await(existing);
					const deferred = Deferred.makeUnsafe<void, TerminalError>();
					wakes.set(spaceId, deferred);
					const work = run.pipe(
						Effect.onExit((exit) =>
							Effect.uninterruptible(
								Effect.sync(() => {
									if (wakes.get(spaceId) === deferred) wakes.delete(spaceId);
								}).pipe(Effect.andThen(Deferred.done(deferred, exit))),
							),
						),
					);
					return Effect.forkIn(work, root).pipe(Effect.andThen(Deferred.await(deferred)));
				});

			const wake: Interface["wake"] = (spaceId) =>
				singleFlightWake(
					spaceId,
					Effect.gen(function* () {
						if (shuttingDown) {
							return yield* new TerminalError({ reason: "unavailable", message: "Server is shutting down" });
						}
						const space = yield* lookupActiveSpace(spaceId);
						if (!(yield* controller.supportsPty(space.env))) {
							return yield* new TerminalError({
								reason: "unsupported",
								message: "Terminal is not supported for this sandbox",
							});
						}
						if (space.env === SandboxInstance.ID.local) return;
						// Release any stale idle hold so an explicit wake always refreshes/wakes an externally stopped sandbox.
						if (envHolds.has(space.env) && countSlotsForEnv(space.env) === 0) {
							yield* closeEnvHold(space.env);
						}
						if (!(yield* controller.held(space.env))) {
							yield* controller.wake(space.env).pipe(
								Effect.mapError(
									(error) =>
										new TerminalError({
											reason: "failed",
											message: formatMessage(error),
										}),
								),
							);
						}
						yield* controller
							.withMount(
								space.env,
								Effect.gen(function* () {
									const hold = yield* acquireEnvHold(space.env);
									if (hold === undefined) {
										return yield* new TerminalError({
											reason: "detached",
											message: "Could not hold woken sandbox",
										});
									}
									yield* armHoldIdleTimerIfEmpty(space.env);
								}),
							)
							.pipe(
								Effect.mapError((error) =>
									isTerminalError(error)
										? error
										: new TerminalError({ reason: "failed", message: formatMessage(error) }),
								),
							);
					}),
				);

			const emitOutputBatch = (slot: Slot, chunk: Uint8Array): void => {
				if (chunk.byteLength === 0 || slots.get(slot.id) !== slot) return;
				const prevTitle = slot.title;
				const prevCwd = slot.liveCwd;
				const replies: Array<Uint8Array> = [];
				slot.ptyWriteBatch = replies;
				slot.ptyWriteBatchBytes = 0;
				try {
					slot.vt.write(chunk);
				} finally {
					const replyBytes = slot.ptyWriteBatchBytes;
					slot.ptyWriteBatch = undefined;
					slot.ptyWriteBatchBytes = 0;
					const active = slot.handle;
					if (replies.length > 0 && replyBytes > 0 && active !== undefined && slot.phase === "running") {
						const combined = concatBytes(replies, replyBytes);
						runFork(active.write(combined).pipe(Effect.ignore));
					}
				}
				const rawTitle = slot.vt.getTitle();
				const rawCwd = slot.vt.getPwd();
				const nextTitle = rawTitle.length > 0 ? rawTitle : undefined;
				const nextCwd = rawCwd.length > 0 ? rawCwd : undefined;
				slot.headSeq += 1;
				slot.tail.push({ seq: slot.headSeq, data: chunk });
				slot.tailBytes += chunk.byteLength;
				while (slot.tailBytes > tailMaxBytes && slot.tail.length > 0) {
					const dropped = slot.tail.shift()!;
					slot.tailBytes -= dropped.data.byteLength;
					slot.tailFloor = dropped.seq;
				}
				broadcast(slot, {
					_tag: "Output",
					epoch: slot.clearEpoch,
					seq: slot.headSeq,
					data: chunk,
				});
				if (nextTitle !== prevTitle || nextCwd !== prevCwd) {
					slot.title = nextTitle;
					slot.liveCwd = nextCwd;
					broadcast(slot, {
						_tag: "Meta",
						...(nextTitle === undefined ? {} : { title: nextTitle }),
						...(nextCwd === undefined ? {} : { cwd: nextCwd }),
					});
				}
			};

			const installHandle = (slot: Slot, ptyScope: Scope.Closeable, handle: PtyHandle, token: symbol) =>
				Effect.gen(function* () {
					slot.ptyScope = ptyScope;
					slot.handle = handle;
					slot.phase = "running";
					slot.exitCode = undefined;
					slot.exitSignal = undefined;

					// Coalesce bursts up to `coalesceMs` / `coalesceMaxBytes` before touching VT or subscribers.
					const reader = Effect.gen(function* () {
						let pending: Array<Uint8Array> = [];
						let pendingBytes = 0;
						let flushFiber: Fiber.Fiber<void> | undefined;

						const cancelFlush = () => {
							const fiber = flushFiber;
							flushFiber = undefined;
							return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
						};

						const flushSync = () => {
							if (pendingBytes === 0) return;
							const batch = concatBytes(pending, pendingBytes);
							pending = [];
							pendingBytes = 0;
							if (slots.get(slot.id) === slot && slot.token === token) {
								emitOutputBatch(slot, batch);
							}
						};

						slot.discardPending = () => {
							pending = [];
							pendingBytes = 0;
						};

						yield* Stream.runForEach(handle.output, (chunk) =>
							Effect.gen(function* () {
								if (chunk.byteLength === 0) return;
								pending.push(chunk);
								pendingBytes += chunk.byteLength;
								if (pendingBytes >= coalesceMaxBytes) {
									yield* cancelFlush();
									flushSync();
									return;
								}
								if (flushFiber === undefined) {
									flushFiber = yield* Effect.sleep(Duration.millis(coalesceMs)).pipe(
										Effect.andThen(
											Effect.sync(() => {
												flushFiber = undefined;
												flushSync();
											}),
										),
										Effect.forkIn(ptyScope),
									);
								}
							}),
						).pipe(
							Effect.ensuring(cancelFlush().pipe(Effect.andThen(Effect.sync(flushSync)))),
							Effect.catchCause((cause) =>
								Cause.hasInterruptsOnly(cause)
									? Effect.void
									: Effect.logWarning("Terminal output reader failed", cause),
							),
						);
					});

					const exitWatcher = handle.exit.pipe(
						Effect.flatMap((exited) =>
							Effect.gen(function* () {
								// Drain any remaining buffered output before marking exited.
								if (slot.readerFiber !== undefined) {
									yield* Fiber.await(slot.readerFiber).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
								}
								if (slots.get(slot.id) !== slot || slot.token !== token) return;
								slot.handle = undefined;
								slot.readerFiber = undefined;
								slot.phase = "exited";
								slot.busy = false;
								slot.processName = undefined;
								slot.exitCode = exited.exitCode;
								slot.exitSignal = exited.signal;
								if (slot.procFiber !== undefined) {
									const pf = slot.procFiber;
									slot.procFiber = undefined;
									yield* Fiber.interrupt(pf).pipe(Effect.ignore);
								}
								// Release PTY master FD / remote transport immediately on natural exit while
								// keeping `slot.vt` and `slot.scope` alive for read/snapshot/restart.
								if (slot.ptyScope === ptyScope) {
									slot.ptyScope = undefined;
									yield* closeScopeBounded(ptyScope);
								}
								if (slots.get(slot.id) !== slot || slot.token !== token) return;
								broadcast(slot, {
									_tag: "Exited",
									epoch: slot.clearEpoch,
									seq: slot.headSeq,
									exitCode: exited.exitCode,
									...(exited.signal === undefined ? {} : { signal: exited.signal }),
								});
								if (slot.subscribers.size === 0) {
									yield* armOrphanTimer(slot);
								}
							}),
						),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.void
								: Effect.logWarning("Terminal exit watcher failed", cause),
						),
					);

					slot.readerFiber = yield* Effect.forkIn(reader, ptyScope);
					// Fork exitWatcher in `slot.scope` (not `ptyScope`) so it can close `ptyScope` on natural exit.
					slot.exitFiber = yield* Effect.forkIn(exitWatcher, slot.scope);

					if (handle.foregroundProcess !== undefined) {
						const probeProc = handle.foregroundProcess;
						const watcher = Effect.forever(
							Effect.gen(function* () {
								yield* Effect.sleep("1200 millis");
								if (slots.get(slot.id) !== slot || slot.token !== token || slot.phase !== "running") return;
								const info = yield* probeProc().pipe(
									Effect.catchCause(() => Effect.succeed({ busy: false, name: undefined })),
								);
								if (info.busy !== slot.busy || info.name !== slot.processName) {
									slot.busy = info.busy;
									slot.processName = info.name;
									broadcast(slot, {
										_tag: "Meta",
										busy: info.busy,
										...(info.name === undefined ? {} : { process: info.name }),
									});
								}
							}),
						).pipe(Effect.catchCause(() => Effect.void));
						slot.procFiber = yield* Effect.forkIn(watcher, ptyScope);
					}
				});

			const spawnPtyInScope = (input: {
				readonly env: SandboxInstance.ID;
				readonly cwd: AbsolutePath;
				readonly cols: number;
				readonly rows: number;
				readonly shell?: string | undefined;
				readonly signal: AbortSignal;
				readonly ptyScope: Scope.Closeable;
			}): Effect.Effect<PtyHandle, TerminalError> =>
				Effect.gen(function* () {
					const ctx = yield* Layer.build(controller.borrow(input.env, { cwd: input.cwd })).pipe(
						Scope.provide(input.ptyScope),
						Effect.mapError((error) => {
							if (isDeadRemoteTransport(error)) {
								return new TerminalError({
									reason: "detached",
									message: "Sandbox is stopped; wake it first",
								});
							}
							return new TerminalError({ reason: "failed", message: formatMessage(error) });
						}),
					);
					const shell = Context.get(ctx, SandboxIO.Shell);
					if (shell.pty === undefined) {
						return yield* new TerminalError({
							reason: "unsupported",
							message: "Terminal is not supported for this sandbox",
						});
					}
					return yield* shell.pty
						.open({
							cwd: input.cwd,
							cols: input.cols,
							rows: input.rows,
							...(input.shell === undefined ? {} : { shell: input.shell }),
						})
						.pipe(
							Scope.provide(input.ptyScope),
							Effect.mapError((error) => {
								if (input.env !== SandboxInstance.ID.local && isDeadRemoteTransport(error)) {
									return new TerminalError({
										reason: "detached",
										message: "Sandbox disconnected while opening terminal",
									});
								}
								return new TerminalError({ reason: "failed", message: formatMessage(error) });
							}),
						);
				});

			const open: Interface["open"] = Effect.fn("TerminalManager.open")(function* (input) {
				if (shuttingDown) {
					return yield* new TerminalError({ reason: "unavailable", message: "Server is shutting down" });
				}
				const space = yield* lookupActiveSpace(input.spaceId);
				if (!(yield* controller.supportsPty(space.env))) {
					return yield* new TerminalError({
						reason: "unsupported",
						message: "Terminal is not supported for this sandbox",
					});
				}

				let hold: EnvHold | undefined;
				if (space.env !== SandboxInstance.ID.local) {
					hold = yield* acquireEnvHold(space.env);
					if (hold === undefined) {
						return yield* new TerminalError({
							reason: "detached",
							message: "Sandbox is stopped; wake it first",
						});
					}
					yield* cancelHoldTimer(hold);
				}

				const vtMod = yield* loadHostVt();
				const cols = clampCols(input.cols);
				const rows = clampRows(input.rows);
				const cwd = AbsolutePath.make(SandboxIO.resolveMountCwd(space.location, input.cwd));
				const shellName =
					space.env === SandboxInstance.ID.local ? HostPty.defaultShell(input.shell) : (input.shell ?? "sh");
				const id = TerminalID.create();
				const createdAt = yield* Clock.currentTimeMillis;
				const slotScope = Scope.forkUnsafe(root, "sequential");
				const token = Symbol("open");
				const abort = new AbortController();
				let slotRef: Slot | undefined;
				const vt = vtMod.createTerminal({
					cols,
					rows,
					scrollbackLines: maxScrollbackLines,
					onPtyWrite: (bytes) => {
						if (bytes.byteLength === 0) return;
						const current = slotRef;
						if (current === undefined || current.phase !== "running" || current.handle === undefined) return;
						if (current.ptyWriteBatch !== undefined) {
							if (
								current.ptyWriteBatch.length >= MAX_PTY_WRITE_REPLIES_PER_BATCH ||
								current.ptyWriteBatchBytes + bytes.byteLength > MAX_PTY_WRITE_BYTES_PER_BATCH
							) {
								return;
							}
							current.ptyWriteBatch.push(bytes.slice());
							current.ptyWriteBatchBytes += bytes.byteLength;
							return;
						}
						runFork(current.handle.write(bytes.slice()).pipe(Effect.ignore));
					},
				});

				const slot: Slot = {
					id,
					spaceId: space.id,
					env: space.env,
					cwd,
					shell: shellName,
					createdAt,
					scope: slotScope,
					vt,
					subscribers: new Map(),
					readWaiters: new Set(),
					ptyWriteBatch: undefined,
					ptyWriteBatchBytes: 0,
					cols,
					rows,
					phase: "opening",
					token,
					holdGen: hold?.gen ?? 0,
					abort,
					ptyScope: undefined,
					handle: undefined,
					readerFiber: undefined,
					exitFiber: undefined,
					procFiber: undefined,
					discardPending: undefined,
					orphanTimer: undefined,
					clearEpoch: 0,
					headSeq: 0,
					tail: [],
					tailBytes: 0,
					tailFloor: 0,
					title: undefined,
					liveCwd: undefined,
					busy: false,
					processName: undefined,
					exitCode: undefined,
					exitSignal: undefined,
				};
				slotRef = slot;

				slots.set(id, slot);
				const ptyScope = Scope.forkUnsafe(slotScope, "sequential");

				const cleanupFailedOpen = Effect.gen(function* () {
					yield* Scope.close(ptyScope, Exit.void).pipe(Effect.ignore);
					if (slots.get(id) === slot) slots.delete(id);
					yield* Scope.close(slotScope, Exit.void).pipe(Effect.ignore);
					vt.dispose();
				});

				const handle = yield* spawnPtyInScope({
					env: space.env,
					cwd,
					cols,
					rows,
					shell: input.shell,
					signal: abort.signal,
					ptyScope,
				}).pipe(
					Effect.tapError((error) =>
						cleanupFailedOpen.pipe(
							Effect.andThen(
								error.reason === "detached" && hold !== undefined
									? revokeEnv(space.env, hold)
									: armHoldIdleTimerIfEmpty(space.env),
							),
						),
					),
					Effect.onInterrupt(() => cleanupFailedOpen.pipe(Effect.andThen(armHoldIdleTimerIfEmpty(space.env)))),
				);

				// Re-check post-await invariants (lifecycle.tla.ts: offlineSandboxHasNoPtyOrHold).
				if (
					shuttingDown ||
					slots.get(id) !== slot ||
					slot.token !== token ||
					(space.env !== SandboxInstance.ID.local && envHolds.get(space.env)?.gen !== slot.holdGen)
				) {
					yield* handle.kill("SIGHUP").pipe(Effect.ignore);
					yield* Scope.close(ptyScope, Exit.void).pipe(Effect.ignore);
					if (slots.get(id) === slot) slots.delete(id);
					yield* Scope.close(slotScope, Exit.void).pipe(Effect.ignore);
					vt.dispose();
					yield* armHoldIdleTimerIfEmpty(space.env);
					return yield* new TerminalError({
						reason: "detached",
						message: "Sandbox stopped while opening terminal",
					});
				}

				yield* installHandle(slot, ptyScope, handle, token);
				yield* armOrphanTimer(slot);
				return toInfo(slot);
			});

			const list: Interface["list"] = (spaceId) =>
				Effect.sync(() => {
					const out: Array<TerminalInfo> = [];
					for (const slot of slots.values()) {
						if (slot.phase === "opening") continue;
						if (spaceId !== undefined && slot.spaceId !== spaceId) continue;
						out.push(toInfo(slot));
					}
					out.sort((a, b) => a.createdAt - b.createdAt);
					return out;
				});

			const attach: Interface["attach"] = (input) =>
				Stream.unwrap(
					Effect.gen(function* () {
						const slot = slots.get(input.terminalId);
						if (slot === undefined || slot.phase === "opening") {
							return yield* new TerminalError({
								reason: "not_found",
								message: `Terminal ${input.terminalId} not found`,
							});
						}
						// Reconcile viewer size BEFORE registering `sub` so live output emitted during
						// `handle.resize` cannot interleave ahead of the initial snapshot/delta.
						const hasViewerSize =
							input.viewerId !== undefined && input.cols !== undefined && input.rows !== undefined;
						const reqCols = hasViewerSize ? clampCols(input.cols!) : undefined;
						const reqRows = hasViewerSize ? clampRows(input.rows!) : undefined;

						yield* Effect.gen(function* () {
							yield* cancelOrphanTimer(slot);
							if (slots.get(input.terminalId) !== slot) {
								return yield* new TerminalError({
									reason: "detached",
									message: `Terminal ${input.terminalId} was closed`,
								});
							}
							if (reqCols !== undefined && reqRows !== undefined) {
								for (let attempt = 0; attempt < 4; attempt++) {
									let minCols = reqCols;
									let minRows = reqRows;
									for (const existing of slot.subscribers.values()) {
										if (existing.cols === undefined || existing.rows === undefined) continue;
										if (existing.cols < minCols) minCols = existing.cols;
										if (existing.rows < minRows) minRows = existing.rows;
									}
									if (slot.cols === minCols && slot.rows === minRows) break;
									yield* applySlotSize(slot, minCols, minRows).pipe(
										Effect.catchIf(
											(error) => error.reason !== "detached",
											() => Effect.void,
										),
									);
									if (slots.get(input.terminalId) !== slot) {
										return yield* new TerminalError({
											reason: "detached",
											message: `Terminal ${input.terminalId} was closed`,
										});
									}
								}
							}
							// Re-cancel in case the last existing subscriber detached while resize was in flight.
							yield* cancelOrphanTimer(slot);
							if (slots.get(input.terminalId) !== slot) {
								return yield* new TerminalError({
									reason: "detached",
									message: `Terminal ${input.terminalId} was closed`,
								});
							}
						}).pipe(
							Effect.onInterrupt(() => {
								if (slots.get(slot.id) !== slot) return Effect.void;
								if (slot.subscribers.size > 0) return reconcileViewerSize(slot).pipe(Effect.ignore);
								return armOrphanTimer(slot);
							}),
						);

						// Atomically register subscriber and seed initial replay inside `acquireRelease` so any
						// interrupt or completion removes `sub`, reconciles viewer sizes, and re-arms orphan timer.
						const sub = yield* Effect.acquireRelease(
							Effect.sync(() => {
								const created: Subscriber = {
									id: ++nextSubId,
									...(input.viewerId === undefined ? {} : { viewerId: input.viewerId }),
									...(reqCols === undefined ? {} : { cols: reqCols }),
									...(reqRows === undefined ? {} : { rows: reqRows }),
									buffer: [],
									needsResync: false,
									exitedEvent: undefined,
									closed: false,
									waiter: undefined,
								};
								slot.subscribers.set(created.id, created);

								const canDelta =
									input.afterEpoch !== undefined &&
									input.afterSeq !== undefined &&
									input.afterEpoch === slot.clearEpoch &&
									input.afterSeq >= slot.tailFloor &&
									input.afterSeq <= slot.headSeq;

								if (canDelta) {
									for (const entry of slot.tail) {
										if (entry.seq > input.afterSeq!) {
											created.buffer.push({
												_tag: "Output",
												epoch: slot.clearEpoch,
												seq: entry.seq,
												data: entry.data,
											});
										}
									}
								} else {
									created.buffer.push({
										_tag: "Snapshot",
										epoch: slot.clearEpoch,
										seq: slot.headSeq,
										cols: slot.cols,
										rows: slot.rows,
										data: slot.vt.format("vt"),
									});
								}

								if (
									slot.title !== undefined ||
									slot.liveCwd !== undefined ||
									slot.busy ||
									slot.processName !== undefined
								) {
									created.buffer.push({
										_tag: "Meta",
										...(slot.title === undefined ? {} : { title: slot.title }),
										...(slot.liveCwd === undefined ? {} : { cwd: slot.liveCwd }),
										busy: slot.busy,
										...(slot.processName === undefined ? {} : { process: slot.processName }),
									});
								}

								if (slot.phase === "exited") {
									created.exitedEvent = {
										_tag: "Exited",
										epoch: slot.clearEpoch,
										seq: slot.headSeq,
										exitCode: slot.exitCode ?? 0,
										...(slot.exitSignal === undefined ? {} : { signal: slot.exitSignal }),
									};
								}

								return created;
							}),
							(created) =>
								Effect.gen(function* () {
									created.closed = true;
									wakeSubscriber(created);
									const removed = slot.subscribers.delete(created.id);
									if (removed && created.cols !== undefined && slots.get(slot.id) === slot) {
										yield* reconcileViewerSize(slot).pipe(Effect.ignore);
									}
									if (slots.get(slot.id) === slot && slot.subscribers.size === 0) {
										yield* armOrphanTimer(slot);
									}
								}),
						);

						const pullNext: Effect.Effect<readonly [TerminalEvent, undefined] | undefined> = Effect.suspend(
							() => {
								if (sub.needsResync) {
									sub.needsResync = false;
									sub.buffer.length = 0;
									if (slots.get(slot.id) === slot) {
										const snap: TerminalEvent = {
											_tag: "Snapshot",
											epoch: slot.clearEpoch,
											seq: slot.headSeq,
											cols: slot.cols,
											rows: slot.rows,
											data: slot.vt.format("vt"),
										};
										return Effect.succeed([snap, undefined] as const);
									}
								}
								if (sub.buffer.length > 0) {
									return Effect.succeed([sub.buffer.shift()!, undefined] as const);
								}
								if (sub.exitedEvent !== undefined) {
									const exited = sub.exitedEvent;
									sub.exitedEvent = undefined;
									return Effect.succeed([exited, undefined] as const);
								}
								if (sub.closed) {
									return Effect.succeed(undefined);
								}
								const waiter = Deferred.makeUnsafe<void>();
								sub.waiter = waiter;
								return Deferred.await(waiter).pipe(Effect.andThen(pullNext));
							},
						);

						return Stream.unfold(undefined as undefined, () => pullNext);
					}),
				);

			const write: Interface["write"] = Effect.fn("TerminalManager.write")(function* (input) {
				const slot = slots.get(input.terminalId);
				if (slot === undefined) {
					return yield* new TerminalError({
						reason: "not_found",
						message: `Terminal ${input.terminalId} not found`,
					});
				}
				const handle = slot.handle;
				if (slot.phase !== "running" || handle === undefined) {
					return yield* new TerminalError({
						reason: "unavailable",
						message: "Terminal process is not running",
					});
				}
				yield* handle.write(input.data).pipe(
					Effect.mapError((error) => {
						if (slot.env !== SandboxInstance.ID.local && isDeadRemoteTransport(error)) {
							return new TerminalError({ reason: "detached", message: "Sandbox disconnected" });
						}
						return new TerminalError({ reason: "failed", message: formatMessage(error) });
					}),
					Effect.tapError((error) => (error.reason === "detached" ? revokeEnv(slot.env) : Effect.void)),
				);
			});

			const read: Interface["read"] = Effect.fn("TerminalManager.read")(function* (input) {
				const slot = slots.get(input.terminalId);
				if (slot === undefined) {
					return yield* new TerminalError({
						reason: "not_found",
						message: `Terminal ${input.terminalId} not found`,
					});
				}
				const waitMs = Math.max(0, Math.min(MAX_READ_WAIT_MS, Math.floor(input.waitMs ?? 0)));
				const idleMs = Math.max(20, Math.min(5_000, Math.floor(input.idleMs ?? DEFAULT_READ_IDLE_MS)));
				const baselineSeq = input.afterSeq ?? slot.headSeq;

				if (waitMs > 0 && slot.phase !== "exited") {
					let wakeup = Deferred.makeUnsafe<void>();
					const onActivity = () => {
						const prev = wakeup;
						wakeup = Deferred.makeUnsafe<void>();
						Deferred.doneUnsafe(prev, Effect.void);
					};
					slot.readWaiters.add(onActivity);
					yield* Effect.gen(function* () {
						while (slots.get(slot.id) === slot && slot.phase !== "exited") {
							const current = wakeup;
							if (slot.headSeq > baselineSeq) {
								const moved = yield* Deferred.await(current).pipe(
									Effect.timeoutOption(Duration.millis(idleMs)),
								);
								if (moved._tag === "None") break;
							} else {
								yield* Deferred.await(current);
							}
						}
					}).pipe(
						Effect.timeoutOption(Duration.millis(waitMs)),
						Effect.ensuring(
							Effect.sync(() => {
								slot.readWaiters.delete(onActivity);
							}),
						),
					);
				}

				if (slots.get(slot.id) !== slot) {
					return yield* new TerminalError({
						reason: "not_found",
						message: `Terminal ${input.terminalId} was closed`,
					});
				}

				const plain = slot.vt.format("plain", { unwrap: true, trim: true });
				const sliced = slicePlainText(plain, { tailLines: input.tailLines, maxChars: input.maxChars });
				return {
					...sliced,
					seq: slot.headSeq,
					status: slot.phase === "exited" ? "exited" : "running",
					...(slot.exitCode === undefined ? {} : { exitCode: slot.exitCode }),
				} satisfies TerminalReadResult;
			});

			const resize: Interface["resize"] = Effect.fn("TerminalManager.resize")(function* (input) {
				const slot = slots.get(input.terminalId);
				if (slot === undefined) {
					return yield* new TerminalError({
						reason: "not_found",
						message: `Terminal ${input.terminalId} not found`,
					});
				}
				const cols = clampCols(input.cols);
				const rows = clampRows(input.rows);
				if (input.viewerId !== undefined) {
					let matched = false;
					for (const sub of slot.subscribers.values()) {
						if (sub.viewerId === input.viewerId) {
							sub.cols = cols;
							sub.rows = rows;
							matched = true;
						}
					}
					if (!matched) return;
					yield* reconcileViewerSize(slot);
					return;
				}
				yield* applySlotSize(slot, cols, rows);
			});

			const clear: Interface["clear"] = Effect.fn("TerminalManager.clear")(function* (terminalId) {
				const slot = slots.get(terminalId);
				if (slot === undefined) {
					return yield* new TerminalError({
						reason: "not_found",
						message: `Terminal ${terminalId} not found`,
					});
				}
				slot.discardPending?.();
				slot.clearEpoch += 1;
				slot.vt.clear();
				slot.tail = [];
				slot.tailBytes = 0;
				slot.tailFloor = slot.headSeq;
				broadcast(slot, { _tag: "Cleared", epoch: slot.clearEpoch, seq: slot.headSeq });
			});

			const restart: Interface["restart"] = Effect.fn("TerminalManager.restart")(function* (input) {
				if (shuttingDown) {
					return yield* new TerminalError({ reason: "unavailable", message: "Server is shutting down" });
				}
				const slot = slots.get(input.terminalId);
				if (slot === undefined) {
					return yield* new TerminalError({
						reason: "not_found",
						message: `Terminal ${input.terminalId} not found`,
					});
				}
				if (slot.phase !== "running" && slot.phase !== "exited") {
					return yield* new TerminalError({
						reason: "unavailable",
						message: "Terminal is already starting or restarting",
					});
				}
				let hold: EnvHold | undefined;
				if (slot.env !== SandboxInstance.ID.local) {
					hold = yield* acquireEnvHold(slot.env);
					if (hold === undefined) {
						return yield* new TerminalError({
							reason: "detached",
							message: "Sandbox is stopped; wake it first",
						});
					}
					yield* cancelHoldTimer(hold);
					if (shuttingDown || slots.get(input.terminalId) !== slot) {
						return yield* new TerminalError({
							reason: "detached",
							message: `Terminal ${input.terminalId} was closed`,
						});
					}
					if (slot.phase !== "running" && slot.phase !== "exited") {
						return yield* new TerminalError({
							reason: "unavailable",
							message: "Terminal is already starting or restarting",
						});
					}
				}

				// Kill prior PTY before spawning replacement (lifecycle.tla.ts: atMostOnePtyPerSlot).
				const prevHandle = slot.handle;
				slot.handle = undefined;
				const prevReader = slot.readerFiber;
				slot.readerFiber = undefined;
				const prevExit = slot.exitFiber;
				slot.exitFiber = undefined;
				const prevProc = slot.procFiber;
				slot.procFiber = undefined;
				const prevPtyScope = slot.ptyScope;
				slot.ptyScope = undefined;

				slot.phase = "restarting";
				slot.busy = false;
				slot.processName = undefined;
				slot.holdGen = hold?.gen ?? 0;
				const token = Symbol("restart");
				slot.token = token;
				slot.abort = new AbortController();

				let prevScopePending: Scope.Closeable | undefined = prevPtyScope;
				let nextPtyScope: Scope.Closeable | undefined;

				const cleanupInterruptedRestart = Effect.uninterruptible(
					Effect.gen(function* () {
						const prevToClose = prevScopePending;
						prevScopePending = undefined;
						if (prevToClose !== undefined) {
							yield* closeScopeBounded(prevToClose);
						}
						const nextToClose = nextPtyScope;
						nextPtyScope = undefined;
						if (nextToClose !== undefined) {
							yield* closeScopeBounded(nextToClose);
						}
						if (slots.get(slot.id) === slot && slot.token === token) {
							slot.phase = "exited";
							slot.exitCode = 1;
						}
					}),
				);

				return yield* Effect.gen(function* () {
					if (prevHandle !== undefined) yield* prevHandle.kill("SIGHUP").pipe(Effect.ignore);
					if (prevProc !== undefined) yield* Fiber.interrupt(prevProc).pipe(Effect.ignore);
					if (prevReader !== undefined) yield* Fiber.interrupt(prevReader).pipe(Effect.ignore);
					if (prevExit !== undefined) yield* Fiber.interrupt(prevExit).pipe(Effect.ignore);
					if (prevScopePending !== undefined) {
						const closing = prevScopePending;
						prevScopePending = undefined;
						yield* closeScopeBounded(closing);
					}

					// Re-check liveness after closing the previous PTY scope so we never resize a disposed VT.
					if (
						shuttingDown ||
						slots.get(slot.id) !== slot ||
						slot.token !== token ||
						(slot.env !== SandboxInstance.ID.local && envHolds.get(slot.env)?.gen !== slot.holdGen)
					) {
						if (slots.get(slot.id) === slot && slot.token === token) {
							slot.phase = "exited";
							slot.exitCode = 1;
						}
						return yield* new TerminalError({
							reason: "detached",
							message: "Sandbox stopped during terminal restart",
						});
					}

					if (input.cols !== undefined && input.rows !== undefined) {
						const cols = clampCols(input.cols);
						const rows = clampRows(input.rows);
						if (cols !== slot.cols || rows !== slot.rows) {
							slot.cols = cols;
							slot.rows = rows;
							slot.vt.resize(cols, rows);
						}
					}

					nextPtyScope = Scope.forkUnsafe(slot.scope, "sequential");
					const activeNextScope = nextPtyScope;
					const handle = yield* spawnPtyInScope({
						env: slot.env,
						cwd: slot.cwd,
						cols: slot.cols,
						rows: slot.rows,
						shell: slot.env === SandboxInstance.ID.local ? slot.shell : undefined,
						signal: slot.abort.signal,
						ptyScope: activeNextScope,
					}).pipe(
						Effect.tapError((error) =>
							Effect.gen(function* () {
								nextPtyScope = undefined;
								yield* Scope.close(activeNextScope, Exit.void).pipe(Effect.ignore);
								if (error.reason === "detached" && hold !== undefined) {
									yield* revokeEnv(slot.env, hold);
									return;
								}
								if (slots.get(slot.id) === slot && slot.token === token) {
									slot.phase = "exited";
									slot.exitCode = 1;
								}
							}),
						),
					);

					if (
						shuttingDown ||
						slots.get(slot.id) !== slot ||
						slot.token !== token ||
						(slot.env !== SandboxInstance.ID.local && envHolds.get(slot.env)?.gen !== slot.holdGen)
					) {
						nextPtyScope = undefined;
						yield* handle.kill("SIGHUP").pipe(Effect.ignore);
						yield* Scope.close(activeNextScope, Exit.void).pipe(Effect.ignore);
						if (slots.get(slot.id) === slot && slot.token === token) {
							slot.phase = "exited";
							slot.exitCode = 1;
						}
						return yield* new TerminalError({
							reason: "detached",
							message: "Sandbox stopped during terminal restart",
						});
					}

					nextPtyScope = undefined;
					slot.discardPending?.();
					slot.clearEpoch += 1;
					slot.vt.clear();
					slot.tail = [];
					slot.tailBytes = 0;
					slot.tailFloor = slot.headSeq;
					slot.title = undefined;
					slot.liveCwd = undefined;
					yield* installHandle(slot, activeNextScope, handle, token);
					broadcast(slot, { _tag: "Cleared", epoch: slot.clearEpoch, seq: slot.headSeq });
					return toInfo(slot);
				}).pipe(Effect.onInterrupt(() => cleanupInterruptedRestart));
			});

			const close: Interface["close"] = Effect.fn("TerminalManager.close")(function* (terminalId) {
				const slot = slots.get(terminalId);
				if (slot === undefined) return false;
				yield* destroySlot(slot, 129, 1);
				return true;
			});

			const stopSpace: Interface["stopSpace"] = Effect.fn("TerminalManager.stopSpace")(function* (spaceId) {
				const targets = [...slots.values()].filter((slot) => slot.spaceId === spaceId);
				yield* Effect.forEach(targets, (slot) => destroySlot(slot, 129, 1).pipe(Effect.ignore), {
					concurrency: "unbounded",
					discard: true,
				});
			});

			const shutdown: Interface["shutdown"] = Effect.gen(function* () {
				shuttingDown = true;
				yield* Effect.forEach([...slots.values()], (slot) => destroySlot(slot, 143, 15).pipe(Effect.ignore), {
					concurrency: "unbounded",
					discard: true,
				});
				// Unconditionally release all standalone env holds (lifecycle.tla.ts: isShuttingDown).
				yield* Effect.forEach([...envHolds.values()], (hold) => closeEnvHold(hold.env, hold).pipe(Effect.ignore), {
					concurrency: "unbounded",
					discard: true,
				});
			});

			yield* Effect.addFinalizer(() => shutdown);

			return Service.of({
				wake,
				open,
				list,
				attach,
				write,
				read,
				resize,
				clear,
				restart,
				close,
				stopSpace,
				shutdown,
			});
		}),
	);
