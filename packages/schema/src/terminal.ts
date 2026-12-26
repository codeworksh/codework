import { Schema } from "effect";
import { uuidv7 } from "uuidv7";
import { AbsolutePath, optional, withStatics } from "./common.ts";

export const TerminalID = Schema.String.pipe(
	Schema.brand("TerminalID"),
	withStatics((schema) => ({
		create: () => schema.make(`trm_${uuidv7()}`),
	})),
);
export type TerminalID = typeof TerminalID.Type;

export const TerminalStatus = Schema.Literals(["running", "exited"]);
export type TerminalStatus = typeof TerminalStatus.Type;

export const TerminalErrorReason = Schema.Literals(["unavailable", "detached", "not_found", "unsupported", "failed"]);
export type TerminalErrorReason = typeof TerminalErrorReason.Type;

export class TerminalError extends Schema.TaggedError<TerminalError>()("TerminalError", {
	reason: TerminalErrorReason,
	message: Schema.String,
}) {}

export const HostCapabilities = Schema.Struct({
	pty: Schema.Boolean,
});
export type HostCapabilities = typeof HostCapabilities.Type;

export const SandboxCapabilities = Schema.Struct({
	pty: Schema.Boolean,
});
export type SandboxCapabilities = typeof SandboxCapabilities.Type;

export const TerminalInfo = Schema.Struct({
	id: TerminalID,
	spaceId: Schema.String,
	cwd: AbsolutePath,
	shell: Schema.String,
	cols: Schema.Int,
	rows: Schema.Int,
	status: TerminalStatus,
	title: optional(Schema.String),
	busy: optional(Schema.Boolean),
	process: optional(Schema.String),
	exitCode: optional(Schema.Int),
	clearEpoch: Schema.Int,
	createdAt: Schema.Finite,
});
export type TerminalInfo = typeof TerminalInfo.Type;

export const TerminalEvent = Schema.Union([
	Schema.Struct({
		_tag: Schema.Literal("Snapshot"),
		epoch: Schema.Int,
		seq: Schema.Int,
		cols: Schema.Int,
		rows: Schema.Int,
		data: Schema.Uint8ArrayFromBase64,
	}),
	Schema.Struct({
		_tag: Schema.Literal("Output"),
		epoch: Schema.Int,
		seq: Schema.Int,
		data: Schema.Uint8ArrayFromBase64,
	}),
	Schema.Struct({
		_tag: Schema.Literal("Cleared"),
		epoch: Schema.Int,
		seq: Schema.Int,
	}),
	Schema.Struct({
		_tag: Schema.Literal("Meta"),
		title: optional(Schema.String),
		cwd: optional(Schema.String),
		busy: optional(Schema.Boolean),
		process: optional(Schema.String),
	}),
	Schema.Struct({
		_tag: Schema.Literal("Resized"),
		cols: Schema.Int,
		rows: Schema.Int,
	}),
	Schema.Struct({
		_tag: Schema.Literal("Exited"),
		epoch: Schema.Int,
		seq: Schema.Int,
		exitCode: Schema.Int,
		signal: optional(Schema.Int),
	}),
]);
export type TerminalEvent = typeof TerminalEvent.Type;

export const TerminalReadResult = Schema.Struct({
	text: Schema.String,
	lineStart: Schema.Int,
	lineEnd: Schema.Int,
	totalLines: Schema.Int,
	truncated: Schema.Boolean,
	seq: Schema.Int,
	status: TerminalStatus,
	exitCode: optional(Schema.Int),
});
export type TerminalReadResult = typeof TerminalReadResult.Type;

export * as TerminalSchema from "./terminal.ts";
