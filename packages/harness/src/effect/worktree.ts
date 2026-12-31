import {
	WorktreeError,
	type WorktreeCreateSpec,
	type WorktreeCreated,
	type WorktreeEntry,
} from "@codeworksh/schema/worktree";
import { Clock, DateTime, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import * as Control from "../control.ts";
import * as DaemonHost from "../daemon/host.ts";
import * as TerminalManager from "../terminal/manager.ts";
import { SpaceRow } from "../db/schema.sql.ts";
import * as Store from "../db/store.ts";
import * as Git from "../git/git.ts";
import * as Global from "../global.ts";
import { DirectoryNotFoundError, NotDirectoryError } from "../location/error.ts";
import * as Project from "../project/project.ts";
import { ProjectSchema } from "../project/schema.ts";
import * as Repo from "../repo/repo.ts";
import type { RepoSchema } from "../repo/schema.ts";
import * as SandboxController from "../sandbox/control.ts";
import { SandboxNotFoundError } from "../sandbox/errors.ts";
import { SandboxInstance } from "../sandbox/instance.ts";
import { SandboxIO } from "../sandbox/io.ts";
import { AbsolutePath } from "../schema.ts";
import * as SessionStore from "../session/session.ts";
import * as Settings from "../settings/settings.ts";
import * as Space from "../space/space.ts";
import type { SpaceInfo } from "./sync.ts";
import * as ThreadSchema from "../thread/schema.ts";
import * as Thread from "../thread/thread.ts";
import { expandTilde } from "../util/home.ts";
import { posix as path } from "../util/posix.ts";
import { projectFolderName } from "../worktree/naming.ts";
import * as WorktreeService from "../worktree/worktree.ts";
import type { Info as SandboxInfo } from "./sandbox.ts";

export { WorktreeError };

const gitLayer = Project.layer.pipe(
	Layer.provideMerge(Layer.mergeAll(Repo.layer, WorktreeService.layer, Space.layer)),
	Layer.provideMerge(Git.layer),
);

const spaceRemoveLocks = new Map<string, { readonly sem: Semaphore.Semaphore; waiters: number }>();

const withSpaceRemoveLock = <A, E, R>(spaceId: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	Effect.suspend(() => {
		let entry = spaceRemoveLocks.get(spaceId);
		if (entry === undefined) {
			entry = { sem: Semaphore.makeUnsafe(1), waiters: 0 };
			spaceRemoveLocks.set(spaceId, entry);
		}
		entry.waiters += 1;
		return entry.sem
			.withPermits(1)(effect)
			.pipe(
				Effect.ensuring(
					Effect.sync(() => {
						entry.waiters -= 1;
						if (entry.waiters === 0 && spaceRemoveLocks.get(spaceId) === entry) {
							spaceRemoveLocks.delete(spaceId);
						}
					}),
				),
			);
	});

/**
 * True if any currently active or open thread runs in `spaceId`, respecting per-thread
 * `agent.placement` overrides as well as session default spaces.
 */
export const isSpaceInUse = Effect.fn("Worktree.isSpaceInUse")(function* (spaceId: string) {
	const control = yield* Control.Service;
	const threads = yield* Thread.Service;
	const sessions = yield* SessionStore.Service;
	const active = yield* control.active;
	const open = yield* threads.open;
	const ids = new Set<ThreadSchema.ID>([...active, ...open.map((row) => ThreadSchema.ID.make(row.id))]);
	for (const threadId of ids) {
		const placement = yield* sessions.placement(threadId);
		if (Option.isSome(placement) && placement.value.space.id === spaceId) return true;
	}
	return false;
});

/**
 * Resolve the parent directory where a project's worktrees live:
 * - Remote sandboxes (`env !== local`): sandbox-local sibling directory next to `repo.directory` (never a host path).
 * - Local host:
 *   1. User-specified `settings.worktree.directory` (if non-empty)
 *   2. `<home>/worktrees`
 *   Each appends `<project-slug>-<hash6>` so projects never collide.
 */
export const resolveRootDir = (input: {
	readonly env: SandboxInstance.ID;
	readonly repoDir: string;
	readonly project: { readonly id: string; readonly name: string };
	readonly configuredDir?: string;
	readonly global: Global.Interface;
}): AbsolutePath => {
	const folder = projectFolderName(input.project.name, input.project.id);
	if (input.env !== SandboxInstance.ID.local) {
		const parent = path.dirname(input.repoDir);
		const base =
			parent === "/" || parent === "" ? "/tmp/codework-worktrees" : path.join(parent, ".codework-worktrees");
		return AbsolutePath.make(path.join(base, folder));
	}
	const configured = input.configuredDir?.trim() ?? "";
	const base =
		configured !== "" ? path.resolve(input.global.home, expandTilde(configured, path)) : input.global.worktrees;
	return AbsolutePath.make(path.join(base, folder));
};

const verifyDirectory = Effect.fnUntraced(function* (directory: string, env: SandboxInstance.ID) {
	const fs = yield* SandboxIO.FileSystem;
	const exists = yield* fs.exists(directory).pipe(Effect.orDie);
	if (!exists)
		return yield* new DirectoryNotFoundError({ directory: AbsolutePath.make(directory), sandboxInstanceId: env });
	const stat = yield* fs.stat(directory).pipe(Effect.orDie);
	if (!stat.isDirectory)
		return yield* new NotDirectoryError({ directory: AbsolutePath.make(directory), sandboxInstanceId: env });
	return AbsolutePath.make(yield* fs.realpath(directory).pipe(Effect.orDie));
});

export interface BranchesInput {
	readonly directory: string;
	readonly sandbox?: SandboxInfo;
}

export const branches = Effect.fn("Worktree.branches")(function* (input: BranchesInput) {
	const sandboxes = yield* SandboxController.Controller;
	const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;
	return yield* sandboxes.withMount(
		sandboxId,
		Effect.gen(function* () {
			const realDir = yield* verifyDirectory(input.directory, sandboxId);
			const git = yield* Git.Service;
			return yield* git.branches(realDir);
		}).pipe(Effect.provide(Git.layer)),
		{ cwd: input.directory },
	);
});

export interface CheckoutInput {
	readonly directory: string;
	readonly branch: string;
	readonly create?: boolean;
	readonly startPoint?: string;
	readonly sandbox?: SandboxInfo;
}

export const checkout = Effect.fn("Worktree.checkout")(function* (input: CheckoutInput) {
	const sandboxes = yield* SandboxController.Controller;
	const daemonHost = yield* Effect.serviceOption(DaemonHost.Service);
	const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;

	const switched = yield* sandboxes.withMount(
		sandboxId,
		Effect.gen(function* () {
			const realDir = yield* verifyDirectory(input.directory, sandboxId);
			const repos = yield* Repo.Service;
			const git = yield* Git.Service;
			const repo = yield* repos.find(realDir);
			if (repo === undefined) {
				return yield* new WorktreeError({
					operation: "checkout",
					directory: realDir,
					message: "Directory is not inside a git repository.",
				});
			}
			const spaceId = Space.id(sandboxId, repo.directory);
			if (yield* isSpaceInUse(spaceId)) {
				return yield* new WorktreeError({
					operation: "checkout",
					directory: repo.directory,
					inUse: true,
					message: "Cannot switch branches while an agent thread is actively running in this checkout.",
				});
			}
			const branch = yield* git
				.switchBranch(repo.directory, {
					branch: input.branch,
					...(input.create === undefined ? {} : { create: input.create }),
					...(input.startPoint === undefined ? {} : { startPoint: input.startPoint }),
				})
				.pipe(
					Effect.mapError(
						(err) =>
							new WorktreeError({
								operation: "checkout",
								directory: repo.directory,
								message: err.message,
							}),
					),
				);
			return { branch, spaceId };
		}).pipe(Effect.provide(Layer.provideMerge(Repo.layer, Git.layer))),
		{ cwd: input.directory },
	);

	if (Option.isSome(daemonHost)) {
		yield* daemonHost.value.refreshSpace(switched.spaceId);
	}
	return { branch: switched.branch };
});

export interface ListInput {
	readonly projectId?: string;
	readonly directory?: string;
	readonly sandbox?: SandboxInfo;
}

export const list = Effect.fn("Worktree.list")(function* (input: ListInput) {
	const sandboxes = yield* SandboxController.Controller;
	const sql = yield* SqlClient.SqlClient;
	const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;

	let targetDir = input.directory;
	if (targetDir === undefined && input.projectId !== undefined) {
		targetDir = yield* Project.primaryCheckout(input.projectId, sandboxId);
		if (targetDir === undefined) return [] as ReadonlyArray<WorktreeEntry>;
	}
	if (targetDir === undefined) {
		return yield* new WorktreeError({
			operation: "list",
			message: "Either `projectId` or `directory` must be provided to list worktrees.",
		});
	}

	const entries = yield* sandboxes.withMount(
		sandboxId,
		Effect.gen(function* () {
			const realDir = yield* verifyDirectory(targetDir, sandboxId);
			const repos = yield* Repo.Service;
			const wt = yield* WorktreeService.Service;
			const repo = yield* repos.find(realDir);
			if (repo === undefined) return [] as ReadonlyArray<WorktreeService.Entry>;
			return yield* wt.list(repo);
		}).pipe(Effect.provide(Layer.provideMerge(Layer.mergeAll(Repo.layer, WorktreeService.layer), Git.layer))),
		{ cwd: targetDir },
	);

	if (entries.length === 0) return [] as ReadonlyArray<WorktreeEntry>;

	const envColumn = SandboxInstance.toColumn(sandboxId);
	const spaceRows = yield* sql<{ id: string; location: string }>`
		SELECT id, location FROM space WHERE env IS ${envColumn} AND status = 'active'
	`.pipe(Effect.orDie);
	const spaceByLocation = new Map(spaceRows.map((row) => [row.location, row.id]));

	const linkedSessions = yield* sql<{ space: string; session: string }>`
		SELECT s.space_id AS space, s.id AS session
		FROM session s
		JOIN space sp ON sp.id = s.space_id
		WHERE sp.env IS ${envColumn} AND sp.status = 'active'
		UNION
		SELECT json_extract(r.value, '$.placement.spaceId') AS space, d.session_id AS session
		FROM document d
		JOIN session s ON s.id = d.session_id
		JOIN revision r ON r.document_id = d.id
		JOIN space sp ON sp.id = json_extract(r.value, '$.placement.spaceId')
		WHERE d.kind = 'agent'
			AND d.retired_seq IS NULL
			AND r.seq = (SELECT MAX(r2.seq) FROM revision r2 WHERE r2.document_id = d.id)
			AND json_extract(r.value, '$.placement.spaceId') IS NOT NULL
			AND sp.env IS ${envColumn}
			AND sp.status = 'active'
	`.pipe(Effect.orDie);
	const sessionCountBySpace = new Map<string, number>();
	for (const row of linkedSessions) {
		sessionCountBySpace.set(row.space, (sessionCountBySpace.get(row.space) ?? 0) + 1);
	}

	return entries.map((entry): WorktreeEntry => {
		const spaceId = spaceByLocation.get(entry.location);
		return {
			...(spaceId === undefined ? {} : { spaceId }),
			location: entry.location,
			main: entry.main,
			...(entry.branch === undefined ? {} : { branch: entry.branch }),
			...(entry.head === undefined ? {} : { head: entry.head }),
			locked: entry.locked,
			prunable: entry.prunable,
			sessionCount: spaceId === undefined ? 0 : (sessionCountBySpace.get(spaceId) ?? 0),
		};
	});
});

export interface RefreshInput {
	readonly projectId?: string;
	readonly directory?: string;
	readonly sandbox?: SandboxInfo;
}

const toSpaceInfo = (row: SpaceRow): SpaceInfo => {
	const env = Option.getOrUndefined(row.env);
	return {
		id: row.id,
		projectId: row.projectId,
		location: row.location,
		kind: row.kind,
		...(env === undefined ? {} : { env }),
		status: row.status,
		createdAt: DateTime.toEpochMillis(row.createdAt),
		updatedAt: DateTime.toEpochMillis(row.updatedAt),
	};
};

export const refresh = Effect.fn("Worktree.refresh")(function* (input: RefreshInput) {
	const sandboxes = yield* SandboxController.Controller;
	const sql = yield* SqlClient.SqlClient;
	const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;
	const envColumn = SandboxInstance.toColumn(sandboxId);

	const activeSpaces = SqlSchema.findAll({
		Request: Schema.Struct({ projectId: Schema.String, env: Schema.NullOr(Schema.String) }),
		Result: SpaceRow,
		execute: ({ projectId, env }) => sql`
			SELECT * FROM space WHERE project_id = ${projectId} AND env IS ${env} AND status = 'active' ORDER BY location
		`,
	});

	// Never wake a stopped remote sandbox just to refresh worktrees.
	if (sandboxId !== SandboxInstance.ID.local) {
		const info = yield* sandboxes.get(sandboxId);
		if (Option.isNone(info)) {
			return yield* new SandboxNotFoundError({ id: sandboxId });
		}
		if (info.value.status !== "online") {
			if (input.projectId === undefined) return { spaces: [] as ReadonlyArray<SpaceInfo> };
			const rows = yield* activeSpaces({ projectId: input.projectId, env: envColumn }).pipe(Effect.orDie);
			return { spaces: rows.map(toSpaceInfo) };
		}
	}

	let targetDir = input.directory;
	let projectId = input.projectId;
	if (targetDir === undefined && projectId !== undefined) {
		targetDir = yield* Project.primaryCheckout(projectId, sandboxId);
	}
	if (targetDir === undefined) {
		if (projectId === undefined) {
			return yield* new WorktreeError({
				operation: "refresh",
				message: "Either `projectId` or `directory` must be provided to refresh worktrees.",
			});
		}
		const rows = yield* activeSpaces({ projectId, env: envColumn }).pipe(Effect.orDie);
		if (rows.length === 0) return { spaces: [] as ReadonlyArray<SpaceInfo> };
		targetDir = rows[0]!.location;
	}

	const resolvedProjectId = yield* sandboxes.withMount(
		sandboxId,
		Effect.gen(function* () {
			const fs = yield* SandboxIO.FileSystem;
			const projects = yield* Project.Service;
			const spaceSvc = yield* Space.Service;
			let pid = projectId;
			if (yield* fs.exists(targetDir).pipe(Effect.orElseSucceed(() => false))) {
				const resolved = yield* projects.resolveOrCreate(AbsolutePath.make(targetDir));
				pid = resolved.project.id;
			}
			if (pid === undefined) {
				return yield* new DirectoryNotFoundError({
					directory: AbsolutePath.make(targetDir),
					sandboxInstanceId: sandboxId,
				});
			}
			yield* spaceSvc.refresh(ProjectSchema.ID.make(pid));
			return pid;
		}).pipe(Effect.provide(gitLayer)),
		{ cwd: path.dirname(targetDir) },
	);

	const rows = yield* activeSpaces({ projectId: resolvedProjectId, env: envColumn }).pipe(Effect.orDie);
	return { spaces: rows.map(toSpaceInfo) };
});

export interface CreateInput extends WorktreeCreateSpec {
	readonly directory: string;
	readonly hostDir?: string;
	readonly sandbox?: SandboxInfo;
	readonly project?: { readonly name: string };
}

export interface CreatedInternal extends WorktreeCreated {
	readonly branchCreated: boolean;
	readonly repo: RepoSchema.Info;
	readonly primaryDirectory: AbsolutePath;
}

export const create = Effect.fn("Worktree.create")(function* (input: CreateInput) {
	const sandboxes = yield* SandboxController.Controller;
	const settingsSvc = yield* Settings.Service;
	const global = yield* Global.Service;
	const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;

	// Settings are discovered from hostDir (or directory when local and hostDir is omitted).
	const settingsHostDir = input.hostDir ?? (sandboxId === SandboxInstance.ID.local ? input.directory : undefined);
	const settings = yield* settingsSvc.load(settingsHostDir);

	return yield* sandboxes.withMount(
		sandboxId,
		Effect.gen(function* () {
			const projects = yield* Project.Service;
			const repos = yield* Repo.Service;
			const wt = yield* WorktreeService.Service;

			const source = yield* projects.resolveOrCreate(
				AbsolutePath.make(input.directory),
				input.project === undefined ? undefined : { name: input.project.name },
			);
			const repo = yield* repos.find(source.directory);
			if (repo === undefined) {
				return yield* new WorktreeError({
					operation: "create",
					directory: source.directory,
					message: "Directory is not inside a git repository.",
				});
			}

			// Anchor remote worktree root and `.worktreeinclude` copy on the main checkout when
			// `input.directory` is itself a linked worktree.
			const entries = yield* wt
				.list(repo)
				.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<WorktreeService.Entry>));
			const mainEntry = entries.find((entry) => entry.main);
			const anchorDir = mainEntry?.location ?? repo.directory;

			const rootDir = resolveRootDir({
				env: sandboxId,
				repoDir: anchorDir,
				project: source.project,
				...(settings.worktree.directory === undefined ? {} : { configuredDir: settings.worktree.directory }),
				global,
			});

			const created = yield* wt.create({
				repo,
				rootDir,
				copyFrom: anchorDir,
				...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
				defaultBaseRef: settings.worktree.baseRef,
				...(input.branch === undefined ? {} : { branch: input.branch }),
				...(input.name === undefined ? {} : { name: input.name }),
				branchPrefix: settings.worktree.branchPrefix,
				...(input.startFromRemote === undefined ? {} : { startFromRemote: input.startFromRemote }),
				...(input.attachExisting === undefined ? {} : { attachExisting: input.attachExisting }),
				include: settings.worktree.include,
				setup: settings.worktree.setup,
			});

			const rollbackRegistered = Effect.uninterruptible(
				wt
					.safeRemove({
						repo,
						directory: created.directory,
						force: true,
						deleteBranch: created.branchCreated,
						worktreeName: created.name,
						...(created.baseRef === undefined ? {} : { baseRef: created.baseRef }),
					})
					.pipe(Effect.ignore),
			);

			const registered = yield* projects
				.resolveOrCreate(created.directory, input.project === undefined ? undefined : { name: input.project.name })
				.pipe(
					Effect.tapError(() => rollbackRegistered),
					Effect.onInterrupt(() => rollbackRegistered),
				);

			return {
				spaceId: registered.space.id,
				projectId: registered.project.id,
				directory: created.directory,
				name: created.name,
				...(created.branch === undefined ? {} : { branch: created.branch }),
				...(created.baseRef === undefined ? {} : { baseRef: created.baseRef }),
				branchCreated: created.branchCreated,
				repo,
				primaryDirectory: anchorDir,
			} satisfies CreatedInternal;
		}).pipe(Effect.provide(gitLayer)),
		{ cwd: input.directory },
	);
});

/** Force-clean a freshly created worktree on session/relink/fork rollback. Best-effort. */
export const rollback = Effect.fn("Worktree.rollback")(function* (input: {
	readonly sandbox?: SandboxInfo;
	readonly created: CreatedInternal;
}) {
	const sandboxes = yield* SandboxController.Controller;
	const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;
	yield* sandboxes
		.withMount(
			sandboxId,
			Effect.gen(function* () {
				const wt = yield* WorktreeService.Service;
				const spaceSvc = yield* Space.Service;
				yield* wt
					.safeRemove({
						repo: input.created.repo,
						directory: input.created.directory,
						force: true,
						deleteBranch: input.created.branchCreated,
						worktreeName: input.created.name,
						...(input.created.baseRef === undefined ? {} : { baseRef: input.created.baseRef }),
					})
					.pipe(Effect.ignore);
				yield* spaceSvc.refresh(ProjectSchema.ID.make(input.created.projectId)).pipe(Effect.ignore);
			}).pipe(Effect.provide(gitLayer)),
			{ cwd: input.created.primaryDirectory },
		)
		.pipe(Effect.ignore);
});

export interface RemoveInput {
	readonly spaceId?: string;
	readonly directory?: string;
	readonly force?: boolean;
	readonly deleteBranch?: boolean;
	readonly sandbox?: SandboxInfo;
}

export const remove = Effect.fn("Worktree.remove")(function* (input: RemoveInput) {
	const sql = yield* SqlClient.SqlClient;
	const store = yield* Store.Service;
	const sandboxes = yield* SandboxController.Controller;
	const settingsSvc = yield* Settings.Service;
	const daemonHost = yield* Effect.serviceOption(DaemonHost.Service);
	const terminalManager = yield* Effect.serviceOption(TerminalManager.Service);

	const findSpaceById = SqlSchema.findOneOption({
		Request: Schema.String,
		Result: SpaceRow,
		execute: (id) => sql`SELECT * FROM space WHERE id = ${id}`,
	});
	const findSpaceByLocation = SqlSchema.findOneOption({
		Request: Schema.Struct({ location: Schema.String, env: Schema.NullOr(Schema.String) }),
		Result: SpaceRow,
		execute: ({ location, env }) => sql`SELECT * FROM space WHERE location = ${location} AND env IS ${env}`,
	});

	let row: SpaceRow | undefined;
	if (input.spaceId !== undefined) {
		row = Option.getOrUndefined(yield* findSpaceById(input.spaceId).pipe(Effect.orDie));
	} else if (input.directory !== undefined) {
		const sandboxId = input.sandbox?.id ?? SandboxInstance.ID.local;
		const envColumn = SandboxInstance.toColumn(sandboxId);
		const normalized = path.normalize(input.directory);
		row = Option.getOrUndefined(
			yield* findSpaceByLocation({ location: normalized, env: envColumn }).pipe(Effect.orDie),
		);
		if (row === undefined && sandboxId === SandboxInstance.ID.local) {
			// Try resolving symlinked paths (e.g. /var -> /private/var on macOS).
			const resolved = yield* sandboxes
				.withMount(
					sandboxId,
					Effect.gen(function* () {
						const fs = yield* SandboxIO.FileSystem;
						return yield* fs.realpath(normalized).pipe(Effect.orElseSucceed(() => normalized));
					}),
				)
				.pipe(Effect.orElseSucceed(() => normalized));
			if (resolved !== normalized) {
				row = Option.getOrUndefined(
					yield* findSpaceByLocation({ location: resolved, env: envColumn }).pipe(Effect.orDie),
				);
			}
		}
	} else {
		return yield* new WorktreeError({
			operation: "remove",
			message: "Either `spaceId` or `directory` must be provided to remove a worktree.",
		});
	}

	if (row === undefined) {
		return yield* new WorktreeError({
			operation: "remove",
			...(input.directory === undefined ? {} : { directory: AbsolutePath.make(input.directory) }),
			message:
				input.spaceId !== undefined
					? `Worktree space '${input.spaceId}' not found.`
					: `No registered worktree found at ${input.directory}.`,
		});
	}

	const space = Space.fromRow(row);
	if (space.kind !== "linked") {
		return yield* new WorktreeError({
			operation: "remove",
			directory: space.location,
			message: `Cannot remove space '${space.id}' (kind: ${space.kind}): only linked git worktrees can be removed.`,
		});
	}

	return yield* withSpaceRemoveLock(
		space.id,
		Effect.gen(function* () {
			const freshRow = Option.getOrUndefined(yield* findSpaceById(space.id).pipe(Effect.orDie));
			if (freshRow === undefined || freshRow.status !== "active") {
				return yield* new WorktreeError({
					operation: "remove",
					directory: space.location,
					message: `Worktree space '${space.id}' is no longer active.`,
				});
			}
			const current = Space.fromRow(freshRow);
			if (current.kind !== "linked") {
				return yield* new WorktreeError({
					operation: "remove",
					directory: current.location,
					message: `Cannot remove space '${current.id}' (kind: ${current.kind}): only linked git worktrees can be removed.`,
				});
			}

			if (yield* isSpaceInUse(current.id)) {
				return yield* new WorktreeError({
					operation: "remove",
					directory: current.location,
					inUse: true,
					message: "Cannot remove a worktree while an agent thread is actively running in it.",
				});
			}

			// Read archive script from user + project settings (when host checkout is known).
			const hostMain = yield* Project.mainCheckout(current.projectId).pipe(Effect.orElseSucceed(() => undefined));
			const settings = yield* settingsSvc.load(hostMain);

			const envPrimary = yield* Project.primaryCheckout(current.projectId, current.env).pipe(
				Effect.orElseSucceed(() => undefined),
			);
			const mountCwd = envPrimary ?? path.dirname(current.location);

			const result = yield* sandboxes.withMount(
				current.env,
				Effect.gen(function* () {
					const fs = yield* SandboxIO.FileSystem;
					const repos = yield* Repo.Service;
					const wt = yield* WorktreeService.Service;
					const spaceSvc = yield* Space.Service;

					let repo: RepoSchema.Info | undefined;
					if (envPrimary !== undefined && (yield* fs.exists(envPrimary).pipe(Effect.orElseSucceed(() => false)))) {
						repo = yield* repos.find(AbsolutePath.make(envPrimary));
					}
					if (repo === undefined) {
						const locLstat =
							fs.lstat === undefined
								? undefined
								: yield* fs.lstat(current.location).pipe(Effect.orElseSucceed(() => undefined));
						const safeToProbe = locLstat === undefined ? true : !locLstat.isSymbolicLink && locLstat.isDirectory;
						if (safeToProbe && (yield* fs.exists(current.location).pipe(Effect.orElseSucceed(() => false)))) {
							repo = yield* repos.find(current.location);
						}
					}

					const removeInput: WorktreeService.SafeRemoveInput = {
						...(repo === undefined ? {} : { repo }),
						directory: current.location,
						...(input.force === undefined ? {} : { force: input.force }),
						...(input.deleteBranch === undefined ? {} : { deleteBranch: input.deleteBranch }),
						archiveScript: settings.worktree.archive,
					};

					// Run non-destructive pre-flight checks BEFORE stopping live daemons/terminals so a
					// `forceRequired` refusal on a dirty/locked/missing-repo worktree leaves them untouched.
					yield* wt.checkRemove(removeInput);

					// Re-check in-use right before committing to teardown, then mark the space archived
					// inside the `ensuring(spaceSvc.refresh)` region so no interrupt can strand an intact
					// directory in `'archived'`.
					if (yield* isSpaceInUse(current.id)) {
						return yield* new WorktreeError({
							operation: "remove",
							directory: current.location,
							inUse: true,
							message: "Cannot remove a worktree while an agent thread is actively running in it.",
						});
					}

					return yield* Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis;
						yield* store
							.write(
								Effect.gen(function* () {
									const rev = yield* store.rev;
									yield* sql`UPDATE space SET status = 'archived', updated_at = ${now}, rev = ${rev} WHERE id = ${current.id}`;
								}),
							)
							.pipe(Effect.orDie);
						if (Option.isSome(daemonHost)) {
							yield* daemonHost.value.stopSpace(current.id);
						}
						if (Option.isSome(terminalManager)) {
							yield* terminalManager.value.stopSpace(current.id);
						}
						return yield* wt.safeRemove(removeInput);
					}).pipe(Effect.ensuring(spaceSvc.refresh(current.projectId).pipe(Effect.ignore)));
				}).pipe(Effect.provide(gitLayer)),
				{ cwd: mountCwd },
			);

			return { removed: result.removed };
		}),
	);
});
