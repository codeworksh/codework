/* @effect-diagnostics nodeBuiltinImport:off -- SQLite backup and restore operate directly on database files and fsync handles. */
import { Effect, Schema } from "effect";
import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

const SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
const HEADROOM_BYTES = 64 * 1024 * 1024;
const GIB = 1024 ** 3;

export class InsufficientDiskSpaceError extends Schema.TaggedError<InsufficientDiskSpaceError>()(
	"Backup.InsufficientDiskSpaceError",
	{
		directory: Schema.String,
		neededBytes: Schema.Finite,
		freeBytes: Schema.Finite,
	},
) {
	override get message(): string {
		const fmt = (bytes: number) => `${(bytes / GIB).toFixed(2)} GB`;
		return `Not enough free disk space to back up the database before upgrading (${fmt(this.neededBytes)} needed, ${fmt(this.freeBytes)} free). Free up space and try again.`;
	}
}

const exists = (target: string) =>
	fsp.access(target).then(
		() => true,
		() => false,
	);

const backupFile = (dir: string, suffix: (typeof SUFFIXES)[number]) =>
	path.join(dir, suffix === "" ? "database" : `database${suffix}`);

const syncFile = async (file: string) => {
	const handle = await fsp.open(file, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
};

const syncDirectory = async (dir: string) => {
	// Windows cannot fsync directories; ignore EISDIR / EINVAL / EPERM there.
	try {
		const handle = await fsp.open(dir, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// Directory sync is best-effort on platforms that disallow opening directories for fsync.
	}
};

const copyFileSynced = async (source: string, destination: string) => {
	// Prefer CoW reflinks where supported (APFS, Btrfs, XFS); falls back to regular copy transparently.
	await fsp.copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
	await syncFile(destination);
};

const databaseSize = async (dbPath: string): Promise<number> => {
	const resolved = await fsp.realpath(dbPath).catch(() => dbPath);
	let total = 0;
	for (const suffix of SUFFIXES) {
		const stat = await fsp.stat(`${resolved}${suffix}`).catch(() => undefined);
		if (stat !== undefined) total += stat.size;
	}
	return total;
};

/** Default backup root beside `dbPath`. */
export const rootOf = (dbPath: string) => path.join(path.dirname(dbPath), "backups");

/** Verifies free disk space in `backupRoot` before creating a pre-migration snapshot. */
export const checkSpace = Effect.fn("Backup.checkSpace")(function* (dbPath: string, backupRoot: string) {
	yield* Effect.tryPromise(() => fsp.mkdir(backupRoot, { recursive: true, mode: 0o700 })).pipe(Effect.orDie);
	const [size, stats] = yield* Effect.tryPromise(() =>
		Promise.all([databaseSize(dbPath), fsp.statfs(backupRoot)]),
	).pipe(Effect.orDie);
	const freeBytes = Number(stats.bavail) * Number(stats.bsize);
	const neededBytes = Math.ceil(size * 1.05) + HEADROOM_BYTES;
	if (freeBytes < neededBytes) {
		return yield* new InsufficientDiskSpaceError({ directory: backupRoot, neededBytes, freeBytes });
	}
});

/**
 * Copies `dbPath` (+ `-wal` / `-shm`) into `<backupRoot>/<key>` once per key via staging + fsync +
 * atomic rename. Never overwrites an existing backup so retries preserve the pre-migration state.
 */
export const snapshotOnce = Effect.fn("Backup.snapshotOnce")(function* (
	dbPath: string,
	backupRoot: string,
	key: string,
) {
	const backupDir = path.join(backupRoot, key);
	if (yield* Effect.promise(() => exists(backupDir))) return backupDir;

	const stagingDir = `${backupDir}.staging`;
	yield* Effect.tryPromise(async () => {
		await fsp.mkdir(backupRoot, { recursive: true, mode: 0o700 });
		await fsp.rm(stagingDir, { recursive: true, force: true });
		await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });
		try {
			const resolved = await fsp.realpath(dbPath).catch(() => dbPath);
			for (const suffix of SUFFIXES) {
				const source = `${resolved}${suffix}`;
				if (suffix !== "" && !(await exists(source))) continue;
				await copyFileSynced(source, backupFile(stagingDir, suffix));
			}
			await fsp.rename(stagingDir, backupDir);
			await syncDirectory(backupRoot);
		} catch (error) {
			await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	}).pipe(Effect.orDie);
	return backupDir;
});

/**
 * Restores a completed backup over `dbPath`. Writes `.restore-pending` before touching live files
 * so a crash mid-restore is detected and completed on the next launch.
 */
export const restore = Effect.fn("Backup.restore")(function* (dbPath: string, backupDir: string) {
	if (!(yield* Effect.promise(() => exists(backupDir)))) return false;

	yield* Effect.tryPromise(async () => {
		const marker = path.join(backupDir, RESTORE_MARKER);
		if (!(await exists(marker))) {
			const handle = await fsp.open(marker, "wx", 0o600);
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
			await syncDirectory(backupDir);
		}

		const resolved = await fsp.realpath(dbPath).catch(() => dbPath);
		for (const suffix of SUFFIXES) {
			const target = suffix === "" ? resolved : `${resolved}${suffix}`;
			const source = backupFile(backupDir, suffix);
			if (await exists(source)) {
				await copyFileSynced(source, target);
			} else {
				await fsp.rm(target, { force: true });
			}
		}
		await syncDirectory(path.dirname(resolved));
		await fsp.rm(marker, { force: true });
		await syncDirectory(backupDir);
	}).pipe(Effect.orDie);
	return true;
});

/** Finishes any restore interrupted by a crash before SQLite opens `dbPath`. */
export const recoverInterruptedRestore = Effect.fn("Backup.recoverInterruptedRestore")(function* (
	dbPath: string,
	backupRoot: string,
) {
	const entries = yield* Effect.promise(() => fsp.readdir(backupRoot).catch(() => [] as Array<string>));
	for (const entry of entries) {
		if (entry.endsWith(".staging")) continue;
		const backupDir = path.join(backupRoot, entry);
		if (yield* Effect.promise(() => exists(path.join(backupDir, RESTORE_MARKER)))) {
			yield* restore(dbPath, backupDir);
			return backupDir;
		}
	}
	return undefined;
});

/** Removes abandoned `.staging` directories and keeps the `keep` newest completed backups. */
export const pruneOld = Effect.fn("Backup.pruneOld")(function* (backupRoot: string, keep = 3) {
	yield* Effect.promise(async () => {
		const entries = await fsp.readdir(backupRoot).catch(() => [] as Array<string>);
		const completed: Array<{ readonly dir: string; readonly mtimeMs: number }> = [];
		for (const entry of entries) {
			const full = path.join(backupRoot, entry);
			if (entry.endsWith(".staging")) {
				await fsp.rm(full, { recursive: true, force: true }).catch(() => undefined);
				continue;
			}
			const stat = await fsp.stat(full).catch(() => undefined);
			if (stat?.isDirectory()) completed.push({ dir: full, mtimeMs: stat.mtimeMs });
		}
		completed.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const stale of completed.slice(keep)) {
			await fsp.rm(stale.dir, { recursive: true, force: true }).catch(() => undefined);
		}
	});
});

export * as Backup from "./backup.ts";
