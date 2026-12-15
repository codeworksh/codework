import type { CliChannel, LocalServerStatus, ServerStatus } from "@codeworksh/contract";
import { Effect, Schedule, Stream } from "effect";
import { AsyncResult, Atom, Reactivity } from "effect/reactivity";

import { Server } from "./rpc";

/** Starts, restarts or stops a server through its CLI. */
export const serviceAtom = Server.mutation("servers.service");

/** The install script command for a chosen CLI release channel. */
export const installCommand = (channel: CliChannel) =>
	channel === "dev"
		? "curl -fsSL https://codework.sh/install | sh -s -- --dev"
		: "curl -fsSL https://codework.sh/install | sh";

/** Runs the install script for a server using the selected CLI channel. */
export const installAtom = Server.mutation("servers.install");

/** Updates the CLI release channel used for installs and update checks. */
export const setCliChannelAtom = Server.mutation("servers.setCliChannel");

/** Stops a local server, resets its SQLite store (`codework cleanup store --force`), and restarts it. */
export const cleanupStoreAtom = Server.mutation("servers.cleanupStore");

/** Checks every local server and refreshes the latest published CLI version. */
export const checkServersAtom = Server.mutation("servers.check");

export const updateAtom = Server.mutation("servers.update");

export const removeAtom = Server.mutation("servers.remove");

/** Queries answered by the default CodeWork server; they load again once it is back. */
export const codeworkKey = ["codework"];

/** Why the default server can't serve the app. */
export interface Problem {
	readonly title: string;
	/** A sentence naming the server. */
	readonly line: string;
}

/** The default server's problem from its status; undefined while the app can work with it. */
function problemOf(status: LocalServerStatus): Problem | undefined {
	const { cli, server } = status;
	// An already running, compatible server is usable even without a local CLI.
	if (server._tag === "Running") return undefined;
	if (cli === null)
		return {
			title: "CodeWork Isn't Installed",
			line: "Install it, or point to it, to see your projects and sessions.",
		};
	if ("failure" in cli)
		return {
			title: "CodeWork Won't Start",
			line: `The codework executable for ${status.name} fails to run.`,
		};
	switch (server._tag) {
		case "Stopped":
			return {
				title: "Server Not Running",
				line: `${status.name} isn't running, so your projects can't load.`,
			};
		case "Unreachable":
			return {
				title: "Server Not Answering",
				line: `${status.name} is registered but doesn't reply.`,
			};
		case "Incompatible":
			return {
				title: "Incompatible Server Version",
				line: `${status.name} runs codework v${server.version}, which this app can't read.`,
			};
	}
}

// Only a local server can be the default.
const defaultOf = (statuses: ReadonlyArray<ServerStatus>) =>
	statuses.find((status): status is LocalServerStatus => status.kind === "local" && status.isDefault);

/**
 * Every server's status, as the app server last checked it, kept current as it checks again. When
 * the default server becomes usable or its home changes, its queries load again.
 */
export const serversAtom = Server.runtime
	.atom(
		Stream.suspend(() => {
			let previous: { readonly home: string | undefined; readonly usable: boolean } | undefined;
			return Stream.unwrap(Server.use((client) => Effect.succeed(client("servers.watch", undefined)))).pipe(
				Stream.tap((statuses) => {
					const current = defaultOf(statuses);
					const home = current?.home.path;
					const usable = current !== undefined && problemOf(current) === undefined;
					const refresh = usable && previous !== undefined && (!previous.usable || previous.home !== home);
					previous = { home, usable };
					return refresh ? Reactivity.invalidate(codeworkKey) : Effect.void;
				}),
				// The app server is local, so a dropped stream is only a moment's gap.
				Stream.retry(Schedule.spaced("1 second")),
			);
		}),
	)
	.pipe(Atom.keepAlive);

/** The default server's status once known; undefined until then. */
export const defaultServerAtom = Atom.make((get) => {
	const result = get(serversAtom);
	return AsyncResult.isSuccess(result) ? defaultOf(result.value) : undefined;
});

/** The default server's problem once its status is known; undefined until then, and while there is none. */
export const problemAtom = Atom.make((get) => {
	const status = get(defaultServerAtom);
	return status === undefined ? undefined : problemOf(status);
});

/** Primitive default machine id, stable across periodic server health-check polls. */
export const defaultMachineIdAtom = Atom.make((get): string | undefined => {
	const result = get(serversAtom);
	return AsyncResult.isSuccess(result) ? defaultOf(result.value)?.id : undefined;
});

/** Narrow per-machine read-only check so panes and conversations don't re-render on server RTT polls. */
export const machineReadOnlyAtom = Atom.family((machineId: string) =>
	Atom.make((get): boolean => {
		if (machineId === "") return false;
		const result = get(serversAtom);
		if (!AsyncResult.isSuccess(result)) return false;
		const server = result.value.find((entry) => entry.id === machineId);
		return server?.kind === "remote" && server.accessMode === "member";
	}).pipe(Atom.setIdleTTL(0)),
);
