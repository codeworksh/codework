import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Clock, Effect, FileSystem, Option, Schedule, Schema } from "effect";
import { uuidv7 } from "uuidv7";
import * as Private from "../framework/private.ts";

/**
 * `<home>/machine.json`: who this home is as a machine, and the one Relay it is registered with.
 *
 * It survives restarts (unlike `service.json`, which a server writes and removes) and holds the
 * identity private key, so it is written 0600, atomically, and under a lock shared by `serve`
 * and `codework machine register`.
 */
const RelayRegistration = Schema.Struct({
	/** The relay this machine is registered with; heartbeats, checks and disconnect go there. */
	url: Schema.String,
	/** Disconnected locally while Relay couldn't confirm; revoke is retried until Relay confirms. */
	leaving: Schema.optionalKey(Schema.Boolean),
});
export type RelayRegistration = typeof RelayRegistration.Type;

/** One Ed25519 key per home: signs Relay requests, pairing tickets, and serves as the Iroh endpoint id. */
const Identity = Schema.Struct({ key: Jws.PrivateKey, keyId: Schema.String });
type Identity = typeof Identity.Type;

export const Machine = Schema.Struct({
	id: Relay.MachineId,
	source: Relay.IdSource,
	/** The user's own name for the machine; shown in place of the OS host name when set. */
	givenName: Schema.optional(Schema.String),
	identity: Schema.optional(Identity),
	relay: Schema.optional(RelayRegistration),
});
export type Machine = typeof Machine.Type;
/** The machine as {@link update} hands it out: always with its identity. */
type Identified = Machine & { readonly identity: Identity };

const json = Schema.fromJsonString(Machine);

class MachineError extends Schema.TaggedError<MachineError>()("Machine.MachineError", {
	message: Schema.String,
}) {}

const file = (home: string) => `${home}/machine.json`;
const lockOwnerFile = (lock: string) => `${lock}/owner.json`;

const LockOwner = Schema.Struct({
	pid: Schema.Int,
	createdAt: Schema.Finite,
	token: Schema.String,
});
const lockOwnerJson = Schema.fromJsonString(LockOwner);
const decodeLockOwner = Schema.decodeUnknownEffect(lockOwnerJson);
const encodeLockOwner = Schema.encodeEffect(lockOwnerJson);

/** Bound after which a lock is treated as stale even if its PID was recycled. */
const STALE_LOCK_MS = 30_000;
/** Grace period for a newly-created lock directory before its owner file is written. */
const OWNER_GRACE_MS = 1_000;

const pidAlive = (pid: number) => {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** The machine as stored, or none before its first run. */
export const read = Effect.fn("Machine.read")(function* (home: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = file(home);
	if (!(yield* fs.exists(path))) return Option.none<Machine>();
	const text = yield* fs.readFileString(path);
	return Option.some(
		yield* Schema.decodeEffect(json)(text).pipe(
			Effect.mapError(() => new MachineError({ message: `${path} is not a valid machine file` })),
		),
	);
});

const readOwner = (fs: FileSystem.FileSystem, lock: string) =>
	fs.readFileString(lockOwnerFile(lock)).pipe(Effect.flatMap(decodeLockOwner), Effect.option);

const isLockStale = (fs: FileSystem.FileSystem, lock: string, now: number) =>
	Effect.gen(function* () {
		const owner = yield* readOwner(fs, lock);
		if (Option.isSome(owner)) {
			return !pidAlive(owner.value.pid) || now - owner.value.createdAt > STALE_LOCK_MS;
		}
		const info = yield* fs.stat(lock).pipe(Effect.option);
		if (Option.isNone(info)) return false;
		const mtime = Option.getOrUndefined(info.value.mtime);
		return mtime !== undefined && now - mtime.getTime() > OWNER_GRACE_MS;
	});

const recoverStaleLock = (fs: FileSystem.FileSystem, lock: string) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		if (!(yield* isLockStale(fs, lock, now))) return;
		// Rename atomically so two processes recovering at once never delete a freshly acquired lock.
		const stale = `${lock}.stale.${process.pid}.${uuidv7()}`;
		yield* fs.rename(lock, stale).pipe(Effect.andThen(fs.remove(stale, { recursive: true })), Effect.ignore);
	});

// One writer at a time: creating a directory either succeeds or fails, so it serves as a lock.
// Owner metadata inside the lock allows recovering locks left behind by a killed process.
const locked = <A, E, R>(home: string, effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const lock = `${file(home)}.lock`;
		const token = uuidv7();
		yield* fs.makeDirectory(home, { recursive: true });
		yield* fs.makeDirectory(lock).pipe(
			Effect.tapError(() => recoverStaleLock(fs, lock)),
			Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 }),
			Effect.mapError(() => new MachineError({ message: `${lock} is held by another process` })),
		);
		let ownerWritten = false;
		const release = readOwner(fs, lock).pipe(
			Effect.flatMap((owner) => {
				const owns = ownerWritten ? Option.isSome(owner) && owner.value.token === token : Option.isNone(owner);
				return owns ? fs.remove(lock, { recursive: true }) : Effect.void;
			}),
			Effect.ignore,
		);
		return yield* Effect.gen(function* () {
			const encoded = yield* encodeLockOwner({
				pid: process.pid,
				createdAt: yield* Clock.currentTimeMillis,
				token,
			});
			yield* fs.writeFileString(lockOwnerFile(lock), encoded).pipe(
				Effect.tap(() => Effect.sync(() => (ownerWritten = true))),
				Effect.ignore,
			);
			return yield* effect;
		}).pipe(Effect.ensuring(release));
	});

const write = (home: string, machine: Machine) =>
	Schema.encodeEffect(json)(machine).pipe(Effect.flatMap((encoded) => Private.write(file(home), encoded)));

const newIdentity = Effect.gen(function* () {
	const key = yield* Jws.generate();
	return { key, keyId: yield* Jws.thumbprint(Jws.publicOf(key)) } satisfies Identity;
});

/** Validates a `--machine-id` before anything is written: UUID only. */
export const checkId = (machineId: string | undefined) =>
	machineId === undefined || Schema.is(Relay.MachineId)(machineId)
		? Effect.void
		: Effect.fail(new MachineError({ message: "--machine-id must be a UUID" }));

/** Reads, changes and writes the machine under the lock, creating its identity on first use. */
export const update = <E, R>(
	home: string,
	options: { readonly machineId?: string | undefined },
	change: (machine: Identified) => Effect.Effect<Identified, E, R>,
) =>
	locked(
		home,
		Effect.gen(function* () {
			yield* checkId(options.machineId);
			const existing = yield* read(home);
			const machine = yield* Option.match(existing, {
				onNone: () => Effect.succeed(created(options.machineId)),
				onSome: (machine) =>
					options.machineId === undefined || options.machineId === machine.id
						? Effect.succeed(machine)
						: // `serve` generates an id at startup, so a rebuilt machine has one before it reclaims its old id,
							// and a mistyped `--machine-id` needs a way out: any id not registered with Relay can give way.
							machine.relay === undefined
							? Effect.succeed({ ...machine, id: options.machineId, source: "flag" as const })
							: Effect.fail(
									new MachineError({
										message: `This home is machine ${machine.id}; its id can't change to ${options.machineId}. Use another --home.`,
									}),
								),
			});
			const identity = machine.identity ?? (yield* newIdentity);
			const next = yield* change({ ...machine, identity });
			yield* write(home, next);
			return next;
		}),
	);

/** The home's identity, created with the machine on first use. */
export const identity = Effect.fn("Machine.identity")(function* (home: string) {
	const stored = yield* read(home);
	if (Option.isSome(stored) && stored.value.identity !== undefined) return stored.value.identity;
	return (yield* update(home, {}, Effect.succeed)).identity;
});

const created = (machineId: string | undefined): Machine =>
	machineId === undefined ? { id: uuidv7(), source: "generated" } : { id: machineId, source: "flag" };

/**
 * Clears the stored Relay registration, only while it still names `expectedUrl`: a fresh connect
 * to another Relay in the meantime keeps its registration.
 */
export const clearRelay = (home: string, expectedUrl: string) =>
	update(home, {}, ({ relay, ...machine }) =>
		Effect.succeed(
			relay === undefined || relay.url !== expectedUrl
				? { ...machine, ...(relay === undefined ? {} : { relay }) }
				: machine,
		),
	);

/** Marks the Relay registration as leaving, only while it still names `expectedUrl`. */
export const markLeaving = (home: string, expectedUrl: string) =>
	update(home, {}, (machine) =>
		Effect.succeed(
			machine.relay === undefined || machine.relay.url !== expectedUrl
				? machine
				: { ...machine, relay: { ...machine.relay, leaving: true } },
		),
	);

/**
 * Replaces this home's machine id and identity key with a fresh pair, clearing any inherited Relay
 * registration and paired devices so a copied home does not impersonate the original machine.
 */
export const reset = Effect.fn("Machine.reset")(function* (home: string) {
	return yield* locked(
		home,
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const previous = yield* read(home);
			const next: Identified = { id: uuidv7(), source: "generated", identity: yield* newIdentity };
			yield* write(home, next);
			yield* fs.remove(`${home}/devices.json`).pipe(Effect.ignore);
			return { previous, machine: next };
		}),
	);
});
