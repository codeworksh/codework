/* oxlint-disable effecttsgo/async-function, effecttsgo/new-promise -- VFS operations implement a Promise-based adapter contract. */
/* @effect-diagnostics nodeBuiltinImport:off -- Host durability (fsync/chmod) operates on RealFSProvider paths directly. */
import { RealFSProvider, type VirtualFileSystem, type VirtualStats } from "@platformatic/vfs";
import { Context, Effect, Layer } from "effect";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import { posix } from "../../util/posix.ts";
import { SandboxFileSystem } from "./filesystem.ts";

// The local backend: a `SandboxFileSystem.Service` over a `@platformatic/vfs`
// VirtualFileSystem (in-memory, sqlite, or the real host OS). VFS is a
// local-only concern — remote providers never import this module.

export class Vfs extends Context.Service<Vfs, VirtualFileSystem>()("@codeworksh/harness/sandbox/fs/vfs") {}

const toFileStat = (stats: VirtualStats): SandboxFileSystem.FileStat => ({
	isFile: stats.isFile(),
	isDirectory: stats.isDirectory(),
	isSymbolicLink: stats.isSymbolicLink(),
	size: stats.size,
	mtime: stats.mtime,
});

// The VFS backend authors the Promise-based provider surface; `fromProvider`
// lifts it into the Effect service the harness consumes.
export interface Interface extends SandboxFileSystem.Provider {}

const SCAN_CHUNK = 64 * 1024;
const MAX_SYMLINK_DEPTH = 40;

const bytes = (content: string | Uint8Array) =>
	typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);

const errorCode = (cause: unknown): string | undefined => (cause as NodeJS.ErrnoException | undefined)?.code;

const resolveRealPath = (vfs: VirtualFileSystem, provider: RealFSProvider, vfsPath: string): string => {
	const resolved = vfs.resolvePath(vfsPath);
	const root = provider.rootPath;
	if (root === "/") return resolved;
	if (resolved === root || resolved.startsWith(`${root}/`)) return resolved;
	return posix.resolve(root, resolved.replace(/^\/+/, ""));
};

const syncFile = async (realPath: string): Promise<void> => {
	const handle = await fs.promises.open(realPath, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
};

const syncDir = async (realDir: string): Promise<void> => {
	try {
		const handle = await fs.promises.open(realDir, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// Directory fsync is unsupported on some platforms/filesystems; file fsync already succeeded.
	}
};

const followDanglingSymlink = async (vfs: VirtualFileSystem, startPath: string): Promise<string> => {
	let current = startPath;
	for (let depth = 0; depth < MAX_SYMLINK_DEPTH; depth++) {
		let stats: VirtualStats;
		try {
			stats = await vfs.promises.lstat(current);
		} catch (cause) {
			if (errorCode(cause) === "ENOENT") return current;
			throw cause;
		}
		if (!stats.isSymbolicLink()) return current;
		const target = await vfs.promises.readlink(current);
		current = posix.isAbsolute(target) ? posix.normalize(target) : posix.resolve(posix.dirname(current), target);
	}
	throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${startPath}'`), {
		code: "ELOOP",
	});
};

type WriteTarget =
	| { readonly atomic: false; readonly targetPath: string }
	| { readonly atomic: true; readonly targetPath: string; readonly existingMode: number | undefined };

const resolveWriteTarget = async (vfs: VirtualFileSystem, path: string): Promise<WriteTarget> => {
	let stats: VirtualStats;
	try {
		stats = await vfs.promises.lstat(path);
	} catch (cause) {
		const code = errorCode(cause);
		if (code === "ENOENT") return { atomic: true, targetPath: path, existingMode: undefined };
		if (code === "ENOTDIR") {
			throw Object.assign(new Error(`ENOTDIR: not a directory, open '${path}'`), { code: "ENOTDIR", cause });
		}
		throw cause;
	}

	if (stats.isDirectory()) {
		throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${path}'`), { code: "EISDIR" });
	}

	if (stats.isSymbolicLink()) {
		let resolved: string;
		try {
			if (vfs.provider instanceof RealFSProvider) {
				const realResolved = await fs.promises.realpath(resolveRealPath(vfs, vfs.provider, path));
				const root = vfs.provider.rootPath;
				if (root === "/") {
					resolved = realResolved;
				} else if (realResolved === root) {
					resolved = "/";
				} else if (realResolved.startsWith(`${root}/`)) {
					resolved = realResolved.slice(root.length);
				} else {
					resolved = await vfs.promises.realpath(path);
				}
			} else {
				resolved = await vfs.promises.realpath(path);
			}
		} catch (cause) {
			if (errorCode(cause) === "ENOENT") {
				return { atomic: true, targetPath: await followDanglingSymlink(vfs, path), existingMode: undefined };
			}
			throw cause;
		}
		const targetStats = await vfs.promises.stat(resolved);
		if (targetStats.isDirectory()) {
			throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${path}'`), { code: "EISDIR" });
		}
		if (!targetStats.isFile()) return { atomic: false, targetPath: resolved };
		await vfs.promises.access(resolved, fs.constants.W_OK);
		return { atomic: true, targetPath: resolved, existingMode: targetStats.mode & 0o777 };
	}

	if (!stats.isFile()) return { atomic: false, targetPath: path };

	await vfs.promises.access(path, fs.constants.W_OK);
	return { atomic: true, targetPath: path, existingMode: stats.mode & 0o777 };
};

/**
 * Provider factory method that implements the SandboxFileSytem
 * @param vfs VirtualFileSytem instance
 * @returns SandboxFileSytem provider instance
 */
const make = (vfs: VirtualFileSystem): Interface => {
	// Parents are `fromProvider`'s guarantee, not a backend's. Stage to a unique
	// sibling temp file and rename atomically so aborts or mid-write errors never
	// truncate an existing file.
	const writeFile = async (path: string, content: string | Uint8Array) => {
		const data = bytes(content);
		const target = await resolveWriteTarget(vfs, path);
		if (!target.atomic) {
			await vfs.promises.writeFile(target.targetPath, data);
			return;
		}

		const tmpPath = SandboxFileSystem.stagingPath(target.targetPath);
		const realProvider = vfs.provider instanceof RealFSProvider ? vfs.provider : undefined;
		const createMode =
			target.existingMode === undefined
				? undefined
				: realProvider !== undefined
					? target.existingMode | 0o200
					: target.existingMode;

		try {
			await vfs.promises.writeFile(tmpPath, data, createMode === undefined ? undefined : { mode: createMode });
			if (realProvider !== undefined) {
				const realTmp = resolveRealPath(vfs, realProvider, tmpPath);
				await syncFile(realTmp);
				if (target.existingMode !== undefined) {
					await fs.promises.chmod(realTmp, target.existingMode);
				}
			}
			await vfs.promises.rename(tmpPath, target.targetPath);
			if (realProvider !== undefined) {
				await syncDir(resolveRealPath(vfs, realProvider, posix.dirname(target.targetPath)));
			}
		} catch (cause) {
			await vfs.promises.unlink(tmpPath).catch(() => undefined);
			throw cause;
		}
	};

	const readdir = async (path: string) => vfs.promises.readdir(path);

	const readdirWithFileTypes = async (path: string): Promise<ReadonlyArray<SandboxFileSystem.DirEntry>> => {
		const entries = await vfs.promises.readdir(path, { withFileTypes: true });
		return entries.map((entry) => ({
			name: entry.name,
			kind: entry.isSymbolicLink()
				? "symlink"
				: entry.isDirectory()
					? "directory"
					: entry.isFile()
						? "file"
						: "other",
		}));
	};

	// Positional reads through a descriptor: the VFS read stream loads the whole
	// file first, and the host provider reads only what is asked.
	const open = (path: string) =>
		new Promise<number>((resolve, reject) =>
			vfs.open(path, "r", (error, value) => (error ? reject(error) : resolve(value!))),
		);
	const close = (fd: number) => new Promise<void>((resolve) => vfs.close(fd, () => resolve()));

	// Option validation lives in `fromProvider`, ahead of any mutation.
	const rm = async (path: string, options?: SandboxFileSystem.RmOptions) => {
		let stats: VirtualStats;
		try {
			stats = await vfs.promises.lstat(path);
		} catch (cause) {
			if (options?.force && SandboxFileSystem.isNotFoundError(cause)) return;
			throw cause;
		}

		if (stats.isDirectory()) {
			if (!options?.recursive) throw new Error(`rm: ${path}: is a directory`);
			for (const entry of await readdir(path)) {
				await rm(posix.join(path, entry), {
					recursive: true,
					...(options.force === undefined ? {} : { force: options.force }),
				});
			}
			await vfs.promises.rmdir(path);
			return;
		}

		await vfs.promises.unlink(path);
	};

	return {
		readFile: (path) => vfs.promises.readFile(path, "utf8"),
		readFileBuffer: async (path) => new Uint8Array(await vfs.promises.readFile(path)),
		writeFile,
		stat: async (path) => toFileStat(await vfs.promises.stat(path)),
		// `stat` follows symlinks, so its `isSymbolicLink` describes the target and
		// is always false for a link. Symlink identity is asked for explicitly here
		// instead — the same split the remote backends expose, so a consumer cannot
		// tell local from remote by whether it can see a link at all.
		lstat: async (path) => toFileStat(await vfs.promises.lstat(path)),
		readdir,
		readdirWithFileTypes,
		exists: async (path) => {
			try {
				await vfs.promises.stat(path);
				return true;
			} catch (cause) {
				if (SandboxFileSystem.isNotFoundError(cause)) return false;
				throw cause;
			}
		},
		mkdir: async (path, options) => {
			await vfs.promises.mkdir(path, options);
		},
		rm,
		// Every VFS provider resolves symlinks itself (the host one via
		// `fs.realpath`) and rejects with ENOENT for a missing path.
		realpath: (path) => vfs.promises.realpath(path),
		readBytes: async (path, offset, length) => {
			if (length <= 0) return new Uint8Array(0);
			const fd = await open(path);
			try {
				const buffer = Buffer.alloc(length);
				let total = 0;
				while (total < length) {
					const read = await new Promise<number>((resolve, reject) =>
						vfs.read(fd, buffer, total, length - total, offset + total, (error, bytesRead) =>
							error ? reject(error) : resolve(bytesRead),
						),
					);
					if (read === 0) break;
					total += read;
				}
				return new Uint8Array(buffer.subarray(0, total));
			} finally {
				await close(fd);
			}
		},
		scanLines: async (path, options) => {
			const scanner = new SandboxFileSystem.Scan.LineScanner(options);
			// Bounded by the size seen now, so a file that keeps growing ends the scan.
			const { size } = await vfs.promises.stat(path);
			if (size === 0) return scanner.finish();
			const fd = await open(path);
			try {
				const buffer = Buffer.alloc(Math.min(SCAN_CHUNK, size));
				for (let position = 0; position < size;) {
					const length = Math.min(buffer.length, size - position);
					const read = await new Promise<number>((resolve, reject) =>
						vfs.read(fd, buffer, 0, length, position, (error, bytesRead) =>
							error ? reject(error) : resolve(bytesRead),
						),
					);
					if (read === 0) break;
					scanner.push(buffer.subarray(0, read));
					position += read;
				}
			} finally {
				await close(fd);
			}
			return scanner.finish();
		},
	};
};

/** The `SandboxFileSystem.Service` backed by the local {@link Vfs}. */
export const layer = Layer.effect(
	SandboxFileSystem.Service,
	Effect.gen(function* () {
		return SandboxFileSystem.fromProvider(make(yield* Vfs));
	}),
);
