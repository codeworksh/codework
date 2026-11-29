import { Schema } from "effect";

export class SettingsError extends Schema.TaggedError<SettingsError>()("SettingsError", {
	path: Schema.String,
	reason: Schema.Literals(["read", "write", "parse", "decode"]),
	detail: Schema.String,
}) {
	override get message(): string {
		return `${this.path}: ${this.reason}: ${this.detail}`;
	}
}

/** The file changed since the caller read it. */
export class SettingsConflictError extends Schema.TaggedError<SettingsConflictError>()("SettingsConflictError", {
	path: Schema.String,
}) {
	override get message(): string {
		return `${this.path} changed since it was read`;
	}
}

export * as SettingsSchema from "./settings.ts";
