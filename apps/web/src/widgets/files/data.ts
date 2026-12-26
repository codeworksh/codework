import {
	FilesError,
	type FilesFindOutput,
	type FilesReadOutput,
	type FilesStatOutput,
	type SpaceChanges,
} from "@codeworksh/contract";
import type { GitStatus, GitStatusEntry } from "@pierre/trees";
import { Effect } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import { Server } from "../../kernel/rpc";
import type { FileDirEntry, ListDirectoryOutcome } from "./directory";
import { joinPosix, normalizePosix, relativeInside } from "./navigation";

export interface FilesSessionTarget {
	readonly machineId: string;
	readonly spaceId: string;
	/** Active thread/session sandbox working directory (`thread.placement?.directory ?? session.directory`, never `hostDir`). */
	readonly directory?: string | undefined;
}

/**
 * The space and working directory of each mounted thread, populated by the Session view alongside
 * `changesAtom` so Files opens at the exact sandbox/env cwd.
 */
export const filesTargetAtom = Atom.family((_key: string) =>
	Atom.make<FilesSessionTarget | undefined>(undefined).pipe(Atom.setIdleTTL("30 seconds")),
);

/** Monotonic signal incremented by `files.quick-open` (`Mod+P`) so the mounted Files pane focuses its search bar. */
export const filesFocusSearchAtom = Atom.make(0).pipe(Atom.keepAlive);

/** Cross-widget file open signal (e.g. Cmd+Click in Terminal, or clicking an `@file` mention chip). */
export const filesOpenPathAtom = Atom.make<{
	readonly seq: number;
	readonly spaceKey: string;
	readonly paneId?: string | undefined;
	readonly path: string;
	readonly kind?: "file" | "directory" | undefined;
} | null>(null).pipe(Atom.keepAlive);

let openFileSeq = 0;

/** Requests the Files widget for `spaceKey` (and `paneId` when known) to open `path`. */
export function requestOpenFile(
	registry: AtomRegistry.AtomRegistry,
	target: {
		readonly spaceKey: string;
		readonly paneId?: string | undefined;
		readonly path: string;
		readonly kind?: "file" | "directory" | undefined;
	},
): void {
	openFileSeq += 1;
	registry.set(filesOpenPathAtom, {
		seq: openFileSeq,
		spaceKey: target.spaceKey,
		...(target.paneId === undefined ? {} : { paneId: target.paneId }),
		path: target.path,
		...(target.kind === undefined ? {} : { kind: target.kind }),
	});
}

export type FilesCallOutcome<A> =
	| { readonly ok: true; readonly data: A }
	| {
			readonly ok: false;
			readonly reason: FilesError["reason"] | "network";
			readonly code?: FilesError["code"] | undefined;
			readonly message: string;
	  };

function classifyError(error: unknown): Exclude<FilesCallOutcome<never>, { readonly ok: true }> {
	if (error instanceof FilesError) {
		return {
			ok: false,
			reason: error.reason,
			...(error.code === undefined ? {} : { code: error.code }),
			message: error.message,
		};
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
): Promise<FilesCallOutcome<A>> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* AtomRegistry.mount(registry, Server.runtime);
				const context = yield* AtomRegistry.getResult(registry, Server.runtime);
				return yield* Server.use(use).pipe(
					Effect.provide(context),
					Effect.map((data): FilesCallOutcome<A> => ({ ok: true, data })),
					Effect.catch((error) => Effect.succeed(classifyError(error))),
				);
			}),
		),
	).catch((defect: unknown): FilesCallOutcome<A> => classifyError(defect));
}

export function createFilesClient(registry: AtomRegistry.AtomRegistry, machineId: string, spaceId: string) {
	return {
		list: (path?: string): Promise<ListDirectoryOutcome> =>
			runServerEffect(registry, (client) =>
				client("files.list", {
					machineId,
					spaceId,
					...(path === undefined ? {} : { path }),
				}),
			) as Promise<ListDirectoryOutcome>,

		read: (
			path: string,
			options?: {
				readonly offset?: number;
				readonly maxBytes?: number;
				readonly encoding?: "auto" | "utf8" | "base64";
			},
		): Promise<FilesCallOutcome<FilesReadOutput>> =>
			runServerEffect(registry, (client) =>
				client("files.read", {
					machineId,
					spaceId,
					path,
					...(options?.offset === undefined ? {} : { offset: options.offset }),
					...(options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
					...(options?.encoding === undefined ? {} : { encoding: options.encoding }),
				}),
			),

		stat: (path: string): Promise<FilesCallOutcome<FilesStatOutput>> =>
			runServerEffect(registry, (client) => client("files.stat", { machineId, spaceId, path })),

		find: (
			query: string,
			options?: {
				readonly under?: string;
				readonly kind?: "file" | "directory";
				readonly limit?: number;
			},
		): Promise<FilesCallOutcome<FilesFindOutput>> =>
			runServerEffect(registry, (client) =>
				client("files.find", {
					machineId,
					spaceId,
					query,
					...(options?.under === undefined ? {} : { under: options.under }),
					...(options?.kind === undefined ? {} : { kind: options.kind }),
					...(options?.limit === undefined ? {} : { limit: options.limit }),
				}),
			),

		wake: (): Promise<FilesCallOutcome<void>> =>
			runServerEffect(registry, (client) => client("files.wake", { machineId, spaceId })),
	};
}

export type FilesClient = ReturnType<typeof createFilesClient>;

/**
 * Computes git repo root from `spaceRoot` and git's `prefix` (from `git rev-parse --show-prefix`).
 * When `prefix` is `"packages/harness/"` and `spaceRoot` is `"/repo/packages/harness"`, returns `"/repo"`.
 */
function repoRootFromPrefix(spaceRoot: string, prefix: string | undefined): string {
	const normSpace = normalizePosix(spaceRoot);
	if (prefix === undefined || prefix === "") return normSpace;
	const clean = prefix.replace(/^\/+|\/+$/g, "");
	if (clean === "") return normSpace;
	const suffix = `/${clean}`;
	if (normSpace.endsWith(suffix)) {
		const trimmed = normSpace.slice(0, -suffix.length);
		return trimmed === "" ? "/" : trimmed;
	}
	return normSpace;
}

const CHANGE_STATUS_MAP: Readonly<Record<SpaceChanges["files"][number]["status"], GitStatus>> = {
	added: "added",
	modified: "modified",
	deleted: "deleted",
};

/**
 * Maps `plugin.git.status` entries onto paths relative to `rootPath` for `@pierre/trees`,
 * propagating `"added"` to loaded files/folders inside wholly untracked `"dir/"` entries.
 */
export function buildGitStatusEntries(
	status: SpaceChanges | undefined,
	spaceRoot: string,
	rootPath: string,
	directories: ReadonlyMap<string, ReadonlyArray<FileDirEntry>>,
): ReadonlyArray<GitStatusEntry> {
	if (status === undefined || !status.available || status.files.length === 0) return [];
	const repoRoot = repoRootFromPrefix(spaceRoot, status.prefix);
	const out = new Map<string, GitStatus>();
	const untrackedPrefixes: string[] = [];

	for (const entry of status.files) {
		const rawPath = entry.file;
		const isDir = rawPath.endsWith("/");
		const clean = isDir ? rawPath.slice(0, -1) : rawPath;
		const abs = joinPosix(repoRoot, clean);
		const rel = relativeInside(rootPath, abs);
		const mapped = CHANGE_STATUS_MAP[entry.status];
		if (rel !== null && rel !== "") {
			out.set(rel, mapped);
			if (isDir) untrackedPrefixes.push(`${rel}/`);
		} else if (isDir) {
			// If rootPath is inside an untracked folder, mark everything loaded under rootPath as added.
			if (relativeInside(abs, rootPath) !== null) {
				untrackedPrefixes.push("");
			}
		}
	}

	if (untrackedPrefixes.length > 0) {
		for (const [dirKey, entries] of directories.entries()) {
			for (const entry of entries) {
				const itemRel = dirKey === "" ? entry.name : `${dirKey}/${entry.name}`;
				if (out.has(itemRel)) continue;
				if (untrackedPrefixes.some((p) => p === "" || itemRel.startsWith(p))) {
					out.set(itemRel, "added");
				}
			}
		}
	}

	return Array.from(out.entries()).map(([path, gitStatus]) => ({ path, status: gitStatus }));
}

export function formatBytes(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes)) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
