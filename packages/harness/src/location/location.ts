import { Effect, Layer } from "effect";
import * as Git from "../git/git.ts";
import * as Project from "../project/project.ts";
import * as Repo from "../repo/repo.ts";
import { SandboxIO } from "../sandbox/io.ts";
import { AbsolutePath } from "../schema.ts";
import * as Space from "../space/space.ts";
import * as Worktree from "../worktree/worktree.ts";
import { Service } from "@codeworksh/plugin/location";
import { Info } from "@codeworksh/schema/location";

/**
 * Where work happens: a directory inside a space.
 *
 * The shape (`Info`) lives in `@codeworksh/schema` and the service tag in `@codeworksh/plugin`,
 * because a resolved `Info` is on every plugin context and `Service` is half of a plugin's `Mount`.
 * Resolving one needs Project, Space, Repo, Worktree and Git, so the layers stay here.
 */
export { DirectoryNotFoundError, type Error, Info, NotDirectoryError } from "@codeworksh/schema/location";
export { type Interface, Service } from "@codeworksh/plugin/location";

// `SandboxIO.Current` in the requirements is what makes "mount first" a
// type-level fact rather than a convention: this Layer cannot be built outside a
// mount, so there is never a Location without one underneath.
export const layer = (options?: Project.ResolveOptions) =>
	Layer.effect(
		Service,
		Effect.gen(function* () {
			const instance = yield* SandboxIO.Current;
			const directory = AbsolutePath.make(instance.cwd);
			const project = yield* Project.Service;
			const resolved = yield* project.resolveOrCreate(directory, options);
			return Service.of(
				new Info({ directory: resolved.directory, space: resolved.space, project: resolved.project }),
			);
		}),
	);

/**
 * `layer` with the whole resolution stack (Project, Space, Repo, Worktree, Git)
 * folded in. What remains is exactly the mount and the database — for callers
 * that already hold both, such as the runner and `Session.create`.
 */
export const layerMounted = (options?: Project.ResolveOptions) =>
	layer(options).pipe(
		Layer.provide(
			Project.layer.pipe(
				Layer.provide(Layer.mergeAll(Repo.layer, Worktree.layer, Space.layer)),
				Layer.provide(Git.layer),
			),
		),
	);
