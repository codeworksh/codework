import type { Message } from "@codeworksh/aikit";
import { Effect, JsonSchema, type Layer, Schema, SchemaAST, SchemaRepresentation } from "effect";
import type { TSchema } from "typebox";
import { ToolExecutionError } from "./tool/error.ts";
import type { ToolProgress } from "./tool/progress.ts";

/**
 * The tool definition + handler model.
 *
 * A tool definition is pure, serializable data: name, description, and Effect
 * Schema for parameters / success / failure. Execution is a separate `Handler`
 * — an `Effect` whose capability dependencies (e.g. `ToolShell`) live in its
 * requirements `R`, provided by a Layer at runtime. Separating the two is the
 * main testing win: assert on the definition as plain data, and run the handler
 * against a stub capability Layer.
 *
 * Effect Schema is the single source of truth. {@link toAikitTool} derives a
 * provider-safe JSON Schema object for the aikit wire view; the harness
 * decode/encodes arguments and results with Effect Schema natively (it does not
 * use aikit's Typebox validators).
 */

/** What the model reads next turn (the `content` side of content/details). */
export type ModelContent = ReadonlyArray<Message.TextContent | Message.ImageContent>;

/** Who invoked a tool call: the model or another tool via `ToolCaller`. */
export const ToolCallerKind = Schema.Literals(["model", "tools"]);
export type ToolCallerKind = typeof ToolCallerKind.Type;

/** Per-call metadata handed to a handler instead of positional args. */
export const ToolCallContext = Schema.Struct({
	callID: Schema.String,
	toolName: Schema.String,
	rawArgs: Schema.Record(Schema.String, Schema.Unknown),
	/** Id of the model the call answers, when known. */
	modelId: Schema.optional(Schema.String),
	/** Input modalities of the model the call answers, e.g. `["text", "image"]`. */
	modelInput: Schema.optional(Schema.Array(Schema.Literals(["text", "image"]))),
	/** Who invoked this call: the model or another tool via `ToolCaller`. */
	caller: Schema.optional(ToolCallerKind),
	/** Immediate calling tool's callID (e.g. "tc_1" or "tc_1/1") when `caller === "tools"`. */
	parentCallId: Schema.optional(Schema.String),
	/** Outermost model-issued transcript callID (e.g. "tc_1") when `caller === "tools"`. */
	rootCallId: Schema.optional(Schema.String),
});
export type ToolCallContext = typeof ToolCallContext.Type;

/**
 * Where a tool is reachable. `direct` and `model` tools are declared to the model each turn;
 * `model` ones are never callable from other tools. `codemode` and `deferred` tools stay off the
 * wire until loaded, and `hidden` ones never reach the model.
 */
export const ToolExposure = Schema.Literals(["direct", "model", "codemode", "deferred", "hidden"]);
export type ToolExposure = typeof ToolExposure.Type;

/** Whether a tool is declared to the model every turn. Omitted exposure means `direct`. */
export const declared = (def: { readonly exposure?: ToolExposure }): boolean =>
	def.exposure === undefined || def.exposure === "direct" || def.exposure === "model";

/** Whether another tool may invoke this tool via `ToolCaller`. `model` and `hidden` are excluded. */
export const callable = (def: { readonly exposure?: ToolExposure }): boolean =>
	def.exposure === undefined ||
	def.exposure === "direct" ||
	def.exposure === "codemode" ||
	def.exposure === "deferred";

export { ToolCaller, type IToolCaller, type NestedCallOptions, type NestedToolResult } from "./tool/caller.ts";

/**
 * Whether an interrupted call may be re-executed after a host crash or shutdown.
 * `unsafe` (default) aborts an in-flight call on recovery; `safe` re-runs it if idempotent.
 */
export const ToolReplay = Schema.Literals(["safe", "unsafe"]);
export type ToolReplay = typeof ToolReplay.Type;

/**
 * A pure tool definition. Parametrised over the *schema* instances so the
 * decoded parameter/success/failure types can be recovered via `["Type"]`.
 */
export interface ToolDef<
	Name extends string = string,
	Params extends Schema.Top = Schema.Top,
	Success extends Schema.Top = Schema.Top,
	Failure extends Schema.Top = Schema.Top,
> {
	readonly name: Name;
	readonly description: string;
	/** Human-readable display label (kept from the previous `AgentTool`). */
	readonly label?: string;
	/**
	 * A short one-line summary for compact tool listings (e.g. a system-prompt tool index),
	 * distinct from the fuller `description`.
	 */
	readonly promptSnippet?: string;
	/** Optional guideline bullets appended to the default system prompt Guidelines section when this tool is active. */
	readonly promptGuidelines?: ReadonlyArray<string>;
	/** Where the tool is reachable. Omit → `direct`. */
	readonly exposure?: ToolExposure;
	/** Whether an interrupted call may be replayed after a host crash or shutdown. Omit → `unsafe`. */
	readonly replay?: ToolReplay;
	/**
	 * Repair argument shapes models commonly send before they are validated against
	 * `parameters`. Return a copy; a throw makes the arguments invalid.
	 */
	readonly prepareArguments?: (args: unknown) => unknown;
	readonly parameters: Params;
	/**
	 * How the provider constrains the generated arguments. `{ type: "json_schema", strict: "prefer" }` sends
	 * `parameters` in strict mode where the provider can express it and falls back to non-strict otherwise.
	 */
	readonly constrainedSampling?: Message.Tool["constrainedSampling"];
	readonly success: Success;
	/** Declared, model-visible failures (typed). Omit for tools that cannot fail expectedly. */
	readonly failure?: Failure;
	/** Render success for the model. Omit → executor falls back to JSON text. */
	readonly encodeContent?: (success: Success["Type"]) => ModelContent;
	/** Render an expected failure for the model. Omit → executor falls back to JSON text. */
	readonly encodeFailureContent?: (failure: Failure["Type"]) => ModelContent;
	/**
	 * The `details` kept with a success, for UIs and programmatic consumers. Omit → the encoded
	 * success. Set it when `encodeContent` already carries the payload, so it is not stored twice.
	 */
	readonly encodeDetails?: (success: Success["Type"]) => unknown;
	/**
	 * Compact summary of what a nested call acted on (e.g. `{ path }` for file tools),
	 * computed from validated params so it is kept even when large arguments are omitted
	 * from nested call records and live events. Must be pure and serialize to <= 1,024 chars
	 * of strict JSON; larger or invalid values are dropped.
	 */
	readonly subject?: (params: Params["Type"]) => Record<string, unknown>;
}

/** A handler: validated params + context → typed success or typed failure. */
export type Handler<Params extends Schema.Top, Success extends Schema.Top, Failure extends Schema.Top, R = never> = (
	params: Params["Type"],
	ctx: ToolCallContext,
) => Effect.Effect<Success["Type"], Failure["Type"], R>;

/** A definition paired with its handler (the unit the executor runs). */
export interface ToolImpl<
	Name extends string = string,
	Params extends Schema.Top = Schema.Top,
	Success extends Schema.Top = Schema.Top,
	Failure extends Schema.Top = Schema.Top,
	R = never,
> {
	readonly definition: ToolDef<Name, Params, Success, Failure>;
	readonly handler: Handler<Params, Success, Failure, R>;
}

// Heterogeneous-collection aliases. `any` for the schema generics keeps handlers
// of differing parameter types assignable into one array (the precise generics
// live on the authoring helpers below).
// biome-ignore lint/suspicious/noExplicitAny: erased schema generics for storage
export type AnyToolDef = ToolDef<string, any, any, any>;
// biome-ignore lint/suspicious/noExplicitAny: erased schema generics for storage
export type AnyToolImpl<R = never> = ToolImpl<string, any, any, any, R>;

interface DefineInput<
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top,
> {
	readonly name: Name;
	readonly description: string;
	readonly label?: string;
	readonly promptSnippet?: string;
	readonly promptGuidelines?: ReadonlyArray<string>;
	readonly exposure?: ToolExposure;
	readonly replay?: ToolReplay;
	readonly prepareArguments?: (args: unknown) => unknown;
	readonly parameters: Params;
	readonly constrainedSampling?: Message.Tool["constrainedSampling"];
	readonly success: Success;
	readonly failure?: Failure;
	readonly encodeContent?: (success: Success["Type"]) => ModelContent;
	readonly encodeFailureContent?: (failure: Failure["Type"]) => ModelContent;
	readonly encodeDetails?: (success: Success["Type"]) => unknown;
	readonly subject?: (params: Params["Type"]) => Record<string, unknown>;
}

/** Define a pure tool (handler attached later via {@link implement} or a toolkit). */
export const define = <
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top = Schema.Top,
>(
	input: DefineInput<Name, Params, Success, Failure>,
): ToolDef<Name, Params, Success, Failure> => ({
	...input,
});

/** Attach a handler to an existing definition (the testable def/exec split). */
export const implement = <
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top,
	R = never,
>(
	definition: ToolDef<Name, Params, Success, Failure>,
	handler: Handler<Params, Success, Failure, R>,
): ToolImpl<Name, Params, Success, Failure, R> => ({ definition, handler });

/** Sugar for the co-located case: a definition with its handler in one object. */
export const make = <
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top = Schema.Top,
	R = never,
>(
	input: DefineInput<Name, Params, Success, Failure> & {
		readonly handler: Handler<Params, Success, Failure, R>;
	},
): ToolImpl<Name, Params, Success, Failure, R> => {
	const { handler, ...rest } = input;
	return { definition: define(rest), handler };
};

/**
 * A tool ready to register: its capability requirements have been discharged, leaving only
 * the executor-provided {@link ToolProgress}. The registry and executor hold `RegisteredTool`s
 * and are non-generic (only `handle` is generic, over a progress sink's `RProgress`), so any
 * number of tools — built-in or
 * third-party/plugin — compose without a shared capability union
 */
export interface RegisteredTool {
	readonly definition: AnyToolDef;
	readonly handler: (
		params: unknown,
		ctx: ToolCallContext,
	) => Effect.Effect<unknown, ToolExecutionError, ToolProgress>;
}

const toRegistered = <
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top,
>(
	definition: ToolDef<Name, Params, Success, Failure>,
	handler: Handler<Params, Success, Failure, ToolProgress>,
): RegisteredTool => ({
	definition,
	// The executor decodes with `definition.parameters` before invoking this
	// erased handler, so restoring the authored parameter type is safe here.
	handler: (params, ctx) =>
		handler(params as Params["Type"], ctx).pipe(
			Effect.mapError((cause) => new ToolExecutionError({ toolName: definition.name, cause })),
		),
});

/** Register a tool whose only requirement is the executor-provided progress service. */
export const register = <
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top,
>(
	impl: ToolImpl<Name, Params, Success, Failure, ToolProgress>,
): RegisteredTool => toRegistered(impl.definition, impl.handler);

/**
 * Discharge a tool's capability requirements into a {@link RegisteredTool}, erasing its `R`
 * (the executor still provides `ToolProgress`). This is the registration boundary: a
 * plugin/third-party tool provides its own fully-resolved capability Layer here, so the
 * registry never has to unify anyone's `R`.
 */
export const provide = <
	Name extends string,
	Params extends Schema.Top,
	Success extends Schema.Top,
	Failure extends Schema.Top,
	R,
>(
	impl: ToolImpl<Name, Params, Success, Failure, R | ToolProgress>,
	layer: Layer.Layer<R>,
): RegisteredTool =>
	// `Effect.provide` discharges `R`, leaving `ToolProgress`. TS can't simplify
	// `Exclude<ToolProgress, R>` for a generic `R`, so localize the cast before
	// crossing the registered-tool boundary.
	toRegistered(impl.definition, ((params, ctx) => impl.handler(params, ctx).pipe(Effect.provide(layer))) as Handler<
		Params,
		Success,
		Failure,
		ToolProgress
	>);

const providerJsonSchema = "codework/providerJsonSchema";

/**
 * Parameters from a JSON Schema someone else wrote, such as an MCP server's `inputSchema`. The
 * provider receives it exactly as written; arguments are validated against its Effect translation,
 * `pattern`s included: the user chose the server. A schema the translation cannot express (an
 * external `$ref`, a pattern invalid in Unicode mode) validates nothing, since rejecting arguments
 * the schema allows would be worse than letting the server check them.
 */
export const fromJsonSchema = (schema: Record<string, unknown>): Schema.Top => {
	const validator = (() => {
		try {
			const draft07 =
				(typeof schema.$schema === "string" && schema.$schema.includes("draft-07")) || "definitions" in schema;
			return SchemaRepresentation.fromJsonSchemaDocument(
				draft07 ? JsonSchema.fromSchemaDraft07(schema) : JsonSchema.fromSchemaDraft2020_12(schema),
				{ patterns: "apply" },
			);
		} catch {
			return Schema.Unknown;
		}
	})();
	return validator.annotate({ [providerJsonSchema]: schema });
};

/**
 * Whether `schema` came from {@link fromJsonSchema}. Its arguments are checked as JSON Schema checks
 * them: a key a closed object does not declare is an error, not dropped, since the tool receives the
 * arguments as written.
 */
export const isFromJsonSchema = (schema: Schema.Top) =>
	SchemaAST.resolveAt<Record<string, unknown>>(providerJsonSchema)(schema.ast) !== undefined;

/**
 * Derive a provider-safe JSON Schema object from an Effect Schema. This is the
 * single boundary that crosses into the provider wire; if a provider rejects a
 * construct, fix it here. Draft-07 inlines the root (no top-level `$ref`).
 */
export const toProviderJsonSchema = (schema: Schema.Top): Record<string, unknown> => {
	const written = SchemaAST.resolveAt<Record<string, unknown>>(providerJsonSchema)(schema.ast);
	if (written !== undefined) return written;
	// Effect reads `Struct({})` as TS `{}` (any non-null) and emits `{ not: { type: "null" } }`;
	// providers require an object, so emit one shaped like a non-empty struct's.
	const encoded = SchemaAST.toEncoded(schema.ast);
	if (
		SchemaAST.isObjects(encoded) &&
		encoded.propertySignatures.length === 0 &&
		encoded.indexSignatures.length === 0
	) {
		return { type: "object", properties: {}, additionalProperties: true };
	}
	return Schema.toStandardJSONSchemaV1(schema)["~standard"].jsonSchema.input({ target: "draft-07" });
};

/**
 * Build the aikit `Message.Tool` wire view from a definition. The derived JSON
 * Schema object satisfies aikit's `parameters` slot structurally at runtime; the
 * single localized cast keeps aikit untouched (decision 3-A).
 */
export const toAikitTool = (def: AnyToolDef): Message.Tool => ({
	name: def.name,
	description: def.description,
	parameters: toProviderJsonSchema(def.parameters) as unknown as TSchema,
	...(def.constrainedSampling === undefined ? {} : { constrainedSampling: def.constrainedSampling }),
});
