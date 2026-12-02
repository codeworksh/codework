import { AbsolutePath } from "@codeworksh/schema/common";
import type { McpEdit, McpView } from "@codeworksh/schema/mcp";
import { ProjectCheckoutError, ProjectNotFoundError } from "@codeworksh/schema/project";
import { SessionNotFoundError } from "@codeworksh/schema/session";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { sessionId } from "../../../ids.ts";
import { writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

interface Target {
	readonly session: Option.Option<string>;
	readonly project: Option.Option<string>;
}

/** The layer a command addresses: This Session with --session, else Project Settings of --project or this directory. */
export const resolveTarget = Effect.fn("CLI.mcp.target")(function* (target: Target) {
	if (Option.isSome(target.session) && Option.isSome(target.project))
		return yield* new InvalidInputError({ message: "give --session or --project, not both" });
	if (Option.isSome(target.session)) {
		const id = yield* sessionId(target.session.value);
		return { payload: { sessionId: id }, label: () => `This Session (${id})` };
	}
	const label = (view: McpView) => `Project Settings (${view.projectId})`;
	if (Option.isSome(target.project)) return { payload: { projectId: target.project.value }, label };
	// The server maps the directory to its project, and creates none.
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const directory = AbsolutePath.make(yield* fs.realPath(path.resolve(".")));
	return { payload: { directory }, label };
});

const isSessionNotFound = Schema.is(SessionNotFoundError);
const isProjectNotFound = Schema.is(ProjectNotFoundError);
const isProjectCheckout = Schema.is(ProjectCheckoutError);

/** The server's typed refusals, said plainly. */
export const plainly = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.mapError((error) => {
			if (isSessionNotFound(error))
				return new InvalidInputError({ message: `no session ${error.sessionId} on this home's server` });
			if (isProjectNotFound(error))
				return new InvalidInputError({
					message: error.projectId.startsWith("/")
						? `${error.projectId} is in no project this home's server knows; start a session there, or pass --project <id>`
						: `no project ${error.projectId} on this home's server`,
				});
			if (isProjectCheckout(error))
				return new InvalidInputError({
					message: `project ${error.projectId} has no checkout on this home's machine`,
				});
			return error;
		}),
	);

const done = (edit: McpEdit, label: string) => {
	switch (edit._tag) {
		case "switch":
			return `Switched ${edit.slot} ${edit.on ? "on" : "off"} in ${label}.`;
		case "add":
			return `Attached ${edit.connector}${edit.connection === undefined ? "" : ` on ${edit.connection}`} in ${label}.`;
		case "remove":
			return `Detached ${edit.connector} from ${label}.`;
		case "account":
			return `${edit.connector} runs on ${edit.connection} in ${label}.`;
		case "reset":
			return `Reset ${edit.slot} in ${label}.`;
	}
};

/** One `mcp.edit` on this home's server; the server checks it against the layers below. */
const edit = <I extends Target & { readonly server: Option.Option<string> }>(
	name: string,
	change: (input: I) => McpEdit,
) =>
	Effect.fn(`CLI.mcp.${name}`)(function* (input: I) {
		const program = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const target = yield* resolveTarget(input);
			const one = change(input);
			const view = yield* plainly(rpc["mcp.edit"]({ ...target.payload, edit: one }));
			yield* writeOut(`${done(one, target.label(view))}\n`);
		});
		return yield* program.pipe(Service.connect(Option.getOrUndefined(input.server)), Effect.catch(reportFailure));
	});

const commands = Cmd.commands.mcp.commands;

export const off = Runtime.handler(
	commands.off,
	edit("off", ({ slot }) => ({ _tag: "switch", slot, on: false })),
);
export const on = Runtime.handler(
	commands.on,
	edit("on", ({ slot }) => ({ _tag: "switch", slot, on: true })),
);
export const attach = Runtime.handler(
	commands.attach,
	edit("attach", ({ connector, account }) => ({
		_tag: "add",
		connector,
		...(Option.isSome(account) ? { connection: account.value } : {}),
	})),
);
export const detach = Runtime.handler(
	commands.detach,
	edit("detach", ({ connector }) => ({ _tag: "remove", connector })),
);
export const account = Runtime.handler(
	commands.account,
	edit("account", ({ connector, uid }) => ({ _tag: "account", connector, connection: uid })),
);
export const reset = Runtime.handler(
	commands.reset,
	edit("reset", ({ slot }) => ({ _tag: "reset", slot })),
);
