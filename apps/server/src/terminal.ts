import {
	type CodeworkUnavailable,
	type TerminalCapability,
	TerminalError,
	type TerminalEvent,
	type TerminalID,
	type TerminalInfo,
	type TerminalReadResult,
} from "@codeworksh/contract";
import { Codework as Client } from "@codeworksh/widget/backend";
import { Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Codework from "./codework.ts";

const isTerminalError = Schema.is(TerminalError);

const memberRefused = () =>
	new TerminalError({
		reason: "unsupported",
		message: "Read-only workspace members cannot open interactive terminals",
	});

const isForbidden = (error: unknown): boolean =>
	typeof error === "object" && error !== null && "_tag" in error && error._tag === "Forbidden";

const mapHostError = (error: unknown): TerminalError => {
	if (isTerminalError(error)) return error;
	if (isForbidden(error)) return memberRefused();
	const message =
		error instanceof Error
			? error.message
			: typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
				? error.message
				: String(error);
	return new TerminalError({ reason: "failed", message });
};

/** Rejects read-only `member` machines locally before dialing the host. */
const requireWritable = (machineId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{ kind: string; accessMode: string }>`
			SELECT kind, access_mode FROM machine WHERE id = ${machineId}
		`.pipe(Effect.orDie);
		if (row !== undefined && row.kind === "remote" && row.accessMode === "member") {
			return yield* memberRefused();
		}
	});

const callTerminal = <A, E>(
	machineId: string,
	use: (client: typeof Client.Service) => Effect.Effect<A, E>,
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
	options?: Codework.CallOptions,
) =>
	Effect.gen(function* () {
		yield* requireWritable(machineId);
		const client = yield* machine;
		const reply = yield* Codework.call(
			(rpc) =>
				use(rpc).pipe(
					Effect.map((value) => ({ value })),
					Effect.catch((error) => Effect.succeed({ failed: mapHostError(error) })),
				),
			options,
		).pipe(Effect.provideService(Client, client));
		if ("failed" in reply) return yield* reply.failed;
		return reply.value;
	});

/** Resolves whether interactive Terminal is supported for `(machineId, spaceId)` without waking any sandbox. */
export const capability = Effect.fn("Terminal.capability")(function* (
	input: { readonly machineId: string; readonly spaceId: string },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
): Effect.fn.Return<TerminalCapability, never, SqlClient.SqlClient> {
	const sql = yield* SqlClient.SqlClient;
	const [machineRow] = yield* sql<{ kind: string; accessMode: string; ptySupported: number | null }>`
		SELECT kind, access_mode, pty_supported FROM machine WHERE id = ${input.machineId}
	`.pipe(Effect.orDie);
	if (machineRow === undefined) {
		return { supported: false, reason: "Machine not found" };
	}
	if (machineRow.kind === "remote" && machineRow.accessMode === "member") {
		return { supported: false, reason: "Read-only workspace members cannot open terminals" };
	}

	const [spaceRow] = yield* sql<{ env: string | null }>`
		SELECT env FROM space WHERE machine_id = ${input.machineId} AND id = ${input.spaceId} AND deleted_at IS NULL
	`.pipe(Effect.orDie);
	if (spaceRow === undefined) {
		return { supported: false, reason: "Space not found" };
	}

	if (spaceRow.env === null) {
		if (machineRow.ptySupported === 1) return { supported: true };
		if (machineRow.ptySupported === 0) {
			return { supported: false, reason: "Interactive terminal is unavailable on this machine" };
		}
		// Older server or not yet connected: probe server.info once if reachable.
		const probed = yield* machine.pipe(
			Effect.flatMap((client) => client("server.info", {})),
			Effect.timeout("5 seconds"),
			Effect.option,
		);
		if (probed._tag === "Some" && probed.value.capabilities !== undefined) {
			return probed.value.capabilities.pty
				? { supported: true }
				: { supported: false, reason: "Interactive terminal is unavailable on this machine" };
		}
		return {
			supported: false,
			reason: "Update or start the CodeWork server on this machine to use Terminal",
		};
	}

	// Remote/virtual sandbox space: inspect sandbox metadata via sandbox.list (never wakes!).
	const sandboxes = yield* machine.pipe(
		Effect.flatMap((client) => client("sandbox.list", {})),
		Effect.timeout("10 seconds"),
		Effect.option,
	);
	if (sandboxes._tag === "None") {
		return { supported: false, reason: "Machine is offline; cannot inspect sandbox capabilities" };
	}
	const found = sandboxes.value.find((info) => info.id === spaceRow.env);
	if (found === undefined) {
		return { supported: false, reason: "Sandbox not found on this machine" };
	}
	if (found.capabilities?.pty === true) {
		return {
			supported: true,
			sandboxDriver: found.driver,
			sandboxStatus: found.status,
		};
	}
	return {
		supported: false,
		reason: `Terminal is not supported for ${found.driver} sandboxes`,
		sandboxDriver: found.driver,
		sandboxStatus: found.status,
	};
});

export const wake = Effect.fn("Terminal.wake")(function* (
	input: { readonly machineId: string; readonly spaceId: string },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callTerminal(
		input.machineId,
		(rpc) => rpc("terminal.wake", { spaceId: input.spaceId }),
		machine,
		// Waking a remote Daytona sandbox can take tens of seconds.
		{ timeout: "120 seconds" },
	);
});

export const open = Effect.fn("Terminal.open")(function* (
	input: {
		readonly machineId: string;
		readonly spaceId: string;
		readonly cwd?: string | undefined;
		readonly cols: number;
		readonly rows: number;
		readonly shell?: string | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
): Effect.fn.Return<TerminalInfo, CodeworkUnavailable | TerminalError, SqlClient.SqlClient> {
	return yield* callTerminal(
		input.machineId,
		(rpc) =>
			rpc("terminal.open", {
				spaceId: input.spaceId,
				...(input.cwd === undefined ? {} : { cwd: input.cwd }),
				cols: input.cols,
				rows: input.rows,
				...(input.shell === undefined ? {} : { shell: input.shell }),
			}),
		machine,
		{ timeout: "30 seconds" },
	);
});

export const list = Effect.fn("Terminal.list")(function* (
	input: { readonly machineId: string; readonly spaceId?: string | undefined },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
): Effect.fn.Return<ReadonlyArray<TerminalInfo>, CodeworkUnavailable | TerminalError, SqlClient.SqlClient> {
	return yield* callTerminal(
		input.machineId,
		(rpc) => rpc("terminal.list", input.spaceId === undefined ? {} : { spaceId: input.spaceId }),
		machine,
		{ timeout: "15 seconds" },
	);
});

export const attach = (
	input: {
		readonly machineId: string;
		readonly terminalId: TerminalID;
		readonly afterEpoch?: number | undefined;
		readonly afterSeq?: number | undefined;
		readonly viewerId?: string | undefined;
		readonly cols?: number | undefined;
		readonly rows?: number | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
): Stream.Stream<TerminalEvent, CodeworkUnavailable | TerminalError, SqlClient.SqlClient> =>
	Stream.unwrap(
		Effect.gen(function* () {
			yield* requireWritable(input.machineId);
			const client = yield* machine;
			return Codework.stream((rpc) =>
				rpc("terminal.attach", {
					terminalId: input.terminalId,
					...(input.afterEpoch === undefined ? {} : { afterEpoch: input.afterEpoch }),
					...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
					...(input.viewerId === undefined ? {} : { viewerId: input.viewerId }),
					...(input.cols === undefined ? {} : { cols: input.cols }),
					...(input.rows === undefined ? {} : { rows: input.rows }),
				}).pipe(
					Stream.map((event) => ({ event })),
					Stream.catch((error) => Stream.succeed({ failed: mapHostError(error) })),
				),
			).pipe(
				Stream.provideService(Client, client),
				Stream.flatMap((item) => ("failed" in item ? Stream.fail(item.failed) : Stream.succeed(item.event))),
			);
		}),
	);

export const write = Effect.fn("Terminal.write")(function* (
	input: { readonly machineId: string; readonly terminalId: TerminalID; readonly data: Uint8Array },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callTerminal(
		input.machineId,
		(rpc) => rpc("terminal.write", { terminalId: input.terminalId, data: input.data }),
		machine,
		{ timeout: "15 seconds" },
	);
});

export const read = Effect.fn("Terminal.read")(function* (
	input: {
		readonly machineId: string;
		readonly terminalId: TerminalID;
		readonly tailLines?: number | undefined;
		readonly maxChars?: number | undefined;
		readonly waitMs?: number | undefined;
		readonly idleMs?: number | undefined;
		readonly afterSeq?: number | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
): Effect.fn.Return<TerminalReadResult, CodeworkUnavailable | TerminalError, SqlClient.SqlClient> {
	const timeoutMs = Math.max(15_000, (input.waitMs ?? 0) + 10_000);
	return yield* callTerminal(
		input.machineId,
		(rpc) =>
			rpc("terminal.read", {
				terminalId: input.terminalId,
				...(input.tailLines === undefined ? {} : { tailLines: input.tailLines }),
				...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
				...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
				...(input.idleMs === undefined ? {} : { idleMs: input.idleMs }),
				...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
			}),
		machine,
		{ timeout: `${timeoutMs} millis` },
	);
});

export const resize = Effect.fn("Terminal.resize")(function* (
	input: {
		readonly machineId: string;
		readonly terminalId: TerminalID;
		readonly cols: number;
		readonly rows: number;
		readonly viewerId?: string | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callTerminal(
		input.machineId,
		(rpc) =>
			rpc("terminal.resize", {
				terminalId: input.terminalId,
				cols: input.cols,
				rows: input.rows,
				...(input.viewerId === undefined ? {} : { viewerId: input.viewerId }),
			}),
		machine,
		{ timeout: "15 seconds" },
	);
});

export const clear = Effect.fn("Terminal.clear")(function* (
	input: { readonly machineId: string; readonly terminalId: TerminalID },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callTerminal(
		input.machineId,
		(rpc) => rpc("terminal.clear", { terminalId: input.terminalId }),
		machine,
		{ timeout: "15 seconds" },
	);
});

export const restart = Effect.fn("Terminal.restart")(function* (
	input: {
		readonly machineId: string;
		readonly terminalId: TerminalID;
		readonly cols?: number | undefined;
		readonly rows?: number | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
): Effect.fn.Return<TerminalInfo, CodeworkUnavailable | TerminalError, SqlClient.SqlClient> {
	return yield* callTerminal(
		input.machineId,
		(rpc) =>
			rpc("terminal.restart", {
				terminalId: input.terminalId,
				...(input.cols === undefined ? {} : { cols: input.cols }),
				...(input.rows === undefined ? {} : { rows: input.rows }),
			}),
		machine,
		{ timeout: "30 seconds" },
	);
});

export const close = Effect.fn("Terminal.close")(function* (
	input: { readonly machineId: string; readonly terminalId: TerminalID },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callTerminal(
		input.machineId,
		(rpc) => rpc("terminal.close", { terminalId: input.terminalId }),
		machine,
		{ timeout: "15 seconds" },
	);
});
