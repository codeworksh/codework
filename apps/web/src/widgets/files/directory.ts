import type { FilesError, FilesListOutput } from "@codeworksh/contract";

import { joinPosix, normalizePosix, parentPosix, relativeInside } from "./navigation";

export type FileDirEntry = FilesListOutput["entries"][number];

export interface DirectoryStoreSnapshot {
	/** Root path this snapshot's entries belong to. */
	readonly rootPath: string;
	/** Loaded directory entries keyed by relative path from `rootPath` (`""` = root). */
	readonly directories: ReadonlyMap<string, ReadonlyArray<FileDirEntry>>;
	/** Truncated flag per relative directory key. */
	readonly truncated: ReadonlySet<string>;
	/** Currently loading relative directory keys. */
	readonly loading: ReadonlySet<string>;
	/** Per-directory non-detached errors. */
	readonly errors: ReadonlyMap<string, string>;
	/** True when the remote sandbox reported `detached` for the current wake epoch. */
	readonly detached: boolean;
	/** Monotonic version incremented on every snapshot mutation. */
	readonly version: number;
}

export type ListDirectoryOutcome =
	| { readonly ok: true; readonly data: FilesListOutput }
	| { readonly ok: false; readonly reason: FilesError["reason"] | "network"; readonly message: string };

export type ListDirectoryFn = (absPath: string) => Promise<ListDirectoryOutcome>;

const MAX_INFLIGHT = 4;

interface ActiveRequest {
	readonly dirKey: string;
	readonly rootEpoch: number;
	readonly wakeEpoch: number;
	readonly promise: Promise<void>;
	readonly resolve: () => void;
	cancelled: boolean;
}

interface QueuedItem {
	readonly dirKey: string;
	readonly req: ActiveRequest;
	readonly absPath: string;
}

function entriesEqual(a: ReadonlyArray<FileDirEntry> | undefined, b: ReadonlyArray<FileDirEntry>): boolean {
	if (a === undefined || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		const y = b[i]!;
		if (x.name !== y.name || x.kind !== y.kind || x.ignored !== y.ignored) return false;
	}
	return true;
}

function isDescendantKey(parentKey: string, candidateKey: string): boolean {
	if (candidateKey === "" || candidateKey === parentKey) return false;
	if (parentKey === "") return true;
	return candidateKey.startsWith(`${parentKey}/`);
}

function parentKeyOf(dirKey: string): string | null {
	if (dirKey === "") return null;
	const idx = dirKey.lastIndexOf("/");
	return idx < 0 ? "" : dirKey.slice(0, idx);
}

/**
 * Bounded-concurrency directory tree store:
 * - Bounded concurrency (`MAX_INFLIGHT = 4`) with unconditional `try/finally` slot release.
 * - `(rootEpoch, wakeEpoch)` isolation: SSH root jumps cancel queued loads and drop stale responses;
 *   `markWoken` increments `wakeEpoch` so stale pre-Wake `detached` responses cannot re-flip `detached`.
 * - Coalesces concurrent loads for the same directory key.
 * - Parent refresh performs structural-equality diff and recursively prunes removed subfolders
 *   (deleting both cached descendants and active/queued descendant requests to prevent zombie commits).
 * - Preserves already-rendered `directories` on `detached`.
 */
export function createDirectoryStore(initialRootPath: string, listFn: ListDirectoryFn) {
	let rootPath = normalizePosix(initialRootPath);
	let rootEpoch = 1;
	let wakeEpoch = 1;

	let directories = new Map<string, ReadonlyArray<FileDirEntry>>();
	let truncated = new Set<string>();
	let loading = new Set<string>();
	let errors = new Map<string, string>();
	let detached = false;
	let version = 0;

	let runningSlots = 0;
	const queue: QueuedItem[] = [];
	const requests = new Map<string, ActiveRequest>();
	const listeners = new Set<() => void>();

	let snapshot: DirectoryStoreSnapshot = {
		rootPath,
		directories,
		truncated,
		loading,
		errors,
		detached,
		version,
	};

	const emit = () => {
		version += 1;
		snapshot = {
			rootPath,
			directories: new Map(directories),
			truncated: new Set(truncated),
			loading: new Set(loading),
			errors: new Map(errors),
			detached,
			version,
		};
		for (const listener of listeners) listener();
	};

	const isReachable = (dirKey: string): boolean => {
		if (dirKey === "") return true;
		let cursor: string | null = dirKey;
		while (cursor !== null && cursor !== "") {
			const parent: string | null = parentKeyOf(cursor);
			if (parent === null) return false;
			const parentEntries = directories.get(parent);
			if (parentEntries === undefined) return false;
			const name = cursor.includes("/") ? cursor.slice(cursor.lastIndexOf("/") + 1) : cursor;
			const match = parentEntries.find((entry) => entry.name === name);
			if (match === undefined || (match.kind !== "directory" && match.kind !== "symlink")) return false;
			cursor = parent;
		}
		return true;
	};

	const pruneSubtree = (removedKey: string) => {
		for (const key of Array.from(directories.keys())) {
			if (key === removedKey || isDescendantKey(removedKey, key)) {
				directories.delete(key);
				truncated.delete(key);
				errors.delete(key);
				loading.delete(key);
			}
		}
		for (const [key, req] of Array.from(requests.entries())) {
			if (key === removedKey || isDescendantKey(removedKey, key)) {
				req.cancelled = true;
				requests.delete(key);
				req.resolve();
			}
		}
		for (let i = queue.length - 1; i >= 0; i--) {
			const item = queue[i]!;
			if (item.dirKey === removedKey || isDescendantKey(removedKey, item.dirKey)) {
				item.req.cancelled = true;
				queue.splice(i, 1);
				loading.delete(item.dirKey);
				item.req.resolve();
			}
		}
	};

	const pumpQueue = () => {
		while (runningSlots < MAX_INFLIGHT && queue.length > 0) {
			const next = queue.shift()!;
			if (next.req.cancelled || next.req.rootEpoch !== rootEpoch || requests.get(next.dirKey) !== next.req) {
				loading.delete(next.dirKey);
				next.req.resolve();
				continue;
			}
			runningSlots += 1;
			void runRequest(next.dirKey, next.absPath, next.req);
		}
	};

	const runRequest = async (dirKey: string, absPath: string, req: ActiveRequest) => {
		let outcome: ListDirectoryOutcome;
		try {
			outcome = await listFn(absPath);
		} catch (error) {
			outcome = {
				ok: false,
				reason: "network",
				message: error instanceof Error ? error.message : String(error),
			};
		} finally {
			// TLA invariant #3: always release concurrency slot and pump queued work.
			runningSlots = Math.max(0, runningSlots - 1);
			if (requests.get(dirKey) === req) {
				requests.delete(dirKey);
			}
			loading.delete(dirKey);
			pumpQueue();
		}

		try {
			// TLA invariants #1 & #5: drop responses from old root or pruned/cancelled requests.
			if (req.cancelled || req.rootEpoch !== rootEpoch) {
				return;
			}

			if (!outcome.ok) {
				if (outcome.reason === "detached") {
					// TLA invariant #4: ignore stale pre-Wake detached responses.
					if (req.wakeEpoch !== wakeEpoch) return;
					// TLA invariant #5: preserve already-rendered directories on detached.
					if (!detached) {
						detached = true;
						emit();
					} else {
						emit();
					}
					return;
				}
				errors.set(dirKey, outcome.message);
				emit();
				return;
			}

			// TLA invariant #2: descendant reachability guard before commit.
			if (dirKey !== "" && !isReachable(dirKey)) {
				return;
			}

			// Successful read clears detached & per-directory error.
			let changed = false;
			if (detached && req.wakeEpoch === wakeEpoch) {
				detached = false;
				changed = true;
			}
			if (errors.delete(dirKey)) changed = true;

			const prevEntries = directories.get(dirKey);
			const nextEntries = outcome.data.entries;
			const wasTruncated = truncated.has(dirKey);
			const nowTruncated = outcome.data.truncated;
			if (nowTruncated !== wasTruncated) {
				if (nowTruncated) truncated.add(dirKey);
				else truncated.delete(dirKey);
				changed = true;
			}

			// If root resolved to a canonical absolute path (e.g. after `~`), keep rootPath synced.
			if (dirKey === "") {
				const resolved = normalizePosix(outcome.data.path);
				if (resolved !== rootPath) {
					rootPath = resolved;
					changed = true;
				}
			}

			if (!entriesEqual(prevEntries, nextEntries)) {
				// Prune any previously loaded child directories that disappeared from this parent listing.
				if (prevEntries !== undefined) {
					const nextDirs = new Set(
						nextEntries
							.filter((entry) => entry.kind === "directory" || entry.kind === "symlink")
							.map((entry) => entry.name),
					);
					for (const prev of prevEntries) {
						if ((prev.kind === "directory" || prev.kind === "symlink") && !nextDirs.has(prev.name)) {
							const removedKey = dirKey === "" ? prev.name : `${dirKey}/${prev.name}`;
							pruneSubtree(removedKey);
						}
					}
				}
				directories.set(dirKey, nextEntries);
				changed = true;
			}

			// Always emit when loading finished so spinners clear even if entries were identical.
			if (changed || !loading.has(dirKey)) {
				emit();
			}
		} finally {
			req.resolve();
		}
	};

	const load = (dirKey: string, options?: { readonly force?: boolean }): Promise<void> => {
		const existing = requests.get(dirKey);
		if (existing !== undefined) return existing.promise;
		if (options?.force !== true && directories.has(dirKey)) {
			return Promise.resolve();
		}
		if (dirKey !== "" && !isReachable(dirKey)) {
			return Promise.resolve();
		}

		let resolvePromise!: () => void;
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});

		const req: ActiveRequest = {
			dirKey,
			rootEpoch,
			wakeEpoch,
			promise,
			resolve: resolvePromise,
			cancelled: false,
		};
		requests.set(dirKey, req);
		loading.add(dirKey);
		emit();

		const absPath = dirKey === "" ? rootPath : joinPosix(rootPath, dirKey);
		if (runningSlots < MAX_INFLIGHT) {
			runningSlots += 1;
			void runRequest(dirKey, absPath, req);
		} else {
			queue.push({ dirKey, req, absPath });
		}
		return promise;
	};

	/** Resets the store to a new browsed root (SSH jump), cancelling old queued loads and detaching in-flight ones. */
	const jumpRoot = (nextRoot: string) => {
		rootEpoch += 1;
		rootPath = normalizePosix(nextRoot);
		directories = new Map();
		truncated = new Set();
		loading = new Set();
		errors = new Map();
		for (const req of requests.values()) {
			req.cancelled = true;
			req.resolve();
		}
		requests.clear();
		while (queue.length > 0) {
			const item = queue.pop()!;
			item.req.cancelled = true;
			item.req.resolve();
		}
		emit();
	};

	/** Advances `wakeEpoch` and clears `detached` after a successful `files.wake`. */
	const markWoken = () => {
		wakeEpoch += 1;
		detached = false;
		emit();
	};

	/** Refreshes `""` and all currently loaded directories in shallow-first order. */
	const refreshLoaded = async (): Promise<void> => {
		const keys = Array.from(directories.keys()).sort((a, b) => {
			const da = a === "" ? 0 : a.split("/").length;
			const db = b === "" ? 0 : b.split("/").length;
			return da - db || a.localeCompare(b);
		});
		if (keys.length === 0) {
			await load("", { force: true });
			return;
		}
		// Refresh root first so removed subtrees are pruned before refreshing children.
		if (keys[0] === "") {
			await load("", { force: true });
			await Promise.all(keys.slice(1).map((key) => load(key, { force: true })));
		} else {
			await Promise.all(keys.map((key) => load(key, { force: true })));
		}
	};

	/** Exposes internal counters for Tear DST / tests only. */
	const debugState = () => ({
		rootEpoch,
		wakeEpoch,
		runningSlots,
		queueLength: queue.length,
		activeRequests: requests.size,
		detached,
	});

	return {
		getSnapshot: () => snapshot,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		load,
		jumpRoot,
		markWoken,
		refreshLoaded,
		/** Converts an absolute path inside `rootPath` to its store key, or `null` if outside. */
		keyForAbsPath: (absPath: string) => relativeInside(rootPath, absPath),
		parentKeyOf,
		absPathForKey: (dirKey: string) => (dirKey === "" ? rootPath : joinPosix(rootPath, dirKey)),
		debugState,
		/** Ensures every ancestor directory of `absFilePath` (inside `rootPath`) is loaded. */
		loadAncestorsOf: async (absFilePath: string) => {
			const rel = relativeInside(rootPath, absFilePath);
			if (rel === null || rel === "") return;
			const parentAbs = parentPosix(absFilePath);
			if (parentAbs === null) return;
			const parentRel = relativeInside(rootPath, parentAbs);
			if (parentRel === null) return;
			await load("");
			if (parentRel === "") return;
			const parts = parentRel.split("/");
			let acc = "";
			for (const part of parts) {
				acc = acc === "" ? part : `${acc}/${part}`;
				await load(acc);
			}
		},
	};
}

export type DirectoryStoreInstance = ReturnType<typeof createDirectoryStore>;

// --- Persisted expanded folders (capped at 20 roots × 100 shallowest paths) ---

const EXPANDED_STORAGE_KEY = "codework-files-expanded-v1";
const MAX_PERSISTED_ROOTS = 20;
const MAX_PERSISTED_PATHS = 100;

interface PersistedExpandedMap {
	readonly [scopeKey: string]: ReadonlyArray<string>;
}

function readPersistedMap(): PersistedExpandedMap {
	try {
		const raw = localStorage.getItem(EXPANDED_STORAGE_KEY);
		if (raw === null) return {};
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null ? (parsed as PersistedExpandedMap) : {};
	} catch {
		return {};
	}
}

export function loadPersistedExpanded(machineId: string, spaceId: string, rootPath: string): ReadonlyArray<string> {
	const key = `${machineId}:${spaceId}:${normalizePosix(rootPath)}`;
	const map = readPersistedMap();
	const entries = map[key];
	return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === "string") : [];
}

export function savePersistedExpanded(
	machineId: string,
	spaceId: string,
	rootPath: string,
	expandedPaths: ReadonlyArray<string>,
): void {
	try {
		const key = `${machineId}:${spaceId}:${normalizePosix(rootPath)}`;
		const shallowest = Array.from(new Set(expandedPaths))
			.filter((path) => path !== "")
			.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
			.slice(0, MAX_PERSISTED_PATHS);
		const map = { ...readPersistedMap() };
		delete map[key];
		const entries = Object.entries(map);
		while (entries.length >= MAX_PERSISTED_ROOTS) entries.shift();
		entries.push([key, shallowest]);
		localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
	} catch {
		// Ignore quota/storage errors.
	}
}
