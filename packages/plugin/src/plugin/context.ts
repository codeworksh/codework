import type { Model } from "@codeworksh/aikit";
import type { Effect } from "effect";
import type { SessionID, ThreadID } from "@codeworksh/schema/ids";
import type { Info as LocationInfo } from "@codeworksh/schema/location";
import type { Data, Definition, Payload, PublishOptions } from "@codeworksh/schema/event";
import type { SandboxIO } from "../sandbox/io.ts";
import type { Info as SettingsInfo } from "../settings.ts";
import type { Models } from "./models.ts";
import type { PluginRegistry } from "./registry.ts";

export type PromptResolver = (ctx: SharedPluginContext) => string | Promise<string>;

export interface Config {
	readonly promptCustom?: PromptResolver;
	readonly promptSystemAppend?: PromptResolver;
}

/**
 * The publish half of the harness event bus.
 *
 * Narrowed to `publish` on purpose: a plugin announces what it did, it does not read the journal.
 * Kernel event types are reserved — the harness rejects a plugin publishing one — so a plugin's
 * own definitions must be namespaced `plugin.<id>.*`.
 */
export interface Events {
	readonly publish: <D extends Definition>(
		definition: D,
		data: Data<D>,
		options?: PublishOptions,
	) => Effect.Effect<Payload<D>>;
}

/**
 * The harness's own directories on the host, all under its home (`--home`, `~/.codework` by
 * default). App-level: the same for every session, and never a session's project or its sandbox.
 */
export interface Paths {
	readonly home: string;
	readonly bin: string;
	readonly cache: string;
	readonly data: string;
	readonly log: string;
}

/** One object, shared by every plugin in one turn. */
export interface SharedPluginContext {
	readonly sessionId: SessionID;
	/** The thread whose turn this is. `sandbox` and `location` are its placement, else the session's. */
	readonly threadId: ThreadID;
	readonly sandbox: SandboxIO.Identity;
	readonly paths: Paths;
	readonly location: LocationInfo;
	readonly settings: SettingsInfo;
	readonly model: Model.Info;
	readonly models: Models;
	readonly config: Config;
	readonly events: Events;
	readonly plugin: PluginRegistry;
}
