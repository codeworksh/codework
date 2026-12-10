/* @effect-diagnostics nodeBuiltinImport:off -- backup and store cleanup operate directly on local SQLite files, fsync, and statfs. */
import { Clock, Effect, Schema } from "effect";
import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";

const SIDECARS = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER_SUFFIX = ".restore-pending";
const CLEANUP_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal", RESTORE_MARKER_SUFFIX] as const;
const SPACE_OVERHEAD_RATIO = 1.05;
const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const DEFAULT_KEEP_BACKUPS = 3;

class DiskSpaceError extends Schema.TaggedError<DiskSpaceError>()("Database.DiskSpaceError", {
	dbPath: Schema.String,
	requiredBytes: Schema.optional(Schema.Finite),
	availableBytes: Schema.optional(Schema.Finite),
}) {
	override get message(): string {
		if (this.requiredBytes !== undefined && this.availableBytes !== undefined) {
			const needMb = Math.ceil(this.requiredBytes / (1024 * 1024));
			const freeMb = Math.floor(this.availableBytes / (1024 * 1024));
			return `Not enough free disk space to back up ${this.dbPath} before upgrading (need ~${needMb} MB, ${freeMb} MB free).`;
		}
		return `Not enough free disk space to back up ${this.dbPath} before upgrading.`;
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

const errorCode = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;

const isEnospc = (error: unknown): boolean => errorCode(error) === "ENOSPC";

const isStatfsUnsupported = (error: unknown): boolean => {
	const code = errorCode(error);
	return code === "ENOSYS" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM";
};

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

const writeFileAtomic = async (target: string, contents: string, stamp: number): Promise<void> => {
	const tmp = `${target}.tmp-${process.pid}-${stamp}`;
	try {
		await writeFile(tmp, contents, "utf8");
		await syncFile(tmp);
		await rename(tmp, target);
		await syncDir(path.dirname(target));
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
};

const copyFileAtomic = async (source: string, target: string, stamp: number): Promise<void> => {
	const tmp = `${target}.restore-tmp-${process.pid}-${stamp}`;
	try {
		await copyFileSynced(source, tmp);
		await rename(tmp, target);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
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

export const defaultBackupRoot = (dbPath: string) => `${dbPath}.backups`;

export const storeCandidates = (dbPath: string): ReadonlyArray<string> => [
	...CLEANUP_FILE_SUFFIXES.map((suffix) => `${dbPath}${suffix}`),
	defaultBackupRoot(dbPath),
];

export const isInvalidDatabasePath = (dbPath: string): boolean => {
	const trimmed = dbPath.trim();
	if (trimmed.length === 0) return true;
	if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return true;
	if (/(?:^|[/\\])\.\.?$/.test(trimmed)) return true;
	const base = path.basename(trimmed);
	return base === "" || base === "." || base === "..";
};

const assertDatabaseFilePath = async (dbPath: string): Promise<void> => {
	if (isInvalidDatabasePath(dbPath)) {
		throw new Error(`Database path "${dbPath}" must point to a file, not a directory.`);
	}
	try {
		const info = await stat(dbPath);
		if (info.isDirectory()) {
			throw new Error(`Database path "${dbPath}" is a directory.`);
		}
	} catch (error) {
		if (errorCode(error) === "ENOENT") return;
		throw error;
	}
};

export interface CheckSpaceOptions {
	readonly marginBytes?: number;
	readonly readStatfs?: (target: string) => Promise<{
		readonly bavail: number | bigint;
		readonly bsize: number | bigint;
		readonly frsize?: number | bigint;
	}>;
}

/** Fails with `DiskSpaceError` if free space on the target filesystem cannot hold a backup snapshot. */
export const checkSpace = (
	dbPath: string,
	backupRoot: string,
	options: CheckSpaceOptions = {},
): Effect.Effect<void, DiskSpaceError | BackupError> =>
	Effect.tryPromise({
		try: async () => {
			let total = 0;
			for (const suffix of SIDECARS) {
				total += await fileSize(`${dbPath}${suffix}`);
			}
			if (total === 0) return { ok: true as const };
			await mkdir(backupRoot, { recursive: true });
			const readStatfs = options.readStatfs ?? statfs;
			let fs: {
				readonly bavail: number | bigint;
				readonly bsize: number | bigint;
				readonly frsize?: number | bigint;
			};
			try {
				fs = await readStatfs(backupRoot);
			} catch (error) {
				if (isStatfsUnsupported(error)) return { ok: true as const };
				throw error;
			}
			const blockSize = Number(fs.frsize || fs.bsize);
			const availableBytes = Number(fs.bavail) * blockSize;
			const marginBytes = options.marginBytes ?? SPACE_MARGIN_BYTES;
			const requiredBytes = Math.ceil(total * SPACE_OVERHEAD_RATIO) + marginBytes;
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
 * Copies `dbPath` (plus `-wal` and `-shm` if present) into a fresh timestamped directory under
 * `backupRoot` (`<label>-<timestamp>`) via a staging directory and atomic rename.
 */
export const snapshotOnce = (
	dbPath: string,
	backupRoot: string,
	label: string,
): Effect.Effect<string, DiskSpaceError | BackupError> =>
	Effect.uninterruptible(
		Effect.gen(function* () {
			const timestamp = yield* Clock.currentTimeMillis;
			return yield* Effect.tryPromise({
				try: async () => {
					await mkdir(backupRoot, { recursive: true });
					let stamp = timestamp;
					let finalDir = path.join(backupRoot, `${label}-${stamp}`);
					while (await exists(finalDir)) {
						stamp += 1;
						finalDir = path.join(backupRoot, `${label}-${stamp}`);
					}
					const stagingDir = path.join(backupRoot, `.${label}.tmp-${process.pid}-${stamp}`);
					await mkdir(stagingDir, { recursive: true });
					try {
						for (const suffix of SIDECARS) {
							const src = `${dbPath}${suffix}`;
							if (!(await exists(src))) continue;
							await copyFileSynced(src, path.join(stagingDir, `database${suffix}`));
						}
						await syncDir(stagingDir);
						await rename(stagingDir, finalDir);
						await syncDir(backupRoot);
						return finalDir;
					} catch (error) {
						await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
						throw error;
					}
				},
				catch: (error) =>
					isEnospc(error)
						? new DiskSpaceError({ dbPath })
						: new BackupError({ operation: "snapshot", reason: errorMessage(error) }),
			});
		}),
	);

/**
 * Restores `dbPath` from a previously taken backup directory. Writes a `.restore-pending` marker
 * atomically first so a crash mid-restore is detected and completed on the next startup.
 */
export const restore = (dbPath: string, backupDir: string): Effect.Effect<void, BackupError> =>
	Effect.uninterruptible(
		Effect.gen(function* () {
			const stamp = yield* Clock.currentTimeMillis;
			return yield* Effect.tryPromise({
				try: async () => {
					const sourceMain = path.join(backupDir, "database");
					if (!(await exists(sourceMain))) {
						throw new Error(`Backup database not found at ${sourceMain}`);
					}
					const marker = restoreMarkerPath(dbPath);
					await writeFileAtomic(marker, backupDir, stamp);

					// Unlink any post-migration sidecars before replacing the main DB so stale WAL/journal
					// frames can never be replayed against the restored database.
					for (const suffix of ["-wal", "-shm", "-journal"] as const) {
						await rm(`${dbPath}${suffix}`, { force: true });
					}

					await copyFileAtomic(sourceMain, dbPath, stamp);
					for (const suffix of ["-wal", "-shm"] as const) {
						const source = path.join(backupDir, `database${suffix}`);
						if (await exists(source)) {
							await copyFileAtomic(source, `${dbPath}${suffix}`, stamp);
						}
					}
					await syncDir(path.dirname(dbPath));
					await rm(marker, { force: true });
					await syncDir(path.dirname(dbPath));
				},
				catch: (error) => new BackupError({ operation: "restore", reason: errorMessage(error) }),
			});
		}),
	);

/** Finishes an interrupted restore if `<dbPath>.restore-pending` was left behind by an earlier crash. */
export const recoverInterruptedRestore = (dbPath: string): Effect.Effect<boolean, BackupError> =>
	Effect.uninterruptible(
		Effect.tryPromise({
			try: async () => {
				const marker = restoreMarkerPath(dbPath);
				if (!(await exists(marker))) return undefined;
				const backupDir = (await readFile(marker, "utf8")).trim();
				if (backupDir.length === 0) {
					throw new Error(`Restore marker ${marker} is empty or corrupt.`);
				}
				return backupDir;
			},
			catch: (error) => new BackupError({ operation: "read-restore-marker", reason: errorMessage(error) }),
		}).pipe(
			Effect.flatMap((backupDir) => {
				if (backupDir === undefined) return Effect.succeed(false);
				return restore(dbPath, backupDir).pipe(Effect.as(true));
			}),
		),
	);

/** Keeps only the `keep` newest backup directories under `backupRoot` and removes stray staging dirs. */
export const pruneOld = (backupRoot: string, keep = DEFAULT_KEEP_BACKUPS): Effect.Effect<void> =>
	Effect.tryPromise({
		try: async () => {
			if (!(await exists(backupRoot))) return;
			const entries = await readdir(backupRoot, { withFileTypes: true });
			const backups: Array<{ readonly dir: string; readonly name: string; readonly mtimeMs: number }> = [];
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const full = path.join(backupRoot, entry.name);
				if (entry.name.startsWith(".")) {
					await rm(full, { recursive: true, force: true });
					continue;
				}
				if (!(await exists(path.join(full, "database")))) continue;
				const info = await stat(full);
				backups.push({ dir: full, name: entry.name, mtimeMs: info.mtimeMs });
			}
			backups.sort((a, b) => b.mtimeMs - a.mtimeMs || (b.name > a.name ? 1 : b.name < a.name ? -1 : 0));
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
 * Removes only the SQLite store files (`<dbPath>`, `-wal`, `-shm`, `-journal`, `.restore-pending`,
 * and `<dbPath>.backups`). Never touches auth credentials, settings, machine identity, or paired devices.
 */
export const cleanupStore = (dbPath: string): Effect.Effect<CleanupResult, BackupError> =>
	Effect.uninterruptible(
		Effect.tryPromise({
			try: async () => {
				await assertDatabaseFilePath(dbPath);
				const removed: Array<string> = [];
				for (const suffix of CLEANUP_FILE_SUFFIXES) {
					const candidate = `${dbPath}${suffix}`;
					try {
						const info = await lstat(candidate);
						if (info.isDirectory()) {
							throw new Error(`Refusing to delete directory at store file path "${candidate}".`);
						}
					} catch (error) {
						if (errorCode(error) === "ENOENT") continue;
						throw error;
					}
					await rm(candidate, { force: true });
					removed.push(candidate);
				}
				const backupRoot = defaultBackupRoot(dbPath);
				if (await exists(backupRoot)) {
					await rm(backupRoot, { recursive: true, force: true });
					removed.push(backupRoot);
				}
				return { dbPath, removed };
			},
			catch: (error) => new BackupError({ operation: "cleanup", reason: errorMessage(error) }),
		}),
	);
