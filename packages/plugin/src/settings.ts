import { Model as AikitModel, type Protocol } from "@codeworksh/aikit";
import { Effect, Result, Schema, type SchemaAST, SchemaGetter, SchemaIssue } from "effect";
import * as IpInterface from "effect/net/IpInterface";
import * as IpNetwork from "effect/net/IpNetwork";
import type { ServerConfig } from "./plugin/mcp.ts";
import { NonNegativeInt } from "@codeworksh/schema/common";
import { ThinkingLevel } from "@codeworksh/schema/model";
import { MaxTurns } from "@codeworksh/schema/thread";
import { WorktreeBaseRef, WorktreeDefaultMode } from "@codeworksh/schema/worktree";
import { isAikitModelInfo, validateAikitModelInfo } from "./schema.ts";

export { MaxTurns, ThinkingLevel, WorktreeBaseRef, WorktreeDefaultMode };
export const ToolExecution = Schema.Literals(["sequential", "parallel"]);
export type ToolExecution = typeof ToolExecution.Type;
const Budgets = Schema.Record(
	Schema.Literals(Object.values(AikitModel.ThinkingLevelEnum).filter((level) => level !== "off")),
	Schema.optional(Schema.Finite),
);

/** Aikit does not export its request schema; keep this routing surface checked against its public types. */
export const requestFields = {
	temperature: Schema.optional(Schema.Finite),
	maxTokens: Schema.optional(Schema.Finite),
	cacheRetention: Schema.optional(Schema.Literals(["none", "short", "long"])),
	headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
	timeoutMs: Schema.optional(Schema.Finite),
	idleTimeoutMs: Schema.optional(Schema.Finite),
	maxRetries: Schema.optional(Schema.Finite),
	metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
	thinkingBudgets: Schema.optional(Budgets),
	baseURL: Schema.optional(Schema.String),
	method: Schema.optional(Schema.Literals(Object.values(AikitModel.APIMethodEnum))),
} satisfies Record<
	| Exclude<keyof Protocol.CommonOptions, "signal" | "sessionId" | "reasoning" | "apiKey" | "onPayload">
	| "baseURL"
	| "method",
	Schema.Top
>;

/**
 * An API key named, never written: `"${NAME}"`, read from the host process environment when the
 * model is called. Settings only ever hold the variable's name.
 */
const keyReference = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const keyReferenceError = 'apiKey must reference an environment variable, e.g. "${OPENAI_API_KEY}"';
export const KeyReference = Schema.String.check(
	Schema.makeFilter((value) => keyReference.test(value) || keyReferenceError),
);

/** The variable a `"${NAME}"` reference names. */
export const keyName = (reference: string): string => keyReference.exec(reference)?.[1] ?? reference;

const reserved = new Set([
	"toolChoice",
	"activeTools",
	"provider",
	"id",
	"signal",
	"sessionId",
	"reasoning",
	"modelId",
	"onPayload",
	"api",
	"npm",
	"providerOptionsKey",
	"compat",
	"thinkingLevelMap",
]);

/** The wire protocol a model speaks, which a catalog entry may have wrong for a local endpoint. */
export const ModelProtocol = Schema.Literals(Object.values(AikitModel.KnownProviderEnum));

export const Block = Schema.StructWithRest(
	Schema.Struct({
		...requestFields,
		protocol: Schema.optional(ModelProtocol),
		thinkingLevel: Schema.optional(ThinkingLevel),
		toolExecution: Schema.optional(ToolExecution),
		contextWindow: Schema.optional(Schema.Finite),
		/** Which environment variable holds the key for this model: `"${NAME}"`. */
		apiKey: Schema.optional(KeyReference),
		extras: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
).check(
	Schema.makeFilter(
		(value) => Object.keys(value).every((key) => !reserved.has(key)) || "Reserved configuration key in model options",
	),
);
export type Block = typeof Block.Type;

export const Model = Schema.Struct({
	provider: Schema.optional(Schema.String),
	id: Schema.optional(Schema.String),
	thinkingLevel: Schema.optional(ThinkingLevel),
	toolExecution: Schema.optional(ToolExecution),
	thinkingBudgets: Schema.optional(Budgets),
	options: Schema.optional(Block),
	providerOptions: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Block))),
});
const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const decodeModelEntry = (value: unknown, options: SchemaAST.ParseOptions) =>
	Effect.try({
		try: () => {
			const entry = validateAikitModelInfo(value, "models entry");
			if (entry.provider.key !== undefined && !keyReference.test(entry.provider.key)) {
				throw new Error(`models entry ${entry.provider.id}/${entry.id}: provider.key: ${keyReferenceError}`);
			}
			return entry;
		},
		catch: (cause) => new SchemaIssue.InvalidValue({ message: reasonOf(cause) }, value, options),
	});

/**
 * A catalog entry in settings: an aikit `Model.Info`, read exactly like an entry of the generated
 * catalog. The one difference is `provider.key`, which must be a `"${NAME}"` reference.
 */
export const ModelEntry = Schema.Unknown.pipe(
	Schema.decodeTo(Schema.declare<AikitModel.Info>(isAikitModelInfo, { expected: "aikit Model.Info" }), {
		decode: SchemaGetter.transformEffect(decodeModelEntry),
		encode: SchemaGetter.transformEffect(decodeModelEntry),
	}),
);
export type ModelEntry = typeof ModelEntry.Type;

/** A module to load: a path, a `file:` URL, or a package spec. */
const PluginReference = Schema.String.check(Schema.isNonEmpty());
/**
 * Configuration for a plugin something else already selected, named by its ID (`plugin`) or by
 * its registered module string (`package`). It never loads anything: an entry naming a plugin
 * that is not in the selection is ignored.
 */
const config = {
	enabled: Schema.optional(Schema.Boolean),
	options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
};
export const PluginPatch = Schema.Union(
	[Schema.Struct({ plugin: PluginReference, ...config }), Schema.Struct({ package: PluginReference, ...config })],
	// `oneOf`, so an entry carrying both keys is a decode failure rather than one of them being
	// quietly dropped -- naming a plugin two ways at once says two different things.
	{ mode: "oneOf" },
);
export const PluginEntry = Schema.Union([PluginReference, PluginPatch]);
export type PluginEntry = typeof PluginEntry.Type;

/**
 * Agent-level retry of a turn whose provider request failed transiently (rate limit, overload,
 * 5xx, dropped connection). Delays double from `baseDelayMs` and stop growing at `maxDelayMs`;
 * a server that asks for a longer wait than `maxDelayMs` is not retried. `maxRetries: 0` is off.
 *
 * Separate from `model.options.maxRetries`, which retries inside the provider SDK and defaults to
 * 0 so that the two do not multiply, and so a quota error reaches the loop instead of being retried.
 */
export const Retry = Schema.Struct({
	maxRetries: Schema.optional(NonNegativeInt),
	baseDelayMs: Schema.optional(NonNegativeInt),
	maxDelayMs: Schema.optional(NonNegativeInt),
});
export interface RetryPolicy {
	readonly maxRetries: number;
	readonly baseDelayMs: number;
	readonly maxDelayMs: number;
}

/**
 * Consecutive host crashes without durable progress before a resumed run ends as `crashloop`.
 * Positive integer (`>= 1`), or `-1` to disable crashloop termination. Default `5`.
 */
export const RestartLimit = Schema.Union([Schema.Literal(-1), Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))]);
export type RestartLimit = typeof RestartLimit.Type;

/** A trusted proxy as written: an IP address, or a CIDR range; none for anything else. */
export const proxyNetwork = (entry: string): IpNetwork.IpNetwork | undefined =>
	Result.getOrUndefined(Result.map(IpInterface.fromString(entry.trim()), IpNetwork.fromInterface));

export const TrustedProxy = Schema.String.check(
	Schema.makeFilter(
		(entry) => proxyNetwork(entry) !== undefined || `${JSON.stringify(entry)} is not an IP address or CIDR range`,
	),
);

/**
 * How `codework serve` listens. Read from the user settings file alone: a project must not say
 * which proxy its machine believes.
 */
export const Server = Schema.Struct({
	/** Peers whose `X-Forwarded-Proto` is believed, besides loopback. */
	trustedProxy: Schema.optional(Schema.Array(TrustedProxy)),
	/** Allow unencrypted non-loopback HTTP/WS traffic. */
	allowInsecureHttp: Schema.optional(Schema.Boolean),
});

/**
 * Git worktree defaults and lifecycle hooks.
 * `directory` is read from the user settings file alone so a repository cannot direct
 * worktree writes to arbitrary host paths; all other fields merge user -> project.
 */
export const Worktree = Schema.Struct({
	/** Root directory for newly created worktrees (user-layer only; defaults to `<home>/worktrees`). */
	directory: Schema.optional(Schema.String),
	/** Branch prefix applied to generated worktree branches (`""` disables prefix; default `"codework"`). */
	branchPrefix: Schema.optional(Schema.String),
	/** Default base ref when creating a worktree without an explicit base (`"default"` or `"current"`). */
	baseRef: Schema.optional(WorktreeBaseRef),
	/** Default checkout mode for new sessions (`"local"` or `"worktree"`). */
	defaultMode: Schema.optional(WorktreeDefaultMode),
	/** Fallback gitignored file patterns copied into new worktrees when `.worktreeinclude` is absent. */
	include: Schema.optional(Schema.Array(Schema.String)),
	/** Optional shell script executed inside a newly created worktree with `CODEWORK_WORKTREE_*` env vars. */
	setup: Schema.optional(Schema.String),
	/** Optional shell script executed inside a worktree right before removal/archiving. */
	archive: Schema.optional(Schema.String),
});

export const Patch = Schema.Struct({
	$schema: Schema.optional(Schema.String),
	plugins: Schema.optional(Schema.Array(PluginEntry)),
	model: Schema.optional(Model),
	models: Schema.optional(Schema.Array(ModelEntry)),
	retry: Schema.optional(Retry),
	restartLimit: Schema.optional(RestartLimit),
	maxTurns: Schema.optional(MaxTurns),
	server: Schema.optional(Server),
	worktree: Schema.optional(Worktree),
});
export type Patch = typeof Patch.Type;

/**
 * One plugin entry, and where it came from.
 *
 * Flattening every layer's `plugins` into one array loses the file that declared each entry, and
 * that cannot be recovered afterwards: two layers may declare the same string, so attribution is
 * genuinely gone rather than merely inconvenient. Three things need it -- anchoring a relative
 * path, naming the declaring layer in `plugin list`, and the missing-plugin diagnostic -- so the
 * loaded shape carries it from the start.
 *
 * In simple terms:
 * `written` - is what module the developer is declaring - what
 * `file` - where the module is being declared - where
 * `entry` - the resolved path of the module, relative to the `file`; especially needed for local.
 *
 * Example:
 * written: "@acme/x@^1"
 * entry:   "@acme/x@^1"
 * file:    "/Users/me/.codework/settings.jsonc"
 *
 * written: "./plugins/mine.mjs"
 * entry:   "/Users/me/.codework/plugins/mine.mjs"
 * file:    "/Users/me/.codework/settings.jsonc"
 */
export interface Declared {
	/** The entry exactly as the file spells it, which is the string a person will search for. */
	readonly written: PluginEntry;
	/** The same entry with any relative path anchored to the directory of its declaring file. */
	readonly entry: PluginEntry;
	/** The settings file that declared it. */
	readonly file: string;
}

/** A `models` entry, and the settings file that declared it. */
export interface DeclaredModel {
	readonly entry: AikitModel.Info;
	readonly file: string;
}

/** One server from an `mcp.json`, and the file that defined it. */
export interface McpServer {
	readonly name: string;
	readonly config: ServerConfig;
	readonly file: string;
	/** Which `mcp.json` defined it: the user's, or the project's. */
	readonly from: "user" | "project";
}

/**
 * The `mcp.json` layers: the user file, then the project's, whose entries replace the user's of the
 * same name or connector.
 */
export interface McpSettings {
	readonly servers: ReadonlyArray<McpServer>;
	/** Files and entries that could not be used. Each is skipped; everything else still loads. */
	readonly errors: ReadonlyArray<string>;
}

export interface Info {
	/**
	 * Plugin entries added to the harness selection, in order: every layer's entries, lowest
	 * priority first, so a project's list extends the user's rather than replacing it.
	 *
	 * Anchored, and stripped of provenance: this is the list the loader consumes. {@link Info.declared}
	 * is the same list with the file each entry came from.
	 */
	readonly plugins: ReadonlyArray<PluginEntry>;
	/** {@link Info.plugins}, with the origin of each entry. Same order, same length. */
	readonly declared: ReadonlyArray<Declared>;
	/**
	 * Catalog entries from every layer, lowest priority first. Applied over the generated catalog
	 * in this order, so for one `provider.id` + `id` the last entry wins.
	 */
	readonly models: ReadonlyArray<DeclaredModel>;
	/** Without `provider` and `id`, a session runs a model picked from the logged-in providers. */
	readonly model: typeof Model.Type & {
		readonly thinkingLevel: AikitModel.ThinkingLevel;
		readonly toolExecution: ToolExecution;
	};
	readonly retry: RetryPolicy;
	/** Consecutive host crashes without durable progress before ending as `crashloop`; `-1` disables. */
	readonly restartLimit: RestartLimit;
	/** Maximum tool-calling turns per run; `-1` disables an inherited limit. Absent = unlimited. */
	readonly maxTurns?: MaxTurns;
	readonly mcp: McpSettings;
	/** From the user settings file alone. */
	readonly server: {
		readonly trustedProxy: ReadonlyArray<string>;
		readonly allowInsecureHttp: boolean;
	};
	readonly worktree: {
		/** Absent = `<home>/worktrees` on the host (or sandbox-local dir in remote sandboxes). */
		readonly directory?: string;
		readonly branchPrefix: string;
		readonly baseRef: WorktreeBaseRef;
		readonly defaultMode: WorktreeDefaultMode;
		readonly include: ReadonlyArray<string>;
		readonly setup: string;
		readonly archive: string;
	};
}

/** Let aikit supply model-aware generation defaults. */
export const defaults: Info = {
	plugins: [],
	declared: [],
	models: [],
	model: {
		thinkingLevel: "medium",
		toolExecution: "sequential",
		options: { timeoutMs: 3_600_000, idleTimeoutMs: 300_000, maxRetries: 0 },
	},
	retry: { maxRetries: 3, baseDelayMs: 2_000, maxDelayMs: 60_000 },
	restartLimit: 5,
	mcp: { servers: [], errors: [] },
	server: { trustedProxy: [], allowInsecureHttp: false },
	worktree: {
		branchPrefix: "codework",
		baseRef: "default",
		defaultMode: "local",
		include: [],
		setup: "",
		archive: "",
	},
};
