import { Effect, Random } from "effect";
import { AbsolutePath } from "../schema.ts";
import { posix as path } from "../util/posix.ts";

const ADJECTIVES = [
	"amber",
	"arctic",
	"bright",
	"brisk",
	"calm",
	"cedar",
	"clear",
	"cobalt",
	"copper",
	"coral",
	"crisp",
	"dusk",
	"ember",
	"frost",
	"gold",
	"granite",
	"hazel",
	"indigo",
	"ivory",
	"jade",
	"linen",
	"lunar",
	"maple",
	"misty",
	"moss",
	"noble",
	"ochre",
	"olive",
	"opal",
	"pine",
	"quiet",
	"rapid",
	"river",
	"ruby",
	"sage",
	"sierra",
	"silver",
	"slate",
	"solar",
	"steady",
	"stone",
	"swift",
	"timber",
	"vivid",
] as const;

const NOUNS = [
	"acorn",
	"alder",
	"anvil",
	"arch",
	"aspen",
	"atlas",
	"bay",
	"beacon",
	"birch",
	"brook",
	"cairn",
	"canyon",
	"cliff",
	"comet",
	"cove",
	"crane",
	"crest",
	"delta",
	"drift",
	"dune",
	"falcon",
	"fern",
	"field",
	"finch",
	"fjord",
	"flint",
	"forge",
	"glade",
	"grove",
	"harbor",
	"haven",
	"heath",
	"heron",
	"isle",
	"knoll",
	"larch",
	"lark",
	"ledge",
	"meadow",
	"mesa",
	"otter",
	"peak",
	"plume",
	"prism",
	"quail",
	"reef",
	"ridge",
	"robin",
	"shoal",
	"spark",
	"spire",
	"spruce",
	"trail",
	"vale",
	"wren",
] as const;

/** Lowercase, POSIX-safe slug for a worktree folder name. */
const sanitizeSlug = (input: string): string => {
	const cleaned = input
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[._-]+|[._-]+$/g, "")
		.replace(/-{2,}/g, "-")
		.slice(0, 64)
		.replace(/-+$/, "");
	if (cleaned === "" || cleaned === "." || cleaned === "..") return "worktree";
	return cleaned;
};

/** Derive a folder slug from an optional explicit `name` or `branch`. */
export const deriveSlugFromInputs = (input: {
	readonly name?: string;
	readonly branch?: string;
}): string | undefined => {
	if (input.name !== undefined && input.name.trim() !== "") return sanitizeSlug(input.name);
	if (input.branch !== undefined && input.branch.trim() !== "") {
		const trimmed = input.branch.trim().replace(/^\/+|\/+$/g, "");
		const tail = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
		return sanitizeSlug(tail || trimmed);
	}
	return undefined;
};

/** Generate a readable two-word worktree slug (e.g. `cobalt-falcon`). */
export const generateSlug = Effect.fnUntraced(function* () {
	const adj = yield* Random.choice(ADJECTIVES);
	const noun = yield* Random.choice(NOUNS);
	return `${adj}-${noun}`;
});

/** Stable, readable project subfolder under `<home>/worktrees/`. */
export const projectFolderName = (name: string, projectId: string): string => {
	const base = sanitizeSlug(name).slice(0, 40).replace(/-+$/, "") || "project";
	const hash = projectId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) || "000000";
	return `${base}-${hash}`;
};

/**
 * Resolve the branch name for a new worktree:
 * - Explicit `branch` containing `/` (e.g. `feat/login`) is kept verbatim (never double-prefixed).
 * - Otherwise `prefix` (when non-empty) is prepended as `<prefix>/<name>`.
 */
export const formatBranchName = (input: {
	readonly branch?: string;
	readonly slug: string;
	readonly prefix: string;
}): string => {
	const cleanPrefix = input.prefix.trim().replace(/^\/+|\/+$/g, "");
	if (input.branch !== undefined && input.branch.trim() !== "") {
		const trimmed = input.branch.trim();
		if (trimmed.includes("/") || cleanPrefix === "") return trimmed;
		return `${cleanPrefix}/${trimmed}`;
	}
	return cleanPrefix === "" ? input.slug : `${cleanPrefix}/${input.slug}`;
};

export interface PorcelainWorktree {
	readonly location: AbsolutePath;
	readonly main: boolean;
	readonly head?: string;
	readonly branch?: string;
	readonly bare: boolean;
	readonly locked: boolean;
	readonly prunable: boolean;
}

const resolveWorktreePath = (cwd: string, value: string): AbsolutePath => {
	const trimmed = value.replace(/[\r\n]+$/, "");
	if (!trimmed) return AbsolutePath.make(cwd);
	return AbsolutePath.make(path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd, trimmed));
};

/** Parse `git worktree list --porcelain` output into structured entries (main checkout first). */
export const parsePorcelainWorktrees = (repoDir: string, stdout: string): ReadonlyArray<PorcelainWorktree> => {
	const blocks = stdout
		.replace(/\r\n/g, "\n")
		.split(/\n{2,}/)
		.map((block) => block.trim())
		.filter(Boolean);
	const entries: Array<PorcelainWorktree> = [];
	for (const block of blocks) {
		let location: AbsolutePath | undefined;
		let head: string | undefined;
		let branch: string | undefined;
		let bare = false;
		let locked = false;
		let prunable = false;
		for (const line of block.split("\n")) {
			if (line.startsWith("worktree ")) {
				location = resolveWorktreePath(repoDir, line.slice("worktree ".length).trim());
			} else if (line.startsWith("HEAD ")) {
				const oid = line.slice("HEAD ".length).trim();
				if (oid && !/^0+$/.test(oid)) head = oid;
			} else if (line.startsWith("branch ")) {
				const ref = line.slice("branch ".length).trim();
				branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
			} else if (line === "bare") {
				bare = true;
			} else if (line === "locked" || line.startsWith("locked ")) {
				locked = true;
			} else if (line === "prunable" || line.startsWith("prunable ")) {
				prunable = true;
			}
		}
		if (location !== undefined) {
			entries.push({
				location,
				main: entries.length === 0,
				...(head === undefined ? {} : { head }),
				...(branch === undefined ? {} : { branch }),
				bare,
				locked,
				prunable,
			});
		}
	}
	return entries;
};
