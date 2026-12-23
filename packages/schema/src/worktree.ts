import { Schema } from "effect";
import { AbsolutePath, optional } from "./common.ts";

export const WorktreeBaseRef = Schema.Literals(["default", "current"]);
export type WorktreeBaseRef = typeof WorktreeBaseRef.Type;

export const WorktreeDefaultMode = Schema.Literals(["local", "worktree"]);
export type WorktreeDefaultMode = typeof WorktreeDefaultMode.Type;

export const WorktreeOperation = Schema.Literals([
	"list",
	"add",
	"create",
	"remove",
	"refresh",
	"checkout",
	"setup",
	"archive",
]);
export type WorktreeOperation = typeof WorktreeOperation.Type;

export class WorktreeError extends Schema.TaggedError<WorktreeError>()("Worktree.WorktreeError", {
	operation: WorktreeOperation,
	message: Schema.String,
	directory: optional(AbsolutePath),
	/** Removal refused due to dirty files, unpushed commits, missing parent repo, or failed archive script; `force: true` overrides. */
	forceRequired: optional(Schema.Boolean),
	/** Operation refused because a thread is actively running in this space. */
	inUse: optional(Schema.Boolean),
	cause: optional(Schema.Defect()),
}) {}

/** One local or remote git branch as reported by `git.branches`. */
export const BranchEntry = Schema.Struct({
	name: Schema.String,
	kind: Schema.Literals(["local", "remote"]),
	head: Schema.String,
	current: Schema.Boolean,
	isDefault: Schema.Boolean,
	/** Present when this branch is currently checked out in a worktree. */
	worktreePath: optional(AbsolutePath),
});
export type BranchEntry = typeof BranchEntry.Type;

/** Repository branch summary for a directory. */
export const BranchesInfo = Schema.Struct({
	isRepo: Schema.Boolean,
	/** Checked-out local branch; absent on detached HEAD or unborn repo. */
	current: optional(Schema.String),
	/** HEAD commit oid; absent before the first commit. */
	head: optional(Schema.String),
	/** Repository default branch name (e.g. "main" or "canary"). */
	defaultBranch: optional(Schema.String),
	dirty: Schema.Boolean,
	branches: Schema.Array(BranchEntry),
});
export type BranchesInfo = typeof BranchesInfo.Type;

/** Parameters for creating a new worktree (standalone or during session/fork/relink). */
export const WorktreeCreateSpec = Schema.Struct({
	/** Branch or ref from which the worktree is created (e.g. "canary", "origin/main", "HEAD"). */
	baseRef: optional(Schema.String),
	/** Explicit branch name for the new worktree (else `<branchPrefix>/<slug>`). */
	branch: optional(Schema.String),
	/** Explicit worktree directory slug (else derived from `branch` or generated). */
	name: optional(Schema.String),
	/** When true, fetch and branch from the tracked remote branch (or `origin/<baseRef>`) when available. */
	startFromRemote: optional(Schema.Boolean),
	/** Attach the worktree to an existing unchecked-out local branch instead of creating a new branch. */
	attachExisting: optional(Schema.Boolean),
});
export type WorktreeCreateSpec = typeof WorktreeCreateSpec.Type;

/** Result of creating a worktree. */
export const WorktreeCreated = Schema.Struct({
	spaceId: Schema.String,
	projectId: Schema.String,
	directory: AbsolutePath,
	name: Schema.String,
	branch: optional(Schema.String),
	baseRef: optional(Schema.String),
});
export type WorktreeCreated = typeof WorktreeCreated.Type;

/** One worktree entry from `git worktree list --porcelain`. */
export const WorktreeEntry = Schema.Struct({
	spaceId: optional(Schema.String),
	location: AbsolutePath,
	main: Schema.Boolean,
	branch: optional(Schema.String),
	head: optional(Schema.String),
	locked: Schema.Boolean,
	prunable: Schema.Boolean,
	/** Number of active sessions (including forked threads) pointing at this worktree space. */
	sessionCount: optional(Schema.Int),
});
export type WorktreeEntry = typeof WorktreeEntry.Type;

export * as WorktreeSchema from "./worktree.ts";
