import { Control, Global, Harness, Sandbox, Settings, TerminalManager } from "@codeworksh/harness/effect";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import type * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import { type Rpc, type RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
/* @effect-diagnostics nodeBuiltinImport:off -- the RPC listener needs a raw node server. */
import { createServer } from "node:http";
import * as MachineFile from "../machine/file.ts";
import * as Heartbeat from "../machine/heartbeat.ts";
import * as ConnectorService from "../connector/service.ts";
import * as Authority from "./authority.ts";
import * as Clones from "./clones.ts";
import * as Contract from "./contract.ts";
import * as Door from "./door.ts";
import * as EventFeed from "./feed.ts";
import * as Handlers from "./handlers.ts";
import * as Host from "./host.ts";
import * as Identity from "./identity.ts";
import * as Iroh from "./iroh.ts";
import * as OAuth from "./oauth.ts";
import * as Pairing from "./pairing.ts";
import * as Principal from "./principal.ts";
import * as Registration from "./registration.ts";

// Managed instances outlive any single RPC; the serve scope is what stops them.
const managedShutdown = Layer.unwrap(
	Effect.gen(function* () {
		const control = yield* Control.Service;
		const terminals = yield* TerminalManager.Service;
		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				// Release drain leases and close interactive terminals before stopping managed sandboxes.
				// Both phases are best effort and bounded so a provider cannot prevent
				// process shutdown; an interrupted stop is persisted as faulted and can
				// recover the next time that sandbox is mounted.
				yield* terminals.shutdown.pipe(Effect.timeout("5 seconds"), Effect.ignore);
				yield* Effect.forEach(
					yield* control.active,
					(id) =>
						control
							.interrupt(id, { reason: "shutdown", awaitSettlement: true })
							.pipe(Effect.timeout("10 seconds"), Effect.ignore),
					{ concurrency: "unbounded", discard: true },
				);
				const infos = yield* Sandbox.list();
				yield* Effect.forEach(
					infos.filter((info) => info.ownership === "managed"),
					(info) =>
						Sandbox.stop(info.id).pipe(
							Effect.timeout("10 seconds"),
							Effect.catchCause((cause) =>
								Effect.logError("Failed to stop managed sandbox during shutdown", cause).pipe(
									Effect.annotateLogs({ sandboxInstanceId: info.id }),
								),
							),
						),
					{ concurrency: "unbounded", discard: true },
				);
			}),
		);
		return Layer.empty;
	}),
);

/** Ends the stored runs the last server left open, before the listener opens: a client never sees them live. */
const sweep = Layer.effectDiscard(Effect.flatMap(Control.Service, (control) => control.sweep));

/**
 * This computer is a machine from the moment its server runs: `machine.json`, with the id and identity key,
 * is made at startup rather than on the first connect or pairing, so This Machine always has an id. A file
 * it can't read or write is logged, not fatal; local work doesn't need it.
 */
const machine = Layer.effectDiscard(
	Effect.flatMap(Global.Service, (global) => MachineFile.identity(global.home)).pipe(
		Effect.provide(NodeServices.layer),
		Effect.catch((error) => Effect.logWarning("Could not set up this machine's id", error)),
	),
);

/**
 * Resumes the runs the last server left unfinished, whether it crashed or shut down, and the prompts
 * woken past a thread's head: the log and its projections record both, so this needs nothing from the
 * previous process.
 */
const resumeUnfinished = Layer.effectDiscard(
	Effect.gen(function* () {
		const control = yield* Control.Service;
		yield* Effect.forkScoped(control.resumeUnfinished);
	}),
);

/**
 * Advertises the listener once its routes answer: files the registration later
 * invocations discover it through, with the token they call it with, then logs
 * the endpoint, so whoever reads that line finds the server registered.
 */
const announce = Layer.unwrap(
	Effect.gen(function* () {
		const server = yield* HttpServer.HttpServer;
		const token = yield* Principal.Token;
		const global = yield* Global.Service;
		const identity = yield* Identity.Service;
		const allowInsecureHttp = yield* Door.AllowInsecureHttp;
		// A ws server always binds TCP; the guard keeps the logger honest if that ever changes.
		const address = server.address;
		const url = `${NetAddress.formatUrlUnsafe(address, "ws")}${Contract.path}`;
		const listening = Layer.effectDiscard(
			Effect.gen(function* () {
				if (allowInsecureHttp) {
					yield* Effect.logWarning(
						"Unencrypted remote HTTP/WS is enabled (--allow-insecure-http): plain HTTP/WebSocket traffic is permitted without TLS; auth, pairing codes, tickets, Origin checks, and Iroh QUIC remain enforced",
					);
				}
				yield* Effect.log(`codework serve listening on ${url}`);
			}),
		);
		if (!NetAddress.isInetAddress(address)) return listening;
		return listening.pipe(
			Layer.provide(
				Registration.register({
					home: global.home,
					info: { pid: identity.pid, version: identity.version, url, port: address.port, token },
				}),
			),
		);
	}),
);

const trusted = (given: ReadonlyArray<IpNetwork.IpNetwork> | undefined) =>
	Layer.effect(
		Pairing.TrustedProxy,
		given === undefined
			? Effect.flatMap(Settings.Service, (settings) => settings.load(undefined)).pipe(
					// Settings decode each entry, so every one parses.
					Effect.map(({ server }) => server.trustedProxy.flatMap((entry) => Settings.proxyNetwork(entry) ?? [])),
				)
			: Effect.succeed(given),
	);

const insecure = (given: boolean | undefined) =>
	Layer.effect(
		Door.AllowInsecureHttp,
		given === undefined
			? Effect.flatMap(Settings.Service, (settings) => settings.load(undefined)).pipe(
					Effect.map(({ server }) => server.allowInsecureHttp),
				)
			: Effect.succeed(given),
	);

/** The RPC endpoint for `group`, the pairing routes, and the Iroh listener, all behind the door. */
export const endpoint = <Rpcs extends Rpc.Any>(group: RpcGroup.RpcGroup<Rpcs>) => {
	const core = Door.protocol.pipe(Layer.provideMerge(Door.layerConnections), Layer.provideMerge(Pairing.layer));
	const iroh = Iroh.layer.pipe(Layer.provide(Authority.layer), Layer.provideMerge(core));
	return RpcServer.layer(group).pipe(
		Layer.provide(Handlers.layer.pipe(Layer.provide(EventFeed.layer))),
		Layer.provide(Door.rpc),
		Layer.merge(Pairing.routes),
		Layer.merge(Door.listener),
		Layer.provideMerge(iroh),
	);
};

export const layer = (options: {
	host: string;
	port: number;
	harness: Harness.Options;
	/** Proxies besides loopback whose `X-Forwarded-Proto` is believed; the user settings' `server.trustedProxy` without. */
	trustedProxy?: ReadonlyArray<IpNetwork.IpNetwork>;
	/** Allow unencrypted non-loopback HTTP/WS traffic; the user settings' `server.allowInsecureHttp` without. */
	allowInsecureHttp?: boolean;
	/** Who the server says it is; tests name its host. */
	identity?: Layer.Layer<Identity.Service>;
}) => {
	const connectorLayer = ConnectorService.layer(
		options.harness.home === undefined ? {} : { home: options.harness.home },
	);
	const harnessLayer = Harness.layer(options.harness).pipe(Layer.provideMerge(connectorLayer));
	const served = Heartbeat.layer.pipe(Layer.provideMerge(endpoint(Contract.Api)));
	const app = HttpRouter.serve(served, { disableListenLog: true }).pipe(
		Layer.provideMerge(managedShutdown),
		Layer.provideMerge(resumeUnfinished),
		Layer.provide(OAuth.layer(options.harness.home === undefined ? {} : { home: options.harness.home })),
		Layer.provide(Host.layer),
		Layer.provide(Clones.layer),
		Layer.provide(trusted(options.trustedProxy)),
	);
	return announce.pipe(
		Layer.provideMerge(app),
		Layer.provide(insecure(options.allowInsecureHttp)),
		Layer.provideMerge(NodeHttpServer.layer(createServer, { host: options.host, port: options.port })),
		Layer.provide(RpcSerialization.layerNdjson),
		Layer.provide(options.identity ?? Identity.layer),
		Layer.provide(Principal.layerToken),
		// Built after the harness and before everything above it, the listener included.
		Layer.provide(sweep),
		Layer.provide(machine),
		Layer.provide(harnessLayer),
	);
};
