import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Config, Effect, FileSystem, Layer, Option, Schedule } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
/* @effect-diagnostics nodeBuiltinImport:off -- the RPC listener needs a raw node server. */
import { createServer } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import { Codework } from "./codework.ts";
import { Contract } from "@codeworksh/contract";
import { Door } from "@codeworksh/schema/door";
import { Db } from "./db.ts";
import { Event } from "./event.ts";
import { Handlers } from "./handlers.ts";
import { Health } from "./health.ts";
import { Kv } from "./kv.ts";
import { Migrator } from "./migrator.ts";
import { Servers } from "./servers.ts";
import { Sync } from "./sync.ts";
import { UiMcp } from "./uimcp.ts";
import { Widgets } from "./widgets.ts";

/**
 * The RPC listener. Closing a Node server waits for every connection to end, and the app's page keeps
 * its WebSocket open, so closing also ends the connections left: on shutdown nobody needs them.
 */
const listener = () => {
	const server = createServer();
	const sockets = new Set<Socket>();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	const close = server.close.bind(server);
	server.close = (callback) => {
		for (const socket of sockets) socket.destroy();
		return close(callback);
	};
	return server;
};

// The port is chosen by the OS and the token made at start, so the supervisor learns both from this
// line; it never logs it.
const announceReady = (token: string) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const server = yield* HttpServer.HttpServer;
			if (server.address._tag === "UnixPathAddress") return;
			const port = server.address.port;
			yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ type: "ready", port, token })}\n`));
		}),
	);

/** The page's origins: the desktop app's scheme, packaged and from the repo. */
const ORIGINS = ["codework://app", "codeworkdev://app"];

const alive = (pid: number) =>
	Effect.sync(() => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			// EPERM: it exists, under another user.
			return (error as NodeJS.ErrnoException).code === "EPERM";
		}
	});

/**
 * Stops this process once the one that started it is gone: Electron killed outright, or crashed, cannot
 * stop it, and an app server nobody can reach would only hold the database. It stops as on SIGTERM.
 */
const exitWithParent = Layer.effectDiscard(
	Effect.gen(function* () {
		const parent = process.ppid;
		// Adopted by launchd (pid 1) is orphaned too, even when the parent was gone before this started.
		// Windows never adopts an orphan, so the parent itself is asked whether it still runs.
		const attached = Effect.suspend(() =>
			process.ppid === parent && process.ppid !== 1 ? alive(parent) : Effect.succeed(false),
		);
		yield* attached.pipe(
			Effect.repeat({ while: (running) => running, schedule: Schedule.spaced("1 second") }),
			Effect.andThen(Effect.sync(() => process.kill(process.pid, "SIGTERM"))),
			Effect.forkScoped,
		);
	}),
);

/**
 * `<CodeWork home>/desktop/<channel>/app.db`, beside the CLI's data; Electron main names its channel.
 * `CODEWORK_DATABASE` names the file instead (tests).
 */
const database = Layer.unwrap(
	Effect.gen(function* () {
		const named = yield* Config.option(Config.String("CODEWORK_DATABASE")).pipe(Effect.orDie);
		if (Option.isSome(named)) return Db.layer(named.value);
		const dir = path.join(
			yield* Servers.cliHome.pipe(Effect.orDie),
			"desktop",
			yield* Config.String("CODEWORK_CHANNEL").pipe(Effect.orDie),
		);
		yield* (yield* FileSystem.FileSystem).makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
		return Db.layer(path.join(dir, "app.db"));
	}),
);

const rpc = RpcServer.layerHttp({ group: Contract.Api, path: "/rpc", protocol: "websocket" }).pipe(
	Layer.provide(Handlers.layer),
);

// One event log, kv and CodeWork connection for the RPC handlers and the widget backends alike. A
// fresh token per start: only the process that started this one learns it. Announce ready only after
// HttpRouter.serve has attached the /rpc handler so clients never dial an unattached listener.
export const layer = Layer.unwrap(
	Effect.map(Door.make, (token) => {
		const serving = Layer.mergeAll(
			HttpRouter.serve(Layer.merge(rpc, Door.layer({ admit: Door.token(token), origins: ORIGINS })), {
				disableListenLog: true,
			}),
			Widgets.layer,
			exitWithParent,
		).pipe(
			// The servers' status is checked from launch, so the first page already has it.
			Layer.provide(
				// Health times each check's call over Sync's connections; UiMcp shares Event, Kv, Sync and Codework.
				Layer.merge(Health.layer, UiMcp.layer).pipe(
					Layer.provideMerge(Sync.layer),
					Layer.provideMerge(Migrator.layer()),
					Layer.provideMerge(Layer.mergeAll(Event.layer, Kv.layer, Codework.layer)),
				),
			),
			// The app's servers decide which one its connection goes to, and the handlers manage them too.
			Layer.provideMerge(Servers.layer),
		);
		return announceReady(token).pipe(
			Layer.provideMerge(serving),
			Layer.provideMerge(NodeHttpServer.layer(listener, { host: "127.0.0.1", port: 0 })),
			Layer.provide(RpcSerialization.layerNdjson),
			Layer.provide(database),
			Layer.provide(NodeServices.layer),
		);
	}),
);

export * as Server from "./server.ts";
