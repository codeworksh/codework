import { Context, Effect, Layer, Schema } from "effect";
import type { BranchEntry, BranchesInfo } from "@codeworksh/schema/worktree";
import { posix as path } from "../util/posix.ts";
import { SandboxIO } from "../sandbox/io.ts";
import * as Sandbox from "../sandbox/sandbox.ts";
import { AbsolutePath } from "../schema.ts";
import { parsePorcelainWorktrees } from "../worktree/naming.ts";

/** Git could not be run at all: the process failed to spawn. */
export class CommandError extends Schema.TaggedError<CommandError>()("Git.CommandError", {
	args: Schema.Array(Schema.String),
	cause: Schema.optional(Schema.Defect()),
}) {}

/** A git operation that ran and failed; `message` is git's own stderr when it printed one. */
export class OperationError extends Schema.TaggedError<OperationError>()("Git.OperationError", {
	operation: Schema.Literals(["init", "clone", "fetch", "checkout", "reset", "push"]),
	message: Schema.String,
	directory: Schema.optional(Schema.String),
	cause: Schema.optional(Schema.Defect()),
}) {}

export interface Result {
	readonly exitCode: number;
	readonly text: string;
	readonly stderr: string;
}

export interface CloneInput {
	readonly remote: string;
	readonly target: string;
	readonly branch?: string;
	readonly depth?: number;
	readonly env?: Record<string, string>;
}

export interface ExecOptions {
	readonly env?: Record<string, string>;
}

export interface SwitchBranchInput {
	readonly branch: string;
	readonly create?: boolean;
	readonly startPoint?: string;
}

export interface WorktreeStatus {
	readonly dirtyFiles: number;
	readonly untrackedFiles: number;
	readonly unpushedCommits: number;
	/** Present when git status or base-ref verification failed and removal must fail closed. */
	readonly error?: string;
}

export type RevParse = "--show-toplevel" | "--git-dir" | "--git-common-dir";

export interface Interface {
	/** Run `git <args>` in `directory`; fails only when the process cannot be spawned. */
	readonly exec: (
		directory: string,
		args: ReadonlyArray<string>,
		options?: ExecOptions,
	) => Effect.Effect<Result, CommandError>;
	readonly revParse: (directory: string, arg: RevParse) => Effect.Effect<string | undefined>;
	readonly remote: (directory: string, name?: string) => Effect.Effect<string | undefined>;
	readonly roots: (directory: string) => Effect.Effect<string[]>;
	readonly origin: (directory: string) => Effect.Effect<string | undefined>;
	readonly head: (directory: string) => Effect.Effect<string | undefined>;
	readonly dir: (directory: string) => Effect.Effect<string | undefined>;
	readonly branch: (directory: string) => Effect.Effect<string | undefined>;
	readonly remoteHead: (directory: string) => Effect.Effect<string | undefined>;
	/** Validate a branch name with `git check-ref-format --branch` (rejecting empty or leading `-`). */
	readonly validateBranchName: (directory: string, branch: string) => Effect.Effect<void, OperationError>;
	/** Repository branch listing, current branch, default branch, dirty flag, and worktree occupancy. */
	readonly branches: (directory: string) => Effect.Effect<BranchesInfo>;
	/** Safely switch (or create and switch) branches using `git switch` (never force-overwrites dirty files). */
	readonly switchBranch: (directory: string, input: SwitchBranchInput) => Effect.Effect<string, OperationError>;
	/** Count dirty tracked files, untracked files, and unpushed/unmerged commits for removal safety checks. */
	readonly worktreeStatus: (directory: string, baseRef?: string) => Effect.Effect<WorktreeStatus>;
	/** A new repository in `directory`, which must exist; `branch` names its first branch. */
	readonly init: (directory: string, options?: { readonly branch?: string }) => Effect.Effect<void, OperationError>;
	/** A full clone unless `depth` asks for a shallow one; `target` must not exist yet. */
	readonly clone: (input: CloneInput) => Effect.Effect<void, OperationError>;
	readonly fetch: (directory: string) => Effect.Effect<void, OperationError>;
	readonly fetchBranch: (directory: string, branch: string) => Effect.Effect<void, OperationError>;
	readonly checkout: (directory: string, branch: string) => Effect.Effect<void, OperationError>;
	readonly reset: (directory: string, target: string) => Effect.Effect<void, OperationError>;
	readonly push: (input: {
		readonly directory: string;
		readonly refspec: string;
		readonly remote?: string;
		readonly env?: Record<string, string>;
	}) => Effect.Effect<void, OperationError>;
}

export class Service extends Context.Service<Service, Interface>()("@codeworksh/harness/git/git/Service") {}

export const layer = Layer.effect(
	Service,
	Effect.gen(function* () {
		const shell = yield* SandboxIO.Shell;

		// Non-interactive and replace-proof by default so background git commands never hang on
		// credential prompts or get fooled by `refs/replace/*`.
		const SAFE_ENV: Record<string, string> = {
			GIT_TERMINAL_PROMPT: "0",
			GIT_NO_REPLACE_OBJECTS: "1",
		};

		// Arguments go through `execArgv`, never a command string: branch names and
		// paths are caller-supplied, and a space or `$(…)` in one must stay data.
		const execute = (cwd: string) => (args: ReadonlyArray<string>, options?: ExecOptions) =>
			shell
				.execArgv(["git", ...args], {
					cwd,
					env: options?.env === undefined ? SAFE_ENV : { ...SAFE_ENV, ...options.env },
				})
				.pipe(
					Effect.map(
						(result) =>
							({
								exitCode: result.exitCode,
								text: result.stdout,
								stderr: result.stderr,
							}) satisfies Result,
					),
					Effect.mapError((cause) => new CommandError({ args: [...args], cause })),
				);

		const run = (cwd: string) => (args: ReadonlyArray<string>, options?: ExecOptions) =>
			execute(cwd)(args, options).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, text: "", stderr: "" })));

		const exec = Effect.fn("Git.exec")((directory: string, args: ReadonlyArray<string>, options?: ExecOptions) =>
			execute(directory)(args, options),
		);

		const revParse = Effect.fn("Git.revParse")(function* (directory: string, arg: RevParse) {
			const result = yield* run(directory)(["rev-parse", arg]);
			if (result.exitCode !== 0) return undefined;
			return resolvePath(directory, result.text);
		});

		const remote = Effect.fn("Git.remote")(function* (directory: string, name = "origin") {
			const result = yield* run(directory)(["remote", "get-url", name]);
			if (result.exitCode !== 0) return undefined;
			return result.text.trim() || undefined;
		});

		const roots = Effect.fn("Git.roots")(function* (directory: string) {
			const result = yield* run(directory)(["rev-list", "--max-parents=0", "HEAD"]);
			if (result.exitCode !== 0) return [];
			return result.text
				.split("\n")
				.map((item) => item.trim())
				.filter(Boolean)
				.toSorted();
		});

		const origin = Effect.fn("Git.origin")(function* (directory: string) {
			const result = yield* run(directory)(["config", "--get", "remote.origin.url"]);
			if (result.exitCode !== 0) return undefined;
			return result.text.trim() || undefined;
		});

		const head = Effect.fn("Git.head")(function* (directory: string) {
			const result = yield* run(directory)(["rev-parse", "HEAD"]);
			if (result.exitCode !== 0) return undefined;
			return result.text.trim() || undefined;
		});

		const dir = Effect.fn("Git.dir")(function* (directory: string) {
			const result = yield* revParse(directory, "--git-dir");
			return result === undefined ? undefined : AbsolutePath.make(result);
		});

		const branch = Effect.fn("Git.branch")(function* (directory: string) {
			const result = yield* run(directory)(["symbolic-ref", "--quiet", "--short", "HEAD"]);
			if (result.exitCode !== 0) return undefined;
			return result.text.trim() || undefined;
		});

		const remoteHead = Effect.fn("Git.remoteHead")(function* (directory: string) {
			const result = yield* run(directory)(["symbolic-ref", "refs/remotes/origin/HEAD"]);
			if (result.exitCode !== 0) return undefined;
			return result.text.trim().replace(/^refs\/remotes\//, "") || undefined;
		});

		// Fails unless git exits 0, with git's own words as the message.
		const operation = (
			name: OperationError["operation"],
			directory: string,
			args: ReadonlyArray<string>,
			options?: { readonly env?: Record<string, string> },
		) =>
			execute(directory)(args, options).pipe(
				Effect.mapError(
					(cause) =>
						new OperationError({ operation: name, directory, message: `Could not run git ${name}`, cause }),
				),
				Effect.flatMap((result) =>
					result.exitCode === 0
						? Effect.void
						: Effect.fail(
								new OperationError({
									operation: name,
									directory,
									message: result.stderr.trim() || result.text.trim() || `git ${name} failed`,
								}),
							),
				),
			);

		const validateBranchName = Effect.fn("Git.validateBranchName")(function* (directory: string, name: string) {
			const trimmed = name.trim();
			if (trimmed === "" || trimmed !== name || trimmed.startsWith("-")) {
				return yield* new OperationError({
					operation: "checkout",
					directory,
					message: `Invalid git branch name: '${name}'`,
				});
			}
			const checked = yield* execute(directory)(["check-ref-format", "--branch", trimmed], {
				env: { GIT_OPTIONAL_LOCKS: "0" },
			}).pipe(
				Effect.mapError(
					(cause) =>
						new OperationError({
							operation: "checkout",
							directory,
							message: `Could not validate branch name ${trimmed}`,
							cause,
						}),
				),
			);
			if (checked.exitCode !== 0) {
				return yield* new OperationError({
					operation: "checkout",
					directory,
					message: checked.stderr.trim() || `Invalid git branch name: ${trimmed}`,
				});
			}
		});

		const branches = Effect.fn("Git.branches")(function* (directory: string) {
			const readEnv = { env: { GIT_OPTIONAL_LOCKS: "0" } };
			const top = yield* revParse(directory, "--show-toplevel");
			if (top === undefined) {
				return { isRepo: false, dirty: false, branches: [] };
			}
			const [current, currentHead, originHead, statusRes, wtRes, refsRes] = yield* Effect.all([
				branch(top),
				head(top),
				remoteHead(top),
				run(top)(["status", "--porcelain"], readEnv),
				run(top)(["worktree", "list", "--porcelain"], readEnv),
				run(top)(
					[
						"for-each-ref",
						"--sort=-committerdate",
						"--format=%(refname)\t%(refname:short)\t%(objectname:short)\t%(HEAD)",
						"refs/heads",
						"refs/remotes",
					],
					readEnv,
				),
			]);
			const dirty = statusRes.exitCode === 0 && statusRes.text.trim().length > 0;
			const wtByBranch = new Map<string, AbsolutePath>();
			if (wtRes.exitCode === 0) {
				for (const wt of parsePorcelainWorktrees(top, wtRes.text)) {
					if (wt.branch !== undefined) wtByBranch.set(wt.branch, wt.location);
				}
			}

			const rawEntries: Array<{
				readonly name: string;
				readonly kind: "local" | "remote";
				readonly head: string;
				readonly current: boolean;
				readonly worktreePath?: AbsolutePath;
			}> = [];
			if (refsRes.exitCode === 0) {
				for (const line of refsRes.text.split("\n")) {
					if (!line.trim()) continue;
					const [refname, shortName, oid, headMark] = line.split("\t");
					if (!refname || !shortName || !oid) continue;
					if (refname.startsWith("refs/remotes/") && refname.endsWith("/HEAD")) continue;
					const kind: "local" | "remote" = refname.startsWith("refs/heads/") ? "local" : "remote";
					const wtPath = kind === "local" ? wtByBranch.get(shortName) : undefined;
					rawEntries.push({
						name: shortName,
						kind,
						head: oid,
						current: headMark === "*",
						...(wtPath === undefined ? {} : { worktreePath: wtPath }),
					});
				}
			}

			const localNames = new Set(rawEntries.filter((entry) => entry.kind === "local").map((entry) => entry.name));
			const defaultFromOrigin =
				originHead !== undefined && originHead.startsWith("origin/")
					? originHead.slice("origin/".length)
					: undefined;
			const defaultBranch =
				defaultFromOrigin ??
				(localNames.has("main")
					? "main"
					: localNames.has("master")
						? "master"
						: (current ?? rawEntries.find((entry) => entry.kind === "local")?.name));

			const entries: Array<BranchEntry> = rawEntries.map((entry) => ({
				...entry,
				isDefault:
					defaultBranch !== undefined &&
					(entry.name === defaultBranch ||
						(entry.kind === "remote" && originHead !== undefined && entry.name === originHead)),
			}));

			return {
				isRepo: true,
				...(current === undefined ? {} : { current }),
				...(currentHead === undefined ? {} : { head: currentHead }),
				...(defaultBranch === undefined ? {} : { defaultBranch }),
				dirty,
				branches: entries,
			} satisfies BranchesInfo;
		});

		const switchBranch = Effect.fn("Git.switchBranch")(function* (directory: string, input: SwitchBranchInput) {
			yield* validateBranchName(directory, input.branch);
			if (input.startPoint !== undefined && input.startPoint.startsWith("-")) {
				return yield* new OperationError({
					operation: "checkout",
					directory,
					message: `Invalid start point: '${input.startPoint}'`,
				});
			}
			const current = yield* branch(directory);
			if (current === input.branch && !input.create) return input.branch;

			const localRef = yield* run(directory)(["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`], {
				env: { GIT_OPTIONAL_LOCKS: "0" },
			});
			if (localRef.exitCode === 0) {
				if (input.create) {
					return yield* new OperationError({
						operation: "checkout",
						directory,
						message: `Branch '${input.branch}' already exists`,
					});
				}
				yield* operation("checkout", directory, ["switch", input.branch]);
				return input.branch;
			}

			if (input.create) {
				yield* operation("checkout", directory, [
					"switch",
					"-c",
					input.branch,
					...(input.startPoint === undefined ? [] : [input.startPoint]),
				]);
				return input.branch;
			}

			const qualifiedRemoteRef = yield* run(directory)(
				["show-ref", "--verify", "--quiet", `refs/remotes/${input.branch}`],
				{ env: { GIT_OPTIONAL_LOCKS: "0" } },
			);
			if (qualifiedRemoteRef.exitCode === 0) {
				yield* operation("checkout", directory, ["switch", "--track", "--", input.branch]);
				return (yield* branch(directory)) ?? input.branch;
			}

			const remoteRef = yield* run(directory)(
				["show-ref", "--verify", "--quiet", `refs/remotes/origin/${input.branch}`],
				{ env: { GIT_OPTIONAL_LOCKS: "0" } },
			);
			if (remoteRef.exitCode === 0) {
				yield* operation("checkout", directory, ["switch", "--track", "--", `origin/${input.branch}`]);
				return (yield* branch(directory)) ?? input.branch;
			}

			if (input.startPoint !== undefined) {
				yield* operation("checkout", directory, ["switch", "-c", input.branch, "--", input.startPoint]);
				return input.branch;
			}

			yield* operation("checkout", directory, ["switch", "--", input.branch]);
			return input.branch;
		});

		const worktreeStatus = Effect.fn("Git.worktreeStatus")(function* (directory: string, baseRef?: string) {
			const readEnv = { env: { GIT_OPTIONAL_LOCKS: "0" } };
			const statusRes = yield* run(directory)(["status", "--porcelain"], readEnv);
			if (statusRes.exitCode !== 0) {
				return {
					dirtyFiles: 0,
					untrackedFiles: 0,
					unpushedCommits: 0,
					error:
						statusRes.stderr.trim() ||
						statusRes.text.trim() ||
						"Could not inspect worktree git status. Pass force to remove anyway.",
				} satisfies WorktreeStatus;
			}
			let dirtyFiles = 0;
			let untrackedFiles = 0;
			for (const line of statusRes.text.split("\n")) {
				if (line.length < 2) continue;
				if (line.startsWith("??")) untrackedFiles += 1;
				else dirtyFiles += 1;
			}

			let unpushedCommits = 0;
			const upstream = yield* run(directory)(["rev-list", "--count", "@{upstream}..HEAD"], readEnv);
			if (upstream.exitCode === 0) {
				unpushedCommits = Number.parseInt(upstream.text.trim(), 10) || 0;
			} else {
				const current = yield* branch(directory);
				let compareRef = baseRef === "HEAD" ? undefined : baseRef;
				let explicitBase = compareRef !== undefined;
				if (compareRef === undefined && current !== undefined) {
					const stored = yield* run(directory)(
						["config", "--local", "--get", `branch.${current}.codework-base`],
						readEnv,
					);
					const value = stored.exitCode === 0 ? stored.text.trim() : "";
					if (value !== "" && value !== "HEAD") {
						compareRef = value;
						explicitBase = true;
					}
				}
				if (compareRef === undefined) {
					compareRef = yield* remoteHead(directory);
				}
				if (compareRef === undefined) {
					for (const candidate of ["main", "master"]) {
						const ok = yield* run(directory)(
							["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
							readEnv,
						);
						if (ok.exitCode === 0) {
							compareRef = candidate;
							break;
						}
					}
				}
				if (compareRef !== undefined) {
					const ahead = yield* run(directory)(["rev-list", "--count", `${compareRef}..HEAD`], readEnv);
					if (ahead.exitCode === 0) {
						unpushedCommits = Number.parseInt(ahead.text.trim(), 10) || 0;
					} else if (explicitBase) {
						return {
							dirtyFiles,
							untrackedFiles,
							unpushedCommits,
							error: `Cannot verify unpushed commits because base ref '${compareRef}' no longer exists. Pass force to remove anyway.`,
						} satisfies WorktreeStatus;
					}
				}
			}

			return { dirtyFiles, untrackedFiles, unpushedCommits } satisfies WorktreeStatus;
		});

		const init = Effect.fn("Git.init")((directory: string, options?: { readonly branch?: string }) =>
			operation("init", directory, ["init", ...(options?.branch ? [`--initial-branch=${options.branch}`] : [])]),
		);

		const clone = Effect.fn("Git.clone")((input: CloneInput) =>
			operation(
				"clone",
				path.dirname(input.target),
				[
					"clone",
					...(input.depth === undefined ? [] : ["--depth", String(input.depth)]),
					...(input.branch ? ["--branch", input.branch] : []),
					"--",
					input.remote,
					input.target,
				],
				input.env === undefined ? undefined : { env: input.env },
			),
		);

		const fetch = Effect.fn("Git.fetch")((directory: string) =>
			operation("fetch", directory, ["fetch", "--all", "--prune"]),
		);

		const fetchBranch = Effect.fn("Git.fetchBranch")((directory: string, branch: string) =>
			operation("fetch", directory, ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]),
		);

		const checkout = Effect.fn("Git.checkout")((directory: string, branch: string) =>
			operation("checkout", directory, ["checkout", "-B", branch, `origin/${branch}`]),
		);

		const reset = Effect.fn("Git.reset")((directory: string, target: string) =>
			operation("reset", directory, ["reset", "--hard", target]),
		);

		const push = Effect.fn("Git.push")(
			(input: {
				readonly directory: string;
				readonly refspec: string;
				readonly remote?: string;
				readonly env?: Record<string, string>;
			}) =>
				operation(
					"push",
					input.directory,
					["push", "--", input.remote ?? "origin", input.refspec],
					input.env === undefined ? undefined : { env: input.env },
				),
		);

		return Service.of({
			exec,
			revParse,
			remote,
			roots,
			origin,
			head,
			dir,
			branch,
			remoteHead,
			validateBranchName,
			branches,
			switchBranch,
			worktreeStatus,
			init,
			clone,
			fetch,
			fetchBranch,
			checkout,
			reset,
			push,
		});
	}),
);

/**
 * Run git inside the given sandbox — local, remote, or virtual. Every command
 * goes through the sandbox shell, so git never executes anywhere other than
 * where the caller's files live. Discovery and identity live in `repo/`,
 * worktree management in `worktree/`; this module is only the command runner.
 *
 * The sandbox must have a real `git` binary. A VFS-backed shell (`EnvBash`) has
 * builtins only, so commands there exit 127 and every probe reports nothing.
 */
export const layerWith = <E, RIn>(sandbox: Sandbox.Sandbox<E, RIn>) => layer.pipe(Layer.provide(sandbox));

export const defaultLayer = (rootPath: string) => layerWith(Sandbox.defaultLayer(rootPath));

/** Resolve a (possibly relative) git output path against `cwd`, trimming the trailing newline. */
export function resolvePath(cwd: string, value: string) {
	const trimmed = value.replace(/[\r\n]+$/, "");
	if (!trimmed) return cwd;
	if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
	return path.resolve(cwd, trimmed);
}
