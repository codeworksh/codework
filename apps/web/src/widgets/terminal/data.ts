import {
	type TerminalCapability,
	TerminalError,
	type TerminalEvent,
	type TerminalID,
	type TerminalInfo,
} from "@codeworksh/contract";
import { Cause, Effect, Fiber, Schema, Stream } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import { Server } from "../../kernel/rpc";

export interface TerminalSessionTarget {
	readonly machineId: string;
	readonly spaceId: string;
	readonly directory?: string | undefined;
}

/**
 * The space and working directory of each mounted thread, populated by the Session view alongside
 * `filesTargetAtom` so Terminal opens in the exact sandbox/env cwd.
 */
export const terminalTargetAtom = Atom.family((_key: string) =>
	Atom.make<TerminalSessionTarget | undefined>(undefined).pipe(Atom.setIdleTTL("30 seconds")),
);

/** Monotonic signal incremented by `terminal.focus` / shortcut so the mounted Terminal pane focuses its input. */
export const terminalFocusAtom = Atom.make(0).pipe(Atom.keepAlive);

/** Monotonic signal bumped when external/agent actions create, restart, or close a terminal so the mounted UI syncs immediately. */
export const terminalSyncAtom = Atom.make<{
	readonly seq: number;
	readonly terminalId?: TerminalID | undefined;
}>({ seq: 0 }).pipe(Atom.keepAlive);

/** Cached capability probe per `machineId\0spaceId` (never wakes a stopped sandbox). */
export const terminalCapabilityAtom = Atom.family((_key: string) =>
	Atom.make<TerminalCapability | undefined>(undefined).pipe(Atom.setIdleTTL("30 seconds")),
);

export const terminalSpaceKey = (machineId: string, spaceId: string): string => `${machineId}\0${spaceId}`;

/** Last active `terminalId` per `(machineId, spaceId)` so closing/reopening BP reattaches or detects host restarts. */
export const rememberedTerminalIds = new Map<string, TerminalID>();

export type TerminalCallOutcome<A> =
	| { readonly ok: true; readonly data: A }
	| {
			readonly ok: false;
			readonly reason: TerminalError["reason"] | "network";
			readonly message: string;
	  };

const isTerminalError = Schema.is(TerminalError);

function classifyError(error: unknown): Exclude<TerminalCallOutcome<never>, { readonly ok: true }> {
	if (isTerminalError(error)) {
		return { ok: false, reason: error.reason, message: error.message };
	}
	if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "Server.CodeworkUnavailable") {
		return {
			ok: false,
			reason: "unavailable",
			message: "message" in error && typeof error.message === "string" ? error.message : "Machine is unreachable",
		};
	}
	return {
		ok: false,
		reason: "network",
		message: error instanceof Error ? error.message : String(error),
	};
}

function runServerEffect<A, E>(
	registry: AtomRegistry.AtomRegistry,
	use: (client: typeof Server.Service) => Effect.Effect<A, E>,
): Promise<TerminalCallOutcome<A>> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* AtomRegistry.mount(registry, Server.runtime);
				const context = yield* AtomRegistry.getResult(registry, Server.runtime);
				return yield* Server.use(use).pipe(
					Effect.provide(context),
					Effect.map((data): TerminalCallOutcome<A> => ({ ok: true, data })),
					Effect.catch((error) => Effect.succeed(classifyError(error))),
				);
			}),
		),
	).catch((defect: unknown): TerminalCallOutcome<A> => classifyError(defect));
}

export interface AttachSubscription {
	readonly close: () => void;
}

export function createTerminalClient(registry: AtomRegistry.AtomRegistry, machineId: string, spaceId: string) {
	return {
		capability: (): Promise<TerminalCallOutcome<TerminalCapability>> =>
			runServerEffect(registry, (client) => client("terminal.capability", { machineId, spaceId })),

		wake: (): Promise<TerminalCallOutcome<void>> =>
			runServerEffect(registry, (client) => client("terminal.wake", { machineId, spaceId })),

		open: (input: {
			readonly cwd?: string | undefined;
			readonly cols: number;
			readonly rows: number;
			readonly shell?: string | undefined;
		}): Promise<TerminalCallOutcome<TerminalInfo>> =>
			runServerEffect(registry, (client) =>
				client("terminal.open", {
					machineId,
					spaceId,
					...(input.cwd === undefined ? {} : { cwd: input.cwd }),
					cols: input.cols,
					rows: input.rows,
					...(input.shell === undefined ? {} : { shell: input.shell }),
				}),
			),

		list: (): Promise<TerminalCallOutcome<ReadonlyArray<TerminalInfo>>> =>
			runServerEffect(registry, (client) => client("terminal.list", { machineId, spaceId })),

		write: (terminalId: TerminalID, data: Uint8Array): Promise<TerminalCallOutcome<void>> =>
			runServerEffect(registry, (client) => client("terminal.write", { machineId, terminalId, data })),

		resize: (
			terminalId: TerminalID,
			cols: number,
			rows: number,
			viewerId?: string,
		): Promise<TerminalCallOutcome<void>> =>
			runServerEffect(registry, (client) =>
				client("terminal.resize", {
					machineId,
					terminalId,
					cols,
					rows,
					...(viewerId === undefined ? {} : { viewerId }),
				}),
			),

		clear: (terminalId: TerminalID): Promise<TerminalCallOutcome<void>> =>
			runServerEffect(registry, (client) => client("terminal.clear", { machineId, terminalId })),

		restart: (
			terminalId: TerminalID,
			size?: { readonly cols: number; readonly rows: number },
		): Promise<TerminalCallOutcome<TerminalInfo>> =>
			runServerEffect(registry, (client) =>
				client("terminal.restart", {
					machineId,
					terminalId,
					...(size === undefined ? {} : { cols: size.cols, rows: size.rows }),
				}),
			),

		close: (terminalId: TerminalID): Promise<TerminalCallOutcome<{ readonly closed: boolean }>> =>
			runServerEffect(registry, (client) => client("terminal.close", { machineId, terminalId })),

		attach: (
			input: {
				readonly terminalId: TerminalID;
				readonly afterEpoch?: number | undefined;
				readonly afterSeq?: number | undefined;
				readonly viewerId?: string | undefined;
				readonly cols?: number | undefined;
				readonly rows?: number | undefined;
			},
			handlers: {
				readonly onEvent: (event: TerminalEvent) => void;
				readonly onEnd: () => void;
				readonly onError: (error: Exclude<TerminalCallOutcome<never>, { readonly ok: true }>) => void;
			},
		): AttachSubscription => {
			let stopped = false;
			const fiber = Effect.runFork(
				Effect.scoped(
					Effect.gen(function* () {
						yield* AtomRegistry.mount(registry, Server.runtime);
						const context = yield* AtomRegistry.getResult(registry, Server.runtime);
						yield* Server.use((client) =>
							Stream.runForEach(
								client("terminal.attach", {
									machineId,
									terminalId: input.terminalId,
									...(input.afterEpoch === undefined ? {} : { afterEpoch: input.afterEpoch }),
									...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
									...(input.viewerId === undefined ? {} : { viewerId: input.viewerId }),
									...(input.cols === undefined ? {} : { cols: input.cols }),
									...(input.rows === undefined ? {} : { rows: input.rows }),
								}),
								(event) =>
									Effect.sync(() => {
										if (!stopped) handlers.onEvent(event);
									}),
							),
						).pipe(Effect.provide(context));
						if (!stopped) handlers.onEnd();
					}),
				).pipe(
					Effect.catchCause((cause) =>
						Effect.sync(() => {
							if (stopped || Cause.hasInterruptsOnly(cause)) return;
							handlers.onError(classifyError(Cause.squash(cause)));
						}),
					),
				),
			);
			return {
				close: () => {
					if (stopped) return;
					stopped = true;
					void Effect.runFork(Fiber.interrupt(fiber));
				},
			};
		},
	};
}

export type TerminalClient = ReturnType<typeof createTerminalClient>;
