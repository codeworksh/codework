import { AbsolutePath } from "@codeworksh/schema/common";
import type * as Mirror from "@codeworksh/schema/host";
import { Codework as Client } from "@codeworksh/widget/backend";
import { Effect, Predicate, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Changes from "./changes.ts";
import * as Files from "./files.ts";
import * as Terminal from "./terminal.ts";
import * as Cli from "./cli.ts";
import { SessionID } from "@codeworksh/schema/ids";
import * as Codework from "./codework.ts";
import {
	type CliAction,
	CodeworkUnavailable,
	Contract,
	DesktopConnectorError,
	HostError,
	LOCAL_SERVER,
	McpRefused,
	ModelsError,
	type OAuthRunEvent,
	ProjectError,
	type ServerAdd,
	ServersError,
	SettingsConflict,
	SettingsError,
	type ServerUpdate,
	syncTopics,
	WorktreeError,
} from "@codeworksh/contract";
import * as Dock from "./dock.ts";
import * as Event from "./event.ts";
import * as Health from "./health.ts";
import * as Kv from "./kv.ts";
import * as Metrics from "./metrics.ts";
import * as Migrator from "./migrator.ts";
import { acquireLoopback } from "./oauth-loopback.ts";
import * as Prefs from "./prefs.ts";
import * as Reads from "./reads.ts";
import * as Skills from "./skills.ts";
import * as Servers from "./servers.ts";
import * as Sync from "./sync.ts";
import * as Tabs from "./tabs.ts";
import * as Tracking from "./tracking.ts";
import * as UiMcp from "./uimcp.ts";

type SettingsRefusal =
	| Mirror.SettingsError
	| Mirror.SettingsConflictError
	| Mirror.ProjectNotFoundError
	| Mirror.ProjectCheckoutError;

const refusals: ReadonlyArray<string> = [
	"SettingsError",
	"SettingsConflictError",
	"ProjectNotFoundError",
	"ProjectCheckoutError",
];
const isRefusal = (error: unknown): error is SettingsRefusal =>
	Predicate.hasProperty(error, "_tag") && refusals.includes(error._tag as string);

/** Project Settings by `projectId`, or This Session by `sessionId`. */
const mcpTarget = (projectId: string | undefined, sessionId: string | undefined) => ({
	...(projectId === undefined ? {} : { projectId }),
	...(sessionId === undefined ? {} : { sessionId: SessionID.make(sessionId) }),
});

const refusal = (error: SettingsRefusal) => {
	switch (error._tag) {
		case "SettingsError":
			return new SettingsError({ path: error.path, message: error.detail });
		case "SettingsConflictError":
			return new SettingsConflict({ path: error.path });
		case "ProjectNotFoundError":
			return new ProjectError({ message: "This project is no longer on its server." });
		case "ProjectCheckoutError":
			return new ProjectError({ message: "This project has no folder on its server." });
	}
};

export const layer = Contract.Api.toLayer(
	Effect.gen(function* () {
		const tabs = yield* Tabs.handlers;
		const dock = yield* Dock.handlers;
		const prefs = yield* Prefs.handlers;
		const tracking = yield* Tracking.handlers;
		const events = yield* Event.Service;
		const kv = yield* Kv.Service;
		const servers = yield* Servers.Service;
		const health = yield* Health.Service;
		const migrator = yield* Migrator.Service;
		const sync = yield* Sync.Service;
		const uiMcp = yield* UiMcp.Service;
		const sql = yield* SqlClient.SqlClient;
		// A failed call is the first sign the default server went down.
		const call = <A, E>(use: Parameters<typeof Codework.call<A, E>>[0], options?: Codework.CallOptions) =>
			Codework.call(use, options).pipe(Effect.tapError(() => health.poke));
		const callHost = <A, E>(use: Parameters<typeof Codework.callHost<A, E>>[0], options?: Codework.CallOptions) =>
			Codework.callHost(use, options).pipe(
				Effect.tapError((error) => (error._tag === "Server.CodeworkUnavailable" ? health.poke : Effect.void)),
			);
		/** A machine's name for its errors, or a stand-in once it is gone. */
		const nameOf = (machineId: string) =>
			servers.get(machineId).pipe(
				Effect.map(({ name }) => name),
				Effect.orElseSucceed(() => "That machine"),
			);
		/** A machine's connection, as Sync holds it; not connected, it says so by the machine's name. */
		const connection = (machineId: string) =>
			sync.client(machineId).pipe(
				// One added twice keeps Sync's own reason; any other is not connected, said by its name.
				Effect.catch((error) =>
					sync.isDuplicate(machineId)
						? Effect.fail(error)
						: Effect.flatMap(nameOf(machineId), (name) =>
								Effect.fail(new CodeworkUnavailable({ message: `${name} is not connected.` })),
							),
				),
			);
		/**
		 * A host call on `machineId`'s server, else the default one's. A named machine that does not answer
		 * says so by name: the default server's advice to start it does not fit a machine elsewhere.
		 */
		const onMachine =
			(machineId: string | undefined) =>
			<A, E, R>(effect: Effect.Effect<A, E, R>) =>
				machineId === undefined
					? effect
					: connection(machineId).pipe(
							Effect.flatMap((client) =>
								Effect.provideService(effect, Client, client).pipe(
									Effect.catchIf(Schema.is(CodeworkUnavailable), () =>
										Effect.flatMap(nameOf(machineId), (name) =>
											Effect.fail(new CodeworkUnavailable({ message: `${name} did not answer.` })),
										),
									),
								),
							),
						);
		/** {@link onMachine} for a stream: it fails at once when the machine is not connected. */
		const streamOnMachine =
			(machineId: string | undefined) =>
			<A, E, R>(stream: Stream.Stream<A, E, R>) =>
				machineId === undefined
					? stream
					: Stream.unwrap(
							Effect.map(connection(machineId), (client) => Stream.provideService(stream, Client, client)),
						);
		/**
		 * A project call: a project the server no longer has is its answer, kept apart from an unreachable
		 * server, which is all a failure inside a call otherwise turns into.
		 */
		const projectCall = <A, E>(use: Parameters<typeof Codework.callHost<A, E>>[0]) =>
			callHost((client) =>
				use(client).pipe(
					Effect.map((value) => ({ value })),
					Effect.catchIf(
						(error): error is Extract<typeof error, { readonly _tag: "ProjectNotFoundError" }> =>
							Predicate.hasProperty(error, "_tag") && error._tag === "ProjectNotFoundError",
						() => Effect.succeed({ gone: true as const }),
					),
				),
			).pipe(
				Effect.flatMap((reply) =>
					"gone" in reply
						? Effect.fail(new ProjectError({ message: "This project is no longer on its server." }))
						: Effect.succeed(reply.value),
				),
			);
		/** A settings call: the server's refusals reach the app with their reason; anything else is an unreachable server. */
		const settingsCall = <A, E>(use: Parameters<typeof Codework.call<A, E>>[0]) =>
			call((client) =>
				use(client).pipe(
					Effect.map((value) => ({ value })),
					Effect.catch((error) =>
						isRefusal(error) ? Effect.succeed({ failed: refusal(error) }) : Effect.fail(error),
					),
				),
			).pipe(
				Effect.flatMap((reply) => ("failed" in reply ? Effect.fail(reply.failed) : Effect.succeed(reply.value))),
			);
		// An MCP layer change is refused with the harness's own reason; a session gone is the project's error.
		const mcpCall = <A, E>(use: Parameters<typeof Codework.call<A, E>>[0]) =>
			settingsCall(use).pipe(
				Effect.mapError((error) =>
					Predicate.isTagged(error, "Mcp.EditError")
						? new McpRefused({ message: String((error as { readonly message?: unknown }).message) })
						: Predicate.isTagged(error, "SessionNotFoundError")
							? new ProjectError({ message: "This session is no longer on its server." })
							: error,
				),
			);
		const decodeAbs = (path: string) =>
			Schema.decodeEffect(AbsolutePath)(path).pipe(
				Effect.mapError(() => new HostError({ message: "Path must be an absolute POSIX path." })),
			);
		const mapWorktreeFailure = (
			error: unknown,
		): HostError | ProjectError | SettingsError | WorktreeError | undefined => {
			if (!Predicate.hasProperty(error, "_tag") || typeof error._tag !== "string") return undefined;
			switch (error._tag) {
				case "Worktree.WorktreeError": {
					const e = error as Mirror.WorktreeError;
					return new WorktreeError({
						operation: e.operation,
						message: e.message,
						...(e.directory === undefined ? {} : { directory: e.directory }),
						...(e.forceRequired === undefined ? {} : { forceRequired: e.forceRequired }),
						...(e.inUse === undefined ? {} : { inUse: e.inUse }),
					});
				}
				case "HostError": {
					const e = error as Mirror.HostError;
					return new HostError(
						e.reason === undefined ? { message: e.message } : { message: e.message, reason: e.reason },
					);
				}
				case "Location.DirectoryNotFoundError":
					return new HostError({ message: "That folder no longer exists.", reason: "missing" });
				case "Location.NotDirectoryError":
					return new HostError({ message: "That path is not a folder.", reason: "file" });
				case "ProjectNotFoundError":
					return new ProjectError({ message: "This project is no longer on its server." });
				case "SettingsError": {
					const e = error as Mirror.SettingsError;
					return new SettingsError({ path: e.path, message: e.detail });
				}
				default:
					return undefined;
			}
		};
		const worktreeCall = <A, E>(
			use: Parameters<typeof Codework.call<A, E>>[0],
			options: Codework.CallOptions = { timeout: "180 seconds" },
		) =>
			call(
				(client) =>
					use(client).pipe(
						Effect.map((value) => ({ value })),
						Effect.catch((error) => {
							const mapped = mapWorktreeFailure(error);
							return mapped !== undefined ? Effect.succeed({ failed: mapped }) : Effect.fail(error);
						}),
					),
				options,
			).pipe(
				Effect.flatMap((reply) => ("failed" in reply ? Effect.fail(reply.failed) : Effect.succeed(reply.value))),
			);
		const connectorErrorTags: ReadonlyArray<string> = [
			"Connector.NotFoundError",
			"Connection.NotFoundError",
			"Connection.ConflictError",
			"Connector.ValidationError",
			"Connector.AuthRequiredError",
			"Connector.HostNotAllowedError",
			"Connector.AuthError",
		];
		const isConnectorFailure = (error: unknown): error is { readonly _tag: string; readonly message: string } =>
			Predicate.hasProperty(error, "_tag") &&
			typeof error._tag === "string" &&
			connectorErrorTags.includes(error._tag) &&
			Predicate.hasProperty(error, "message") &&
			typeof error.message === "string";
		const connectorCall = <A, E>(use: Parameters<typeof Codework.call<A, E>>[0]) =>
			call((client) =>
				use(client).pipe(
					Effect.map((value) => ({ value })),
					Effect.catch((error) =>
						isConnectorFailure(error)
							? Effect.succeed({
									failed: new DesktopConnectorError({ message: error.message, code: error._tag }),
								})
							: Effect.fail(error),
					),
				),
			).pipe(
				Effect.flatMap((reply) => ("failed" in reply ? Effect.fail(reply.failed) : Effect.succeed(reply.value))),
			);
		/**
		 * The connection to a machine this app controls, paired or owned, in the app's own words when there
		 * is none: refused once it is not paired any more, its address answers as another machine or its
		 * clock is apart, or not answering.
		 */
		const paired = Effect.fn("paired")(function* (id: string) {
			const row = yield* servers.get(id);
			if (row.kind !== "remote")
				return yield* new ServersError({ message: "Only a paired Machine is reached here." });
			if (row.accessMode === "member")
				return yield* new ServersError({ message: `${row.name} is view-only through a shared workspace.` });
			if (row.accessMode === "paired" && row.device === null)
				return yield* new ServersError({ message: `${row.name} is not paired any more. Pair it again.` });
			if (row.mismatch?.kind === "machine")
				return yield* new ServersError({ message: "This address answers as a different Machine. Pair it again." });
			if (row.mismatch?.kind === "clock")
				return yield* new ServersError({ message: "This computer’s clock differs from the Machine’s." });
			if (row.mismatch?.kind === "insecure")
				return yield* new ServersError({
					message: `${row.name} refused an unencrypted connection. Clear its Address to use Iroh, use wss:// behind a TLS proxy, or start it with --allow-insecure-http.`,
				});
			const unanswered = new ServersError({ message: `${row.name} did not answer.` });
			const client = yield* sync.client(id).pipe(Effect.mapError(() => unanswered));
			return { client, unanswered };
		});
		/** Stores what a paired machine's own record says now, so a link or an unlink shows at once. */
		const reread = (id: string, client: typeof Client.Service) =>
			Codework.call((rpc) => rpc("machine.info", {})).pipe(
				Effect.provideService(Client, client),
				Effect.flatMap((status) => servers.reached(id, Servers.factsOf(status))),
				Effect.andThen(health.check),
				Effect.ignore,
			);
		// A changed default reconnects the app; the status read after waits for it to reach the server.
		const changingDefault = <A, E, R>(change: Effect.Effect<A, E, R>) =>
			Effect.gen(function* () {
				const before = yield* servers.defaultHome;
				yield* change;
				if ((yield* servers.defaultHome) !== before) yield* Cli.awaitConnection;
			});

		return Contract.Api.of({
			...tabs,
			...dock,
			...prefs,
			...tracking,
			"uiMcp.status": () => uiMcp.status,
			"uiMcp.watch": () => uiMcp.watch,
			"uiMcp.setEnabled": ({ enabled }) => uiMcp.setEnabled(enabled),
			"uiMcp.setHttpEnabled": ({ enabled }) => uiMcp.setHttpEnabled(enabled),
			"uiMcp.setMachineEnabled": ({ machineId, enabled }) => uiMcp.setMachineEnabled(machineId, enabled),
			"uiMcp.rotateToken": () => uiMcp.rotateToken,
			"uiMcp.mintSessionToken": (input) => uiMcp.mintSessionToken(input),
			"sessions.setColor": (input) =>
				migrator.ensureSession(input.sessionId).pipe(Effect.andThen(tracking["sessions.setColor"](input))),

			"sidebar.list": (input) => Reads.sidebar(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"projects.spaces": (input) => Reads.spaces(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"projects.skills": (input) =>
				Skills.list(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"changes.status": (input) => Changes.status(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"changes.space": (input) =>
				Changes.space(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"changes.diff": (input) => Changes.diff(input, sync.client(input.machineId)),
			"files.list": (input) => Files.list(input, sync.client(input.machineId)),
			"files.read": (input) => Files.read(input, sync.client(input.machineId)),
			"files.stat": (input) => Files.stat(input, sync.client(input.machineId)),
			"files.find": (input) => Files.find(input, sync.client(input.machineId)),
			"files.wake": (input) => Files.wake(input, sync.client(input.machineId)),
			"terminal.capability": (input) =>
				Terminal.capability(input, sync.client(input.machineId)).pipe(
					Effect.provideService(SqlClient.SqlClient, sql),
				),
			"terminal.wake": (input) =>
				Terminal.wake(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.open": (input) =>
				Terminal.open(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.list": (input) =>
				Terminal.list(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.attach": (input) =>
				Terminal.attach(input, sync.client(input.machineId)).pipe(Stream.provideService(SqlClient.SqlClient, sql)),
			"terminal.write": (input) =>
				Terminal.write(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.read": (input) =>
				Terminal.read(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.resize": (input) =>
				Terminal.resize(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.clear": (input) =>
				Terminal.clear(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.restart": (input) =>
				Terminal.restart(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"terminal.close": (input) =>
				Terminal.close(input, sync.client(input.machineId)).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"threads.list": (input) => Reads.threads(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"threads.line": (input) =>
				migrator
					.ensureSession(input.sessionId)
					.pipe(
						Effect.andThen(Reads.line(input)),
						Effect.map(sync.overlayDrafts),
						Effect.provideService(SqlClient.SqlClient, sql),
					),
			"metrics.usage": (input) => Metrics.usage(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
			"metrics.hours": (input) => Metrics.hours(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),

			"machine.info": Effect.fn("machine.info")(function* () {
				return yield* call((client) => client("machine.info", {}));
			}),
			"machine.rename": Effect.fn("machine.rename")(function* ({ givenName }) {
				return yield* call((client) => client("machine.rename", { givenName }));
			}),
			// The CLI's own failure (not registered with Relay) keeps its message.
			"machine.disconnect": Effect.fn("machine.disconnect")(function* ({ serverId }) {
				const disconnect = (client: typeof Client.Service) =>
					client("machine.disconnect", {}).pipe(
						Effect.map((disconnected) => ({ disconnected })),
						Effect.catchTag("Machine.ConnectError", (failed) => Effect.succeed({ failed })),
					);
				if (serverId === undefined) {
					const reply = yield* call(disconnect);
					return yield* "failed" in reply ? Effect.fail(reply.failed) : Effect.succeed(reply.disconnected);
				}
				const { client, unanswered } = yield* paired(serverId);
				const reply = yield* Codework.call(disconnect).pipe(
					Effect.provideService(Client, client),
					Effect.mapError(() => unanswered),
				);
				if ("failed" in reply) return yield* reply.failed;
				yield* servers.reached(serverId, Servers.factsOf(reply.disconnected.status));
				yield* health.check;
				return reply.disconnected;
			}),
			// The CLI's own connect failure (the relay unreachable, the code expired) keeps its message; only
			// a dropped server reads as unavailable, and a paired machine as not answering.
			"machine.connect": ({ serverId, challenge }) => {
				const payload = challenge === undefined ? {} : { challenge };
				const connect = (client: typeof Client.Service) =>
					client("machine.connect", payload).pipe(
						Stream.map((event) => ({ event })),
						Stream.catchTag("Machine.ConnectError", (failed) => Stream.succeed({ failed })),
					);
				const unwrap = Stream.flatMap((item: Stream.Success<ReturnType<typeof connect>>) =>
					"failed" in item ? Stream.fail(item.failed) : Stream.succeed(item.event),
				);
				if (serverId === undefined)
					return Codework.stream(connect).pipe(
						unwrap,
						Stream.tap((event) =>
							event._tag === "Connected"
								? servers.list.pipe(
										Effect.map((rows) => rows.find((row) => row.isDefault)?.id ?? LOCAL_SERVER),
										Effect.flatMap((defaultId) =>
											servers.reached(defaultId, { machineId: event.connected.machineId }),
										),
										Effect.andThen(health.check),
									)
								: Effect.void,
						),
					);
				return Stream.unwrap(
					paired(serverId).pipe(
						Effect.map(({ client, unanswered }) =>
							Codework.stream(connect).pipe(
								Stream.provideService(Client, client),
								Stream.mapError(() => unanswered),
								unwrap,
								// Stored before the link reaches the app, so the machine's status already shows it.
								Stream.tap((event) => (event._tag === "Connected" ? reread(serverId, client) : Effect.void)),
							),
						),
					),
				);
			},
			"host.info": Effect.fn("host.info")(function* ({ machineId }) {
				return yield* onMachine(machineId)(call((client) => client("host.info", {})));
			}),
			"host.browse": Effect.fn("host.browse")(function* ({ machineId, path }) {
				const listed = yield* onMachine(machineId)(callHost((client) => client("host.browse", { path })));
				return { ...listed, readable: listed.readable ?? true };
			}),
			// Creating runs git init and a first commit, well past the default 5 seconds.
			"host.create": Effect.fn("host.create")(function* ({ machineId, name }) {
				return yield* onMachine(machineId)(
					callHost((client) => client("host.create", { name }), { timeout: "60 seconds" }),
				);
			}),
			"projects.remote": Effect.fn("projects.remote")(function* ({ machineId, projectId }) {
				return yield* onMachine(machineId)(projectCall((client) => client("project.remote", { projectId })));
			}),
			// A project's files are on its machine; the host is not told which machine it is.
			"settings.read": ({ machineId, ...input }) =>
				onMachine(machineId)(settingsCall((client) => client("settings.read", input))),
			"settings.write": ({ machineId, ...input }) =>
				onMachine(machineId)(settingsCall((client) => client("settings.write", input))),
			"settings.set": ({ machineId, ...input }) =>
				onMachine(machineId)(settingsCall((client) => client("settings.set", input))),
			"mcp.view": ({ machineId, projectId, sessionId }) =>
				onMachine(machineId)(mcpCall((client) => client("mcp.view", mcpTarget(projectId, sessionId)))),
			"mcp.edit": ({ machineId, projectId, sessionId, edit }) =>
				onMachine(machineId)(mcpCall((client) => client("mcp.edit", { ...mcpTarget(projectId, sessionId), edit }))),
			"projects.rename": Effect.fn("projects.rename")(function* ({ machineId, projectId, name }) {
				return yield* onMachine(machineId)(projectCall((client) => client("project.rename", { projectId, name })));
			}),
			"host.add": Effect.fn("host.add")(function* ({ machineId, path }) {
				return yield* onMachine(machineId)(callHost((client) => client("host.add", { path })));
			}),
			"host.clone": Effect.fn("host.clone")(function* ({ machineId, remote, path }) {
				return yield* onMachine(machineId)(callHost((client) => client("host.clone", { remote, path })));
			}),
			"host.clones": ({ machineId }) =>
				streamOnMachine(machineId)(Codework.stream((client) => client("host.clones", {}))).pipe(
					// Only the default machine's failure says anything about the default server's health.
					Stream.tapError(() => (machineId === undefined ? health.poke : Effect.void)),
				),
			"host.cancel": Effect.fn("host.cancel")(function* ({ machineId, path }) {
				return yield* onMachine(machineId)(call((client) => client("host.cancel", { path })));
			}),
			"host.retry": Effect.fn("host.retry")(function* ({ machineId, path }) {
				return yield* onMachine(machineId)(callHost((client) => client("host.retry", { path })));
			}),
			"host.discard": Effect.fn("host.discard")(function* ({ machineId, path }) {
				return yield* onMachine(machineId)(call((client) => client("host.discard", { path })));
			}),
			"git.branches": Effect.fn("git.branches")(function* ({ machineId, directory }) {
				const dir = yield* decodeAbs(directory);
				return yield* onMachine(machineId)(
					worktreeCall((client) => client("git.branches", { directory: dir }), { timeout: "30 seconds" }),
				).pipe(
					Effect.mapError((error) =>
						error._tag === "Server.ProjectError" || error._tag === "Server.SettingsError"
							? new HostError({ message: error.message })
							: error,
					),
				);
			}),
			"git.checkout": Effect.fn("git.checkout")(function* ({ machineId, directory, branch, create, startPoint }) {
				const dir = yield* decodeAbs(directory);
				return yield* onMachine(machineId)(
					worktreeCall((client) =>
						client("git.checkout", {
							directory: dir,
							branch,
							...(create === undefined ? {} : { create }),
							...(startPoint === undefined ? {} : { startPoint }),
						}),
					),
				).pipe(
					Effect.mapError((error) =>
						error._tag === "Server.ProjectError" || error._tag === "Server.SettingsError"
							? new HostError({ message: error.message })
							: error,
					),
				);
			}),
			"worktree.list": Effect.fn("worktree.list")(function* ({ machineId, projectId, directory }) {
				const dir = directory === undefined ? undefined : yield* decodeAbs(directory);
				return yield* onMachine(machineId)(
					worktreeCall(
						(client) =>
							client("worktree.list", {
								...(projectId === undefined ? {} : { projectId }),
								...(dir === undefined ? {} : { directory: dir }),
							}),
						{ timeout: "30 seconds" },
					),
				).pipe(
					Effect.mapError((error) =>
						error._tag === "Server.SettingsError" ? new HostError({ message: error.message }) : error,
					),
				);
			}),
			"worktree.refresh": Effect.fn("worktree.refresh")(function* ({ machineId, projectId, directory }) {
				const dir = directory === undefined ? undefined : yield* decodeAbs(directory);
				return yield* onMachine(machineId)(
					worktreeCall(
						(client) =>
							client("worktree.refresh", {
								...(projectId === undefined ? {} : { projectId }),
								...(dir === undefined ? {} : { directory: dir }),
							}),
						{ timeout: "30 seconds" },
					),
				).pipe(
					Effect.mapError((error) =>
						error._tag === "Server.SettingsError" ? new HostError({ message: error.message }) : error,
					),
				);
			}),
			"worktree.create": Effect.fn("worktree.create")(function* ({
				machineId,
				directory,
				hostDir,
				baseRef,
				branch,
				name,
				startFromRemote,
				attachExisting,
			}) {
				const dir = yield* decodeAbs(directory);
				const anchor = hostDir === undefined ? undefined : yield* decodeAbs(hostDir);
				return yield* onMachine(machineId)(
					worktreeCall((client) =>
						client("worktree.create", {
							directory: dir,
							...(anchor === undefined ? {} : { hostDir: anchor }),
							...(baseRef === undefined ? {} : { baseRef }),
							...(branch === undefined ? {} : { branch }),
							...(name === undefined ? {} : { name }),
							...(startFromRemote === undefined ? {} : { startFromRemote }),
							...(attachExisting === undefined ? {} : { attachExisting }),
						}),
					),
				).pipe(
					Effect.mapError((error) =>
						error._tag === "Server.ProjectError" ? new HostError({ message: error.message }) : error,
					),
				);
			}),
			"worktree.remove": Effect.fn("worktree.remove")(function* ({
				machineId,
				spaceId,
				directory,
				force,
				deleteBranch,
			}) {
				const dir = directory === undefined ? undefined : yield* decodeAbs(directory);
				return yield* onMachine(machineId)(
					worktreeCall((client) =>
						client("worktree.remove", {
							...(spaceId === undefined ? {} : { spaceId }),
							...(dir === undefined ? {} : { directory: dir }),
							...(force === undefined ? {} : { force }),
							...(deleteBranch === undefined ? {} : { deleteBranch }),
						}),
					),
				).pipe(
					Effect.mapError((error) =>
						error._tag === "Server.ProjectError" ? new HostError({ message: error.message }) : error,
					),
				);
			}),
			// gh checks its token, and looks repositories up, over the network.
			"github.status": Effect.fn("github.status")(function* ({ machineId }) {
				return yield* onMachine(machineId)(
					call((client) => client("github.status", {}), { timeout: "30 seconds" }),
				);
			}),
			"github.lookup": Effect.fn("github.lookup")(function* ({ machineId, repository }) {
				return yield* onMachine(machineId)(
					callHost((client) => client("github.lookup", { repository }), { timeout: "30 seconds" }),
				);
			}),

			// The catalog's own errors are kept apart from an unreachable server, so their detail shows.
			"models.list": Effect.fn("models.list")(function* ({ machineId, hostDir }) {
				const decodedHostDir =
					hostDir === undefined
						? undefined
						: yield* Schema.decodeEffect(AbsolutePath)(hostDir).pipe(
								Effect.mapError(
									() =>
										new ModelsError({
											source: "settings",
											path: hostDir,
											message: "Path must be an absolute POSIX path.",
										}),
								),
							);
				const listed = yield* onMachine(machineId)(
					call((client) =>
						client("model.list", decodedHostDir === undefined ? {} : { hostDir: decodedHostDir }).pipe(
							Effect.map((list) => ({ list })),
							Effect.catchTags({
								SettingsError: (error) =>
									Effect.succeed({
										failed: new ModelsError({ source: "settings", path: error.path, message: error.detail }),
									}),
								"Runner.ModelCatalogError": (error) =>
									Effect.succeed({
										failed: new ModelsError({ source: "catalog", path: error.path, message: error.detail }),
									}),
							}),
						),
					),
				);
				if ("failed" in listed) return yield* listed.failed;
				return listed.list;
			}),

			"servers.watch": () => health.changes,
			"servers.check": () => health.forceCheck,
			"servers.health": () => health.settings,
			"servers.setHealth": (settings) => health.setSettings(settings),
			"servers.add": Effect.fn("servers.add")(function* (input: ServerAdd) {
				return yield* servers.add(input).pipe(Effect.tap(() => health.check));
			}),
			"servers.update": Effect.fn("servers.update")(function* (input: ServerUpdate) {
				yield* changingDefault(servers.update(input));
				yield* health.check;
			}),
			"servers.label": Effect.fn("servers.label")(function* ({
				id,
				label,
			}: {
				readonly id: string;
				readonly label: string;
			}) {
				const row = yield* servers.get(id);
				if (row.kind !== "remote")
					return yield* new ServersError({ message: "Only a paired Machine has a Label." });
				const { client, unanswered } = yield* paired(id);
				const status = yield* Codework.call((rpc) => rpc("machine.rename", { givenName: label.trim() })).pipe(
					Effect.provideService(Client, client),
					Effect.mapError(() => unanswered),
				);
				yield* servers.reached(id, { label: status.givenName });
				yield* health.check;
			}),
			"servers.remove": Effect.fn("servers.remove")(function* ({ id }: { readonly id: string }) {
				const row = yield* servers.get(id);
				// Best effort: the row goes whether the machine answers or not.
				if (row.kind === "remote" && row.device !== null)
					yield* sync.client(id).pipe(
						Effect.flatMap((client) =>
							Codework.call((rpc) => rpc("device.leave", {}), { timeout: "3 seconds" }).pipe(
								Effect.provideService(Client, client),
							),
						),
						Effect.ignore,
					);
				// Its rows cascade away with it. What it holds is read in the same transaction, so a batch landing
				// meanwhile is named too, and the notice has every view read again.
				yield* events
					.transact((append) =>
						Effect.gen(function* () {
							const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);
							const sessions = yield* sql<{ id: string }>`SELECT id FROM session WHERE machine_id = ${id}`;
							const threads = yield* sql<{ id: string }>`
								SELECT thread.id FROM thread JOIN session ON session.id = thread.session_id
								WHERE session.machine_id = ${id}
							`;
							const spaces = yield* sql<{ id: string }>`SELECT id FROM space WHERE machine_id = ${id}`;
							const projects = yield* sql<{ id: string }>`SELECT id FROM project WHERE machine_id = ${id}`;
							yield* servers.remove(id);
							yield* append({
								topic: syncTopics.changed,
								source: "servers",
								payload: {
									machineId: id,
									full: true,
									items: 0,
									project: ids(projects),
									space: ids(spaces),
									session: [],
									thread: ids(threads),
									entry: [],
									inbox: [],
									removed: ids(sessions),
								},
							});
						}),
					)
					.pipe(Effect.catchTag("SqlError", Effect.die));
				yield* health.check;
			}),
			"servers.install": Effect.fn("servers.install")(function* ({ id }: { readonly id: string }) {
				const channel = yield* health.cliChannel;
				yield* Cli.install(yield* servers.getLocal(id), channel).pipe(Effect.ensuring(health.check));
			}),
			"servers.setCliChannel": Effect.fn("servers.setCliChannel")(function* ({ channel }) {
				yield* health.setCliChannel(channel);
			}),
			"servers.cleanupStore": Effect.fn("servers.cleanupStore")(function* ({ id }: { readonly id: string }) {
				yield* Cli.cleanupStore(yield* servers.getLocal(id)).pipe(Effect.ensuring(health.check));
			}),
			"servers.service": Effect.fn("servers.service")(function* ({
				id,
				action,
			}: {
				readonly id: string;
				readonly action: CliAction;
			}) {
				// Checked again whether it worked or not, so the status shows what the CLI left.
				yield* Cli.service(yield* servers.getLocal(id), action).pipe(Effect.ensuring(health.check));
			}),
			"servers.endpointProof": Effect.fn("servers.endpointProof")(function* ({ accountId, extraVouch }) {
				return yield* servers.endpointProof(accountId, extraVouch);
			}),
			"servers.reconcileRelay": Effect.fn("servers.reconcileRelay")(function* ({ accountId, entries }) {
				const removed = yield* servers.reconcileRelay(accountId, entries);
				for (const item of removed) {
					yield* events.publish({
						topic: syncTopics.changed,
						source: "servers",
						payload: {
							machineId: item.id,
							full: true,
							items: 0,
							project: [...item.projects],
							space: [...item.spaces],
							session: [],
							thread: [...item.threads],
							entry: [],
							inbox: [],
							removed: [...item.sessions],
						},
					});
				}
				yield* health.check;
			}),

			"sync.open": (ref) => migrator.ensureSession(ref.sessionId).pipe(Effect.andThen(sync.open(ref))),
			"sync.close": (ref) => sync.close(ref),
			"sync.page": (input) => migrator.ensureSession(input.sessionId).pipe(Effect.andThen(sync.page(input))),

			"connectors.catalog": ({ machineId, ...input }) =>
				onMachine(machineId)(connectorCall((client) => client("connectors.catalog", input))),
			"connections.list": ({ machineId, ...input }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.list", input))),
			"connections.get": ({ machineId, ref }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.get", { ref }))),
			"connections.create": ({ machineId, ...input }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.create", input))),
			"connections.createCustom": ({ machineId, ...input }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.createCustom", input))),
			"connections.update": ({ machineId, ...input }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.update", input))),
			"connections.updateCustom": ({ machineId, ...input }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.updateCustom", input))),
			"connections.remove": ({ machineId, ref }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.remove", { ref }))),
			"connections.setApiKey": ({ machineId, ref, apiKey }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.setApiKey", { ref, apiKey }))),
			"connections.disconnect": ({ machineId, ref }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.disconnect", { ref }))),
			"connections.oauth.run": ({ machineId, ref, scopes, isCodex }) =>
				Stream.unwrap(
					Effect.gen(function* () {
						const loopback = yield* acquireLoopback(
							isCodex
								? { host: "127.0.0.1", redirectHost: "localhost", port: 1455, path: "/auth/callback" }
								: { host: "127.0.0.1", redirectHost: "127.0.0.1", port: 0, path: "/oauth/callback" },
						).pipe(Effect.mapError((message) => new DesktopConnectorError({ message })));

						const started = yield* onMachine(machineId)(
							connectorCall((client) =>
								client("connections.oauth.start", {
									ref,
									redirectUrl: loopback.redirectUrl,
									...(scopes === undefined ? {} : { scopes }),
								}),
							),
						);

						const authorizeEvent: OAuthRunEvent = {
							_tag: "Authorize",
							state: started.state,
							authorizeUrl: started.authorizeUrl,
							redirectUrl: started.redirectUrl,
							expiresAt: started.expiresAt,
						};

						// Arm the loopback waiter before emitting Authorize so a fast redirect cannot arrive early.
						const expectedPath = new URL(started.redirectUrl).pathname;
						const waitCallback = loopback
							.wait(started.state, expectedPath)
							.pipe(Effect.mapError((message) => new DesktopConnectorError({ message })));

						const completion = Stream.fromEffect(
							Effect.gen(function* () {
								const callbackUrl = yield* waitCallback;
								const connection = yield* onMachine(machineId)(
									connectorCall((client) =>
										client("connections.oauth.finish", { state: started.state, code: callbackUrl }),
									),
								);
								return { _tag: "Connected", connection } satisfies OAuthRunEvent;
							}),
						);

						return Stream.make(authorizeEvent).pipe(Stream.concat(completion));
					}),
				),
			"connections.oauth.finish": ({ machineId, state, code }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.oauth.finish", { state, code }))),
			"connections.oauth.deviceStart": ({ machineId, ref, enterpriseUrl }) =>
				onMachine(machineId)(
					connectorCall((client) =>
						client("connections.oauth.deviceStart", {
							ref,
							...(enterpriseUrl === undefined ? {} : { enterpriseUrl }),
						}),
					),
				),
			"connections.oauth.devicePoll": ({ machineId, state }) =>
				onMachine(machineId)(connectorCall((client) => client("connections.oauth.devicePoll", { state }))),

			"migration.watch": () => migrator.watch,
			"migration.retry": () => migrator.retry,

			"kv.get": ({ package: pkg, key }) => kv.get(pkg, key),
			"kv.set": ({ package: pkg, key, value }) => kv.set(pkg, key, value),

			"event.publish": (input) => events.publish(input),
			"event.request": (input) =>
				events.request(
					input,
					input.topic === "codework/session.create" ||
						input.topic === "codework/session.relink" ||
						input.topic === "codework/session.fork"
						? "180 seconds"
						: undefined,
				),
			"event.subscribe": (input) => events.subscribe(input),
		});
	}),
);
