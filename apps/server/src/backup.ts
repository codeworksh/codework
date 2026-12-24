/* @effect-diagnostics nodeBuiltinImport:off -- SQLite backup and restore operate directly on database files and fsync handles. */
import { Effect, Option, Schema } from "effect";
import * as fs from "node:fs";
import path from "node:path";

const SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
const BASELINE_MARKER = ".upgrade-baseline";
const HEADROOM_BYTES = 64 * 1024 * 1024;
const GIB = 1024 ** 3;
const STATFS_UNSUPPORTED_CODES = new Set(["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"]);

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

export class BackupError extends Schema.TaggedError<BackupError>()("Backup.BackupError", {
	operation: Schema.Literals(["check-space", "snapshot", "restore", "recover", "baseline"]),
	code: Schema.optional(Schema.String),
	reason: Schema.String,
}) {
	override get message(): string {
		return `Database backup (${this.operation}) failed: ${this.reason}`;
	}
}

export interface UpgradeBaseline {
	readonly fromHead: number;
	readonly backupDir: string;
}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const BaselinePayload = Schema.Struct({
	fromHead: Schema.Int,
	backupDir: Schema.NonEmptyString,
});
const decodeBaselinePayload = Schema.decodeUnknownOption(BaselinePayload);
const encodeBaselineMarker = Schema.encodeEffect(
	Schema.fromJsonString(
		Schema.Struct({
			version: Schema.Literal(1),
			fromHead: Schema.Int,
			backupDir: Schema.NonEmptyString,
		}),
	),
);
const encodeRestoreMarker = Schema.encodeEffect(
	Schema.fromJsonString(
		Schema.Struct({
			version: Schema.Literal(1),
			backupDir: Schema.NonEmptyString,
		}),
	),
);

const errnoCode = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;

const errorReason = (error: unknown): string => {
	if (error instanceof Error && error.message) return error.message;
	if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
		return error.message;
	}
	return String(error);
};

const toBackupError = (operation: BackupError["operation"]) => (error: unknown) => {
	const code = errnoCode(error);
	return new BackupError({
		operation,
		...(code === undefined ? {} : { code }),
		reason: errorReason(error),
	});
};

const exists = (target: string) =>
	fs.promises.access(target).then(
		() => true,
		() => false,
	);

const backupFile = (dir: string, suffix: (typeof SUFFIXES)[number]) =>
	path.join(dir, suffix === "" ? "database" : `database${suffix}`);

const syncFile = async (file: string) => {
	const handle = await fs.promises.open(file, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
};

const syncDirectory = async (dir: string) => {
	// Windows cannot fsync directories; ignore EISDIR / EINVAL / EPERM there.
	try {
		const handle = await fs.promises.open(dir, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// Directory sync is best-effort on platforms that disallow opening directories for fsync.
	}
};

const writeFileAtomic = async (file: string, content: string) => {
	const tmp = `${file}.tmp`;
	await fs.promises.rm(tmp, { force: true });
	try {
		await fs.promises.writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
		await syncFile(tmp);
		await fs.promises.rename(tmp, file);
		await syncDirectory(path.dirname(file));
	} catch (error) {
		await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
};

const copyFileSynced = async (source: string, destination: string) => {
	// Prefer CoW reflinks where supported (APFS, Btrfs, XFS); falls back to regular copy transparently.
	await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_FICLONE);
	await syncFile(destination);
};

const databaseSize = async (dbPath: string): Promise<number> => {
	const resolved = await fs.promises.realpath(dbPath).catch(() => dbPath);
	let total = 0;
	for (const suffix of SUFFIXES) {
		const stat = await fs.promises.stat(`${resolved}${suffix}`).catch(() => undefined);
		if (stat !== undefined) total += stat.size;
	}
	return total;
};

interface BackupEntry {
	readonly name: string;
	readonly dir: string;
	readonly mtimeMs: number;
}

const BACKUP_NAME_RE = /^(\d+)-to-(\d+)(?:-(.+))?$/;

const compareBackupEntries = (a: BackupEntry, b: BackupEntry): number => {
	if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
	const aMatch = BACKUP_NAME_RE.exec(a.name);
	const bMatch = BACKUP_NAME_RE.exec(b.name);
	if (aMatch !== null && bMatch !== null) {
		const toDiff = Number(bMatch[2]) - Number(aMatch[2]);
		if (toDiff !== 0) return toDiff;
		const fromDiff = Number(bMatch[1]) - Number(aMatch[1]);
		if (fromDiff !== 0) return fromDiff;
		const aTail = aMatch[3] ?? "";
		const bTail = bMatch[3] ?? "";
		if (aTail !== bTail) {
			if (/^\d+$/.test(aTail) && /^\d+$/.test(bTail)) {
				const numDiff = Number(bTail) - Number(aTail);
				if (numDiff !== 0) return numDiff;
			}
			return bTail.localeCompare(aTail);
		}
	}
	return b.name.localeCompare(a.name);
};

const listBackupEntries = async (backupRoot: string): Promise<Array<BackupEntry>> => {
	const names = await fs.promises.readdir(backupRoot).catch(() => [] as Array<string>);
	const entries: Array<BackupEntry> = [];
	for (const name of names) {
		if (name.endsWith(".staging")) continue;
		const dir = path.join(backupRoot, name);
		const stat = await fs.promises.stat(dir).catch(() => undefined);
		if (stat?.isDirectory()) entries.push({ name, dir, mtimeMs: stat.mtimeMs });
	}
	entries.sort(compareBackupEntries);
	return entries;
};

/** Default backup root beside `dbPath`. */
export const rootOf = (dbPath: string) => path.join(path.dirname(dbPath), "backups");

/** Verifies free disk space in `backupRoot` before creating a pre-migration snapshot. */
export const checkSpace = Effect.fn("Backup.checkSpace")(function* (dbPath: string, backupRoot: string) {
	yield* Effect.tryPromise({
		try: () => fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 }),
		catch: toBackupError("check-space"),
	});
	const stats = yield* Effect.tryPromise({
		try: async () => {
			try {
				return await fs.promises.statfs(backupRoot);
			} catch (error) {
				const code = errnoCode(error);
				if (code !== undefined && STATFS_UNSUPPORTED_CODES.has(code)) return undefined;
				throw error;
			}
		},
		catch: toBackupError("check-space"),
	});
	if (stats === undefined) return;
	const size = yield* Effect.tryPromise({
		try: () => databaseSize(dbPath),
		catch: toBackupError("check-space"),
	});
	const freeBytes = Number(stats.bavail) * Number(stats.frsize || stats.bsize);
	const neededBytes = Math.ceil(size * 1.05) + HEADROOM_BYTES;
	if (freeBytes < neededBytes) {
		return yield* new InsufficientDiskSpaceError({ directory: backupRoot, neededBytes, freeBytes });
	}
});

/**
 * Copies `dbPath` (+ `-wal` / `-shm`) into a fresh directory under `backupRoot` via staging + fsync +
 * atomic rename. Never reuses a prior-boot backup so newer writes are never clobbered on a retry rollback.
 */
export const snapshot = Effect.fn("Backup.snapshot")(function* (dbPath: string, backupRoot: string, key: string) {
	return yield* Effect.uninterruptible(
		Effect.tryPromise({
			try: async () => {
				await fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 });
				let backupDir = path.join(backupRoot, key);
				for (let suffix = 1; await exists(backupDir); suffix++) {
					backupDir = path.join(backupRoot, `${key}-${suffix}`);
				}
				const stagingDir = `${backupDir}.staging`;
				await fs.promises.rm(stagingDir, { recursive: true, force: true });
				await fs.promises.mkdir(stagingDir, { recursive: true, mode: 0o700 });
				try {
					const resolved = await fs.promises.realpath(dbPath).catch(() => dbPath);
					for (const suffix of SUFFIXES) {
						const source = `${resolved}${suffix}`;
						if (suffix !== "" && !(await exists(source))) continue;
						await copyFileSynced(source, backupFile(stagingDir, suffix));
					}
					await fs.promises.rename(stagingDir, backupDir);
					await syncDirectory(backupRoot);
				} catch (error) {
					await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
					throw error;
				}
				return backupDir;
			},
			catch: toBackupError("snapshot"),
		}),
	);
});

/** Reads the active pre-upgrade baseline marker if an earlier multi-step upgrade was abruptly interrupted. */
export const readUpgradeBaseline = Effect.fn("Backup.readUpgradeBaseline")(function* (
	backupRoot: string,
): Effect.fn.Return<UpgradeBaseline | undefined, BackupError> {
	const raw = yield* Effect.tryPromise({
		try: async () => {
			const file = path.join(backupRoot, BASELINE_MARKER);
			if (!(await exists(file))) return undefined;
			return await fs.promises.readFile(file, "utf8");
		},
		catch: toBackupError("baseline"),
	});
	if (raw === undefined) return undefined;
	const parsed = yield* decodeUnknownJson(raw).pipe(Effect.mapError(toBackupError("baseline")));
	const baseline = Option.getOrUndefined(decodeBaselinePayload(parsed));
	if (baseline === undefined) return undefined;
	const present = yield* Effect.tryPromise({
		try: () => exists(backupFile(baseline.backupDir, "")),
		catch: toBackupError("baseline"),
	});
	if (!present) return undefined;
	return baseline;
});

/** Records the pre-upgrade baseline snapshot until the target schema head completes cleanly. */
export const writeUpgradeBaseline = Effect.fn("Backup.writeUpgradeBaseline")(function* (
	backupRoot: string,
	baseline: UpgradeBaseline,
) {
	const content = yield* encodeBaselineMarker({
		version: 1,
		fromHead: baseline.fromHead,
		backupDir: baseline.backupDir,
	}).pipe(Effect.mapError(toBackupError("baseline")));
	yield* Effect.uninterruptible(
		Effect.tryPromise({
			try: async () => {
				await fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 });
				await writeFileAtomic(path.join(backupRoot, BASELINE_MARKER), content);
			},
			catch: toBackupError("baseline"),
		}),
	);
});

/** Removes the active upgrade baseline marker after a clean boot or completed rollback. */
export const clearUpgradeBaseline = Effect.fn("Backup.clearUpgradeBaseline")(function* (backupRoot: string) {
	yield* Effect.promise(() =>
		fs.promises.rm(path.join(backupRoot, BASELINE_MARKER), { force: true }).catch(() => undefined),
	);
});

/**
 * Restores a completed backup over `dbPath` atomically. Writes `.restore-pending` before touching live
 * files so a crash mid-restore is detected and completed on the next launch.
 */
export const restore = Effect.fn("Backup.restore")(function* (dbPath: string, backupDir: string) {
	return yield* Effect.uninterruptible(
		Effect.gen(function* () {
			if (!(yield* Effect.promise(() => exists(backupDir)))) return false;

			const markerContent = yield* encodeRestoreMarker({ version: 1, backupDir }).pipe(
				Effect.mapError(toBackupError("restore")),
			);
			yield* Effect.tryPromise({
				try: async () => {
					if (!(await exists(backupFile(backupDir, "")))) {
						throw new Error(`Backup at ${backupDir} is missing its database file.`);
					}
					const marker = path.join(backupDir, RESTORE_MARKER);
					await writeFileAtomic(marker, markerContent);

					const resolved = await fs.promises.realpath(dbPath).catch(() => dbPath);
					// Clear live journal/WAL/SHM first so stale post-migration frames cannot pair with the restored DB.
					await fs.promises.rm(`${resolved}-journal`, { force: true });
					await fs.promises.rm(`${resolved}-wal`, { force: true });
					await fs.promises.rm(`${resolved}-shm`, { force: true });

					for (const suffix of SUFFIXES) {
						const source = backupFile(backupDir, suffix);
						if (!(await exists(source))) continue;
						const target = suffix === "" ? resolved : `${resolved}${suffix}`;
						const tmp = `${target}.restore-tmp`;
						await fs.promises.rm(tmp, { force: true });
						try {
							await copyFileSynced(source, tmp);
							await fs.promises.rename(tmp, target);
						} catch (error) {
							await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
							throw error;
						}
					}
					await syncDirectory(path.dirname(resolved));
					await fs.promises.rm(marker, { force: true });
					await syncDirectory(backupDir);
				},
				catch: toBackupError("restore"),
			});
			return true;
		}),
	);
});

const validateRestoreMarker = async (backupDir: string, markerPath: string): Promise<void> => {
	const raw = (await fs.promises.readFile(markerPath, "utf8")).trim();
	if (raw.length === 0) {
		throw new Error(`Interrupted restore marker at ${markerPath} is empty.`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`Interrupted restore marker at ${markerPath} is corrupt.`);
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("version" in parsed) ||
		parsed.version !== 1 ||
		!("backupDir" in parsed) ||
		typeof parsed.backupDir !== "string" ||
		parsed.backupDir.length === 0
	) {
		throw new Error(`Interrupted restore marker at ${markerPath} is invalid.`);
	}
	if (!(await exists(backupFile(backupDir, "")))) {
		throw new Error(`Backup at ${backupDir} is missing its database file.`);
	}
};

/** Finishes any restore interrupted by a crash before SQLite opens `dbPath`. */
export const recoverInterruptedRestore = Effect.fn("Backup.recoverInterruptedRestore")(function* (
	dbPath: string,
	backupRoot: string,
) {
	return yield* Effect.uninterruptible(
		Effect.gen(function* () {
			const entries = yield* Effect.promise(() => listBackupEntries(backupRoot));
			for (const entry of entries) {
				const markerPath = path.join(entry.dir, RESTORE_MARKER);
				if (!(yield* Effect.promise(() => exists(markerPath)))) continue;
				yield* Effect.tryPromise({
					try: () => validateRestoreMarker(entry.dir, markerPath),
					catch: toBackupError("recover"),
				});
				yield* restore(dbPath, entry.dir);
				return entry.dir;
			}
			return undefined;
		}),
	);
});

/** Removes abandoned `.staging` directories and keeps the `keep` newest completed backups. */
export const pruneOld = Effect.fn("Backup.pruneOld")(function* (backupRoot: string, keep = 3) {
	yield* Effect.promise(async () => {
		const names = await fs.promises.readdir(backupRoot).catch(() => [] as Array<string>);
		const completed: Array<BackupEntry> = [];
		for (const name of names) {
			const dir = path.join(backupRoot, name);
			if (name.endsWith(".staging")) {
				await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
				continue;
			}
			const stat = await fs.promises.stat(dir).catch(() => undefined);
			if (stat?.isDirectory() && (await exists(backupFile(dir, "")))) {
				completed.push({ name, dir, mtimeMs: stat.mtimeMs });
			}
		}
		completed.sort(compareBackupEntries);
		for (const stale of completed.slice(keep)) {
			await fs.promises.rm(stale.dir, { recursive: true, force: true }).catch(() => undefined);
		}
	});
});
