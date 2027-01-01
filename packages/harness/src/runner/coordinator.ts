/*
 * @file Coordinator provides the execution process manager (fibers).
 * Handles process concurrency and coordination for the provided drain function.
 */
import { Deferred, Effect, Exit, Fiber, FiberSet, Scope } from "effect";

export interface InterruptOptions {
	readonly awaitSettlement?: boolean;
	/** Runs after the execution is claimed as stopping and before its owner fiber is interrupted. */
	readonly beforeInterrupt?: Effect.Effect<void>;
	/** Marks the interruption as already recorded durably (for `settled`), without running `beforeInterrupt`. */
	readonly recorded?: boolean;
}

/** Serializes execution for each key while allowing different keys to run concurrently. */
export interface Coordinator<Key, E, Reason = never> {
	/** Snapshots keys with an execution owned by this coordinator. */
	readonly active: Effect.Effect<ReadonlySet<Key>>;
	/** Starts an execution while idle, or joins the active execution and returns its exit. */
	readonly run: (key: Key) => Effect.Effect<void, E>;
	/** Rings the doorbell so newly recorded work is drained without waiting for it. */
	readonly wake: (key: Key) => Effect.Effect<void>;
	/**
	 * Accepts interruption of active work. Resolves once the interruption is
	 * accepted, not when cleanup settles; returns whether an active execution was
	 * interrupted. `awaitSettlement` waits for this execution's cleanup and
	 * settled hook only -- `awaitIdle` follows successors admitted during it.
	 */
	readonly interrupt: (key: Key, reason?: Reason, options?: InterruptOptions) => Effect.Effect<boolean>;
	/** Resolves once no execution is active for the key, successors included. Never starts work. */
	readonly awaitIdle: (key: Key) => Effect.Effect<void>;
}

/** One process-local busy period for a key. */
type Execution<E, Reason> = {
	// Completion is always successful; joiners explicitly replay the drain's exit.
	// Idle observers must not inherit its interruption while waiting in a finalizer.
	readonly done: Deferred.Deferred<Exit.Exit<void, E>>;
	owner?: Fiber.Fiber<void>;
	pendingWake: boolean;
	stopping: boolean;
	recorded: boolean;
	interruptionReason?: Reason;
	/** Held while `beforeInterrupt` runs; `onExit` awaits it before `settled` and releasing the key. */
	interrupting?: Deferred.Deferred<void>;
};

export const make = <Key, E, Reason = never>(options: {
	/** Actual work serialized by the coordinator. `live` turns false as soon as a stop claims the execution. */
	readonly drain: (
		key: Key,
		force: boolean,
		live: () => boolean,
		interruptReason: () => Reason | undefined,
	) => Effect.Effect<void, E>;
	/** Runs after the final drain exits and before joiners are released. */
	readonly settled?: (key: Key, exit: Exit.Exit<void, E>, reason?: Reason, recorded?: boolean) => Effect.Effect<void>;
}): Effect.Effect<Coordinator<Key, E, Reason>, never, Scope.Scope> =>
	Effect.gen(function* () {
		const executions = new Map<Key, Execution<E, Reason>>();
		let closed = false;
		const fork = yield* FiberSet.makeRuntime<never, void, never>();
		// Registered after `FiberSet` so scope close flips this first (LIFO), preventing a settling
		// execution from starting a successor onto a closing runtime.
		yield* Effect.addFinalizer(() => Effect.sync(() => void (closed = true)));

		const awaitInterrupting = (execution: Execution<E, Reason>): Effect.Effect<void> =>
			Effect.suspend(() => {
				const gate = execution.interrupting;
				if (gate === undefined) return Effect.void;
				return Deferred.await(gate).pipe(
					Effect.ignoreCause,
					Effect.andThen(
						Effect.suspend(() => (execution.interrupting === gate ? Effect.void : awaitInterrupting(execution))),
					),
				);
			});

		const loop = (key: Key, execution: Execution<E, Reason>, force: boolean): Effect.Effect<void, E> =>
			Effect.suspend(() =>
				execution.stopping
					? Effect.never
					: options.drain(
							key,
							force,
							() => !execution.stopping,
							() => execution.interruptionReason,
						),
			).pipe(
				Effect.andThen(
					Effect.suspend(() => {
						if (execution.stopping) return Effect.interrupt;
						if (!execution.pendingWake) return Effect.void;
						execution.pendingWake = false;
						// Trampoline so drains that complete synchronously cannot grow the stack.
						return Effect.yieldNow.pipe(Effect.andThen(loop(key, execution, false)));
					}),
				),
			);

		const start = (key: Key, force: boolean) => {
			const execution: Execution<E, Reason> = {
				done: Deferred.makeUnsafe<Exit.Exit<void, E>>(),
				pendingWake: false,
				stopping: false,
				recorded: false,
			};
			if (closed) {
				Deferred.doneUnsafe(execution.done, Exit.succeed(Exit.void));
				return execution;
			}
			executions.set(key, execution);
			// The leading yield lets `owner` be assigned before the drain can settle and
			// trampolines successor executions after synchronous failures.
			execution.owner = fork(
				Effect.yieldNow.pipe(
					Effect.andThen(loop(key, execution, force)),
					Effect.onExit((exit) =>
						Effect.sync(() => {
							delete execution.owner;
						}).pipe(
							Effect.andThen(awaitInterrupting(execution)),
							Effect.andThen(
								Effect.suspend(
									() =>
										options.settled?.(key, exit, execution.interruptionReason, execution.recorded) ??
										Effect.void,
								),
							),
						),
					),
					Effect.onExit((exit) => Effect.sync(() => settle(key, execution, exit))),
					Effect.exit,
					Effect.asVoid,
				),
			);
			return execution;
		};

		// A wake that survives the loop or arrives during cleanup starts a fresh busy period.
		const settle = (key: Key, execution: Execution<E, Reason>, exit: Exit.Exit<void, E>) => {
			if (!closed && execution.pendingWake) start(key, false);
			else executions.delete(key);
			Deferred.doneUnsafe(execution.done, Exit.succeed(exit));
		};

		const run = (key: Key): Effect.Effect<void, E> =>
			Effect.suspend(() => {
				const execution = executions.get(key);
				if (execution !== undefined) {
					// A stopping execution or one whose drain already ended (inside `settled`) refuses
					// joiners: wait it out, then run fresh.
					if (execution.stopping || execution.owner === undefined) {
						return Deferred.await(execution.done).pipe(Effect.andThen(run(key)));
					}
					return Deferred.await(execution.done).pipe(Effect.flatMap((exit) => exit));
				}
				return Deferred.await(start(key, true).done).pipe(Effect.flatMap((exit) => exit));
			});

		const wake = (key: Key) =>
			Effect.sync(() => {
				if (closed) return;
				const execution = executions.get(key);
				if (execution !== undefined) {
					execution.pendingWake = true;
					return;
				}
				start(key, false);
			});

		const finishInterrupt = (
			execution: Execution<E, Reason>,
			accepted: boolean,
			awaitSettlement?: boolean,
		): Effect.Effect<boolean> =>
			awaitSettlement === true
				? Deferred.await(execution.done).pipe(Effect.ignoreCause, Effect.as(accepted))
				: Effect.succeed(accepted);

		const interrupt = (key: Key, reason?: Reason, interruptOptions?: InterruptOptions): Effect.Effect<boolean> =>
			Effect.uninterruptibleMask((restore) =>
				Effect.suspend(() => {
					// Capture before requesting the interrupt: an execution already stopping
					// or inside its settled hook still has cleanup a caller may need to join.
					const execution = executions.get(key);
					if (execution === undefined) return Effect.succeed(false);
					if (execution.owner === undefined) {
						// The terminal exit is already decided. Claim earlier wakes so settlement
						// does not restart work for the interrupted intent; the caller decides the
						// rest from durable state.
						execution.pendingWake = false;
						return restore(finishInterrupt(execution, false, interruptOptions?.awaitSettlement));
					}
					if (!execution.stopping) {
						execution.stopping = true;
						execution.pendingWake = false;
						if (reason !== undefined) execution.interruptionReason = reason;
						const owner = execution.owner;
						if (interruptOptions?.beforeInterrupt !== undefined) {
							execution.recorded = true;
							const gate = Deferred.makeUnsafe<void>();
							execution.interrupting = gate;
							return restore(interruptOptions.beforeInterrupt).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										Deferred.doneUnsafe(gate, Exit.void);
										if (execution.owner === owner) fork(Fiber.interrupt(owner));
									}),
								),
								Effect.andThen(restore(finishInterrupt(execution, true, interruptOptions.awaitSettlement))),
							);
						}
						if (interruptOptions?.recorded === true) execution.recorded = true;
						fork(Fiber.interrupt(owner));
						return restore(finishInterrupt(execution, true, interruptOptions?.awaitSettlement));
					}
					// Already stopping: upgrade a non-matching reason (e.g. `shutdown` -> `user`) while the owner
					// is still unwinding so `onExit` sees the upgraded reason and durable stop after the gate opens.
					if (
						interruptOptions?.beforeInterrupt !== undefined &&
						reason !== undefined &&
						execution.interruptionReason !== reason
					) {
						execution.interruptionReason = reason;
						execution.pendingWake = false;
						execution.recorded = true;
						const previous = execution.interrupting;
						const gate = Deferred.makeUnsafe<void>();
						execution.interrupting = gate;
						return restore(
							(previous === undefined ? Effect.void : Deferred.await(previous).pipe(Effect.ignoreCause)).pipe(
								Effect.andThen(interruptOptions.beforeInterrupt),
							),
						).pipe(
							Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(gate, Exit.void))),
							Effect.andThen(restore(finishInterrupt(execution, true, interruptOptions.awaitSettlement))),
						);
					}
					// Duplicate stop of the same reason: wait for any in-flight `beforeInterrupt` to commit before
					// returning false so callers inspecting durable state observe the committed stop.
					const waitBefore =
						reason !== undefined &&
						execution.interruptionReason === reason &&
						execution.interrupting !== undefined
							? awaitInterrupting(execution)
							: Effect.void;
					return restore(
						waitBefore.pipe(Effect.andThen(finishInterrupt(execution, false, interruptOptions?.awaitSettlement))),
					);
				}),
			);

		const awaitIdle = (key: Key): Effect.Effect<void> =>
			Effect.suspend(() => {
				const execution = executions.get(key);
				if (execution === undefined) return Effect.void;
				return Deferred.await(execution.done).pipe(Effect.andThen(awaitIdle(key)));
			});

		return { active: Effect.sync(() => new Set(executions.keys())), run, wake, interrupt, awaitIdle };
	});
