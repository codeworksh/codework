import { Schema } from "effect";

/** How hard a model reasons, ascending: aikit's `ThinkingLevel`, which the harness holds this to. */
export const ThinkingLevel = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = typeof ThinkingLevel.Type;

export class ModelCatalogError extends Schema.TaggedError<ModelCatalogError>()("Runner.ModelCatalogError", {
	path: Schema.String,
	reason: Schema.Literals(["unreadable", "empty", "invalid"]),
	detail: Schema.String,
}) {
	override get message(): string {
		return this.detail;
	}
}

export * as ModelSchema from "./model.ts";
