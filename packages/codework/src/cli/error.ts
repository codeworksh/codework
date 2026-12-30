import {
	Database,
	Git,
	Location,
	ModelCatalog,
	Plugin,
	Runner,
	SandboxError,
	SessionStore,
	Settings,
	Worktree,
} from "@codeworksh/harness/effect";
import { SandboxProvider } from "@codeworksh/harness/sandbox";
import { Duration, Effect, Schema } from "effect";
import * as Client from "../server/client.ts";
import { writeError } from "./output.ts";

/** Bad flag or argument combinations the parser cannot express on its own. */
export class InvalidInputError extends Schema.TaggedError<InvalidInputError>()("CLI.InvalidInputError", {
	message: Schema.String,
}) {}

export class OAuthError extends Schema.TaggedError<OAuthError>()("CLI.OAuthError", {
	message: Schema.String,
	cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Every failure a command handler may surface to the runtime. Harness failures are
 * rendered inside the handler that owns them, so only the CLI's own errors reach
 * the top-level renderer.
 */
export type CommandError = InvalidInputError | OAuthError;

const isInvalidInputError = Schema.is(InvalidInputError);
const isOAuthError = Schema.is(OAuthError);
const isProviderError = Schema.is(Runner.ProviderError);
const isModelCatalogError = Schema.is(Runner.ModelCatalogError);
const isModelCatalogRefreshError = Schema.is(ModelCatalog.RefreshError);
const isModelNotFoundError = Schema.is(Runner.ModelNotFoundError);
const isUnsupportedCapabilityError = Schema.is(Runner.UnsupportedCapabilityError);
const isNoModelError = Schema.is(Runner.NoModelError);
const isLLMStreamError = Schema.is(Runner.LLMStreamError);
const isSandboxProviderError = Schema.is(SandboxProvider.SandboxProviderError);
const isPluginInstallError = Schema.is(Plugin.InstallError);
const isPluginSourceError = Schema.is(Plugin.SourceError);
const isPluginStoreError = Schema.is(Plugin.StoreError);
const isPluginLoadError = Schema.is(Plugin.LoadError);
const isSessionNotLinkedError = Schema.is(SessionStore.SessionNotLinkedError);
const isSettingsError = Schema.is(Settings.SettingsError);
const isSandboxDriverNotRegisteredError = Schema.is(SandboxError.SandboxDriverNotRegisteredError);
const isSandboxDriverRegistrationError = Schema.is(SandboxError.SandboxDriverRegistrationError);
const isExecutionError = Schema.is(Client.ExecutionError);
const isDatabaseBootError = Schema.is(Database.BootError);
const isWorktreeError = Schema.is(Worktree.WorktreeError);
const isGitOperationError = Schema.is(Git.OperationError);
const isDirectoryNotFoundError = Schema.is(Location.DirectoryNotFoundError);

const credentialHint = (provider: string): string => {
	switch (provider) {
		case "openrouter":
			return "set OPENROUTER_API_KEY and retry";
		case "openai":
			return "set OPENAI_API_KEY and retry";
		case "openai-codex":
			return "run `codework auth login --openai-codex` and retry";
		case "github-copilot":
			return "run `codework auth login --github-copilot` and retry";
		case "anthropic":
			return "set ANTHROPIC_API_KEY and retry";
		case "google":
			return "set GOOGLE_GENERATIVE_AI_API_KEY and retry";
		case "xai":
			return "set XAI_API_KEY and retry";
		default:
			return `configure credentials for provider "${provider}" and retry`;
	}
};

const providerHint = (error: Runner.ProviderError): string | undefined => {
	switch (error.reason._tag) {
		case "Runner.ProviderAuthenticationError":
			return error.reason.authentication === "missing"
				? credentialHint(error.provider)
				: `check the credentials configured for provider "${error.provider}"`;
		case "Runner.ProviderAuthorizationError":
			return "check that the credential can access this model and endpoint";
		case "Runner.ProviderModelUnavailableError":
			return "check the provider model ID and whether your account can access it";
		case "Runner.ProviderRateLimitError":
			return error.reason.retryAfter === undefined
				? "retry after the provider rate-limit window resets"
				: `retry in about ${Math.ceil(Duration.toMillis(error.reason.retryAfter) / 1_000)} seconds`;
		case "Runner.ProviderQuotaError":
			return "check the provider account quota or billing balance";
		case "Runner.ProviderTimeoutError":
		case "Runner.ProviderTransportError":
		case "Runner.ProviderUnavailableError":
			return error.isRetryable ? "this failure is retryable" : undefined;
		default:
			return undefined;
	}
};

const unknownMessage = (error: unknown): string => {
	if (error instanceof Error && error.message.trim().length > 0) return error.message;
	if (typeof error === "string" && error.trim().length > 0) return error;
	if (typeof error === "object" && error !== null && "_tag" in error) {
		// A bare tag such as `ServeError` hides the reason; its cause carries it (`EADDRINUSE`).
		const cause = "cause" in error ? error.cause : undefined;
		return cause instanceof Error ? `${String(error._tag)}: ${cause.message}` : String(error._tag);
	}
	return "the command failed for an unknown reason";
};

/**
 * What the reader can do about a reference that failed to prepare. A plugin list is
 * usually hand-written in a settings file, so the phase is worth translating.
 */
/** One hint per reason. Lowercase, like everything else a plugin failure prints. */
const providerCategory = (reason: Runner.ProviderFailureReason): string => {
	switch (reason._tag) {
		case "Runner.ProviderAuthenticationError":
			return "provider-authentication-error";
		case "Runner.ProviderConfigurationError":
			return "provider-configuration-error";
		case "Runner.ProviderAuthorizationError":
			return "provider-authorization-error";
		case "Runner.ProviderModelUnavailableError":
			return "provider-model-unavailable-error";
		case "Runner.ProviderRateLimitError":
			return "provider-rate-limit-error";
		case "Runner.ProviderQuotaError":
			return "provider-quota-error";
		case "Runner.ProviderInvalidRequestError":
			return "provider-invalid-request-error";
		case "Runner.ProviderContentPolicyError":
			return "provider-content-filter-error";
		case "Runner.ProviderTimeoutError":
			return "provider-timeout-error";
		case "Runner.ProviderTransportError":
			return "provider-transport-error";
		case "Runner.ProviderUnavailableError":
			return "provider-unavailable-error";
		case "Runner.ProviderInvalidResponseError":
			return "provider-invalid-response-error";
		case "Runner.ProviderUnknownError":
			return "provider-unknown-error";
	}
};

const pluginReasonHint = (
	reason:
		| Plugin.SourceError["reason"]
		| Plugin.InstallError["reason"]
		| Plugin.StoreError["reason"]
		| Plugin.LoadError["reason"],
): string => {
	switch (reason) {
		case "plugin-unsupported-source":
			return "a path entry starts with `./`, `../`, `~/` or `/`; anything else is a package or a git spec, and a remote tarball is not supported";
		case "plugin-not-found":
			return "the path does not exist; check the spelling, remembering it anchors to the settings file that declares it";
		case "plugin-escapes-root":
			return "a plugin path must stay inside the project it is declared in";
		case "plugin-resolve-failed":
			return "check that the registry or git remote is reachable, and that your credentials are current";
		case "plugin-fetch-failed":
			return "check the package name and version, and that the registry is reachable";
		case "plugin-no-commit":
			return "the git source installed but no commit could be recovered; name a branch, tag or commit explicitly";
		case "plugin-no-entrypoint":
			return "the package installed but exports no module to import; check its `exports` and `main`";
		case "plugin-not-installed":
			return "run `codework plugin install` to fetch what the settings files name";
		case "plugin-lock-timeout":
			return "another install is holding this entry; wait for it to finish, or remove the stale `.lock` directory";
		case "plugin-marker-invalid":
		case "plugin-index-invalid":
			return "the store entry is damaged; remove it and install again";
		case "plugin-collect-failed":
			return "the store could not be tidied; check the permissions on the plugin cache";
		case "plugin-import-failed":
			return "the module failed to load; import it directly to see its own error";
		case "plugin-missing-dependency":
			return "the plugin's own dependencies are missing; install them where the plugin lives";
		case "plugin-not-compiled":
			return "a plugin installed from git or npm must ship compiled javascript; build it and commit or publish the output";
		case "plugin-invalid-definition":
			return "a plugin module must default-export one object with a `setup` and a `vendor.domain.name` id";
	}
};

const settingsHint = (reason: Settings.SettingsError["reason"]): string => {
	switch (reason) {
		case "read":
			return "the file exists but could not be read; check that it is a file and readable";
		case "write":
			return "the file could not be written; check that its directory is writable";
		case "parse":
			return "the file is not valid JSON; the location above is where parsing stopped";
		case "decode":
			return "the key above holds a value this setting does not accept";
	}
};

const databaseBootHint = (error: Database.BootError): string => {
	switch (error.code) {
		case "database-newer":
			return "hint: update codework, or run `codework cleanup store` (with any --home/--database flags) to wipe the SQLite store and start fresh";
		case "disk-space":
			return "hint: free up disk space and retry";
		case "database-unavailable":
			return "hint: check file permissions, path, and whether another process holds a lock on the database";
		case "migration-failed":
			return error.backupPath !== undefined && !error.message.includes("automatic rollback also failed")
				? "hint: the database was restored from the backup above; retry after resolving the error, or run `codework cleanup store` (with any --home/--database flags) to start fresh"
				: "hint: restore from a backup or run `codework cleanup store` (with any --home/--database flags) to wipe the SQLite store and start fresh";
		case "database-corrupt":
		case "migration-diverged":
			return "hint: restore a backup or run `codework cleanup store` (with any --home/--database flags) to wipe the SQLite store and start fresh";
	}
};

/** Render typed SDK errors for humans without exposing Effect causes or provider payloads. */
export const renderError = (error: unknown): string => {
	if (isSandboxDriverNotRegisteredError(error)) {
		return `error: sandbox driver "${error.driver}" is not registered (available: ${error.registered?.join(", ") ?? "none"})\n`;
	}
	if (isSandboxDriverRegistrationError(error)) {
		return `error: ${error.reason}\n`;
	}
	if (isInvalidInputError(error)) {
		return `error: ${error.message}\n`;
	}
	if (isDatabaseBootError(error)) {
		return (
			[
				`error[${error.code}]: ${error.message}`,
				`database: ${error.dbPath}`,
				...(error.backupPath === undefined ? [] : [`backup: ${error.backupPath}`]),
				databaseBootHint(error),
			].join("\n") + "\n"
		);
	}
	if (isWorktreeError(error)) {
		const hint = error.forceRequired
			? "hint: pass `--force` to override this check and remove the worktree anyway"
			: error.inUse
				? "hint: interrupt or wait for the running thread before retrying"
				: undefined;
		return (
			[
				`error[worktree-${error.operation}]: ${error.message}`,
				...(error.directory === undefined ? [] : [`directory: ${error.directory}`]),
				...(hint === undefined ? [] : [hint]),
			].join("\n") + "\n"
		);
	}
	if (isGitOperationError(error)) {
		return (
			[
				`error[git-${error.operation}]: ${error.message}`,
				...(error.directory === undefined ? [] : [`directory: ${error.directory}`]),
			].join("\n") + "\n"
		);
	}
	if (isDirectoryNotFoundError(error)) {
		return (
			[
				`error[directory-not-found]: directory does not exist: ${error.directory}`,
				"hint: if this session's worktree was deleted, run `codework session relink <session-id> --worktree --base <ref>` or `-C <path>`",
			].join("\n") + "\n"
		);
	}
	if (isOAuthError(error)) {
		return (
			[
				`error[oauth-credential-error]: ${error.message}`,
				...(error.cause === undefined ? [] : [`detail: ${unknownMessage(error.cause)}`]),
			].join("\n") + "\n"
		);
	}
	if (isSandboxProviderError(error)) {
		return (
			[
				`error: SandboxProviderError - ${error.sanitized.message}`,
				`driver: ${error.driver}`,
				`operation: ${error.operation}`,
				...(error.sanitized.code === undefined ? [] : [`code: ${error.sanitized.code}`]),
				...(error.stack === undefined ? [] : ["traceback:", error.stack]),
			].join("\n") + "\n"
		);
	}
	if (isSessionNotLinkedError(error)) {
		return (
			[
				`error[${error.reason}]: ${error.message}`,
				`session: ${error.sessionId}`,
				"hint: run `codework session link <session-id>` from the directory to anchor it to",
			].join("\n") + "\n"
		);
	}
	if (isSettingsError(error)) {
		return (
			[
				`error[settings-${error.reason}-failed]: ${error.path}`,
				`detail: ${error.detail}`,
				`hint: ${settingsHint(error.reason)}`,
			].join("\n") + "\n"
		);
	}
	// One shape for all three plugin domains: the reason is the slug, the message is the sentence,
	// and the reference is the string the person recognises from their settings file.
	if (
		isPluginSourceError(error) ||
		isPluginInstallError(error) ||
		isPluginStoreError(error) ||
		isPluginLoadError(error)
	) {
		return (
			[
				`error[${error.reason}]: ${error.message}`,
				...(error.reference === "" ? [] : [`reference: ${error.reference}`]),
				...(error.file === undefined ? [] : [`declared in: ${error.file}`]),
				...(isPluginLoadError(error) && error.id !== undefined ? [`id: ${error.id}`] : []),
				`hint: ${pluginReasonHint(error.reason)}`,
			].join("\n") + "\n"
		);
	}
	if (isProviderError(error)) {
		const hint = providerHint(error);
		return (
			[
				`error[${providerCategory(error.reason)}]: ${error.message}`,
				`provider: ${error.provider}`,
				`model: ${error.model}`,
				...(error.reason.requestId === undefined ? [] : [`request: ${error.reason.requestId}`]),
				...(hint === undefined ? [] : [`hint: ${hint}`]),
			].join("\n") + "\n"
		);
	}
	if (isModelCatalogError(error)) {
		return (
			[`error[model-catalog-${error.reason}]: ${error.message}`, "hint: run `codework models refresh`"].join("\n") +
			"\n"
		);
	}
	if (isModelCatalogRefreshError(error)) {
		return (
			[`error[catalog-refresh-failed]: ${error.message}`, "hint: check the network connection and retry"].join(
				"\n",
			) + "\n"
		);
	}
	if (isModelNotFoundError(error)) {
		return (
			[
				`error[model-not-found-error]: ${error.message}`,
				"hint: check the provider/model IDs in models.gen.json or regenerate the catalog",
			].join("\n") + "\n"
		);
	}
	if (isUnsupportedCapabilityError(error)) {
		return (
			[
				`error[unsupported-capability-error]: ${error.message}`,
				`hint: run \`codework models --capability ${error.required}\` to list compatible models`,
			].join("\n") + "\n"
		);
	}
	if (isNoModelError(error)) {
		return (
			[
				`error[no-model-error]: ${error.message}`,
				"hint: set a provider API key, run `codework auth login`, or set model.provider and model.id in settings",
			].join("\n") + "\n"
		);
	}
	if (isLLMStreamError(error)) {
		return `error[llm-stream-error]: ${error.message}\n`;
	}
	// A remote run has only the category the server published; render it the same
	// way a local typed error is rendered, minus the detail that stayed server-side.
	if (isExecutionError(error)) {
		return (
			[
				error.type === "aborted" ? `error: ${error.message}` : `error[${error.type}]: ${error.message}`,
				...(error.status === undefined ? [] : [`status: ${error.status}`]),
			].join("\n") + "\n"
		);
	}
	return `error: ${unknownMessage(error)}\n`;
};

export const reportFailure = (error: unknown) =>
	writeError(renderError(error)).pipe(
		Effect.andThen(
			Effect.sync(() => {
				process.exitCode = 1;
			}),
		),
	);
