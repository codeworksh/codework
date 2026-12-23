import { WorktreeError, type WorktreeBaseRef } from "@codeworksh/schema/worktree";
import { Context, Effect, Layer, Option, Result } from "effect";
import * as Git from "../git/git.ts";
import { RepoSchema } from "../repo/schema.ts";
import * as SandboxFs from "../sandbox/fs/util.ts";
import { SandboxIO } from "../sandbox/io.ts";
import { AbsolutePath } from "../schema.ts";
import { posix as path } from "../util/posix.ts";
import { copyIncludedFiles, ensureGitExclude } from "./include.ts";
import { deriveSlugFromInputs, formatBranchName, generateSlug, parsePorcelainWorktrees } from "./naming.ts";

export { WorktreeError };

export interface Entry {
	/** realpath of the checkout */
	readonly location: AbsolutePath;
	/** True for the main checkout (the one owning the store). */
	readonly main: boolean;
	/** Checked-out local branch name; absent on detached HEAD. */
	readonly branch?: string;
	/** HEAD commit oid; absent on unborn repos. */
	readonly head?: string;
	readonly locked: boolean;
	readonly prunable: boolean;
}

export interface Input {
	readonly repo: RepoSchema.Info;
	readonly directory: AbsolutePath;
}

export interface CreateInput {
	readonly repo: RepoSchema.Info;
	/** Parent folder under which `<slug>` is created (e.g. `<home>/worktrees/<project>`). */
	readonly rootDir: AbsolutePath;
	readonly baseRef?: string;
	readonly defaultBaseRef?: WorktreeBaseRef;
	readonly branch?: string;
	readonly name?: string;
	readonly branchPrefix?: string;
	readonly startFromRemote?: boolean;
	readonly attachExisting?: boolean;
	readonly include?: ReadonlyArray<string>;
	readonly setup?: string;
}

export interface CreateResult {
	readonly directory: AbsolutePath;
	readonly name: string;
	readonly branch?: string;
	readonly baseRef?: string;
	readonly branchCreated: boolean;
}

export interface SafeRemoveInput {
	readonly repo?: RepoSchema.Info;
	readonly directory: AbsolutePath;
	readonly force?: boolean;
	readonly deleteBranch?: boolean;
	readonly archiveScript?: string;
	readonly worktreeName?: string;
	readonly baseRef?: string;
}

export interface SafeRemoveResult {
	readonly removed: boolean;
	readonly branchDeleted: boolean;
}

/**
 * Internal VCS worktree strategy seam. Git is the sole built-in strategy in v1;
 * future VCS drivers (e.g. Jujutsu) can implement the same contract without changing callers.
 */
export interface WorktreeStrategy {
	readonly id: string;
	/** `git worktree list`, main checkout first. Never prunes (D-PRUNE). */
	readonly list: (repo: RepoSchema.Info) => Effect.Effect<ReadonlyArray<Entry>, WorktreeError>;
	/** Detached worktree at `directory` checked out at the repo's HEAD. */
	readonly add: (input: Input) => Effect.Effect<void, WorktreeError>;
	/** Create a full branch-backed worktree with `.worktreeinclude` copy and `setup` hook. */
	readonly create: (input: CreateInput) => Effect.Effect<CreateResult, WorktreeError>;
	/** Force-remove the worktree, then prune stale administrative entries. */
	readonly remove: (input: Input) => Effect.Effect<void, WorktreeError>;
	/** Safe removal with dirty/unpushed guard, `archive` hook, and optional branch deletion. */
	readonly safeRemove: (input: SafeRemoveInput) => Effect.Effect<SafeRemoveResult, WorktreeError>;
}

export interface Interface extends Omit<WorktreeStrategy, "id"> {}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/worktree/worktree/Service") {}

const isWithin = (child: string, parent: string) =>
	child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

const buildWorktreeEnv = (input: {
	readonly path: string;
	readonly root: string;
	readonly name: string;
	readonly branch?: string;
	readonly base?: string;
}): Record<string, string> => ({
	CODEWORK_WORKTREE_PATH: input.path,
	CODEWORK_WORKTREE_ROOT: input.root,
	CODEWORK_WORKTREE_NAME: input.name,
	...(input.branch === undefined ? {} : { CODEWORK_WORKTREE_BRANCH: input.branch }),
	...(input.base === undefined ? {} : { CODEWORK_WORKTREE_BASE: input.base }),
});

const formatDirtySummary = (status: Git.WorktreeStatus): string => {
	const parts: string[] = [];
	if (status.dirtyFiles > 0) {
		parts.push(`${status.dirtyFiles} uncommitted ${status.dirtyFiles === 1 ? "change" : "changes"}`);
	}
	if (status.untrackedFiles > 0) {
		parts.push(`${status.untrackedFiles} untracked ${status.untrackedFiles === 1 ? "file" : "files"}`);
	}
	if (status.unpushedCommits > 0) {
		parts.push(`${status.unpushedCommits} unpushed ${status.unpushedCommits === 1 ? "commit" : "commits"}`);
	}
	return `Worktree has ${parts.join(", ")}. Commit or push your work, or force-remove it.`;
};

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const fs = yield* SandboxIO.FileSystem;
		const shell = yield* SandboxIO.Shell;
		const git = yield* Git.Service;

		const worktree = Effect.fnUntraced(function* (
			operation: WorktreeError["operation"],
			cwd: string,
			args: ReadonlyArray<string>,
			directory?: AbsolutePath,
		) {
			const result = yield* git
				.exec(cwd, ["worktree", ...args])
				.pipe(
					Effect.mapError((cause) => new WorktreeError({ operation, directory, message: cause.message, cause })),
				);
			if (result.exitCode === 0) return result.text;
			return yield* new WorktreeError({
				operation,
				directory,
				message: result.stderr.trim() || result.text.trim() || "Git failed",
			});
		});

		const list = Effect.fn("Worktree.list")(function* (repo: RepoSchema.Info) {
			const text = yield* worktree("list", repo.directory, ["list", "--porcelain"]);
			const parsed = parsePorcelainWorktrees(repo.directory, text);
			return yield* Effect.forEach(parsed, (entry) =>
				SandboxFs.realpath(fs, entry.location).pipe(
					Effect.map((real): Entry => ({
						location: AbsolutePath.make(real),
						main: entry.main,
						...(entry.branch === undefined ? {} : { branch: entry.branch }),
						...(entry.head === undefined ? {} : { head: entry.head }),
						locked: entry.locked,
						prunable: entry.prunable,
					})),
				),
			);
		});

		const add = Effect.fn("Worktree.add")(function* (input: Input) {
			yield* worktree("add", input.repo.directory, ["add", "--detach", input.directory, "HEAD"], input.directory);
		});

		const remove = Effect.fn("Worktree.remove")(function* (input: Input) {
			yield* worktree("remove", input.repo.store, ["remove", "--force", input.directory], input.directory);
			yield* git.exec(input.repo.store, ["worktree", "prune"]).pipe(Effect.ignore);
		});

		const bestEffortFetch = (repoDir: string, branchName: string) =>
			git
				.exec(repoDir, ["fetch", "--no-tags", "origin", branchName])
				.pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);

		const strictFetch = Effect.fnUntraced(function* (repoDir: string, branchName: string) {
			const fetched = yield* git.exec(repoDir, ["fetch", "--no-tags", "origin", branchName]).pipe(
				Effect.timeoutOption("15 seconds"),
				Effect.mapError(
					(cause) =>
						new WorktreeError({
							operation: "create",
							directory: AbsolutePath.make(repoDir),
							message: `Could not fetch '${branchName}' from origin: ${cause.message}`,
							cause,
						}),
				),
			);
			if (Option.isNone(fetched)) {
				return yield* new WorktreeError({
					operation: "create",
					directory: AbsolutePath.make(repoDir),
					message: `Timed out fetching '${branchName}' from origin. Turn off "Start from Remote" to branch locally.`,
				});
			}
			if (fetched.value.exitCode !== 0) {
				const detail =
					fetched.value.stderr.trim() ||
					fetched.value.text.trim() ||
					`git fetch exited with code ${fetched.value.exitCode}`;
				return yield* new WorktreeError({
					operation: "create",
					directory: AbsolutePath.make(repoDir),
					message: `Could not fetch '${branchName}' from origin: ${detail}`,
				});
			}
		});

		const refExists = (repoDir: string, ref: string) =>
			git.exec(repoDir, ["show-ref", "--verify", "--quiet", ref], { env: { GIT_OPTIONAL_LOCKS: "0" } }).pipe(
				Effect.map((res) => res.exitCode === 0),
				Effect.orElseSucceed(() => false),
			);

		const commitExists = (repoDir: string, ref: string) =>
			git
				.exec(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
					env: { GIT_OPTIONAL_LOCKS: "0" },
				})
				.pipe(
					Effect.map((res) => res.exitCode === 0),
					Effect.orElseSucceed(() => false),
				);

		const resolveBaseRef = Effect.fnUntraced(function* (input: CreateInput) {
			const repoDir = input.repo.directory;
			if (input.baseRef !== undefined && input.baseRef.trim() !== "") {
				const requested = input.baseRef.trim();
				if (requested.startsWith("-")) {
					return yield* new WorktreeError({
						operation: "create",
						message: `Invalid base ref: '${requested}'`,
					});
				}
				if (input.startFromRemote) {
					const remoteBranch = requested.startsWith("origin/") ? requested.slice("origin/".length) : requested;
					yield* strictFetch(repoDir, remoteBranch);
					const remoteCandidate = requested.startsWith("origin/") ? requested : `origin/${requested}`;
					if (!(yield* commitExists(repoDir, remoteCandidate))) {
						return yield* new WorktreeError({
							operation: "create",
							directory: repoDir,
							message: `Remote ref '${remoteCandidate}' was not found after fetching origin.`,
						});
					}
					return remoteCandidate;
				}
				if (!(yield* commitExists(repoDir, requested))) {
					return yield* new WorktreeError({
						operation: "create",
						message: `Base ref '${requested}' does not resolve to a commit`,
					});
				}
				return requested;
			}

			if (input.startFromRemote) {
				const originHead = yield* git.remoteHead(repoDir);
				const branchPart =
					originHead !== undefined
						? originHead.startsWith("origin/")
							? originHead.slice("origin/".length)
							: originHead
						: yield* git.branch(repoDir);
				if (branchPart === undefined) {
					return yield* new WorktreeError({
						operation: "create",
						directory: repoDir,
						message:
							'No remote default branch or current branch found. Pick a base branch or turn off "Start from Remote".',
					});
				}
				yield* strictFetch(repoDir, branchPart);
				const remoteCandidate = `origin/${branchPart}`;
				if (!(yield* commitExists(repoDir, remoteCandidate))) {
					return yield* new WorktreeError({
						operation: "create",
						directory: repoDir,
						message: `Remote ref '${remoteCandidate}' was not found after fetching origin.`,
					});
				}
				return remoteCandidate;
			}

			const mode = input.defaultBaseRef ?? "default";
			if (mode === "default") {
				const originHead = yield* git.remoteHead(repoDir);
				if (originHead !== undefined) {
					const branchPart = originHead.startsWith("origin/") ? originHead.slice("origin/".length) : originHead;
					yield* bestEffortFetch(repoDir, branchPart);
					if (yield* commitExists(repoDir, originHead)) return originHead;
				}
			}
			return "HEAD";
		});

		const create = Effect.fn("Worktree.create")(function* (input: CreateInput) {
			const repoDir = input.repo.directory;
			const repoReal = yield* SandboxFs.realpath(fs, repoDir);
			const storeReal = yield* SandboxFs.realpath(fs, input.repo.store);

			// Reject unborn repos (zero commits) upfront with a clear message.
			const headOid = yield* git.head(repoDir);
			if (headOid === undefined) {
				return yield* new WorktreeError({
					operation: "create",
					directory: repoDir,
					message: "Cannot create a worktree in an empty repository with no commits yet.",
				});
			}

			// Ensure rootDir exists and check that it is not a symlink itself.
			if (yield* fs.exists(input.rootDir).pipe(Effect.orElseSucceed(() => false))) {
				const lstat =
					fs.lstat === undefined
						? undefined
						: yield* fs.lstat(input.rootDir).pipe(Effect.orElseSucceed(() => undefined));
				if (lstat?.isSymbolicLink) {
					return yield* new WorktreeError({
						operation: "create",
						directory: input.rootDir,
						message: `Worktree root directory cannot be a symbolic link: ${input.rootDir}`,
					});
				}
			} else {
				yield* fs.mkdir(input.rootDir, { recursive: true }).pipe(
					Effect.mapError(
						(cause) =>
							new WorktreeError({
								operation: "create",
								directory: input.rootDir,
								message: `Could not create worktree root directory ${input.rootDir}`,
								cause,
							}),
					),
				);
			}
			const rootReal = yield* SandboxFs.realpath(fs, input.rootDir);

			// Safety: root must never sit inside `.git` store.
			if (isWithin(rootReal, storeReal)) {
				return yield* new WorktreeError({
					operation: "create",
					directory: input.rootDir,
					message: `Worktree root cannot be inside the git store: ${rootReal}`,
				});
			}

			// If the user explicitly pointed worktree.directory inside the repo, exclude it locally via `.git/info/exclude`.
			if (isWithin(rootReal, repoReal) && rootReal !== repoReal) {
				const rel = path.relative(repoReal, rootReal);
				yield* ensureGitExclude(fs, input.repo.store, rel);
			}

			const explicitName = input.name !== undefined && input.name.trim() !== "";
			const explicitBranch = input.branch !== undefined && input.branch.trim() !== "";
			const baseSlug =
				deriveSlugFromInputs({
					...(input.name === undefined ? {} : { name: input.name }),
					...(input.branch === undefined ? {} : { branch: input.branch }),
				}) ?? (yield* generateSlug());
			const prefix = input.branchPrefix ?? "codework";

			// Resolve target directory slug (suffix -2..-10 on collision unless `name` was explicit).
			let slug = baseSlug;
			let targetDir = AbsolutePath.make(path.join(rootReal, slug));
			if (yield* fs.exists(targetDir).pipe(Effect.orElseSucceed(() => false))) {
				if (explicitName) {
					return yield* new WorktreeError({
						operation: "create",
						directory: targetDir,
						message: `Worktree directory already exists: ${targetDir}`,
					});
				}
				let found = false;
				for (let n = 2; n <= 10; n++) {
					const candidateSlug = `${baseSlug}-${n}`;
					const candidateDir = AbsolutePath.make(path.join(rootReal, candidateSlug));
					if (!(yield* fs.exists(candidateDir).pipe(Effect.orElseSucceed(() => false)))) {
						slug = candidateSlug;
						targetDir = candidateDir;
						found = true;
						break;
					}
				}
				if (!found) {
					return yield* new WorktreeError({
						operation: "create",
						directory: targetDir,
						message: `Could not find an unused worktree directory for '${baseSlug}' under ${rootReal}`,
					});
				}
			}

			// Safety: target must not contain the repository checkout itself.
			if (isWithin(repoReal, targetDir) || isWithin(targetDir, storeReal)) {
				return yield* new WorktreeError({
					operation: "create",
					directory: targetDir,
					message: `Unsafe worktree target directory: ${targetDir}`,
				});
			}

			let branchName: string;
			let resolvedBaseRef: string | undefined;
			let branchCreated = false;

			if (input.attachExisting) {
				if (!explicitBranch) {
					return yield* new WorktreeError({
						operation: "create",
						directory: targetDir,
						message: "Attaching an existing branch requires specifying `branch`.",
					});
				}
				branchName = input.branch!.trim();
				yield* git
					.validateBranchName(repoDir, branchName)
					.pipe(
						Effect.mapError(
							(err) => new WorktreeError({ operation: "create", directory: targetDir, message: err.message }),
						),
					);
				if (!(yield* refExists(repoDir, `refs/heads/${branchName}`))) {
					return yield* new WorktreeError({
						operation: "create",
						directory: targetDir,
						message: `Local branch '${branchName}' does not exist.`,
					});
				}
				const existing = yield* list(input.repo);
				const occupied = existing.find((entry) => entry.branch === branchName);
				if (occupied !== undefined) {
					return yield* new WorktreeError({
						operation: "create",
						directory: targetDir,
						message: `Branch '${branchName}' is already checked out at ${occupied.location}.`,
					});
				}
				yield* worktree("create", repoDir, ["add", "--", targetDir, branchName], targetDir);
			} else {
				resolvedBaseRef = yield* resolveBaseRef(input);
				let candidateBranch = formatBranchName({
					...(explicitBranch ? { branch: input.branch } : {}),
					slug,
					prefix,
				});
				yield* git
					.validateBranchName(repoDir, candidateBranch)
					.pipe(
						Effect.mapError(
							(err) => new WorktreeError({ operation: "create", directory: targetDir, message: err.message }),
						),
					);

				if (yield* refExists(repoDir, `refs/heads/${candidateBranch}`)) {
					if (explicitBranch) {
						return yield* new WorktreeError({
							operation: "create",
							directory: targetDir,
							message: `Branch '${candidateBranch}' already exists.`,
						});
					}
					let uniqueBranch: string | undefined;
					for (let n = 2; n <= 10; n++) {
						const alt = `${candidateBranch}-${n}`;
						if (!(yield* refExists(repoDir, `refs/heads/${alt}`))) {
							uniqueBranch = alt;
							break;
						}
					}
					if (uniqueBranch === undefined) {
						return yield* new WorktreeError({
							operation: "create",
							directory: targetDir,
							message: `Could not find an unused branch name for '${candidateBranch}'.`,
						});
					}
					candidateBranch = uniqueBranch;
				}
				branchName = candidateBranch;
				yield* worktree("create", repoDir, ["add", "-b", branchName, "--", targetDir, resolvedBaseRef], targetDir);
				branchCreated = true;
				yield* git
					.exec(repoDir, ["config", "--local", `branch.${branchName}.codework-base`, resolvedBaseRef])
					.pipe(Effect.ignore);
			}

			const realTarget = AbsolutePath.make(yield* SandboxFs.realpath(fs, targetDir));

			// Copy matching gitignored files from `.worktreeinclude` or `worktree.include`.
			yield* copyIncludedFiles(fs, git, {
				from: repoReal,
				to: realTarget,
				include: input.include ?? [],
			});

			// Run post-create setup hook if configured. On failure, roll back the newly created
			// worktree and newly created branch so retrying with the same name works cleanly.
			const setupScript = input.setup?.trim() ?? "";
			if (setupScript !== "") {
				const env = buildWorktreeEnv({
					path: realTarget,
					root: repoReal,
					name: slug,
					branch: branchName,
					...(resolvedBaseRef === undefined ? {} : { base: resolvedBaseRef }),
				});
				const setupResult = yield* shell.exec(setupScript, { cwd: realTarget, env }).pipe(
					Effect.mapError(
						(cause) =>
							new WorktreeError({
								operation: "setup",
								directory: realTarget,
								message: `Worktree setup script failed to execute: ${cause.command}`,
								cause,
							}),
					),
					Effect.flatMap((res) =>
						res.exitCode === 0
							? Effect.void
							: Effect.fail(
									new WorktreeError({
										operation: "setup",
										directory: realTarget,
										message:
											res.stderr.trim() ||
											res.stdout.trim() ||
											`Worktree setup script exited with code ${res.exitCode}`,
									}),
								),
					),
					Effect.result,
				);
				if (Result.isFailure(setupResult)) {
					yield* safeRemove({
						repo: input.repo,
						directory: realTarget,
						force: true,
						deleteBranch: branchCreated,
					}).pipe(Effect.ignore);
					return yield* setupResult.failure;
				}
			}

			return {
				directory: realTarget,
				name: slug,
				branch: branchName,
				...(resolvedBaseRef === undefined ? {} : { baseRef: resolvedBaseRef }),
				branchCreated,
			} satisfies CreateResult;
		});

		const safeRemove = Effect.fn("Worktree.safeRemove")(function* (input: SafeRemoveInput) {
			const force = input.force === true;
			const dirExists = yield* fs.exists(input.directory).pipe(Effect.orElseSucceed(() => false));
			const realDir = dirExists
				? AbsolutePath.make(yield* SandboxFs.realpath(fs, input.directory))
				: input.directory;
			const worktreeName = input.worktreeName ?? path.basename(realDir);

			let branchName: string | undefined;
			let baseRef = input.baseRef;
			if (dirExists) {
				branchName = yield* git.branch(realDir);
				if (baseRef === undefined && branchName !== undefined) {
					const stored = yield* git
						.exec(realDir, ["config", "--local", "--get", `branch.${branchName}.codework-base`], {
							env: { GIT_OPTIONAL_LOCKS: "0" },
						})
						.pipe(Effect.orElseSucceed(() => ({ exitCode: 1, text: "", stderr: "" })));
					if (stored.exitCode === 0 && stored.text.trim() !== "") baseRef = stored.text.trim();
				}
			}

			if (input.repo === undefined) {
				if (!force) {
					return yield* new WorktreeError({
						operation: "remove",
						directory: realDir,
						forceRequired: true,
						message: "Parent git repository is missing or unreadable. Pass force to remove this worktree anyway.",
					});
				}
				const archiveScript = input.archiveScript?.trim() ?? "";
				if (archiveScript !== "" && dirExists) {
					const env = buildWorktreeEnv({
						path: realDir,
						root: realDir,
						name: worktreeName,
						...(branchName === undefined ? {} : { branch: branchName }),
						...(baseRef === undefined ? {} : { base: baseRef }),
					});
					yield* shell.exec(archiveScript, { cwd: realDir, env }).pipe(Effect.ignore);
				}
				if (dirExists) {
					yield* fs.rm(realDir, { recursive: true, force: true }).pipe(
						Effect.mapError(
							(cause) =>
								new WorktreeError({
									operation: "remove",
									directory: realDir,
									message: `Could not remove directory ${realDir}`,
									cause,
								}),
						),
					);
				}
				return { removed: true, branchDeleted: false };
			}

			const repoReal = yield* SandboxFs.realpath(fs, input.repo.directory);
			if (realDir === repoReal) {
				return yield* new WorktreeError({
					operation: "remove",
					directory: realDir,
					message: "Cannot remove the repository's primary checkout as a worktree.",
				});
			}

			if (!force && dirExists) {
				const status = yield* git.worktreeStatus(realDir, baseRef);
				if (status.dirtyFiles > 0 || status.untrackedFiles > 0 || status.unpushedCommits > 0) {
					return yield* new WorktreeError({
						operation: "remove",
						directory: realDir,
						forceRequired: true,
						message: formatDirtySummary(status),
					});
				}
			}

			const archiveScript = input.archiveScript?.trim() ?? "";
			if (archiveScript !== "" && dirExists) {
				const env = buildWorktreeEnv({
					path: realDir,
					root: repoReal,
					name: worktreeName,
					...(branchName === undefined ? {} : { branch: branchName }),
					...(baseRef === undefined ? {} : { base: baseRef }),
				});
				const archiveExit = yield* shell.exec(archiveScript, { cwd: realDir, env }).pipe(
					Effect.mapError(
						(cause) =>
							new WorktreeError({
								operation: "archive",
								directory: realDir,
								forceRequired: true,
								message: `Worktree archive script failed to execute: ${cause.command}`,
								cause,
							}),
					),
					Effect.flatMap((res) =>
						res.exitCode === 0
							? Effect.void
							: Effect.fail(
									new WorktreeError({
										operation: "archive",
										directory: realDir,
										forceRequired: true,
										message:
											res.stderr.trim() ||
											res.stdout.trim() ||
											`Worktree archive script exited with code ${res.exitCode}`,
									}),
								),
					),
					Effect.result,
				);
				if (Result.isFailure(archiveExit)) {
					if (!force) return yield* archiveExit.failure;
					yield* Effect.logWarning(
						`Ignoring failed worktree archive script under --force: ${archiveExit.failure.message}`,
					);
				}
			}

			if (dirExists) {
				const args = force ? ["remove", "--force", "--", realDir] : ["remove", "--", realDir];
				const removed = yield* worktree("remove", input.repo.store, args, realDir).pipe(Effect.result);
				if (Result.isFailure(removed)) {
					if (!force) {
						return yield* new WorktreeError({
							operation: "remove",
							directory: realDir,
							forceRequired: true,
							message: removed.failure.message,
						});
					}
					yield* fs.rm(realDir, { recursive: true, force: true }).pipe(
						Effect.mapError(
							(cause) =>
								new WorktreeError({
									operation: "remove",
									directory: realDir,
									message: removed.failure.message,
									cause,
								}),
						),
					);
				}
			}
			yield* git.exec(input.repo.store, ["worktree", "prune"]).pipe(Effect.ignore);

			let branchDeleted = false;
			if (input.deleteBranch && branchName !== undefined) {
				const remaining = yield* list(input.repo).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Entry>));
				const stillCheckedOut = remaining.some((entry) => entry.branch === branchName);
				if (!stillCheckedOut) {
					const flag = force ? "-D" : "-d";
					const deleted = yield* git
						.exec(input.repo.store, ["branch", flag, "--", branchName])
						.pipe(Effect.orElseSucceed(() => ({ exitCode: 1, text: "", stderr: "" })));
					branchDeleted = deleted.exitCode === 0;
				}
			}

			return { removed: true, branchDeleted };
		});

		const strategy: WorktreeStrategy = {
			id: "git",
			list,
			add,
			create,
			remove,
			safeRemove,
		};

		return Service.of({
			list: strategy.list,
			add: strategy.add,
			create: strategy.create,
			remove: strategy.remove,
			safeRemove: strategy.safeRemove,
		});
	}),
);
