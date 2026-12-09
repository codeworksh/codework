/* @effect-diagnostics nodeBuiltinImport:off -- backup and store cleanup operate directly on local SQLite files, fsync, and statfs. */
import { Clock, Effect, Schema } from "effect";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";

const SIDECARS = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER_SUFFIX = ".restore-pending";
const SPACE_OVERHEAD_RATIO = 1.05;
const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const DEFAULT_KEEP_BACKUPS = 3;

class DiskSpaceError extends Schema.TaggedError<DiskSpaceError>()("Database.DiskSpaceError", {
	dbPath: Schema.String,
	requiredBytes: Schema.Finite,
	availableBytes: Schema.Finite,
}) {
	override get message(): string {
		const needMb = Math.ceil(this.requiredBytes / (1024 * 1024));
		const freeMb = Math.floor(this.availableBytes / (1024 * 1024));
		return `Not enough free disk space to back up ${this.dbPath} before upgrading (need ~${needMb} MB, ${freeMb} MB free).`;
	}
}

class BackupError extends Schema.TaggedError<BackupError>()("Database.BackupError", {
	operation: Schema.String,
	reason: Schema.String,
}) {
	override get message(): string {
		return `Database backup ${this.operation} failed: ${this.reason}`;
	}
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const fileSize = async (target: string): Promise<number> => {
	try {
		return (await stat(target)).size;
	} catch {
		return 0;
	}
};

const syncFile = async (target: string): Promise<void> => {
	const handle = await open(target, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
};

const syncDir = async (dir: string): Promise<void> => {
	try {
		const handle = await open(dir, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// Directory fsync is unsupported on some platforms/filesystems; file fsync already succeeded.
	}
};

const copyFileSynced = async (source: string, destination: string): Promise<void> => {
	await copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
	await syncFile(destination);
};

const exists = async (target: string): Promise<boolean> => {
	try {
		await stat(target);
		return true;
	} catch {
		return false;
	}
};

const restoreMarkerPath = (dbPath: string) => `${dbPath}${RESTORE_MARKER_SUFFIX}`;

export const defaultBackupRoot = (dbPath: string) => path.join(path.dirname(dbPath), "backups");

/** Fails with `DiskSpaceError` if free space on the target filesystem cannot hold a backup snapshot. */
export const checkSpace = (dbPath: string, backupRoot: string): Effect.Effect<void, DiskSpaceError | BackupError> =>
	Effect.tryPromise({
		try: async () => {
			let total = 0;
			for (const suffix of SIDECARS) {
				total += await fileSize(`${dbPath}${suffix}`);
			}
			if (total === 0) return { ok: true as const };
			await mkdir(backupRoot, { recursive: true });
			const fs = await statfs(backupRoot);
			const availableBytes = Number(fs.bavail) * Number(fs.bsize);
			const requiredBytes = Math.ceil(total * SPACE_OVERHEAD_RATIO) + SPACE_MARGIN_BYTES;
			if (availableBytes < requiredBytes) {
				return { ok: false as const, requiredBytes, availableBytes };
			}
			return { ok: true as const };
		},
		catch: (error) => new BackupError({ operation: "space-check", reason: errorMessage(error) }),
	}).pipe(
		Effect.flatMap((result) =>
			result.ok
				? Effect.void
				: Effect.fail(
						new DiskSpaceError({
							dbPath,
							requiredBytes: result.requiredBytes,
							availableBytes: result.availableBytes,
						}),
					),
		),
	);

/**
 * Copies `dbPath` (plus `-wal` and `-shm` if present) into `<backupRoot>/<label>` via a staging
 * directory and atomic rename. One-shot per label: never overwrites an existing backup on retry.
 */
export const snapshotOnce = (dbPath: string, backupRoot: string, label: string): Effect.Effect<string, BackupError> =>
	Effect.gen(function* () {
		const timestamp = yield* Clock.currentTimeMillis;
		return yield* Effect.tryPromise({
			try: async () => {
				await mkdir(backupRoot, { recursive: true });
				const finalDir = path.join(backupRoot, label);
				if (await exists(path.join(finalDir, "database"))) {
					return finalDir;
				}
				const stagingDir = path.join(backupRoot, `.${label}.tmp-${process.pid}-${timestamp}`);
				await mkdir(stagingDir, { recursive: true });
				try {
					for (const suffix of SIDECARS) {
						const src = `${dbPath}${suffix}`;
						if (!(await exists(src))) continue;
						await copyFileSynced(src, path.join(stagingDir, `database${suffix}`));
					}
					await syncDir(stagingDir);
					await rm(finalDir, { recursive: true, force: true });
					await rename(stagingDir, finalDir);
					await syncDir(backupRoot);
					return finalDir;
				} catch (error) {
					await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
					throw error;
				}
			},
			catch: (error) => new BackupError({ operation: "snapshot", reason: errorMessage(error) }),
		});
	});

/**
 * Restores `dbPath` from a previously taken backup directory. Writes a `.restore-pending` marker
 * first so a crash mid-restore is detected and completed on the next startup.
 */
export const restore = (dbPath: string, backupDir: string): Effect.Effect<void, BackupError> =>
	Effect.tryPromise({
		try: async () => {
			const sourceMain = path.join(backupDir, "database");
			if (!(await exists(sourceMain))) {
				throw new Error(`Backup database not found at ${sourceMain}`);
			}
			const marker = restoreMarkerPath(dbPath);
			await writeFile(marker, backupDir, "utf8");
			await syncFile(marker);
			await syncDir(path.dirname(dbPath));

			for (const suffix of SIDECARS) {
				const target = `${dbPath}${suffix}`;
				const source = path.join(backupDir, `database${suffix}`);
				if (await exists(source)) {
					await copyFileSynced(source, target);
				} else {
					await rm(target, { force: true });
				}
			}
			await syncDir(path.dirname(dbPath));
			await rm(marker, { force: true });
			await syncDir(path.dirname(dbPath));
		},
		catch: (error) => new BackupError({ operation: "restore", reason: errorMessage(error) }),
	});

/** Finishes an interrupted restore if `<dbPath>.restore-pending` was left behind by an earlier crash. */
export const recoverInterruptedRestore = (dbPath: string): Effect.Effect<boolean, BackupError> =>
	Effect.tryPromise({
		try: async () => {
			const marker = restoreMarkerPath(dbPath);
			if (!(await exists(marker))) return undefined;
			return (await readFile(marker, "utf8")).trim();
		},
		catch: (error) => new BackupError({ operation: "read-restore-marker", reason: errorMessage(error) }),
	}).pipe(
		Effect.flatMap((backupDir) => {
			if (backupDir === undefined || backupDir.length === 0) return Effect.succeed(false);
			return restore(dbPath, backupDir).pipe(Effect.as(true));
		}),
	);

/** Keeps only the `keep` newest backup directories under `backupRoot` and removes stray staging dirs. */
export const pruneOld = (backupRoot: string, keep = DEFAULT_KEEP_BACKUPS): Effect.Effect<void> =>
	Effect.tryPromise({
		try: async () => {
			if (!(await exists(backupRoot))) return;
			const entries = await readdir(backupRoot, { withFileTypes: true });
			const backups: Array<{ readonly dir: string; readonly mtimeMs: number }> = [];
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const full = path.join(backupRoot, entry.name);
				if (entry.name.startsWith(".")) {
					await rm(full, { recursive: true, force: true });
					continue;
				}
				const info = await stat(full);
				backups.push({ dir: full, mtimeMs: info.mtimeMs });
			}
			backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
			for (const stale of backups.slice(keep)) {
				await rm(stale.dir, { recursive: true, force: true });
			}
		},
		catch: () => undefined,
	}).pipe(Effect.ignore);

export interface CleanupResult {
	readonly dbPath: string;
	readonly removed: ReadonlyArray<string>;
}

/**
 * Removes only the SQLite store files (`<dbPath>`, `-wal`, `-shm`, `.restore-pending`, and sibling
 * `backups/`). Never touches auth credentials, settings, machine identity, or paired devices.
 */
export const cleanupStore = (dbPath: string): Effect.Effect<CleanupResult, BackupError> =>
	Effect.tryPromise({
		try: async () => {
			const removed: Array<string> = [];
			const candidates = [
				...SIDECARS.map((suffix) => `${dbPath}${suffix}`),
				restoreMarkerPath(dbPath),
				defaultBackupRoot(dbPath),
			];
			for (const candidate of candidates) {
				if (!(await exists(candidate))) continue;
				await rm(candidate, { recursive: true, force: true });
				removed.push(candidate);
			}
			return { dbPath, removed };
		},
		catch: (error) => new BackupError({ operation: "cleanup", reason: errorMessage(error) }),
	});
