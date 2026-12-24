/**
 * Pure POSIX path helpers and SSH-style navigation state machine for the Files widget.
 * Never touches React or the DOM, so it can be reused across UI components and tests.
 */

export interface FilesNavState {
	/** Active thread/session sandbox cwd (`thread.placement?.directory ?? session.directory`, never `hostDir`). */
	readonly sessionCwd: string;
	/** Space root (`space.location`) — scope for `files.find` and git status badges. */
	readonly spaceRoot: string;
	/** Currently browsed absolute root path (starts at `sessionCwd`, changes on `/`, `~`, `..`, `-`, etc.). */
	readonly rootPath: string;
	/** Previous browsed root for `cd -` toggle. */
	readonly previousRoot: string | null;
	/** Currently open file's absolute path (or null when browsing tree-only). */
	readonly selectedFile: string | null;
	/** Retained deepest absolute directory path for breadcrumbs (lets stepping up keep dimmed downstream segments). */
	readonly folderTrail: string;
}

export type NavCommand =
	| { readonly kind: "resetCwd" }
	| { readonly kind: "togglePrevious" }
	| { readonly kind: "jump"; readonly path: string };

/** Normalizes a POSIX path without resolving symlinks; preserves leading `/` and collapses `.` / `..`. */
export function normalizePosix(input: string): string {
	if (input === "") return "/";
	const absolute = input.startsWith("/");
	const parts = input.split("/");
	const out: string[] = [];
	for (const part of parts) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (out.length > 0 && out[out.length - 1] !== "..") {
				out.pop();
			} else if (!absolute) {
				out.push("..");
			}
			continue;
		}
		out.push(part);
	}
	if (absolute) return out.length === 0 ? "/" : `/${out.join("/")}`;
	return out.length === 0 ? "." : out.join("/");
}

/** Joins an absolute root and a relative segment/path cleanly. */
export function joinPosix(base: string, rel: string): string {
	if (rel === "" || rel === ".") return normalizePosix(base);
	if (rel.startsWith("/")) return normalizePosix(rel);
	return normalizePosix(base === "/" ? `/${rel}` : `${base}/${rel}`);
}

/** Parent directory of a normalized absolute path, or null at `/`. */
export function parentPosix(absPath: string): string | null {
	const norm = normalizePosix(absPath);
	if (norm === "/") return null;
	const idx = norm.lastIndexOf("/");
	return idx <= 0 ? "/" : norm.slice(0, idx);
}

/** Final path segment (or `"/"` for root). */
export function basenamePosix(absPath: string): string {
	const norm = normalizePosix(absPath);
	if (norm === "/") return "/";
	const idx = norm.lastIndexOf("/");
	return idx < 0 ? norm : norm.slice(idx + 1);
}

/**
 * Returns `absPath` relative to `base` (no leading slash, `""` if equal), or `null` if `absPath`
 * is outside `base`.
 */
export function relativeInside(base: string, absPath: string): string | null {
	const normBase = normalizePosix(base);
	const normTarget = normalizePosix(absPath);
	if (normBase === normTarget) return "";
	if (normBase === "/") return normTarget.slice(1);
	if (normTarget.startsWith(`${normBase}/`)) return normTarget.slice(normBase.length + 1);
	return null;
}

/**
 * Whether an input in the unified path/filter box is an SSH path navigation command rather than
 * a fuzzy filename search query.
 */
export function isPathNavInput(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed === "-" || trimmed === "." || trimmed === "..") return true;
	if (trimmed.startsWith("/") || trimmed === "~" || trimmed.startsWith("~/")) return true;
	if (trimmed.startsWith("./") || trimmed.startsWith("../")) return true;
	return false;
}

/** Parses a path-mode input into a NavCommand; returns null when the input is a plain search query. */
export function parseNavCommand(raw: string, currentRoot: string): NavCommand | null {
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed === ".") return { kind: "resetCwd" };
	if (trimmed === "-") return { kind: "togglePrevious" };
	if (trimmed === "~" || trimmed.startsWith("~/")) return { kind: "jump", path: trimmed };
	if (trimmed.startsWith("/")) return { kind: "jump", path: normalizePosix(trimmed) };
	if (trimmed === ".." || trimmed.startsWith("../") || trimmed.startsWith("./")) {
		return { kind: "jump", path: joinPosix(currentRoot, trimmed) };
	}
	return null;
}

/** Resolves the target path for a NavCommand before calling `files.list`. */
export function targetPathForCommand(state: FilesNavState, command: NavCommand): string {
	switch (command.kind) {
		case "resetCwd":
			return state.sessionCwd;
		case "togglePrevious":
			return state.previousRoot ?? state.sessionCwd;
		case "jump":
			return command.path;
	}
}

/**
 * Computes the next FilesNavState once `files.list` resolves a jumped root to `resolvedAbsPath`.
 * Tracks `previousRoot` for `-` and retains `folderTrail` when stepping up to an ancestor.
 */
export function commitRootJump(state: FilesNavState, resolvedAbsPath: string): FilesNavState {
	const nextRoot = normalizePosix(resolvedAbsPath);
	if (nextRoot === state.rootPath) return state;
	const keepTrail = relativeInside(nextRoot, state.folderTrail) !== null ? state.folderTrail : nextRoot;
	return {
		...state,
		rootPath: nextRoot,
		previousRoot: state.rootPath,
		folderTrail: keepTrail,
	};
}

/** Updates `selectedFile` and extends `folderTrail` to the file's parent directory. */
export function selectFileInNav(state: FilesNavState, absFilePath: string | null): FilesNavState {
	if (absFilePath === null) return { ...state, selectedFile: null };
	const norm = normalizePosix(absFilePath);
	const parent = parentPosix(norm) ?? "/";
	return {
		...state,
		selectedFile: norm,
		folderTrail: parent,
	};
}

export interface BreadcrumbSegment {
	readonly label: string;
	readonly path: string;
	/** True when this segment lies below `rootPath` along the retained `folderTrail`. */
	readonly trailing: boolean;
}

/**
 * Splits `folderTrail` (which is always equal to or deeper than `rootPath`) into clickable
 * absolute segments from `/` down to `folderTrail`, marking segments below `rootPath` as trailing.
 */
export function breadcrumbSegments(rootPath: string, folderTrail: string): ReadonlyArray<BreadcrumbSegment> {
	const normRoot = normalizePosix(rootPath);
	const deepest = relativeInside(normRoot, folderTrail) !== null ? normalizePosix(folderTrail) : normRoot;
	const rootDepth = normRoot === "/" ? 0 : normRoot.slice(1).split("/").length;
	const segments: BreadcrumbSegment[] = [{ label: "/", path: "/", trailing: false }];
	if (deepest === "/") return segments;
	const parts = deepest.slice(1).split("/");
	let acc = "";
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		acc = `${acc}/${part}`;
		segments.push({
			label: part,
			path: acc,
			trailing: i + 1 > rootDepth,
		});
	}
	return segments;
}
