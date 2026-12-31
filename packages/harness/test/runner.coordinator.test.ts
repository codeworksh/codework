import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";
import * as RunCoordinator from "../src/runner/coordinator.ts";
import { it } from "./utils/effect.ts";

/**
 * The coordinator drives itself: `runner.loop.test.ts` proves a drain does its
 * work, but only ever one at a time. These tests are about the part that owns
 * *fibers* — joining concurrent callers onto one drain, coalescing wakes into a
 * single follow-up pass, and interruption — driven with Deferred gates rather than
 * clocks so nothing depends on timing.
 */

/** Let forked fibers make progress without introducing a clock dependency. */
const settle = Effect.andThen(Effect.yieldNow, Effect.andThen(Effect.yieldNow, Effect.yieldNow));

describe("RunCoordinator", () => {
	it.live(
		"an uninterruptible idle observer does not replay the drain interruption",
		Effect.gen(function* () {
			const entered = yield* Deferred.make<void>();
			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
			});
			const joined = yield* coordinator.run("thread").pipe(Effect.forkChild);
			yield* Deferred.await(entered);
			yield* coordinator
				.interrupt("thread")
				.pipe(Effect.andThen(coordinator.awaitIdle("thread")), Effect.uninterruptible);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
			const exit = yield* Fiber.await(joined);
			expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
		}),
		{ timeout: 5000 },
	);

	it.effect(
		"concurrent runs for one key join a single drain",
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const started = yield* Deferred.make<void>();
			let calls = 0;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						calls += 1;
						return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)));
					}),
			});

			const first = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);
			const second = yield* Effect.forkChild(coordinator.run("thread"));
			yield* settle;

			// The second caller attached to the drain already in flight.
			expect(calls).toBe(1);

			yield* Deferred.succeed(gate, undefined);
			yield* Fiber.join(first);
			yield* Fiber.join(second);

			// And joining did not queue a second pass on the way out.
			expect(calls).toBe(1);
		}),
	);

	it.effect(
		"wake followed by awaitIdle drains without forcing an empty pass",
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const started = yield* Deferred.make<void>();
			const forces: boolean[] = [];
			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: (_key, force) =>
					Effect.sync(() => forces.push(force)).pipe(
						Effect.andThen(Deferred.succeed(started, undefined)),
						Effect.andThen(Deferred.await(gate)),
					),
			});

			yield* coordinator.wake("thread");
			const idle = yield* Effect.forkChild(coordinator.awaitIdle("thread"));
			yield* Deferred.await(started);
			expect(forces).toEqual([false]);
			expect(idle.pollUnsafe()).toBeUndefined();

			yield* Deferred.succeed(gate, undefined);
			yield* Fiber.join(idle);
		}),
	);

	it.effect(
		"awaitIdle follows coalesced work until the key is idle",
		Effect.gen(function* () {
			const firstStarted = yield* Deferred.make<void>();
			const firstGate = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			const secondGate = yield* Deferred.make<void>();
			const forces: boolean[] = [];
			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: (_key, force) =>
					Effect.suspend(() => {
						forces.push(force);
						return forces.length === 1
							? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Deferred.await(firstGate)))
							: Deferred.succeed(secondStarted, undefined).pipe(Effect.andThen(Deferred.await(secondGate)));
					}),
			});

			const running = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(firstStarted);
			yield* coordinator.wake("thread");
			const idle = yield* Effect.forkChild(coordinator.awaitIdle("thread"));
			yield* Deferred.succeed(firstGate, undefined);
			yield* Deferred.await(secondStarted);
			expect(running.pollUnsafe()).toBeUndefined();
			expect(idle.pollUnsafe()).toBeUndefined();

			yield* Deferred.succeed(secondGate, undefined);
			yield* Fiber.join(running);
			yield* Fiber.join(idle);
			expect(forces).toEqual([true, false]);
		}),
	);

	it.effect(
		"repeated wakes during one drain coalesce into a single successor",
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const started = yield* Deferred.make<void>();
			const forces: boolean[] = [];

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: (_key, force) =>
					Effect.suspend(() => {
						const first = forces.length === 0;
						forces.push(force);
						return first
							? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)))
							: Effect.void;
					}),
			});

			const fiber = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);
			yield* coordinator.wake("thread");
			yield* coordinator.wake("thread");
			yield* coordinator.wake("thread");
			yield* Deferred.succeed(gate, undefined);
			yield* Fiber.join(fiber);
			yield* settle;

			// `pendingWake` is a flag, not a counter: three wakes are one follow-up pass.
			expect(forces).toEqual([true, false]);
		}),
	);

	it.effect(
		"the settled hook runs once across coalesced drains in one busy period",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const gate = yield* Deferred.make<void>();
			let drains = 0;
			const exits: Exit.Exit<void, never>[] = [];
			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () => {
					drains += 1;
					return drains === 1
						? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)))
						: Effect.void;
				},
				settled: (_key, exit) => Effect.sync(() => void exits.push(exit)),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(started);
			yield* coordinator.wake("thread");
			yield* Deferred.succeed(gate, undefined);
			yield* coordinator.awaitIdle("thread");

			expect(drains).toBe(2);
			expect(exits).toHaveLength(1);
			expect(Exit.isSuccess(exits[0]!)).toBe(true);
		}),
	);

	it.effect(
		"different keys drain concurrently and `active` snapshots only in-flight ones",
		Effect.gen(function* () {
			const firstStarted = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			const firstGate = yield* Deferred.make<void>();
			const secondGate = yield* Deferred.make<void>();

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: (key) =>
					key === "a"
						? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Deferred.await(firstGate)))
						: Deferred.succeed(secondStarted, undefined).pipe(Effect.andThen(Deferred.await(secondGate))),
			});

			expect(Array.from(yield* coordinator.active)).toEqual([]);

			const a = yield* Effect.forkChild(coordinator.run("a"));
			yield* Deferred.await(firstStarted);
			expect(Array.from(yield* coordinator.active)).toEqual(["a"]);

			// "a" is still blocked, so this proves the lanes are independent.
			const b = yield* Effect.forkChild(coordinator.run("b"));
			yield* Deferred.await(secondStarted);
			expect(Array.from(yield* coordinator.active).sort()).toEqual(["a", "b"]);

			yield* Deferred.succeed(firstGate, undefined);
			yield* Fiber.join(a);
			expect(Array.from(yield* coordinator.active)).toEqual(["b"]);

			yield* Deferred.succeed(secondGate, undefined);
			yield* Fiber.join(b);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"interrupting an active drain stops it and cancels a pending wake",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const never = yield* Deferred.make<void>();
			let calls = 0;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						calls += 1;
						return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(never)));
					}),
			});

			const fiber = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);
			yield* coordinator.wake("thread"); // queue a follow-up...
			expect(yield* coordinator.interrupt("thread")).toBe(true); // ...which the interrupt discards
			yield* Fiber.join(fiber).pipe(Effect.exit);
			yield* coordinator.awaitIdle("thread");

			// Interruption is a stop, not a restart: no successor runs.
			expect(calls).toBe(1);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"a drain failure reaches every joined caller",
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const started = yield* Deferred.make<void>();
			const failure = new Error("drain failed");

			const coordinator = yield* RunCoordinator.make<string, Error>({
				drain: () =>
					Deferred.succeed(started, undefined).pipe(
						Effect.andThen(Deferred.await(gate)),
						Effect.andThen(Effect.fail(failure)),
					),
			});

			const first = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);
			const second = yield* Effect.forkChild(coordinator.run("thread"));
			yield* settle;

			yield* Deferred.succeed(gate, undefined);
			const firstExit = yield* Fiber.join(first).pipe(Effect.exit);
			const secondExit = yield* Fiber.join(second).pipe(Effect.exit);

			// A joiner must not silently observe success for work that failed.
			expect(Exit.isFailure(firstExit)).toBe(true);
			expect(Exit.isFailure(secondExit)).toBe(true);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"awaitIdle ignores drain failure and resolves once ownership clears",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const gate = yield* Deferred.make<void>();
			const failure = new Error("drain failed");
			const coordinator = yield* RunCoordinator.make<string, Error>({
				drain: () =>
					Deferred.succeed(started, undefined).pipe(
						Effect.andThen(Deferred.await(gate)),
						Effect.andThen(Effect.fail(failure)),
					),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(started);
			const idle = yield* Effect.forkChild(coordinator.awaitIdle("thread"));
			yield* Deferred.succeed(gate, undefined);
			yield* Fiber.join(idle);

			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"a run requested during a stop waits for it, then drains fresh",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const never = yield* Deferred.make<void>();
			const forces: boolean[] = [];

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: (_key, force) =>
					Effect.suspend(() => {
						const first = forces.length === 0;
						forces.push(force);
						return first
							? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(never)))
							: Effect.void;
					}),
			});

			const running = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);

			// Ask to stop, then immediately ask to run again.
			expect(yield* coordinator.interrupt("thread")).toBe(true);
			const resumed = yield* Effect.forkChild(coordinator.run("thread"));

			yield* Fiber.join(running).pipe(Effect.exit);
			yield* Fiber.join(resumed);

			// The second request is not swallowed by the stop, and it forces.
			expect(forces).toEqual([true, true]);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	// A caller waiting on someone else's drain is a bystander. Interrupting it
	// must not reach through the join and kill work another caller is depending
	// on — the drain runs in the coordinator's own fiber, not the waiter's.
	it.effect(
		"interrupting a joined waiter does not cancel the drain",
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const started = yield* Deferred.make<void>();
			let calls = 0;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						calls += 1;
						return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)));
					}),
			});

			const first = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);
			const second = yield* Effect.forkChild(coordinator.run("thread"));
			yield* settle;
			yield* Fiber.interrupt(second);

			yield* Deferred.succeed(gate, undefined);
			yield* Fiber.join(first);

			expect(calls).toBe(1);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"active clears after a failure and after a defect",
		Effect.gen(function* () {
			const coordinator = yield* RunCoordinator.make<string, Error>({
				drain: (key) => (key === "fails" ? Effect.fail(new Error("failed")) : Effect.die(new Error("defect"))),
			});

			const failed = yield* coordinator.run("fails").pipe(Effect.exit);
			expect(Exit.isFailure(failed) && Cause.hasFails(failed.cause)).toBe(true);
			expect(Array.from(yield* coordinator.active)).toEqual([]);

			// A defect must clean up as thoroughly as a typed failure, or a crashed
			// drain would strand its key as permanently busy.
			const died = yield* coordinator.run("dies").pipe(Effect.exit);
			expect(Exit.isFailure(died) && Cause.hasDies(died.cause)).toBe(true);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"closing the coordinator's scope clears its active work",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();

			const coordinator = yield* Effect.scoped(
				Effect.gen(function* () {
					const coordinator = yield* RunCoordinator.make<string, never>({
						drain: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
					});
					yield* coordinator.wake("thread");
					yield* Deferred.await(started);
					expect(Array.from(yield* coordinator.active)).toEqual(["thread"]);
					return coordinator;
				}),
			);

			// Process shutdown must not leave a drain running or a key claimed.
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	// The window between `interrupt` and the drain's finalizers completing is
	// still a live window: work admitted there has to survive it.
	it.effect(
		"a wake arriving during interruption cleanup runs a successor",
		Effect.gen(function* () {
			const firstStarted = yield* Deferred.make<void>();
			const cleanupStarted = yield* Deferred.make<void>();
			const cleanupGate = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			let calls = 0;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						calls += 1;
						return calls === 1
							? Deferred.succeed(firstStarted, undefined).pipe(
									Effect.andThen(Effect.never),
									Effect.onInterrupt(() =>
										Deferred.succeed(cleanupStarted, undefined).pipe(
											Effect.andThen(Deferred.await(cleanupGate)),
										),
									),
								)
							: Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid);
					}),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(firstStarted);
			expect(yield* coordinator.interrupt("thread")).toBe(true);
			yield* Deferred.await(cleanupStarted);
			yield* coordinator.wake("thread"); // admitted mid-cleanup
			yield* Deferred.succeed(cleanupGate, undefined);
			yield* Deferred.await(secondStarted);
			yield* coordinator.awaitIdle("thread");

			expect(calls).toBe(2);
		}),
	);

	it.effect(
		"interrupt acknowledges before cleanup while awaitIdle waits for settlement",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const cleanupStarted = yield* Deferred.make<void>();
			const cleanupGate = yield* Deferred.make<void>();
			const reasons: Array<string | undefined> = [];
			const coordinator = yield* RunCoordinator.make<string, never, string>({
				drain: () =>
					Deferred.succeed(started, undefined).pipe(
						Effect.andThen(Effect.never),
						Effect.onInterrupt(() =>
							Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(cleanupGate))),
						),
					),
				settled: (_key, _exit, reason) => Effect.sync(() => void reasons.push(reason)),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(started);
			expect(yield* coordinator.interrupt("thread", "user")).toBe(true);
			expect(yield* coordinator.interrupt("thread", "user")).toBe(false);
			expect(reasons).toEqual([]);
			expect(Array.from(yield* coordinator.active)).toEqual(["thread"]);

			yield* Deferred.await(cleanupStarted);
			const idle = yield* Effect.forkChild(coordinator.awaitIdle("thread"));
			yield* settle;
			expect(idle.pollUnsafe()).toBeUndefined();
			yield* Deferred.succeed(cleanupGate, undefined);
			yield* Fiber.join(idle);

			expect(reasons).toEqual(["user"]);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"an interrupt during terminal settlement claims an earlier wake",
		Effect.gen(function* () {
			const settling = yield* Deferred.make<void>();
			const release = yield* Deferred.make<void>();
			let drains = 0;
			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () => Effect.sync(() => void drains++),
				settled: () => Deferred.succeed(settling, undefined).pipe(Effect.andThen(Deferred.await(release))),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(settling);
			yield* coordinator.wake("thread");
			const interrupted = yield* coordinator
				.interrupt("thread", undefined, { awaitSettlement: true })
				.pipe(Effect.forkChild);
			yield* settle;
			expect(interrupted.pollUnsafe()).toBeUndefined();
			yield* Deferred.succeed(release, undefined);
			expect(yield* Fiber.join(interrupted)).toBe(false);
			yield* coordinator.awaitIdle("thread");

			expect(drains).toBe(1);
			expect(Array.from(yield* coordinator.active)).toEqual([]);
		}),
	);

	it.effect(
		"a wake racing with a failure starts exactly one follow-up",
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const started = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			const failure = new Error("failed");
			let calls = 0;

			const coordinator = yield* RunCoordinator.make<string, Error>({
				drain: () =>
					Effect.suspend(() => {
						calls += 1;
						return calls === 1
							? Deferred.succeed(started, undefined).pipe(
									Effect.andThen(Deferred.await(gate)),
									Effect.andThen(Effect.fail(failure)),
								)
							: Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid);
					}),
			});

			const resumed = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(started);
			yield* coordinator.wake("thread");
			const idle = yield* Effect.forkChild(coordinator.awaitIdle("thread"));
			yield* Deferred.succeed(gate, undefined);

			// The failure reaches the caller, and the queued work still runs — once.
			expect(Exit.isFailure(yield* Fiber.join(resumed).pipe(Effect.exit))).toBe(true);
			yield* Deferred.await(secondStarted);
			yield* Fiber.join(idle);
			expect(calls).toBe(2);
		}),
	);

	it.effect(
		"a wake during the follow-up runs the drain again",
		Effect.gen(function* () {
			const firstGate = yield* Deferred.make<void>();
			const firstStarted = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			const secondGate = yield* Deferred.make<void>();
			let calls = 0;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						calls += 1;
						if (calls === 1) {
							return Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Deferred.await(firstGate)));
						}
						if (calls === 2) {
							return Deferred.succeed(secondStarted, undefined).pipe(Effect.andThen(Deferred.await(secondGate)));
						}
						return Effect.void;
					}),
			});

			const fiber = yield* Effect.forkChild(coordinator.run("thread"));
			yield* Deferred.await(firstStarted);
			yield* coordinator.wake("thread");
			yield* Deferred.succeed(firstGate, undefined);

			yield* Deferred.await(secondStarted);
			yield* coordinator.wake("thread"); // arrives during the follow-up
			yield* Deferred.succeed(secondGate, undefined);
			yield* Fiber.join(fiber);
			yield* coordinator.awaitIdle("thread");

			expect(calls).toBe(3);
		}),
	);

	// A drain that wakes its own key must recur through the scheduler, not the
	// stack: `settle` starting a successor synchronously would grow the stack once
	// per pass and eventually overflow.
	it.effect(
		"synchronous self-waking is trampolined rather than recursed",
		Effect.gen(function* () {
			const limit = 10_000;
			const completed = yield* Deferred.make<void>();
			let calls = 0;
			let wake: (key: string) => Effect.Effect<void> = () => Effect.void;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: (key) =>
					Effect.suspend(() => {
						calls += 1;
						return calls < limit ? wake(key) : Deferred.succeed(completed, undefined).pipe(Effect.asVoid);
					}),
			});
			wake = coordinator.wake;

			yield* coordinator.wake("thread");
			yield* Deferred.await(completed);
			yield* coordinator.awaitIdle("thread");

			expect(calls).toBe(limit);
		}),
	);

	it.effect(
		"awaitSettlement waits for the interrupted execution only, not its successors",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const cleanupStarted = yield* Deferred.make<void>();
			const cleanupGate = yield* Deferred.make<void>();
			const successorGate = yield* Deferred.make<void>();
			let drains = 0;
			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						drains += 1;
						// The first drain blocks until interrupted; the successor a fresh
						// wake starts during cleanup blocks on its own gate.
						return drains === 1
							? Deferred.succeed(started, undefined).pipe(
									Effect.andThen(Effect.never),
									Effect.onInterrupt(() =>
										Deferred.succeed(cleanupStarted, undefined).pipe(
											Effect.andThen(Deferred.await(cleanupGate)),
										),
									),
								)
							: Deferred.await(successorGate);
					}),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(started);
			const settled = yield* Effect.forkChild(coordinator.interrupt("thread", undefined, { awaitSettlement: true }));
			// Work admitted while the interrupted execution is still cleaning up. The
			// wake has to land after the interrupt was accepted, since an earlier one
			// is deliberately claimed by the interrupted intent.
			yield* Deferred.await(cleanupStarted);
			yield* coordinator.wake("thread");
			expect(settled.pollUnsafe()).toBeUndefined();

			yield* Deferred.succeed(cleanupGate, undefined);
			// Resolves on the interrupted execution's own settlement; the successor is
			// still parked on its gate, so `awaitIdle` would still be blocked here.
			expect(yield* Fiber.join(settled)).toBe(true);
			const idle = yield* Effect.forkChild(coordinator.awaitIdle("thread"));
			expect(idle.pollUnsafe()).toBeUndefined();

			yield* Deferred.succeed(successorGate, undefined);
			yield* Fiber.join(idle);
			expect(drains).toBe(2);
		}),
	);

	it.effect(
		"beforeInterrupt flips live() synchronously and holds settlement until it commits",
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>();
			const releaseDrain = yield* Deferred.make<void>();
			const beforeStarted = yield* Deferred.make<void>();
			const beforeRelease = yield* Deferred.make<void>();
			const order: string[] = [];
			let liveDuringDrain: boolean | undefined;
			let drains = 0;

			const coordinator = yield* RunCoordinator.make<string, never, string>({
				drain: (_key, _force, live) =>
					Effect.gen(function* () {
						drains += 1;
						if (drains === 1) {
							yield* Deferred.succeed(started, undefined);
							yield* Deferred.await(releaseDrain);
							liveDuringDrain = live();
							order.push("drain1-exit");
							return;
						}
						order.push("drain2-start");
					}),
				settled: (_key, _exit, reason, recorded) =>
					Effect.sync(() => void order.push(`settled:${String(reason)}:${String(recorded)}`)),
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(started);

			const interrupting = yield* Effect.forkChild(
				coordinator.interrupt("thread", "user", {
					beforeInterrupt: Deferred.succeed(beforeStarted, undefined).pipe(
						Effect.andThen(Deferred.await(beforeRelease)),
						Effect.andThen(Effect.sync(() => void order.push("before-commit"))),
					),
				}),
			);
			yield* Deferred.await(beforeStarted);

			// Drain finishes cleanly while beforeInterrupt is still in flight; a queued wake must not start E2
			// until beforeInterrupt finishes and opens the interrupting gate.
			yield* Deferred.succeed(releaseDrain, undefined);
			yield* coordinator.wake("thread");
			yield* settle;
			expect(liveDuringDrain).toBe(false);
			expect(drains).toBe(1);
			expect(order).toEqual(["drain1-exit"]);

			yield* Deferred.succeed(beforeRelease, undefined);
			expect(yield* Fiber.join(interrupting)).toBe(true);
			yield* coordinator.awaitIdle("thread");

			expect(order).toEqual([
				"drain1-exit",
				"before-commit",
				"settled:user:true",
				"drain2-start",
				"settled:undefined:false",
			]);
		}),
	);

	it.effect(
		"a resume arriving during settled waits for settlement and runs fresh",
		Effect.gen(function* () {
			const settling = yield* Deferred.make<void>();
			const release = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			let drains = 0;

			const coordinator = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						drains += 1;
						return drains === 2 ? Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid) : Effect.void;
					}),
				settled: () =>
					drains === 1
						? Deferred.succeed(settling, undefined).pipe(Effect.andThen(Deferred.await(release)))
						: Effect.void,
			});

			yield* coordinator.wake("thread");
			yield* Deferred.await(settling);
			const resumed = yield* Effect.forkChild(coordinator.run("thread"));
			yield* settle;
			expect(resumed.pollUnsafe()).toBeUndefined();

			yield* Deferred.succeed(release, undefined);
			yield* Deferred.await(secondStarted);
			yield* Fiber.join(resumed);
			expect(drains).toBe(2);
		}),
	);

	it.effect(
		"closing the coordinator scope does not spawn a successor for a late wake, while a self-interrupt still does",
		Effect.gen(function* () {
			// Self-interrupt (no coordinator.interrupt) still drains a pendingWake while the scope is open.
			const started = yield* Deferred.make<void>();
			const secondStarted = yield* Deferred.make<void>();
			let drains = 0;
			const open = yield* RunCoordinator.make<string, never>({
				drain: () =>
					Effect.suspend(() => {
						drains += 1;
						if (drains === 1) {
							return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.interrupt));
						}
						return Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid);
					}),
			});
			yield* open.wake("thread");
			yield* Deferred.await(started);
			yield* open.wake("thread");
			yield* Deferred.await(secondStarted);
			yield* open.awaitIdle("thread");
			expect(drains).toBe(2);

			// Closing the scope suppresses successors from wakes registered during cleanup.
			let scopedDrains = 0;
			const scopedStarted = yield* Deferred.make<void>();
			yield* Effect.scoped(
				Effect.gen(function* () {
					let wake: Effect.Effect<void> = Effect.void;
					const coord = yield* RunCoordinator.make<string, never>({
						drain: () =>
							Effect.suspend(() => {
								scopedDrains += 1;
								return Deferred.succeed(scopedStarted, undefined).pipe(
									Effect.andThen(Effect.never),
									Effect.onInterrupt(() => wake),
								);
							}),
					});
					wake = coord.wake("thread");
					yield* coord.wake("thread");
					yield* Deferred.await(scopedStarted);
				}),
			);
			yield* settle;
			expect(scopedDrains).toBe(1);
		}),
	);

	it.effect(
		"a stop arriving during the leading yield before drain starts does not invoke drain while beforeInterrupt runs",
		Effect.gen(function* () {
			const order: string[] = [];

			const coordinator = yield* RunCoordinator.make<string, never, "user">({
				drain: () =>
					Effect.sync(() => {
						order.push("drain");
					}),
				settled: (_key, exit, reason, recorded) =>
					Effect.sync(() => {
						order.push(
							`settled:${Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)}:${String(reason)}:${String(recorded)}`,
						);
					}),
			});

			// Wake forks the owner fiber onto its leading `Effect.yieldNow`; interrupting immediately claims it before `drain`.
			yield* coordinator.wake("thread");
			const accepted = yield* coordinator.interrupt("thread", "user", {
				beforeInterrupt: Effect.gen(function* () {
					order.push("before:start");
					// Let the owner fiber advance past its leading yield while `beforeInterrupt` is still in flight.
					yield* settle;
					expect(order).toEqual(["before:start"]);
					order.push("before:end");
				}),
			});

			expect(accepted).toBe(true);
			yield* coordinator.awaitIdle("thread");
			expect(order).toEqual(["before:start", "before:end", "settled:true:user:true"]);
		}),
	);

	it.effect(
		"interrupt racing a drain's normal completion still delivers Exit.interrupt to settled",
		Effect.gen(function* () {
			const settledExits: string[] = [];
			let stop: Effect.Effect<boolean> = Effect.succeed(false);
			const coordinator = yield* RunCoordinator.make<string, never, "user">({
				drain: () =>
					// Request an interrupt synchronously right before `drain` returns normally (before the
					// forked `Fiber.interrupt` can run), modeling a stop racing teardown.
					Effect.flatMap(
						Effect.suspend(() => stop),
						() => Effect.void,
					),
				settled: (_key, exit, reason) =>
					Effect.sync(() => {
						settledExits.push(`${Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)}:${String(reason)}`);
					}),
			});
			stop = coordinator.interrupt("thread", "user");

			yield* coordinator.wake("thread");
			yield* coordinator.awaitIdle("thread");
			expect(settledExits).toEqual(["true:user"]);
		}),
	);
});
