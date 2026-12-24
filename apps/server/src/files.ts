import {
	type CodeworkUnavailable,
	FilesError,
	FilesErrorCode,
	FilesFindOutput,
	FilesListOutput,
	FilesReadOutput,
	FilesStatOutput,
} from "@codeworksh/contract";
import { Codework as Client } from "@codeworksh/widget/backend";
import { Effect, Schema } from "effect";
import * as Codework from "./codework.ts";

const isFilesErrorCode = Schema.is(FilesErrorCode);
const decodeList = Schema.decodeUnknownEffect(FilesListOutput);
const decodeRead = Schema.decodeUnknownEffect(FilesReadOutput);
const decodeStat = Schema.decodeUnknownEffect(FilesStatOutput);
const decodeFind = Schema.decodeUnknownEffect(FilesFindOutput);

const toFilesError = (error: {
	readonly reason: string;
	readonly code?: string | undefined;
	readonly message: string;
}) =>
	new FilesError({
		reason: error.reason === "unavailable" || error.reason === "detached" ? error.reason : "failed",
		...(error.code !== undefined && isFilesErrorCode(error.code) ? { code: error.code } : {}),
		message: error.message,
	});

const callDaemon = <A>(
	spaceId: string,
	method: "list" | "read" | "stat" | "find",
	input: Record<string, unknown>,
	decode: (value: unknown) => Effect.Effect<A, Schema.SchemaError>,
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) =>
	Effect.gen(function* () {
		const client = yield* machine;
		const reply = yield* Codework.call(
			(rpc) =>
				rpc("daemon.call", { plugin: "files", spaceId, method, input }).pipe(
					Effect.map((output) => ({ output })),
					Effect.catchTag("DaemonCallError", (error) => Effect.succeed({ failed: error })),
				),
			{ timeout: "30 seconds" },
		).pipe(Effect.provideService(Client, client));
		if ("failed" in reply) return yield* toFilesError(reply.failed);
		return yield* decode(reply.output).pipe(
			Effect.mapError((error) => new FilesError({ reason: "failed", message: error.message })),
		);
	});

export const list = Effect.fn("Files.list")(function* (
	input: { readonly spaceId: string; readonly path?: string | undefined },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callDaemon(
		input.spaceId,
		"list",
		input.path === undefined ? {} : { path: input.path },
		decodeList,
		machine,
	);
});

export const read = Effect.fn("Files.read")(function* (
	input: {
		readonly spaceId: string;
		readonly path: string;
		readonly offset?: number | undefined;
		readonly maxBytes?: number | undefined;
		readonly encoding?: "auto" | "utf8" | "base64" | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callDaemon(
		input.spaceId,
		"read",
		{
			path: input.path,
			...(input.offset === undefined ? {} : { offset: input.offset }),
			...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
			...(input.encoding === undefined ? {} : { encoding: input.encoding }),
		},
		decodeRead,
		machine,
	);
});

export const stat = Effect.fn("Files.stat")(function* (
	input: { readonly spaceId: string; readonly path: string },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callDaemon(input.spaceId, "stat", { path: input.path }, decodeStat, machine);
});

export const find = Effect.fn("Files.find")(function* (
	input: {
		readonly spaceId: string;
		readonly query: string;
		readonly under?: string | undefined;
		readonly kind?: "file" | "directory" | undefined;
		readonly limit?: number | undefined;
	},
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	return yield* callDaemon(
		input.spaceId,
		"find",
		{
			query: input.query,
			...(input.under === undefined ? {} : { under: input.under }),
			...(input.kind === undefined ? {} : { kind: input.kind }),
			...(input.limit === undefined ? {} : { limit: input.limit }),
		},
		decodeFind,
		machine,
	);
});

export const wake = Effect.fn("Files.wake")(function* (
	input: { readonly spaceId: string },
	machine: Effect.Effect<typeof Client.Service, CodeworkUnavailable>,
) {
	const client = yield* machine;
	const reply = yield* Codework.call(
		(rpc) =>
			rpc("daemon.wake", { spaceId: input.spaceId }).pipe(
				Effect.as({ ok: true as const }),
				Effect.catchTag("DaemonCallError", (error) => Effect.succeed({ failed: toFilesError(error) })),
				Effect.catch((error) =>
					Effect.succeed({
						failed: new FilesError({
							reason: "failed",
							message: error instanceof Error ? error.message : String(error),
						}),
					}),
				),
			),
		// Waking a remote sandbox can take longer than an ordinary read.
		{ timeout: "120 seconds" },
	).pipe(Effect.provideService(Client, client));
	if ("failed" in reply) return yield* reply.failed;
});
