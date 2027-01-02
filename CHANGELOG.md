# Changelog

This file is the canonical source for unreleased changes and published release notes for the codework.

## Format

- Add in-progress work under `## [Unreleased]`.

## [@codeworksh/cli@0.19.0] - 2027-01-02

### Added

- Added `--max-turns <n>` to `codework run` (both in-process and `--server`, with `-1` to disable an inherited limit), wired `maxTurns` through RPC (`session.create`, `thread.configure`, thread summaries), and aligned in-process `RunFailed` exit codes and error formatting with `--server`.
- Added `--capability <chat|decision|image|all>` to `codework models` and error formatting for unsupported model capabilities.

### Fixed

- Settled `codework run --server` on its own run's outcome using durable log attribution so follow-up prompts queued behind it never bleed into an earlier caller's output or exit code.
- Hardened OAuth connectors and loopback callbacks: added SQLite `IMMEDIATE`-transaction CAS and single-flight coalescing on vault token refreshes, failed closed on revoked/expired/errored credentials without silently falling back to another account, validated `enterpriseUrl` and loopback callback targets, drained in-flight vault refreshes on shutdown, and redacted sensitive OAuth error bodies.
- Preserved `--cwd` as `hostDir` for local `codework worktree create`.

## [@codeworksh/harness@0.19.0] - 2027-01-02

### Added

- Added durable per-run tool-calling turn limits (`maxTurns` across runtime overrides, thread `agent` config, and `settings.jsonc`; inherited on fork, `-1` disables, `null` clears), durable output-limit truncation tracking across restarts, durable `session.tool.started` events with per-tool `replay` (`"safe"` / `"unsafe"`, with `toolsearch` marked `"safe"`), and crash/shutdown recovery that resumes never-started and replay-safe tool calls (`5_loop_durability` migration).
- Added capability-based `decision` and `image` model support via host-backed `ctx.models` for plugins, keeping chat pickers and runs isolated to `chat`-capable models and persisting non-chat usage/cost in `multimodal_usage` (`3_multimodal_usage` migration).

### Fixed

- Closed the stop-start race with durable `run_started_seq` and `stop_seq` positions (`4_thread_stop_seq` migration), atomic `ExpectedStopSeq` / `ExpectedIdle` guards, `beforeInterrupt` stop commits ahead of fiber interruption, `shutdown`-to-`user` stop upgrades, and `RunStoppingError` checks on tool starts.
- Ended each run as soon as a turn produces a final answer (`ExecutionSucceeded` clearing the park watermark unless stopped) so queued follow-ups run and settle in their own runs.
- Hardened crash recovery and shell execution: required `run_state = 'running'` in backoff sleep checks so startup crashes count toward `restartLimit`, preserved open drafts across clean shutdown during `state.snapshot`, avoided charging `thread.turns` when healing superseded drafts, and cleaned up buffered `bash` processes before fiber interruption.
- Hardened git worktree operations and interactive terminals against argument injection, symlink traversal, unsafe fallback removals, concurrent lifecycle races, unbounded PTY queues, and Host/Daytona PTY close deadlocks.
- Hardened `DaemonHost`, `SandboxController.hold`, the `files` space daemon, Daytona v2 status/symlink/timeout handling, MCP teardown/schema declarability/loopback callbacks, and OAuth `AbortSignal` / origin-binding checks.

## [@codeworksh/plugin@0.13.0] - 2027-01-02

### Added

- Exposed `ctx.models` (`list`, `available`, `get`, `complete`, `decide`, `generateImages`) on `SharedPluginContext` so plugins can discover and invoke chat, decision, and image models without handling credentials.
- Added `ToolReplay` (`"safe" | "unsafe"`) on `ToolDef` and `maxTurns` (`MaxTurns`) on `Settings.Patch` and `Settings.Info`.

### Fixed

- Hardened remote sandbox filesystem helpers: preserved stdout errors when stderr is empty, narrowed parent-creation retries to missing-path errors, rejected directories (`EISDIR`) and surfaced `EACCES` in `readBytesViaShell`, and guarded dangling symlinks in `realpath`.

## [@codeworksh/schema@0.8.0] - 2027-01-02

### Added

- Added shared `Capability`, multimodal error types (`UnsupportedCapabilityError`, `UnsupportedInputError`, `UnsupportedOptionError`, `InvalidModelInputError`, `ModelNotFoundError`, `ProviderError`), and custom-provider capability/image-pricing fields in `@codeworksh/schema/model`.
- Added `"turn_limit"` to `RunFailedReason`, `MaxTurns` (`-1` or positive integer), and `maxTurns` on `ThreadFields` and `RuntimeConfig`, plus `runStartedSeq` / `stopSeq` on thread run state.

## [@codeworksh/aikit@0.18.0] - 2027-01-02

### Added

- Added `decision` (`decide()`) and `image` (`generateImages()`) model capabilities, modality-aware cost calculation (`imageInput` / `imageOutput`, `reportedCostUsd`), `getModels({ capability })` filtering, and `--capabilities` support in `modelgen`.
- Added in-place mid-conversation tool additions and mid-conversation system message support for Kimi K3 on `@ai-sdk/openai-compatible` (`supportsMidConvoToolAdditions`) to preserve prompt cache prefixes.

### Fixed

- Hardened credential origin binding across custom `baseURL` overrides, scoped `authToken` detection to `@ai-sdk/anthropic`, validated Copilot/GitHub Enterprise HTTPS endpoints, added a default timeout on Codex token refreshes, and refreshed the offline `baseline.json` catalog.

## [@codeworksh/cli@0.18.1] - 2026-12-29

### Fixed

- Forwarded fiber cancellation into projected CLI Codex OAuth refreshes (`connector/cli.ts`), settled pending OAuth refreshes during `Connector.Service` and `server/oauth.ts` shutdown before closing `connections.db`, and forwarded `verificationUriComplete` when opening device-code verification URLs in `codework auth` and `codework connector`.

## [@codeworksh/harness@0.18.1] - 2026-12-29

### Fixed

- Hardened durable crash recovery: counted crash restarts once atomically on sweep (`Thread.projectRun`), verified resumed `ExecutionStarted` atomically against concurrent user stops (`RunStaleError`), reset `restarts` on durable retry progress (`RetryScheduled`), kept in-flight drafts open across `state.snapshot` so crashes there cannot bypass `restartLimit`, respected `settings.restartLimit` (`-1` disables), and deferred queued steers until the next `postTools` or `final` boundary when retrying an interrupted request.
- Drained in-flight `aikit` OAuth token refreshes via `settlePendingOAuthRefreshes()` in `ModelCatalog.layer`'s scope finalizer on shutdown.

## [@codeworksh/plugin@0.12.2] - 2026-12-29

### Added

- Added the `restartLimit` setting (`RestartLimit`: positive integer `>= 1` or `-1` to disable, default `5`) to `Settings.Patch`, `Settings.Info`, and `Settings.defaults`.

## [@codeworksh/schema@0.7.2] - 2026-12-29

### Added

- Added optional `verificationUriComplete` to `DeviceStartResult` in `@codeworksh/schema/connector`.

## [@codeworksh/aikit@0.17.0] - 2026-12-29

### Added

- Added in-process per-path serialization and cross-process file locking (`proper-lockfile`) to `JsonAuthStorage` (`set`, `clear`, `modify`) with double-checked single-flight locking in `OpenAICodexOAuthClient.getCredentials({ signal })` so concurrent requests and multiple processes never double-spend rotating refresh tokens.
- Added `OpenAICodexOAuthClient.dispose()` and `settlePendingOAuthRefreshes()` to block new refreshes and await in-flight credential writes during shutdown, isolating started refreshes from caller aborts.
- Added optional `catchRedirect` on `OpenAICodexLoginOptions` for custom browser-redirect interception, and parsed/validated trusted `verification_uri_complete` in Codex and GitHub Copilot device-code flows.

## [@codeworksh/cli@0.18.0] - 2026-12-29

### Changed

- Upgraded the optional `@daytona/sdk` dependency to `^2.20.0` to match the `@codeworksh/harness` Daytona v2 sandbox driver.

## [@codeworksh/harness@0.18.0] - 2026-12-29

### Added

- Added live command output streaming (`ISandboxExe.stream` via `ProcessHandle.streamLogs` with base64 framing and cursor resume) and fiber-interrupt process cancellation (`capabilities.cancels = true` via `SIGKILL` scope finalizers) to the Daytona sandbox driver.
- Added Daytona v2 configuration options (`jwtToken`, `projectId`, `region`, `persistent`, `lifecyclePolicy`, and MiB `resources`) and memory-preserving `resume()` wakes for paused sandboxes.

### Changed

- Upgraded `@daytona/sdk` to `^2.20.0` (peer dependency `^2`) and migrated the Daytona provider and driver to the `daytona.v2` API with separate `stdout`/`stderr`, native shell-free `{ argv }` execution, `sandbox.pty.attach()` PTYs, one-round-trip `lstat` with POSIX symlink-following `stat`, a 3600s default wall-clock lifetime for persistent sandboxes, and `/root` as the default fallback working directory.

## [@codeworksh/cli@0.17.1] - 2026-12-29

### Fixed

- Filtered GitHub Copilot connector device-code OAuth models through `selectGitHubCopilotModelIds` (`toolCalls`, `policyState`, `pickerEnabled`, and `api.individual.githubcopilot.com` fallback) and preserved empty `availableModelIds` lists instead of offering unusable models.

## [@codeworksh/harness@0.17.1] - 2026-12-29

### Fixed

- Enforced credential origin binding in `LLM.openWith` so stored OAuth tokens, broker credentials, and ambient provider env keys are never sent to mismatched custom `baseURL`s, while allowing explicit `settings.jsonc` `apiKey: "${ENV_VAR}"` alongside custom `baseURL` overrides (failing closed if the referenced variable is unset) and guarding `openai-codex` before lookup so mismatched URLs never trigger token refreshes.
- Updated brokerless `ModelCatalog.available()` to prefer stored OAuth logins over ambient environment variables and verified read-only availability/status checks never refresh expired OAuth tokens.
- Fixed OpenRouter attribution matching (`src/runner/attribution.ts`) to validate the parsed HTTPS hostname (`openrouter.ai` or `*.openrouter.ai`) against the effective request `baseURL` instead of substring matching.
- Updated `SandboxFileSystem.writeFile` to stage writes via sibling temp files and atomic renames across local VFS (`host`, `memory`, `sqldb`, with temp-file and parent-directory `fsync` and permission/symlink preservation on host) and remote Daytona and Vercel drivers so mid-flight aborts or disconnects never truncate existing files.

### Changed

- Added SQLite migration `2_document_thread_indexes` (`document_thread_idx` on `document(thread_id, kind) WHERE thread_id IS NOT NULL AND retired_seq IS NULL` and `thread_updated_idx` on `thread(updated_at)`) to eliminate linear scans on thread document lookups and temp B-tree sorts on thread listings.

## [@codeworksh/plugin@0.12.1] - 2026-12-29

### Added

- Added `stagingPath`, `commitStagedFileScript`, and `writeFileStagedViaShell` helpers to `@codeworksh/plugin/sandbox/filesystem` for atomic staged file writes in remote sandbox drivers.

## [@codeworksh/aikit@0.16.3] - 2026-12-29

### Fixed

- Handled Claude 5.6 strict-tool rejections on the Anthropic wire: pre-filtered `nullable` and `x-*` keywords on `strict: "prefer"` tools, generalized HTTP 400 strict-tool keyword rejection fallback, classified `schema_enforcement_failed` stop reasons as retryable `Unavailable`, and latched sessions non-strict on fallback.
- Extended Anthropic 5.x modelgen rules (`supportsTemperature: false`, mid-conversation system messages, additional tools, mid-conversation effort, `minimal: null`, `low..max`) to Claude 5.6+, and added `claude-opus-5.6` and `claude-sonnet-5.6` to Copilot 1M extended context.
- Enforced origin/host binding across `resolveAISDKLanguageModel`, `createOpenAICodex`, and `createCopilotFetch`/`createGitHubCopilot` via shared helpers (`src/llm/origin.ts`) so ambient env keys and stored OAuth tokens are never sent to mismatched custom `baseURL`s.
- Updated standalone `getOpenAICodexApiKey` and `getGitHubCopilotApiKey` to prefer stored OAuth logins over ambient environment variables and propagate stored Codex refresh errors instead of falling back to env.
- Exported `selectGitHubCopilotModelIds` for consistent GitHub Copilot model eligibility filtering across OAuth clients and connectors.

## [@codeworksh/desktop@0.13.0] - 2026-12-28

### Added

- Added `@files` composer mentions with fuzzy file picker, inline file glyphs, and drag-to-composer support directly from the Files Explorer and open file tabs.

## [@codeworksh/cli@0.17.0] - 2026-12-28

### Fixed

- Hardened the CLI connector OAuth loopback callback server with lazy `node:http` loading, malformed request target `400` handling, response flushing before settling callers, and `closeAllConnections()` on teardown so spare keep-alive sockets never hang sign-in.
- Added `application_type` (`"native"` for loopback and custom schemes, `"web"` otherwise) to Dynamic Client Registration metadata in CLI connector OAuth.

## [@codeworksh/harness@0.17.0] - 2026-12-28

### Added

- Added a `<model>` system prompt section before `<cwd>` naming the active turn model so mid-session model switches patch only `<model>` without busting the cached prompt prefix.
- Added minimal out-of-order prompt section patching with canonical full-baseline restoration after compaction or reset, and allowed untagged prompt sections to use any non-empty unreserved key.
- Added local JSON Pointer `#/...` `$ref`/`$defs` resolution in `toolsearch` parameter schemas (cycle-safe, single-visit, ignoring remote refs and unreferenced `$defs`).
- Added a unified once-per-thread warning when enabled MCP servers expose `deferred` tools while `toolsearch` or `codemode` is unavailable, and filtered undeclarable MCP tool input schemas (`isMcpInputSchemaDeclarable`) with a once-per-thread warning.

### Changed

- Tightened default system prompt foundation copy, skills relative-path note, and `edit` tool guidelines, and copied parsed `SKILL.md` frontmatter `name`/`description` strings so full skill buffers are not retained in memory.
- Updated `read` image results (and embedded MCP image resources) to name the source file, moved non-vision model warnings out of model-facing text into tool details, and switched `read` text byte counting to linear per-chunk accumulation.

### Fixed

- Deduplicated discovered `AGENTS.md` and instruction files by realpath and platform casing so symlinked or differently-cased duplicates are never injected twice.
- Updated image resizing to pick the smaller of PNG and JPEG at each size step before falling back to lower JPEG qualities.
- Hardened `bash` timeout handling to read exit status before cleanup, anchor elapsed time and deadlines to `spawn()`, report signal-terminated commands (`128 + signal`), preserve over-long tail lines followed by blank lines, and harden unsaved output-file fallbacks.
- Updated `edit` to preserve exact original line endings (`CRLF`, `LF`, lone `CR`) on untouched lines and compute display diffs only over changed windows.
- Fixed `grep`, `find`, and `ls` exact-limit reporting (`limit + 1` probing and `limit >= 1` clamping), anchored `grep --glob` and `find` relative path patterns at `searchPath`, stripped leading `./` in patterns, tolerated `ls` `ENOENT` races, and made `truncateLine` surrogate-pair safe.
- Unified file-tool path lookup to preserve leading `@` and Unicode spaces, try exact paths first, and round-trip `file://` URLs.
- Hardened MCP OAuth callbacks (`closeAllConnections()`, `400` on invalid request targets, lazy `node:http`, DCR `application_type`), Streamable HTTP (16 MiB JSON/SSE limits, 8 KiB error excerpts, string-echoed numeric JSON-RPC ID normalization, last-token reuse on teardown `DELETE`), and stdio transport (linear chunk-list framing, POSIX `-pgid` cleanup after launcher wrapper exit, close deadline, Windows process-tree cleanup).

## [@codeworksh/plugin@0.12.0] - 2026-12-28

### Added

- Reserved the `model` prompt section key and added `tag?: boolean` to prompt section definitions for untagged sections.
- Added `ShellExited` and optional `onSpawn` / `onExit` lifecycle hooks to `ShellOptions` (`@codeworksh/plugin/sandbox`).
- Added optional `modelId` to `ToolCallContext` (`@codeworksh/plugin/tool`).

## [@codeworksh/desktop@0.12.1] - 2026-12-26

### Added

- Added interactive terminal control commands (`terminal.list`, `terminal.create`, `terminal.write`, `terminal.read`, `terminal.restart`, `terminal.close`) to **Desktop Control** (`mcp__desktop__*`) with capability gating, sandbox wake, read-only member refusal, machine pinning, and instant Terminal dock tab sync.
- Added the `terminal.read` app-server RPC backed by host `libghostty-vt` plain-text output.

### Changed

- Renamed **Desktop Connect** to **Desktop Control** across Settings, Command Palette, machine status rows, and docs, enabled Desktop Control by default on fresh installs for This Machine (while keeping remote machines and loopback HTTP off by default), renamed the MCP server to `desktop` (`codework-desktop`), normalized `files.quickOpen` to `files.quick-open`, simplified remote machine descriptions, lowercased `Local codework server on this computer`, and updated message expand/collapse buttons to `"See More"` / `"See Less"`.

## [@codeworksh/cli@0.16.1] - 2026-12-26

### Added

- Wired the `terminal.read` Host RPC handler to return rendered plain-text terminal output from the host VT buffer.

## [@codeworksh/harness@0.16.1] - 2026-12-26

### Added

- Added `TerminalManager.read` using `libghostty-vt` plain-text formatting (`unwrap`, `trim`), host-side `tailLines`/`maxChars` slicing, and pure-Effect in-memory `waitMs`/`idleMs` output settling.

## [@codeworksh/schema@0.7.1] - 2026-12-26

### Added

- Added `TerminalReadResult` and the `terminal.read` Host RPC schema in `@codeworksh/schema/terminal` and `@codeworksh/schema/host`.

## [@codeworksh/desktop@0.12.0] - 2026-12-26

### Added

- Added the interactive **Terminal** widget dockable in bottom and right panels with a libghostty-vt WASM + Canvas 2D renderer, vendored Nerd Font symbols and geometric box-drawing/powerline glyphs, zero-flash resize, `Terminal N` tabs, horizontal and vertical split panes (up to 4), native scrollback search (`Cmd+F`, `Mod+G`), `Cmd+Click` URL and file-path opening in Files, right-click and keyboard (`Menu` / `Shift+F10`) context menus, scrollback `Jump to latest`, chunked paste, and dock auto-close on closing the last terminal.
- Added inline terminal context tokens (`>_ Terminal 1 lines 1-2`) directly inside the Composer (`TokenInput`) and sent user message bubbles with click-to-open dense preview popovers, Copy, whole-token Backspace deletion, and `Cmd+Z` undo preservation.
- Added `terminal.capability`, `terminal.open`, `terminal.list`, `terminal.write`, `terminal.resize`, `terminal.clear`, `terminal.close`, and `terminal.attach` app-server RPC endpoints proxying across local and paired hosts with read-only member refusal.

### Changed

- Refined all nine skins (`monochrome`, `oled`, `grove`, `ocean`, `ember`, `iris`, `evernight`, `catppuccin`, `tokyonight`) in light and dark modes with dedicated `--cw-terminal-*` and `--cw-search-match-*` tokens, harmonized `@pierre/diffs` and `@pierre/trees` overrides, and improved keyboard, accessibility, motion, and canvas repaint performance across Terminal, Files, and Composer.

## [@codeworksh/cli@0.16.0] - 2026-12-26

### Added

- Wired interactive terminal Host RPC handlers (`terminal.capability`, `open`, `list`, `write`, `resize`, `clear`, `close`, and `attach` streams) and bundled `ghostty-vt.wasm` and platform `zigpty` prebuilds into the standalone CLI SEA binary.

## [@codeworksh/harness@0.16.0] - 2026-12-26

### Added

- Added durable per-space `TerminalManager` with epoch/sequence snapshot and delta streaming, multi-viewer minimum-size PTY resize arbitration, active foreground process reporting, sanitized UTF-8 shell environments, and `SIGHUP` → `SIGTERM` → `SIGKILL` cleanup escalation.
- Added local (`HostPtyBackend` via `zigpty`) and Daytona sandbox PTY support, explicit capability probing, and bundled Ghostty VT WASM support.

## [@codeworksh/plugin@0.11.0] - 2026-12-26

### Added

- Added the optional `PtyBackend` contract (`@codeworksh/plugin/sandbox`) and `pty` capability flag on sandbox drivers.

## [@codeworksh/schema@0.7.0] - 2026-12-26

### Added

- Added `@codeworksh/schema/terminal` schemas and Host RPC terminal contracts (`terminal.*`) alongside sandbox `capabilities.pty`.

## [@codeworksh/cli@0.15.1] - 2026-12-25

### Removed

- Removed Effect OpenTelemetry (OTLP) export, `OTEL_*` / `CODEWORK_TRACE_LEVEL` configuration, and OTEL-specific root span plumbing from the CLI and RPC server to reduce startup, runtime, and bundle overhead.

## [@codeworksh/harness@0.15.1] - 2026-12-25

### Removed

- Removed always-on Effect `Metric` recording and OTEL span annotations from the LLM runner, agent loop, control layer, and sandbox controller while keeping durable SQLite usage rollups intact.

## [@codeworksh/desktop@0.11.0] - 2026-12-24

### Added

- Added the read-only **Files** explorer widget dockable in right and bottom panels with `@pierre/trees`, interactive full-path breadcrumbs, Copy Path, SSH-like path navigation (`~`, `/`, `..`, `-`, `.`) with Back to cwd reset, unified `files.find` search, and pill open-file tabs with single-click preview and double-click pinning.
- Added lazy-loaded read-only file previews across code/text (shared `@pierre/diffs` worker pool and virtualizer), images and SVGs (Preview/Source + zoom), Markdown, CSV/TSV tables, Mermaid diagrams, sandboxed HTML, Jupyter notebooks (`.ipynb`), RTF, PDF (`pdfjs-dist` canvas + DPR scaling + zoom), audio, video, fonts, archives (`.zip`, `.jar`, `.tar`, `.gz`, `.tgz` with inline entry preview), SQLite databases (`sql.js` paginated grid), and Office/eBooks (`.docx`, `.odt`, `.xlsx`, `.ods`, `.pptx`, `.odp`, `.epub`).
- Added `files.list`, `files.read`, `files.find`, `files.stat`, and `files.wake` app-server RPC endpoints proxying across local and paired hosts.

### Fixed

- Bundled workspace `@codeworksh/schema` modules into the packaged desktop server and added CI bundle verification before release.
- Reordered titlebar panel toggles (bottom then right), kept static toggle icons, and removed duplicate close buttons inside opened panels.

## [@codeworksh/cli@0.15.0] - 2026-12-24

### Added

- Wired the `daemon.wake` Host RPC handler so clients can wake detached remote sandboxes for file browsing alongside updated `@codeworksh/harness` and `@codeworksh/schema`.

## [@codeworksh/harness@0.15.0] - 2026-12-24

### Added

- Added the read-only `codework:files` space daemon (`files.list`, `files.read`, `files.find`, `files.stat`) with SSH-like arbitrary path traversal, symlink resolution, and support across local, virtual, Daytona, and Vercel sandboxes.
- Added generation-tracked single-flight `daemon.wake` and 5-minute idle browse holds in `DaemonHost` so remote sandboxes wake on demand without timer clobbering or split-brain holds and recover cleanly after stop or auto-stop.

## [@codeworksh/plugin@0.10.0] - 2026-12-24

### Added

- Extended `SandboxFilesystem` with `lstat`, `readlink`, `realpath`, and `homeDir` for sandbox-agnostic file exploration and symlink handling.

## [@codeworksh/schema@0.6.0] - 2026-12-24

### Added

- Added `daemon.wake` to `@codeworksh/schema/host` and `DaemonWake` schema definitions in `@codeworksh/schema/daemon`.

## [@codeworksh/desktop@0.10.1] - 2026-12-24

### Fixed

- Added `deleted_at` tracking for mirrored `project` and `space` rows (`5_project_space_deleted` migration), propagated `project` and `space` removal tombstones in `Mirror`, and extended full-sync reconciliation (`Mirror.unseen`) so deleted provisional projects and absorbed spaces no longer leave dangling entries in the sidebar (and existing `app.db` installs self-heal on first reconnect).
- Suppressed transient sidebar status flashes on wake and token clock skew.

## [@codeworksh/cli@0.14.1] - 2026-12-24

### Fixed

- Made multi-page `Rows.range` index sync chase concurrent store revisions before emitting `Synced`, preventing torn snapshots and foreign-key errors on active hosts.

## [@codeworksh/harness@0.14.1] - 2026-12-24

### Fixed

- Recorded `removed` tombstones when deleting provisional stray projects or absorbing subdirectory spaces, cleared stale tombstones when deterministic project or space ids are recreated, and streamed `project` and `space` removals over `Sync.index`.

## [@codeworksh/schema@0.5.1] - 2026-12-24

### Fixed

- Widened `IndexItem.Removed.kind` in `@codeworksh/schema/host` to include `"project"` and `"space"` alongside `"session"`.

## [@codeworksh/aikit@0.16.2] - 2026-12-24

### Fixed

- Isolated `@codeworksh/aikit`'s declaration build so published `.d.mts` files no longer leak workspace `effect/LogLevel` type references.

## [@codeworksh/desktop@0.10.0] - 2026-12-23

### Added

- Added `WorktreeSelector` tray in New Session (`Current Checkout` / `New Worktree` / `Existing Worktree` toggle, searchable ref picker with middle truncation, custom branch input, `Start from Remote`, automatic targeting when picking a branch checked out in another worktree, and a 1-click `Create Worktree` escape hatch on dirty checkout conflicts).
- Added **Settings → Code → Worktrees** (machine defaults: root directory, branch prefix, `Default Mode`, `Default Base`, include patterns, setup/archive scripts) and **Project Settings → Worktrees** (live worktree list with `sessionCount`, custom searchable Base Branch picker, inline confirmations for individual removal and `Clean Unused` bulk cleanup, copy path, and `.codework/settings.jsonc` overrides).
- Added a deleted-worktree 1-click recovery banner in session view, a unified stacking `ComposerAlertStack` above the composer, and Desktop Connect UI MCP worktree APIs (`git.*`, `worktree.*`, and `worktree` / `branch` options on `session.create`, `thread.fork`, and `session.relink`).

### Fixed

- Kept desktop sessions signed in through temporary Relay failures instead of logging users out on transient network errors.

## [@codeworksh/cli@0.14.0] - 2026-12-23

### Added

- Added `codework worktree` CLI commands (`list`, `create`, `refresh`, `remove`) and `--worktree`, `--branch`, `--base`, and `--from-remote` flags on `codework run`, `thread fork`, and `session relink` (both in-process and `--server`).
- Wired `git.branches`, `git.checkout`, and `worktree.{list,refresh,create,remove}` Host RPC handlers, worktree options on session create/relink and thread fork, and inherited worktree defaults in `settings.read`.

## [@codeworksh/harness@0.14.0] - 2026-12-23

### Added

- Added end-to-end Git worktree support for local hosts and remote sandboxes (Daytona and Vercel), including slug/branch naming, `.worktreeinclude` and `worktree.include` gitignored-file copying, `.git/info/exclude` handling for in-repo roots, `CODEWORK_WORKTREE_*` setup/archive lifecycle hooks with rollback on setup failure, strict remote fetching on explicit `startFromRemote`, live `sessionCount` tracking across sessions and forked thread placements, and safe removal guards.

## [@codeworksh/plugin@0.9.0] - 2026-12-23

### Added

- Added `settings.worktree` configuration schema (`directory`, `branchPrefix`, `defaultMode`, `baseRef`, `include`, `setup`, `archive`) and re-exported `WorktreeBaseRef` and `WorktreeDefaultMode`.

## [@codeworksh/schema@0.5.0] - 2026-12-23

### Added

- Added `@codeworksh/schema/worktree` subpath (`WorktreeBaseRef`, `WorktreeDefaultMode`, `WorktreeError`, `BranchEntry`, `BranchesInfo`, `WorktreeCreateSpec`, `WorktreeCreated`, `WorktreeEntry`) and Host RPC worktree/git contracts.

## [@codeworksh/desktop@0.9.2] - 2026-12-21

### Added

- Grouped providers with multiple credentials into an explorer-style tree under the provider header in Settings → Providers, with `Desktop` / `CLI` / `Env` badges, `Make Default` switching, and stable row ordering while keeping single-credential rows flat.

## [@codeworksh/cli@0.13.2] - 2026-12-21

### Added

- Projected live `<home>/aikit/auth.json` CLI logins (`openai-codex` and `github-copilot`) as read-only provider connections without copying credentials into `connections.db`, persisting selected CLI defaults by account identity with automatic fallback to stored connections or reversible host `env` defaults.

### Changed

- Removed one-time `aikit/auth.json` import copying on `connections.db` open in favor of live CLI projection with exact-token deduplication against earlier imports, kept unauthenticated or disconnected stored connections from shadowing active CLI logins, and resolved `connections.get` directly.

## [@codeworksh/schema@0.4.1] - 2026-12-21

### Added

- Added optional `plan` and `cliLogin` fields to `ConnectionSummary`.

## [@codeworksh/aikit@0.16.1] - 2026-12-21

### Added

- Added `getOpenAICodexAccountPlan` to extract display-only ChatGPT plan metadata from OpenAI Codex JWTs.

## [@codeworksh/desktop@0.9.1] - 2026-12-20

### Fixed

- Fixed light theme contrast and hover states across the `grove`, `ocean`, `ember`, and `iris` skins, unified shared search inputs and settings/sidebar styling inconsistencies, and aligned inline code, code block, and diff view tokens.
- Replaced the disabled `No Models` composer pill with an actionable `Open Provider Settings` CTA when no provider is connected and hid the disabled reasoning picker until a provider is configured.
- Updated the Threads and sidebar empty states with theme-tinted monochrome illustrations (`threads.svg` and `folder.svg`) and cleaner labels.

## [@codeworksh/cli@0.13.1] - 2026-12-20

### Changed

- Updated dependencies to `@codeworksh/aikit@^0.16.0` and `@codeworksh/harness@0.13.1`.
- Propagated `AbortSignal` into the interactive OAuth CLI prompt so localhost OpenAI Codex callbacks cleanly cancel the manual paste prompt when browser auth finishes first.

## [@codeworksh/harness@0.13.1] - 2026-12-20

### Changed

- Updated dependencies to `@codeworksh/aikit@^0.16.0` and `@codeworksh/plugin@0.8.1`.

## [@codeworksh/plugin@0.8.1] - 2026-12-20

### Changed

- Upgraded `typebox` to `^1.4.10` and updated `@codeworksh/aikit` to `^0.16.0`.

## [@codeworksh/aikit@0.16.0] - 2026-12-20

### Added

- Added `gpt-6.3-astra` support across `openai`, `openai-codex`, and `github-copilot` (with `low`–`max` reasoning on Responses), and added `fast` and `ultrafast` to `ResponsesServiceTier`.
- Captured and replayed OpenAI Responses assistant message `phase` (`commentary` / `final_answer`) and item IDs via backwards-compatible `textSignature` v1 encoding across both direct OpenAI (`@ai-sdk/openai`) and our Responses transport (`openai-codex` and GitHub Copilot `/responses`).
- Derived Gemini API capability flags (`thinkingConfig`, `requiresToolCallId`, `supportsStrictMode`) and OpenAI `supportsPromptCacheOptions` from `models.dev` in `modelgen`, supporting versionless models and rolling Gemini aliases (`gemini-flash-latest`, `gemini-pro-latest`).

### Changed

- Upgraded AI SDK packages (`ai@^7.1.15` and lockstep `@ai-sdk/*` adapters), `typebox@^1.4.10`, and `eventsource-parser@^4.1.3`.
- Dropped retiring OpenAI models (`gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini`) from the generated catalog and refreshed `baseline.json`.
- Switched GPT-5.6+ OpenAI requests from `promptCacheRetention` to `promptCacheOptions` (`{ ttl }`), forwarded `max_output_tokens` (clamped to `>= 16`) on Codex unless opted out via `compat.supportsMaxOutputTokens: false`, ordered routing fields (`model`, `stream`, `service_tier`) before `input` in serialized Responses bodies, and sent default Codex stream exclusion headers (`x-codex-exclude`, `x-codex-exclude-stream-fields`).
- Raced the localhost:1455 OpenAI Codex OAuth callback against manual URL paste with `AbortSignal` propagation across the callback server, token exchange/refresh, and device-code redemption.

### Fixed

- Preserved OpenRouter `reasoning_details` signature-only chunks and kept consecutive reasoning deltas with distinct indices separate via middleware.
- Sent `skip_thought_signature_validator` for foreign-provider tool calls replayed to Gemini 3, silencing mixed-provider `thoughtSignature` warnings.
- Fixed provider reasoning option rules across OpenRouter (`off` handling and Mercury 2 `off: null`), GitHub Copilot (`minimal`/`off` scoping), and Anthropic (`opus-4-6`, `fable-5`, `mythos-5`).
- Hardened Responses streaming and error classification — rejecting `response.completed` when a tool call never received `output_item.done`, handling `response.refusal.delta` and `output_item.done` content/reasoning fallbacks, inserting `"\n\n"` on `reasoning_summary_part.done`, backfilling missing `encrypted_content` from `response.output`, preserving multimodal `custom_tool_call_output` arrays, mapping `response.incomplete` (`content_filter`) to `ContentPolicy`, marking terminal spend/credit/flex 429s and in-stream policy/model-not-found errors non-retryable, merging embedded in-stream `error.headers`, formatting Cloudflare 403 block pages, translating permanent OAuth refresh token failures into sign-in guidance, and accepting the device-code `usercode` alias.
- Stopped fabricating `"text"` in `Model.normalizeInput` for unrecognized modalities and removed the redundant body-less 413 overflow regex.

## [@codeworksh/desktop@0.9.0] - 2026-12-18

### Added

- Desktop UI v2 four-region shell (left panel, main panes, right and bottom docks) built on `@ui-sdk` primitives with unbounded tabs and pinned prefixes, pane splits, pop-out windows, back/forward navigation history, command palette, Git Changes dock, dedicated Threads and Usage workspace views, and full-page Settings (`app.db` migration `2_shell`).
- Desktop Connect and opt-in UI-as-MCP server (`127.0.0.1:0/mcp`): expose desktop UI tools to agents over the remote-ready reverse MCP bridge or a dedicated rotatable loopback bearer token, configured under Settings → Desktop Connect with per-machine toggles, read-only member refusal, strict machine pinning, session-bound tokens, durable handoff/state tracking, and `session.read` / `session.wait` / handoff identity tools.
- Eight new light-and-dark themes alongside Monochrome — OLED, Grove, Ocean, Ember, Iris, Evernight, Catppuccin, and Tokyo Night — paired with a compact thumbnail grid picker in Settings → Appearance, per-skin bundled syntax/diff highlighting (with native `pierre-light` / `pierre-dark` on Monochrome, lazy loading, and live worker-pool updates), pre-CSS boot-paint fallback colors, `<meta name="theme-color">`, and `nativeTheme` / window background sync (including an XDG settings portal watcher on Linux).
- Inline `$` skill invocation in the composer with atomic skill pills and a suggestion rail, mirrored queued skills in `app.db` (`4_inbox_skills`), clickable inspectable skill pills on sent user messages, and a lazy Right Panel skill instructions view.
- Per-turn model attribution preserved across `app.db` (`3_entry_model`) and session turns, with `models.list` and `session.configure` UI MCP commands.
- Machine name subtitles and a stepped 12-bar radial working spinner in sidebar session rows (paused automatically when offscreen), plus an icon-only `New Session` button placed directly beside the sidebar `Search` input.

### Changed

- Rebuilt session message rendering on a single frozen `unified` pipeline with static HTML islands, cached syntax-highlighted blocks (incremental memoized line fibers while streaming, lazy grammar/theme loading, and stream tokenizer cleanup), batched live conversation updates, boot/hover prefetch with 1-RTT follow, and paused offscreen/background animations.
- Replaced the inline handoff badge with a clickable inset quote card, unified the composer submit/stop button into a single control, removed the strong focus ring around the composer card, and kept the floating scroll-to-bottom button solid without hover effects.
- Unified floating dropdown and submenu surfaces, refined typography/46rem reading measure, code block frames with word-wrap toggles, dialogs, tab strips, sidebar list spacing/padding, and Settings spacing/alignment, and normalized Settings and command palette copy to title case.
- Polished inline `SessionPromptSeat` and modal `PromptPaletteDialog` prompts (concentric radii matching the composer surface, clickable heading labels, search-type filter with clear button, touch-safe autofocus, `Escape` dismissal, listbox semantics, subtitle/detail rows, fixed-size multi-select checkboxes, and `Enter` submission for custom values) alongside shared form primitives (16px mobile floor on `Input`/`Textarea`, neutral focus rings, extended `Checkbox`/`Switch` touch targets, and `--cw-danger-ink` on destructive buttons).
- Wired Sonner toasts to the app's resolved light/dark theme, added status ink tokens (`--cw-success-ink` / `--cw-danger-ink`) for readable icons on pastel dark themes, and replaced hardcoded role badge colors with semantic tokens.
- Dropped optional native `usocket` from `dbus-next` via patch and pnpm override so Linux portal IPC uses Node's built-in Unix socket support without extra native build scripts.
- `app.db` migration `2_shell` drops v1 `widget` and `tab` tables (and `widget/%` `kv` rows), so open v1 tabs and window layouts reset on upgrade; sessions, history, machines, and auth stay intact behind the pre-migration backup and automatic rollback.

### Fixed

- Inherited caller context (project, directory, model, and thinking level) when UI MCP `session.create` omits them, and refused silent fallback to a Memory project unless explicitly requested.
- Fixed tab context menu splits to split the current pane's session right or down instead of opening a new session.
- Fixed Settings page scrolling, keyboard navigation (`Escape` scoping on inline forms), Threads picker positioning and folder project icons, user bubble percentage max-width, and machine picker submenu sizing/scrolling.

## [@codeworksh/cli@0.13.0] - 2026-12-18

### Added

- Repeatable `--skill` flag on `codework run` to explicitly attach skills to prompts.
- Host-level reverse MCP bridge RPCs (`mcp.bridge.attach` and `mcp.bridge.send`) with door-injected `Principal.ConnectionKey` and last-writer-wins bridge routing so local and remote hosts can invoke opted-in desktop UI MCP tools without writing `mcp.json`.
- `thread.skill` host RPC to read stored attached skill snapshots directly from SQLite without waking sandboxes.

## [@codeworksh/harness@0.13.0] - 2026-12-18

### Added

- Explicit skill prompt materialization at promotion time as `<skill_content>` parts (including `disable-model-invocation` skills), decoded as user text parts across providers and stripped of bodies over WebSocket.
- In-memory direct-exposure MCP bridge merging during harness MCP reconciliation (`McpBridge`).
- Per-turn model attribution across events, inbox/session projection, and stored turn context.

## [@codeworksh/schema@0.4.0] - 2026-12-18

### Added

- Added `mcp.bridge.attach` and `mcp.bridge.send` RPCs, `Principal.ConnectionKey`, `thread.skill`, skill attachment parts, and per-turn model attribution fields across `@codeworksh/schema/host` and `@codeworksh/schema/mcp`.

## [@codeworksh/desktop@0.8.0] - 2026-12-11

### Added

- Custom LLM providers in Settings → Providers: add any OpenAI Completions, Anthropic Messages, OpenAI Responses, Google, or xAI endpoint (including keyless local servers like Ollama or vLLM with an optional API key), configure provider-wide and per-model overrides via collapsed Advanced JSON, attach custom `http(s)://` provider icons, and group multiple models under one provider via `... → Add Model` or the vertical `Models` list in Edit.
- External `http(s)://` provider icons render in Settings → Providers and the composer Model Picker with automatic monogram fallback.

### Changed

- Tightened the composer Model Picker and Thinking Picker popovers into a denser layout (`w-64`, slimmer provider rail with keyboard focus rings, compact `h-7` rows).
- Updated provider status labels to show `Needs API Key` for unauthenticated API-key connections and `Connected · No API Key` for keyless custom providers.

### Fixed

- Kept `Collapse` panels clipped until `grid-template-rows` finishes animating so expanding provider cards cannot spill over neighboring sections mid-transition.

## [@codeworksh/cli@0.12.0] - 2026-12-11

### Added

- Kind-scoped custom connector RPCs (`connections.createCustom` and `connections.updateCustom`) with host-side spec compilation, automatic protocol auth-header injection, catalog collision checks, and optional empty API keys (`No API Key`) for local endpoints.
- `codework connector add provider` and `codework connector add model` commands supporting `--advanced '<json>'` overrides and keyless local providers.
- `codework models` and `codework models providers` now include custom providers stored in `<home>/connections.db`.

### Breaking Changes

- Renamed the `codework connect` command group to `codework connector` (`discover`, `categories`, `create`, `add`, `login`, `list`, `status`, `disconnect`, `remove`) to match the rest of the CLI's singular-noun resource commands.

## [@codeworksh/harness@0.12.0] - 2026-12-11

### Added

- Materialize custom provider connector models in `ModelCatalog.effective()`, `ModelCatalog.available()`, and `LLM.resolve()` with safe defaults (`contextWindow: 128000`, `maxTokens: 16384`, `reasoning: false`, `input: ["text"]`), provider-level + model-level header/option merging, and icon propagation.

## [@codeworksh/plugin@0.8.0] - 2026-12-11

### Added

- Extended `ProviderConnectionState` with custom provider metadata (`name`, `icon`, `source`, `protocol`, `baseUrl`, `models`, `headers`, `options`, `providerOptions`, `providerOptionsKey`) and re-exported `ProviderModelSpec`.

## [@codeworksh/schema@0.3.0] - 2026-12-11

### Added

- Added `ProviderModelSpec`, `ProviderModelCost` (with `tiers` and `serviceTierMultipliers`), `CustomProviderProtocol`, `CustomProviderInput`, and `CustomConnectorInput` in `@codeworksh/schema/connector`.
- Added `connections.createCustom` and `connections.updateCustom` RPCs on `@codeworksh/schema/host` and optional `icon` on `ModelProvider`.

## [@codeworksh/aikit@0.15.1] - 2026-12-11

### Fixed

- `packageForModel()` now resolves the AI SDK adapter package from `model.protocol` whenever `model.npm` is omitted, while keeping explicit valid `model.npm` overrides ahead of `protocol`.

## [@codeworksh/desktop@0.7.0] - 2026-12-10

### Added

- Iroh peer-to-peer client transport: the app server creates a per-install device keypair, binds it with Relay, and connects to your own registered machines (full access) and workspace-shared machines (view-only sync) over encrypted QUIC/Iroh streams without manual port forwarding or tunnels.
- Workspace email invites and member management: invite teammates by email from Settings → Members, resend with cooldown, cancel pending invites, accept invites via the `/join` flow on `codework.sh` or inside the app, and remove workspace members.
- Rebuilt Settings → Machines around Paired, Registered, and Shared machines: see connection transport and health, link or unlink machines from workspaces, inspect key fingerprints and request details before approving a pending terminal code, and cancel pending approvals.
- Challenge-bound registration and two-step terminal approval: desktop-initiated machine registration binds the code to a caller challenge, while manual terminal codes require inspecting the machine's key fingerprint before approval.
- Desktop auto-updates with signed macOS arm64 builds, release channel feeds (`latest`, `dev`, `canary`), native update menu, and sidebar update status.
- Safe `app.db` migrations with pre-migration backups, automatic rollback, startup upgrade splash, startup recovery window, and a resumable background data migrator.
- CLI release channel selector (`Dev` / `Latest`) in Set Up CodeWork (under Advanced) and Settings → Machines → This Machine, with downgrade warnings and local store reset recovery (`codework cleanup store --force`).

### Changed

- Packaged desktop builds validate that `CLERK_PUBLISHABLE_KEY` is a production key (refusing test keys in production packages) and resolve the production Clerk Frontend API host cleanly.
- Iroh endpoints start from cached relay lists immediately and refresh Relay in the background so startup does not block on network round-trips.
- Redesigned the workspace invites page with split cards.

### Fixed

- Deduplicated the local machine entry from `<home>/machine.json` and fell back to Relay `lastSeenAt` when local heartbeat metadata is absent.
- Hardened Iroh sign-out and disconnect teardown so device keys are unbound and peer connections close cleanly.
- Bounded HTTP pairing ticket and exchange requests with explicit timeouts and rejected HTTP→WS downgrade attempts.

### Breaking Changes

- Collapsed pre-production `app.db` migrations into a single `1_init` baseline.

## [@codeworksh/cli@0.11.0] - 2026-12-10

### Added

- Embedded Iroh P2P listener in `codework serve`: advertises the machine's Ed25519 identity key as its Iroh endpoint id, authenticates callers via Relay authority checks, grants the machine's owner full access over Iroh, and admits workspace members with view-only access through the Door actor model (backed by Relay on Cloudflare Workers + libSQL/Turso, managed `iroh-relay` in Singapore, and invite email delivery via `infra/mail` + `codework.sh/join`).
- `--allow-insecure-http` flag on `codework serve` (alongside `CODEWORK_ALLOW_INSECURE_HTTP` and `server.allowInsecureHttp`) to explicitly opt into unencrypted non-loopback HTTP/WS traffic; remote plain HTTP/WS is refused by default.
- Stale machine lock recovery on startup so a crashed server leaves no permanent lock behind, and `codework machine reset --force` confirmation with clear error hints.
- `codework cleanup store [--force] [--json]` to delete only the SQLite store files (`codework.db`, WAL/SHM, and backups) while keeping credentials, settings, machine identity, and paired devices.

### Changed

- Machines register with Relay by UUID with challenge-bound registration support, bounded handshake deadlines, single-frame Iroh messaging, and server announcement only once the listener is ready to answer.
- Hardened proxy header (`X-Forwarded-Proto` / `X-Forwarded-For`) parsing, peer tracker caps, and rate-limit handling on both HTTP and Iroh paths.

### Breaking Changes

- Remote (non-loopback) HTTP and WebSocket connections now require TLS (direct or via a configured `--trusted-proxy`) unless `--allow-insecure-http` is explicitly set.
- Collapsed pre-production `codework.db` migrations into `1_init` (reset existing pre-prod homes with `codework cleanup store --force`).

## [@codeworksh/harness@0.11.0] - 2026-12-10

### Added

- Safe `codework.db` migrations with offline read-only inspection, per-database backups (`<db>.backups`), atomic `.restore-pending` automatic rollback on migration failure, and downgrade/divergence/corruption guards.
- Tool execution surfaces `argumentsError` back to the model when a tool call's final argument JSON is malformed instead of running the tool with empty `{}` arguments.
- User-only `server.allowInsecureHttp` setting validation (`Settings.Server` and `Settings.Info`).

### Breaking Changes

- Collapsed pre-production `codework.db` migrations into a single `1_init` baseline.

## [@codeworksh/plugin@0.7.0] - 2026-12-10

### Added

- `server.allowInsecureHttp` option on `Settings.Server` and `Settings.Info` (default `false`).

## [@codeworksh/schema@0.2.0] - 2026-12-10

### Added

- New `@codeworksh/schema/iroh` subpath for Iroh endpoint, relay list, and wire framing schemas.
- Extended `@codeworksh/schema/relay`, `@codeworksh/schema/door`, `@codeworksh/schema/forwarded`, `@codeworksh/schema/jws`, `@codeworksh/schema/machine`, `@codeworksh/schema/records`, and `@codeworksh/schema/host/principal` for UUID-keyed machines, workspace invites, registration challenges, key fingerprints, Iroh authority checks, and view/owner access modes.

## [@codeworksh/aikit@0.15.0] - 2026-12-10

### Added

- Changing the thinking level mid-conversation keeps the prompt cache on models with the new `supportsMidConvoEffort` compat flag: the GPT-6 family on OpenAI, OpenAI Codex and GitHub Copilot Responses, and current Claude models on Anthropic and GitHub Copilot Messages. The top-level effort stays fixed and the level travels inside the conversation, as `configuration_update` items on Responses and effort-only system messages on the Anthropic wire. Flagged Claude models no longer take `temperature`. Claude on OpenRouter is not covered.
- GitHub Copilot models served over Chat Completions (`gemini-3.8-flash`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-neon`, `kimi-k3`) take a reasoning level, report reasoning tokens, and keep their reasoning across turns. `modelgen` sets the new `supportsReasoningEffort` compat flag on the chat models that list efforts.
- `xhigh` thinking on `gemini-4-hydrogen` and `gemini-4-neon`.
- `gpt-6.1-terra`, `gpt-6.2-astra` and `gpt-6.2-sol` on OpenAI Codex.
- A finished tool call whose argument text is not valid JSON carries `argumentsError`, with the parser's reason and the raw text, and `validateToolArguments` throws it. The arguments were replaced with `{}` before, so the tool failed on a missing field and the model never saw why.
- Reasoning items the Responses API withheld from the model are recorded on the assistant message as an `openai_input_transformations` diagnostic.
- `supportsMidConvoSystemMessages` on Claude Fable 5.2 (`claude-fable-5-2` on Anthropic, `claude-fable-5.2` on GitHub Copilot), on GPT-6.2 for OpenAI and GitHub Copilot, and on GitHub Copilot's `gpt-5.3-codex`, `mai-code-1.1-flash`, `mai-code-2` and `mai-code-2-flash`.
- Claude models on GitHub Copilot take tools added mid-conversation (`supportsAdditionalTools`).

### Changed

- `aikit modelgen` reads models.dev's v2 API and keeps chat models only. Image, video, audio, speech and realtime models no longer ship as chat models, and an OpenAI model must be served on Responses. The bundled baseline catalog is regenerated.
- The AI SDK is upgraded to `ai` 7.1.0 with the latest `@ai-sdk/*` provider packages.
- Whether a failure is retried is decided from everything the provider said (status, code, message and body), not only the HTTP status. Gateway stream errors without a status, socket errors such as `EPIPE` and `ETIMEDOUT`, a stream cut off before its completion signal, and `MALFORMED_RESPONSE` stops are retried. A quota, a context overflow, a content filter and Gemini's `MALFORMED_FUNCTION_CALL` never are. Zhipu's plan usage limit (code `1308`) counts as quota.
- Gemini 4 models are thinking-level models: each level is sent as a level instead of one dynamic budget. A model that cannot turn thinking off gets its lowest level with thoughts hidden. Google level maps come from the efforts models.dev lists.
- Claude's "off" thinking support comes from Anthropic's own models.dev entry on every host, replacing the hand rules per model and host.
- `claude-sonnet-5` takes no `temperature` on any host.
- `gpt-6.1-terra`, `gpt-6.2-astra` and `gpt-6.2-sol` have a 272,000 context window on OpenAI, like the other GPT-6 models.
- Streamed tool-call arguments are parsed incrementally. Each delta is read once, so a large `write` or `edit` no longer costs quadratic time: 500 KB of arguments took 36 s and now takes about 4 ms.

### Removed

- Deprecated Gemini models from the Google and Vertex catalogs, and deprecated Claude models from the Anthropic catalog. `modelgen` skips the entries models.dev marks deprecated on those providers.
- `claude-sonnet-4.6` on GitHub Copilot, which answers `model_deprecated` for it.
- `gpt-5.3-codex-spark` on OpenAI Codex, which answers `model_not_found` for it on a ChatGPT account.

### Fixed

- OpenAI Codex reads the system prompt from the prompt cache again on GPT-6.2. The prompt is sent as the first developer item in `input`, and no top-level `instructions` is sent: from GPT-6.2 on the backend places `instructions` after the conversation, so every new turn missed the cache.
- Replayed tool calls on OpenAI Codex and GitHub Copilot Responses carry `status: "completed"`. Without it GPT-6.2 dropped the reasoning that followed them.
- Claude on GitHub Copilot no longer rejects every request whose tools use a schema keyword Claude's strict mode refuses, such as `exclusiveMinimum` on the builtin `bash` tool. A tool that prefers strict is sent non-strict, and one that requires strict fails locally.
- Claude on GitHub Copilot no longer answers 400 when tools change mid-conversation.
- A strict tool whose schema has a node without a type (`items: {}`, a bare `const`) falls back to non-strict, or fails locally when it requires strict.
- Once Claude refuses a request for exceeding its strict-tool limits, later requests in the same session send those tools non-strict straight away instead of being refused once per turn.
- GitHub Copilot Responses tools carry an explicit `strict`. An omitted value is treated as strict, and the model then fills optional arguments with invented values.
- GitHub Copilot `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-pro` and `gpt-5.5` declare their tools at the top level, so switching to one of them after a tool was loaded mid-conversation no longer fails with a missing namespace.
- GitHub Copilot `gpt-6.1-terra` turns reasoning off with `"none"`.
- A prompt Google or Vertex refuses ends as a `ContentPolicy` failure carrying the block reason, Google's message and the safety ratings. Any content-filter stop is `ContentPolicy` and no longer `Unknown`.
- Vertex requests carry their options again: the thinking config on Gemini, the thinking budget and cache control on Claude, and thought signatures on replayed parts. They were sent under keys the SDK does not read.
- Gemma 4 offers `minimal` and `high` thinking only; the Gemini API rejects `low` and `medium` on it.
- A stream that ends before the provider's completion signal is an error and is retried, instead of counting as a finished turn.
- `isContextOverflow` matches `request_too_large` only as a whole error code, treats `decoded body exceeds N bytes` as an overflow, and reads an HTTP 413 as one. A 413 is never retried.

### Breaking Changes

- The provider id `google-vertex-anthropic` is gone. Claude on Vertex is `google-vertex/<model>`.
- `azure-cognitive-services` is no longer in the catalog; models.dev's v2 API does not list it.

## [@codeworksh/desktop@0.6.0] - 2026-12-02

### Added

- Accounts and workspaces through Clerk and Relay: the app requires sign-in (staying usable locally if Clerk cannot be reached), creates a personal workspace named after your account, lets you switch or create workspaces, and adds Profile under Personal settings.
- Machine pairing and workspace linking: one Machines page for This Machine, Paired Machines, Waiting to Connect (approve or decline pending codes) and Workspace Machines, plus a dedicated This Machine page for installing, starting, stopping and restarting the local server and editing its executable, home directory, arguments and environment variables.
- Guided machine setup when the local CLI is missing, stopped or not linked to the active workspace, with server settings inline and a "Set Up Later" option per workspace.
- A machine picker on the start page to start sessions on any connected local or paired machine, remembering the last machine and scoping folders, models, clones and notices to it.
- Connectors settings (`Providers`, `MCP Connectors`, `Integrations`) backed by the host's connector catalog and local connection vault: browse and filter connectors, sign in with OAuth (through the shared `http://127.0.0.1/oauth/callback` loopback listener), device code or API key, inspect auto-detected host env credentials, pick a default connection, switch connections on or off, reconnect expired ones or remove them, scoped to the selected machine.
- MCP Connectors in Project Settings and This Session: see user `mcp.json`, project `mcp.json` and layer-added connectors, switch servers off or on, attach or detach catalog connectors without editing `mcp.json`, and pick which stored account each connector runs on.
- Fault pages (`Page Not Found` and `Page Crashed`) with error details, copy, Try Again and Go Home actions so a broken route does not take down the window.

### Changed

- The old Servers and Providers settings pages are replaced by Machines (with its own This Machine page) and the Connectors pages (`Providers`, `MCP Connectors`, `Integrations`). Settings opens on Providers by default.
- Connectors drill-in pages place the back button in the panel's top-left corner to match Machines detail pages, and the sidebar's New button uses a plus icon.
- `app.db` drops the local `organization` table and stores the app's pairing key (`device`) along with remote machine metadata (`label`, `version`, `seen_at`, `identity`, `workspaces`, `device`, `machine_key`).

### Removed

- Removed the Settings › Tabs page and the `tabs.reorder` RPC; tab shortcuts (`⌘1`–`9` / `Ctrl+1`–`9`) stay unchanged.

### Fixed

- In the Git Changes widget, the Retry button stays hidden when a space has no git daemon (`unavailable`) or is detached (`detached`), showing only for a git failure or unreachable server.
- Polished Machines settings layouts, status checks, notices and reconnect states.

### Breaking Changes

- An `app.db` from 0.5.0 is not upgraded; delete it before starting the new build.
- Builds require `CLERK_PUBLISHABLE_KEY` at build time.

## [@codeworksh/cli@0.10.0] - 2026-12-02

### Added

- Machine identity and Relay workspace linking: `codework serve` creates `<home>/machine.json` with a per-home identity key at startup and sends heartbeats to linked workspaces (`infra/relay` handles accounts, personal and team workspaces, machine pairing, approval, decline, heartbeats, role-based removal and revocation). `codework connect [--workspace <id>] [--machine-id <id>]` links a machine through an approval code, and `codework disconnect [--workspace <id>]` revokes a link (retrying on heartbeats if Relay is unreachable).
- Authenticated RPC server door and SSH-style device pairing: local callers authenticate from loopback only using a fresh per-start token written to `<home>/service.json` (mode `0600`), and browser requests carrying an `Origin` header are refused. Remote computers pair via `codework service pair` (10-minute one-time code), `codework service devices` and `codework service revoke <id>`, exchanging signed proofs for single-use WebSocket tickets.
- `--trusted-proxy` on `codework serve` (alongside `CODEWORK_TRUSTED_PROXY` and the `server.trustedProxy` user setting) to trust `X-Forwarded-Proto` from specific IPs or CIDR ranges.
- Connectors and local connection vault (`<home>/connections.db`): `codework connect discover`, `categories`, `create`, `login`, `list`, `status`, `disconnect` and `remove` manage provider, MCP and integration connections (OAuth, device code, API key and auto-detected host env) against the connector catalog at `catalog.codework.sh` (cached locally with ETag).
- MCP connector scoping commands: `codework mcp add --connector <id>`, `codework mcp view`, `off`, `on`, `attach`, `detach`, `account` and `reset` (targeting Project Settings by default, or This Session with `--session`).
- Host RPC endpoints: `machine.info`, `machine.rename`, `machine.connect`, `machine.disconnect`, `device.pair`, `device.list`, `device.revoke`, `device.leave`, `connectors.catalog`, `connections.*` (`list`, `get`, `create`, `update`, `remove`, `setApiKey`, `disconnect`, `oauth.start`, `oauth.finish`, `oauth.deviceStart`, `oauth.devicePoll`), `mcp.view` and `mcp.edit`.

### Changed

- Commands that talk to a running server (`mcp reconnect`, `mcp disconnect`, `plugin reload`, etc.) default `--server` to this home's server from `service.json` instead of hardcoding `ws://127.0.0.1:7433/rpc/v1`.
- Plain CLI errors for invalid ids, flag errors and refused server connections.
- `<home>/token` files left by earlier builds are deleted when `codework serve` starts.
- The host RPC contract moves to `@codeworksh/schema/host`; the CLI server and desktop app import the same declaration.
- OAuth sign-in identifies CodeWork with its hosted Client ID Metadata Document (`https://codework.sh/oauth/client.json` or a per-resource document `https://codework.sh/oauth/<id>/client.json`) and shared `/oauth/callback` loopback path when the authorization server supports it, falling back to Dynamic Client Registration.

### Breaking Changes

- The RPC WebSocket listener requires authentication (loopback token for local callers, paired-device ticket for remote callers); unauthenticated connections and non-loopback token connections are refused.
- `codework mcp add` no longer accepts `auth` options in `mcp.json`; use `--connector <id>` instead.

## [@codeworksh/harness@0.10.0] - 2026-12-02

### Added

- Connector broker integration (`@codeworksh/plugin/connector`): `ModelCatalog` and the LLM runner resolve provider credentials and available models through the host-supplied `Connector.Broker` when provided, alongside existing credentials.
- MCP soft layers (`Project Settings` and `This Session`) stored in `codework.db` (`project_mcp`, `session_mcp` and `mcp_account` tables): each layer can switch off servers enabled below it, attach or detach catalog connectors not named in `mcp.json`, and pick which stored account a connector runs on. Accounts are pinned per run so mid-run default changes take effect on the next run, and turning a connection off mid-turn fails further calls as disabled rather than asking to sign in.
- `{ "connector": "<id>" }` entries in `mcp.json`, backed by stored, enabled vault connections validated against `allowedHosts` with single-flight token refresh locking.
- OAuth Client ID Metadata Document (CIMD) support and shared `/oauth/callback` loopback matching (`mcp/cimd.ts`), using `https://codework.sh/oauth/client.json` when the server advertises RFC 9207 `iss` support or a per-resource document and callback path otherwise, without storing CIMD client ids as DCR registrations in `mcpauth.json`.
- Persistent `space_state` table in `codework.db`: space daemons store their latest event per space and type so clients subscribing after a server restart receive the last state before the space mounts again.
- Runtime `Actor.Current` propagation from `@codeworksh/schema/actor` across `Control`, sessions, threads and OpenTelemetry span attributes (`codework.actor.id`, `codework.actor.scope`).
- User-only `server.trustedProxy` setting (`Settings.proxyNetwork`), ignored in project settings files.
- `@codeworksh/harness/effect` exports `Actor`, `Connector`, `McpLayers`, `McpStore`, `OAuthCimd` and `Settings.proxyNetwork`.

### Changed

- `mcp.json` entries are whole and no longer merge partial project overrides into user entries: a project entry replaces the user entry with the same name or connector.
- Shared domain schemas and error classes (`PromptConflictError`, `SettingsError`, `Session.Failure`, ids, projects, spaces, locations, events, sandbox instances) live in `@codeworksh/schema` and are re-exported from the harness where exposed.

### Removed

- `auth: { provider }` on HTTP entries in `mcp.json`, replaced by `{ "connector": "<id>" }`.

### Breaking Changes

- `mcp.json` entries using `auth: { provider }` or partial project overrides (entries without `command`, `url` or `connector`) are rejected during validation.

## [@codeworksh/plugin@0.6.0] - 2026-12-02

### Added

- `@codeworksh/plugin/connector`: `Connector.Broker` service contract, `ResolvedCredential`, `McpConnection`, `ProviderConnectionState`, and `AuthRequiredError`, `ConnectorAuthError`, `HostNotAllowedError`.
- `ConnectorServer` in `@codeworksh/plugin/plugin/mcp`, added to `ServerConfig`.
- `Settings.Server`, `Settings.TrustedProxy` and `Settings.proxyNetwork` in `@codeworksh/plugin/settings`; `Settings.McpServer` gains `from: "user" | "project"` and `Settings.Info` gains `server.trustedProxy`.

### Removed

- `HttpServer.auth` from `@codeworksh/plugin/plugin/mcp`.
- `Settings.McpServer.override` from `@codeworksh/plugin/settings`.

### Breaking Changes

- Shared schemas moved to `@codeworksh/schema`, which is now a peer dependency of `@codeworksh/plugin`. Removed the `./ids`, `./project`, `./repo`, `./space` and `./sandbox/instance` subpath exports from `@codeworksh/plugin`; import those from `@codeworksh/schema/*` instead.

## [@codeworksh/schema@0.1.0] - 2026-12-02

### Added

- New published, browser-safe contract package holding schemas shared across the harness, plugin SDK, CLI server, desktop app, widgets and Relay, one module per subpath: `./actor`, `./common`, `./connector`, `./daemon`, `./door`, `./event`, `./forwarded`, `./host` (with `./host/envelope`, `./host/part`, `./host/principal`, `./host/records`), `./ids`, `./jws`, `./location`, `./machine`, `./mcp`, `./model`, `./pairing`, `./project`, `./records`, `./relay`, `./repo`, `./sandbox/driver`, `./sandbox/errors`, `./sandbox/instance`, `./session`, `./settings`, `./shell`, `./space`, `./thread` and `./usage`.

## [@codeworksh/aikit@0.14.2] - 2026-12-02

### Changed

- Refreshed the OAuth callback HTML pages (`oauthSuccessHtml`, `oauthErrorHtml`): "Connected to CodeWork" title and heading, light/dark color scheme support and status icons.

## [@codeworksh/desktop@0.5.0] - 2026-11-15

### Added

- A Metrics page, from the chart button beside Settings: cost, tokens, sessions and prompts by day and hour across every machine, with project and range filters, an activity calendar and work over time by model or provider. Usage is mirrored per machine and store, so history survives a recreated CodeWork database. Response time is an estimate from a duration histogram, and the page says so.
- A Git Changes widget, opened from a thread's ⋯ menu: the working-tree changes of the thread's space, every file folded by default, inline or split diffs, a file list with arrow navigation, and a Space line naming the folder, branch, environment, freshness and the threads sharing it. A stopped sandbox shows its last read and is never woken; large diffs are virtualized.
- Every frame has a ⋯ menu: Move (to a tab by ⌘N, or a new tab), and for a session Status, Priority, Group, Color and Settings.
- Project settings open in the session frame from ⋯ › Settings: rename the project, see its remote and host folder, set its default model, reasoning and retries, turn user MCP servers on or off for the project, add connectors, edit `settings.jsonc` and `mcp.json` in place, and list each space's Skills as its skills daemon last published them.
- The sidebar groups threads by project, status or priority and orders them by last update or creation. Thread statuses follow Linear: enqueued and working follow the runs; review, settled and cancelled are set by you.
- Queued steers and follow-ups stack above the composer as cards: the newest in front, up to three edges behind, opening into one list on hover or focus without moving the conversation. Parked prompts show a pulsing dot, the lane (Steer or Follow Up) trails each row, and a row is edited in place (Enter saves, Esc cancels).
- A notice about the session (No Model, Something Went Wrong, Not Sent, Not Forked, a broken settings file) is the front card of that stack, tinted by its tone, with queued prompts behind it.
- A stop CodeWork accepted shows as "Stopping", and a parked queue reads "Parked · Runs with your next message".

### Changed

- Workspaces are Tabs: the tab bar, Settings › Tabs and the frame's Move menu say "tab".
- `app.db` lives in the CodeWork home under `desktop/<channel>`, beside the CLI's data. A run from the repo is named "CodeWork Local", and each build keeps Electron's data in a folder of its own.
- A machine is named by what its server reports; the name in Settings is an optional override.
- All Threads is Threads. Icons are Phosphor, and the sidebar slides open and closed.
- Notice titles are title case, and a failed reply's error no longer repeats as a notice.

### Fixed

- In the composer, a prompt typed while another was still sending was cleared when that send landed, and could not be sent until it did.
- A new session shows its first prompt at once, and streaming renders less.
- A machine whose store was restored and then written past the app's cursor is read again in full, instead of mixing two timelines.

### Breaking Changes

- An `app.db` from an earlier build is not upgraded, and it has moved; delete it.

## [@codeworksh/cli@0.9.0] - 2026-11-15

### Added

- `daemon.call({ plugin, spaceId, method, input })`. The git daemon's `diff` returns per-file patches; while the space's sandbox is not running it answers from the last read, marked `cached`. A call on a local space starts its daemons.
- `event.subscribe` takes `types`: only those types, and first the last event of each type per space.
- `usage.sync` streams a machine's usage rollup in revision order, then live. `server.info` reports the machine's own name.
- `settings.read`, `settings.write` and `settings.set` read and edit a project's or the user's `settings.jsonc` and `mcp.json`, keeping comments and formatting; a write is refused when the file changed on disk or the runtime would reject it. `project.remote` reads `origin` of a project's main checkout, without credentials.
- `index.sync` takes `boot`: a store that left that boot line is streamed again from zero, and the first `Synced` carries `reset: true`.
- A thread summary reports `parked`: idle, nothing owed a run, and a prompt pending.

### Changed

- `model.list` leaves out `default` when there is no model to run; otherwise `default` is the model a session would run. A run with no model fails with `no-model-error`, which the CLI prints with a hint, and ACP refuses a new session.
- The CLI's settings edits go through the same module as the RPC: no empty temp directory is left beside the file, and removals are formatted.

### Fixed

- ACP's `prompt` and `codework run --server` waited forever on a run that ended in `session.run.failed`.

### Breaking Changes

- A `codework.db` from 0.8.0 is refused with `database-outdated`; delete it, with its `-wal` and `-shm` files.

## [@codeworksh/harness@0.9.0] - 2026-11-15

### Added

- `ModelCatalog.selected(settings, hostDir)` in `@codeworksh/harness/effect`: the model a session runs when nothing at runtime names one.
- `Runner.NoModelError`, reported as `no-model-error`: a run that has no model, because settings name none and no provider is configured.
- Space daemons: builtin `git` and `skills` daemons keep each space's state current from inside CodeWork. A space's daemons start with the first run there and stop after an hour without one; they read a sandbox only while a run, or a short handover after it, already holds it, so they never wake one.
- `plugin.git.status` events: a space's branch, head and changed files with line counts, a wholly untracked folder as one entry. `plugin.skills.list` events: the skills sessions in a space see. Both carry `spaceId` and `observedAt`.
- `space.mount.attached` and `space.mount.detached` events: a run's drain mounting and releasing its space.
- A durable usage rollup: per hour, thread, provider, model and thinking level, the requests, tokens, reasoning, cost and a response-time histogram, plus user messages and tool calls that ran. It is written in the same transaction that finalises an entry and backfilled from existing entries; aborted and failed requests are counted but never timed.
- `session.execution.stopping`: a user stop is recorded before the run is interrupted.

### Changed

- With no model in settings, a session runs the first preferred model a configured provider has, else that provider's first model, in place of `openai/gpt-5.6-luna`. With no provider configured either, the run fails with `no-model-error`.
- What runs is derived from two positions on the session log: a prompt runs when its admission or latest move to steer comes after the last unanswered run end. A run that ends without an answer, or a user stop, parks the queue until your next prompt; asking for the steer lane runs a parked steer.
- Recovery after a crash or shutdown is decided by the drain that reaches the thread first. A shutdown resends the same attempt without charging it; a crash before the request counts as a failed attempt; a crash while asleep in retry backoff does not count toward the restart limit.
- A project that is not a repository has a main checkout.
- `vp run knip:check` reports unused exports in `packages/aikit`, `packages/codework`, `packages/harness` and `packages/plugin` as well as the apps. Modules other than a package's entry points no longer re-export themselves as a namespace; their importers use `import * as X`.

### Removed

- Internal exports nothing imported. Those also unused inside their own module are deleted, among them `PluginStore.remove` and `PluginStore.all`, the `ToolRegistry` service and its layer, `Space.layerWith`, `Worktree.layerWith` and `Worktree.defaultLayer`.
- `@codeworksh/harness/effect`: `Global.defaultLayer`, a duplicate of `Global.layer`.
- The thread `execution` recovery mark, replaced by the log positions above.

### Fixed

- A stop survives a crash: a host killed while a stop winds down ends the run as interrupted by the user, not as a crash.
- One thread failing to resume no longer cancels every other thread's resume.
- A stop arriving while a drain settled, or before a cut-off thread was claimed at startup, was dropped.
- Partial text after a crash is marked `aborted`, not `error`.
- A lifecycle event racing a session delete could recreate the session's log.

### Breaking Changes

- `@codeworksh/harness/effect`: `State.layer` requires `ModelCatalog.Credentials`.
- The database adds `thread.head` and `inbox.tail`; one from 0.8.0 is refused as outdated.

## [@codeworksh/plugin@0.5.0] - 2026-11-15

### Added

- `@codeworksh/plugin/plugin/daemon`: the daemon plugin contract (space scope): `Daemon.define`, methods, events, work, and the `Detached` and `BudgetExceeded` errors.
- `SandboxNotHeldError`: a sandbox's I/O was asked for while no drain or handover holds it.

### Breaking Changes

- `Settings.defaults.model` names no model, and `Settings.Info.model.provider` and `.id` are optional.

## [@codeworksh/aikit@0.14.1] - 2026-11-15

### Changed

- The GitHub Copilot missing-key message ends with "or authenticate with GitHub Copilot".

### Removed

- Internal exports nothing imported. Entry points are unchanged.

## [@codeworksh/desktop@0.4.0] - 2026-11-06

### Added

- The app keeps its own copy of every CodeWork machine it knows, in `app.db`. Projects, sessions, threads and transcripts are mirrored by revision as they change, resumed from where they left off after a disconnect, and copied in full when a machine's store is new or restored. The sidebar and open threads read that copy, so they show at launch before any machine answers, and a session's commands go to the machine that owns it.
- All Threads replaces Dashboard: a Linear-like list of every thread across machines, in sections by status, priority or group, ordered by hand, last update or priority, with filters for status, priority and machine. Rows have searchable status, priority, group and color pickers (1–9 picks one; S, P, L and C open them), arrow or j/k navigation, Enter to open, and drag to reorder or move between sections. Groups are created, renamed, recolored, reordered and deleted from their headers. Display options are saved per view. It opens as a page from the sidebar or the palette's Navigation group.
- Projects is a page: a tree of projects, their sessions and their forks, nested under the thread they were cut from, with each session's last activity or "Working". A thread opens beside the tree; Cmd-click opens it in a new frame.
- A session shows as working in the sidebar, its tab and its frame header from the first frame, with no view open. A prompt sent from the start page shows as sent until the server echoes it, and a run shows as pending or stopping while the server catches up.
- Fork a thread from one of its messages.
- The transcript renders only the visible turns, follows the end while streaming, holds its place when older turns load, and pins the latest prompt.
- The sidebar lists New, Search and All Threads as one list, with session titles in regular weight.
- The desktop start page creates a session in the folder you pick, or in a memory sandbox, sends your first prompt and opens the session. A memory session's project is named "In Memory".
- The desktop start page's composer has a model picker and a Reasoning picker. The model picker lists providers down a rail with their models beside it and searches across all of them. With no model picked, settings decide; a default whose provider has no credentials shows muted and cannot be picked. Reasoning offers only the levels the model supports and marks the settings level as Default. The picks are remembered across restarts.
- With no project picked, the desktop start page's project button reads "New Project" and opens Add Project in the command palette (⌘K), with five sources: Open Finder, New Project (a folder in `~/codework/projects` with a git repository, a README and a first commit), Local Folder (browse, Tab-complete or paste a path), Git URL and GitHub Repository (by `owner/name`, URL or a bare name of the signed-in `gh` user). Each asks where the project goes before adding it.
- A clone runs in the background. A banner under the composer shows its stage and percent and a stalled clone, and offers Cancel; a failed or cancelled clone offers Retry and Remove project. Elsewhere in the app the same progress shows as a toast, with Open project once done. A session cannot start in the folder until its clone is done.
- The model picker reads "No Models" and is disabled when the server has no provider credentials.
- The sidebar's "New session" button is "New", the list has no heading, and "No projects yet" sits at the top. The title bar puts the sidebar toggle before back and forward.

### Fixed

- A theme chosen in the palette stays after the palette closes, and a highlighted theme previews at once.
- Switching sessions opens at the end without an up-down jump, and the composer's height carries over.
- Rendering during a run: with 80 frames open over 80 concurrent runs, main-thread blocking fell from 27% to 7% and the worst freeze from 2.5 s to 0.5 s. The web app is compiled with the React Compiler; relative times share one clock, and spinners pause off screen.
- Renaming a group from its menu works.
- Switching between threads in the desktop app no longer flashes blank: a thread opened in the last 5 minutes (up to 16) shows at once, and an unopened one keeps the previous thread on screen until it loads. A streaming reply re-renders only its own row.

### Breaking Changes

- An `app.db` from an earlier build is not upgraded; delete it.

## [@codeworksh/cli@0.8.0] - 2026-11-06

### Added

- `server.info` returns the server's `storeId` and current `rev`.
- `index.sync({ after })` streams every project, space, session and thread row written after revision `after`, then `Synced`, then the same rows live as they change; a deleted session arrives as `Removed`.
- `thread.sync({ sessionId, threadId, after?, budget })` streams a thread's entries and queued prompts the same way, then live, with text and thinking deltas carrying their `offset`. `thread.page` reads older pages of a thread's line.
- `ThreadInfo` reports `runState`, `runStateAt` and `lastRun`; a fork's origin reports `cut`, the committed seq where the inherited line ends. `HistoryEntry.size` and `QueuedPrompt.admittedSeq`.
- `host.info`, `host.browse`, `host.add` and `host.create` RPCs list host folders and add or create projects; `host.create` makes them in `~/codework/projects`.
- `host.clone` starts a background clone and answers at once; `host.clones` streams every tracked clone with its stage, percent, git's transfer note and a stalled flag. `host.cancel`, `host.retry` and `host.discard` stop, restart and forget one. A clone the host refuses over SSH is tried again over HTTPS, and git never prompts.
- `github.status` reports whether `gh` is installed and signed in; `github.lookup` resolves a repository by `owner/name`, `host/owner/name`, its URL or a bare name.
- `session.create` fails with `HostError` when `hostDir` is a clone still running, failed or cancelled.

### Changed

- Runs cut off by a crash are settled before the server listens, each with one `session.run.failed`.

### Removed

- `codework tui` and the bundled terminal UI binary; the CLI no longer depends on `@codeworksh/tui`. `codework service` still starts and stops the background server.

## [@codeworksh/harness@0.8.0] - 2026-11-06

### Added

- A store identity and a store-wide revision on every project, space, session, thread, entry and inbox row. Triggers reject a write with a stale revision, and a deleted session leaves a tombstone. `Store`, from `@codeworksh/harness/effect`, exposes `write`, `rev`, `head` and `wake`, which fires after each commit; `Sync.index`, `Sync.thread` and `Sync.page` read rows by revision.
- Durable `session.execution.started`, `session.execution.succeeded`, `session.execution.failed` and `session.execution.interrupted` events, and `session.retry.scheduled`, projected onto the thread's run columns. A run ends with exactly one terminal event.
- `session.llm.text.delta` and `session.llm.thinking.delta` carry `offset`, the length of the part's text before the delta.
- `QueuedPrompt.admittedSeq`.
- `@codeworksh/harness/effect` exports `Git` and `expandTilde`. `Git.Service` gains `init`; `init`, `clone`, `fetch`, `checkout`, `reset` and `push` fail with `Git.OperationError` carrying git's own message, and `clone` is a full clone unless `depth` is given.

### Changed

- A session's `updated_at` moves only when the session's own attributes change, never on thread activity.

### Internal

- Four modules with no importers and the unused `run` dependency are gone.

## [@codeworksh/aikit@0.14.0] - 2026-11-06

### Removed

- Claude Sonnet 4.5 (`claude-sonnet-4-5`) from the Anthropic catalog; Anthropic retires it from the Claude API on 2026-11-30.

### Fixed

- `max_tokens` clamping leaves room for OpenRouter's input overcount: 15% of the estimated input and at least 4096 tokens, unless that would leave under 32,768 tokens of output. A request near a 1M window could be rejected as over the context length.

## [@codeworksh/cli@0.6.0] - 2026-11-02

### Added

- `thread.configure` and `session.create` take `runtime.foundation`, a thread's own prompt foundation; `null` on `thread.configure` goes back to the rendered one. `ThreadInfo.foundation` reports it.
- `codework run --thread <id|main>` continues one thread of `--session`.
- `codework thread list <session>` lists a session's threads with their model, usage and title. `codework thread fork <session> --at <entry>` or `--before <entry>` starts a new thread and prints its id, then for `--before` the text of the prompt it left out. `codework session relink <session> --thread <id|main>` moves one thread to another checkout. All three take `--json`.
- `ThreadInfo.usage` reports a thread's own cost and tokens. `event.subscribe` and `session.log` take `threadId` to keep only that thread's events.
- ACP: every thread of a session is an ACP session of its own, so forks can be listed, loaded and prompted; the main thread keeps the session's id. `session/fork` starts a new thread from the last committed entry.
- `codework mcp add`, `remove` and `list` manage and check MCP servers; `list` exits with 1 when an entry is broken or an enabled server does not connect. `codework mcp login` and `logout` sign in to and out of OAuth servers; login also takes the redirect URL pasted or piped to it.
- `codework mcp reconnect` and `disconnect <server> --session <id> [--thread <id|main>]` restart or close a thread's MCP server in a running server, over the new `mcp.connect` and `mcp.disconnect` RPCs.
- Commands that talk to a running server (`mcp reconnect`, `mcp disconnect`, `plugin reload`) default `--server` to `ws://127.0.0.1:7433/rpc/v1`.
- `codework run` prints `Response was truncated: the model reached its output token limit.` and exits with 1 when the last reply hit the output limit.

### Breaking Changes

- The RPC is split by what it addresses. `session.*` keeps `create`, `link`, `relink`, `delete`, `interrupt` (every thread) and `log`. `list`, `info`, `history`, `queue`, `configure`, `prompt`, `cancel`, `update`, `interrupt`, `message` and `wait` move to `thread.*`, with `fork` new there; they take `{ sessionId, threadId? }`, and an absent `threadId` means the session's `main` thread.
- `session.create` and `session.relink` return the addressed thread's `ThreadInfo`, with its session embedded. `SessionInfo` has no title, model, thinking level or `parked`, and gains `mainThreadId`.
- `parked` is gone. A run cut off by 5 restarts in a row is not resumed again: it ends with a `session.run.failed` event, and the thread's queue stays for its next prompt.
- ACP `session/cancel` stops only the thread its session names, not every thread of the CodeWork session.

### Fixed

- `model.list` lists only the GitHub Copilot models the login can reach.

## [@codeworksh/harness@0.6.0] - 2026-11-02

### Added

- Tools declare an `exposure`. Only `"direct"` and `"model"` tools reach the request, the `<tools>` list and the tool rules, and only they run; a call to any other tool gets `Unknown tool: <name>`. The bash file-ops rule and the skills hint name only declared tools, and `<skills>` is left out when neither `read` nor `bash` is declared. A plugin registering an unknown exposure fails in its `setup`.
- `read` tells a model without image input that the image it read is left out of the request: `[Current model does not support images. The image will be omitted from this request.]` is added to its note.
- `Session.ThreadInfo.usage`: the billed cost and tokens of the thread's own entries, without what it inherits from the thread it was forked from.
- MCP servers over stdio and streamable HTTP, configured in `~/.codework/mcp.json` and `.codework/mcp.json` (a project entry replaces or patches a user one) and by `mcp` plugins. Their tools reach the model as `mcp__<server>__<tool>`, each with its exposure (`direct`, `deferred`, `codemode` or `hidden`); servers with resources add `list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource`.
- MCP state is per thread. `scope` decides who shares a running server: threads of one session in the same folder (`session`, the default), sessions in one space (`space`) or every session (`app`). A server no running session needs closes after 10 minutes.
- An MCP server that fails to connect stays failed until its settings change or it is reconnected; a dropped connection starts again on the next call. `Mcp.Service` `connect` and `disconnect` restart or close a thread's server for every thread sharing it.
- MCP OAuth: servers sign in with discovery, client registration and PKCE, tokens stored in `~/.codework/mcpauth.json` by server name and URL and refreshed under a lock shared across processes. A server waiting for sign-in reconnects on the next message once its sign-in changes. `auth: { provider }` sends a model provider's credential instead.
- The ephemeral `mcp.server.status` event reports each MCP server state change (`connecting`, `connected`, `disconnected`, `failed`, `authenticate`, `disabled`) to every thread using the server. A tool the MCP SDK rejects is skipped instead of failing its server, and listed as `skipped` on the `connected` status.
- `toolsearch` turns itself on when a thread has deferred tools or an enabled MCP server with `deferred` exposure; a settings entry still turns it off or on. A search waits up to 10 seconds for such servers still connecting.
- `toolsearch` ranks a tool whose full name, or name after a `__`, is the whole query first, then tools matching more of the query's terms above those matching fewer, then by score, with a name match outweighing any number of mentions in the description. MCP tools are also found by their server's name, description and instructions, and text without spaces between words, such as Chinese, is split into words.
- While `toolsearch` is declared, the `<mcpservers>` prompt section lists the enabled MCP servers with `deferred` tools, each with the first line of its configured description or, once connected, of its instructions. It is kept within 4096 characters by shortening descriptions, then counting the last servers instead of listing them. A server that connects mid-run is listed from the next run.
- A thread can have its own prompt foundation: `configure({ foundation })` records it in the thread's `agent` document, in place of the one prompt plugins render, and `foundation: null` goes back to that. Other threads keep theirs; a fork starts with the foundation of its cut, and the choice survives a restart. Each change leads the thread's next request with the new foundation, a cache miss once. `Session.create` takes `foundation` for the main thread, and `Session.ThreadInfo.foundation` reports a thread's choice.
- The deferred tools of the catalog reach every request as `deferredTools`, so Anthropic declares them up front and loading one through `toolsearch` keeps the cached prefix.
- Prompt sections reach the model as transcript system messages. A request sends the foundation as its system prompt; the first request of a thread appends a `system` entry declaring every tagged section (`<tools>`, `<rules>`, `<cwd>`, plugin sections), and a later request appends one only for the sections that changed, a removed section as `null`, together with any tool change. Resume and fork replay these entries, so the model sees what it saw before, and a model that takes system messages in place (OpenAI Codex, OpenAI and GitHub Copilot Responses, Anthropic and GitHub Copilot Claude) keeps its cached prompt prefix when a section changes.
- A streaming reply is checkpointed into its draft at most once a second (`session.llm.progress`), so a server that dies mid-reply keeps what streamed. A reply that fails or is cut off is kept as an aborted entry, out of the model's context, and its unfinished tool calls never run.
- A provider request in flight when the server died counts as a failed attempt on restart and is retried like a transient provider failure. A turn whose tools were running commits with the results that settled, the rest aborted, so the model re-issues them.
- `session.run.failed` ends a run that is not resumed, leaving the thread idle with its queue kept: `crashloop` after `Control.RESTART_LIMIT` restarts in a row, `interrupted` when the request a dead process left in flight has no retry left, and `truncated` when replies keep hitting the output limit with tool calls.
- A reply cut off at the output limit gets its tool calls back as errors asking the model to re-issue them with complete arguments.

### Breaking Changes

- A session is a container of threads: one event log and one default place to run, holding a `main` thread created with it and the threads forked from it. A thread is a linear transcript; `fork` at or before a committed entry is the only way to branch. Branch, clone, leaf and `parentId` are gone.
- `Session.create` returns a session handle with `main`, `thread(id | "main")` and `threads`. Prompting, running, waiting, resuming, interrupting, configuring, forking, events and history (was `path()`) are on thread handles. `Session.attach` returns a thread handle, `main` when `threadId` is absent. `Session.relink` with `threadId` moves only that thread.
- Title, model, thinking level, usage and execution belong to a thread (`Session.ThreadInfo`). `Session.Info` has none of them and gains `mainThreadId`. A thread is titled by its first own prompt; a fork has no title until then.
- `Session.Info.parked` is gone: a run cut off `Control.RESTART_LIMIT` times in a row ends with `session.run.failed` (`crashloop`) instead of being parked.
- `Control` addresses threads: `prompt` and `run` take an optional `threadId` (absent = `main`); `wait`, `resume`, `interrupt`, `pending`, `cancel` and `update` take a thread id. `interruptSession` stops every thread of a session.
- Events: every thread-scoped event carries `threadId`. `session.created`, `session.thread.forked` and `session.thread.configured` are new; `session.thread.configured` replaces `session.config.changed`, and `session.next.forked` is removed. Entry types `configChange` and `branchSummary` are removed.
- Storage starts over with a single new migration; databases from earlier versions are not carried forward.

### Fixed

- GitHub Copilot lists only the models its login can reach, by the `availableModelIds` recorded at login. A settings model that aliases another is matched by its API id.
- MCP: a blank `nextCursor` ends a list instead of restarting the server's paging, and a TypeError the runtime raises, such as for a bad header, reads `invalid request (TypeError)` instead of quoting what it rejected.

### Internal

- Stored context messages are user and assistant messages only; a stored system message fails to decode with "system messages are not stored as entries".
- `session.thread.tools.changed` (`ToolsChanged`) is now `session.thread.system.changed` (`SystemChanged`), and its `system` entry data has an optional `sections` patch. `State.Snapshot.systemPrompt` is now `prompt: { foundation, sections }`.

## [@codeworksh/plugin@0.4.0] - 2026-11-02

### Added

- `ToolCallContext.modelInput`: the input modalities of the model the tool call answers, such as `["text"]` or `["text", "image"]`. It is optional, and tool hooks receive it too.
- `ThreadID` in `@codeworksh/plugin/ids`, and `threadId` next to `sessionId` on the plugin context and the tool hooks: the thread the call belongs to.
- `exposure` on tool definitions: `"direct"` (default), `"model"`, `"codemode"`, `"deferred"` or `"hidden"`, as the `ToolExposure` schema. `declared(def)` is true for `"direct"` and `"model"`, the tools declared to the model.
- `mcp` plugins (`kind: "mcp"`) add, change and remove MCP servers through `ctx.plugin.mcp`, before any tool plugin runs. The `Mcp` module types server configs (`StdioServer`, `HttpServer`, `OAuthConfig`, `Exposure`, `Scope`).
- `EventSchema.AikitAssistantPart`: one part of an aikit assistant message, streaming-only fields stripped.

## [@codeworksh/aikit@0.13.0] - 2026-11-02

### Added

- Transcript system messages change the tools mid-conversation: `Message.createSystemMessage({ toolsAdded?, toolsRemoved?, metadata? })`. `Context.tools` is the initial set. OpenAI Codex and GitHub Copilot Responses models that support it declare every tool in place, in `additional_tools` items, and announce removals as text, so the cached prompt prefix holds across tool changes; models with tool search only get later additions as a tool search result; every other model gets the current tools top-level.
- `Transcript` helpers: `getCurrentTools`, `getDeclaredTools`, `getToolStateChanges`, `declarationsEqual`, `toToolDeclaration` and `resolveTranscriptTools`.
- Transcript system messages also change the system prompt: `content` adds instructions from that point on, and `sections` replace named sections, `null` removing one. `Context.systemPrompt` is the initial prompt. Models with `supportsMidConvoSystemMessages` keep the leading prompt and get each change in place as a system or developer message (`Updated system prompt section "<name>": …`), so the cached prompt prefix holds; every other model gets the current prompt as its system prompt. On Anthropic a change is sent before the next assistant message or at the end, since the Messages API takes a system message only after a user message and never between a tool call and its result; one before the first reply joins the top-level system prompt, where it caches. Helpers: `getCurrentSystemPrompt`, `renderSystemPrompt`, `renderSystemPromptUpdate` and `resolveTranscriptPrompt`.
- `supportsMidConvoSystemMessages` compat flag, set by `modelgen` for the models that accept system messages mid-conversation: OpenAI Codex, OpenAI and GitHub Copilot Responses (gpt-5.4 and later), and Anthropic and GitHub Copilot Claude (claude-opus-4.8, -5 and -5.5, claude-sonnet-5.5, claude-haiku-5.5, claude-fable-5 and -5.1, claude-mythos-5 and -5.1). The baseline catalog carries it. In-place tool declarations (`supportsAdditionalTools`) require it.
- Anthropic models take tool changes in place (`supportsAdditionalTools`, set for direct Anthropic only, as Copilot rejects them): the request declares its initial tools, then every other tool the thread can reach deferred (`defer_loading`), the catalog passed as the new `Context.deferredTools` and every tool the transcript declared, and a later system message adds or removes one by reference. Loading a deferred tool then keeps the cached prompt prefix.
- `Transcript.getCurrentSections`: the sections a transcript declares after replaying its system messages. `Transcript.diffSections(previous, current)`: the patch between two section sets, `null` removing one.
- `filterGitHubCopilotModels` keeps the catalog models a Copilot login can reach.
- GitHub Copilot GPT models turn reasoning off with `reasoning.effort: "none"` where OpenAI accepts it, such as gpt-5.3-codex, gpt-5.6-luna and gpt-6-luna.
- A Claude request refused because its strict tools exceed Claude's limits (20 strict tools, or 16 optional or union-typed parameters across them) is sent once more with its `strict: "prefer"` tools non-strict, when nothing has streamed yet. The retry is recorded as a `strictToolsFallback` diagnostic.

### Changed

- GitHub Copilot Responses requests go through aikit's own Responses model, shared with OpenAI Codex. They carry `prompt_cache_key` from the session id, put the system prompt in a developer message, and send `max_output_tokens` of at least 16.
- Copilot's 1M-token context list now holds claude-fable-5, claude-opus-4.8, claude-opus-5, claude-opus-5.5, claude-sonnet-4.6, claude-sonnet-5, gpt-5.3-codex, gpt-6-astra, gpt-6-luna and gpt-6-sol.

### Removed

- `ToolCall.addedToolNames`. A system message's `toolsAdded` takes its place, and token estimates count it.

### Fixed

- GitHub Copilot Claude models that cannot disable thinking (Opus 5.5, Sonnet 5.5, Fable 5) no longer fail with thinking off; the request leaves thinking out.
- A GitHub Copilot Responses tool call no longer splits into an empty call and a call with the arguments; Copilot changes the item id on every stream event.
- GitHub Copilot Grok models no longer fail on a request without tools: `tool_choice` and `parallel_tool_calls` are sent only when the call names a tool choice. OpenAI Codex still sends both on every request.
- A provider error the adapter cannot parse keeps its message and code, read from the response body. Copilot's Claude route reported "bad Request" for a model the account cannot use.
- A grammar tool's earlier calls replay as grammar calls after the tool is removed.
- A request limited by `activeTools` sends no tools outside that list.
- Images in a failed tool result reach the model instead of being dropped. On the Anthropic wire the result is sent as text with `(image attached after the tool results)`, and the images follow the turn's tool results under `Images from the error result of tool call <id> (<name>):`. Other wires keep the images in the result; there the AI SDK sends it without an error flag.
- On Chat Completions wires (OpenAI-compatible, Copilot chat, OpenAI with `method: chat`) and Gemini before 3, tool result images are sent in a user message after the tool results. Chat Completions sent them as JSON text, and Gemini before 3 lost the function response of a result with only images.
- Thinking from another provider, protocol or model is dropped from the request instead of being sent as text. Text and tool calls from other models are kept.

## [@codeworksh/cli@0.5.0] - 2026-10-24

### Added

- Added the `session.queue` RPC (`{ sessionId }`): the prompts sent while the agent works and not yet taken in, steers and follow-ups, in the order they were sent.
- Added the `session.cancel` RPC (`{ sessionId, messageId }`), which withdraws a queued prompt. `cancelled` is `false` when the prompt was already taken in.
- Added the `session.update` RPC (`{ sessionId, messageId, delivery?, text? }`), which moves a queued prompt to the other lane or rewrites its text, keeping its place. `delivery: "steer"` also wakes the session. `updated` is `false` when the prompt was already taken in.
- `codework serve` resumes the sessions a crash or a shutdown cut off when it starts. Session info carries `parked: true` for a session that restarted too often to resume on its own; its next prompt runs it again.

### Fixed

- Ctrl+C on `codework run` without `--server` stops the run as a user stop, so `codework serve` does not resume it later.

### Internal

- Tests use `gpt-6-luna` in place of the deprecated `gpt-5.5`.

## [@codeworksh/harness@0.5.0] - 2026-10-24

### Added

- Prompts queued while the agent works can be read and changed before it takes them in. `Control.pending` lists them, steers and follow-ups, in the order they were sent. `Control.cancel` withdraws one, recorded as a `session.prompt.cancelled` event; it returns `false` when the prompt was already taken in, and a cancelled message id may be sent again. `Control.update` moves one to the other lane or rewrites its text, keeping its place, recorded as a `session.prompt.updated` event; moving it to the steer lane also wakes the session, so a prompt left queued by a stop runs now.
- A run cut off by a crash or a shutdown resumes when the server starts again (`Control.resumeUnfinished`). A crash counts as a restart and a shutdown does not; a committed turn starts the count over. After 5 restarts (`Control.RESTART_LIMIT`) the session is parked instead of resumed: `Session.Info.parked` is `true`, and its next prompt runs it again. A resumed run answers the reply it was cut off in before a queued follow-up goes in; steers join it at once. A run the user stopped is not resumed, and what was queued behind it stays queued.

### Fixed

- A turn started for a prompt that was cancelled just before it joined the conversation no longer asks the model anything.
- A prompt changed, cancelled or sent again while it was being taken in no longer fails the run; the run takes in the prompt as it now stands.

### Internal

- Migrations add `session_input.cancelled_seq`, and `session.execution` and `session.restarts`.
- Tests use `gpt-6-luna` in place of the deprecated `gpt-5.5`.

## [@codeworksh/aikit@0.12.1] - 2026-10-24

### Fixed

- `modelgen` leaves out providers with no models instead of writing them as empty entries.

### Internal

- `gpt-5.5` is out of the live OpenAI test models; tests use `gpt-6-luna`.

## [@codeworksh/cli@0.4.0] - 2026-10-20

### Added

- Added `project: { name }` to `session.create`. It names the session's project when the session creates it, ahead of the repository's and the folder's name; a project that already exists keeps its name. The name must be trimmed and not empty.
- Added the `project.rename` RPC (`{ projectId, name }`), which renames a project and fails with `ProjectNotFoundError` for an unknown id.
- Added the `model.list` RPC (`{ hostDir? }`). It returns the providers the server holds credentials for (an API key in its environment, a stored OAuth login, or a keyless provider from settings), each model's supported thinking levels, and the `default` model and thinking level that settings pick for a session anchored at `hostDir`, with its display names. Without `hostDir` only the user's settings apply. Credentials are checked for presence, not validity. A broken settings file fails with `SettingsError`.
- Added the `session.history` RPC (`{ sessionId }`): the user and assistant messages on the session's active branch, oldest first, with their text, thinking, image and tool-call parts. An unknown id fails with `SessionNotFoundError`.
- Added the `session.log` RPC (`{ sessionId, after?, follow? }`): the session's stored events after `after`, then a `log.synced` marker; with `follow` it keeps streaming events as they commit.
- Session info carries the session's `project`, its last activity (`updatedAt`), and the `model` and `thinkingLevel` chosen for it.

### Changed

- ACP sessions default to the `medium` thinking level instead of `high`.
- The CLI's GitHub Release is tagged `cli@v<version>` instead of `cli-v<version>`; the install script follows.

### Fixed

- Fixed `codework` failing to start after a fresh npm install with `The requested module 'effect/Path' does not provide an export named 'make'`. `@effect/platform-node` pulled in a newer `@effect/platform-node-shared` than the pinned `effect` supports. Every Effect package is now pinned to 4.0.5, and `@effect/platform-node-shared` is pinned with them.

### Removed

- Removed the `model-catalog-missing` error. A missing model catalog is no longer an error; the catalog bundled with `@codeworksh/aikit` is read instead.

### Internal

- The telemetry E2E test finds Effect's database spans by their `db.system.name` attribute, since Effect 4.0.5 names them after the database instead of `sql.execute`.

## [@codeworksh/tui@0.1.0] - 2026-10-20

### Added

- The TUI runs sessions against the server: send a prompt and watch the reply, thinking and tool calls stream in, with Markdown, diffs, grouped tool calls, and token use and cost. A dropped connection reconnects and catches up from the session's stored events.
- Added `/model` (the server's models, searchable, or a custom `provider/model`), `/thinking`, `/session` (resume a session with its history), `/new`, `/reload`, `/theme` (the site's palettes, previewed as you move) and `/exit`.
- While a reply runs, Enter steers it and Alt+Enter (or Ctrl+Enter) queues a follow-up; `/steer <text>` and `/followup <text>` do the same. Esc interrupts the reply.
- Mouse-wheel and PageUp/PageDown scrolling; Up/Down scroll when the prompt is empty or with Shift. The prompt takes Ctrl+A/E/U/K/W, Home/End, Alt+Backspace and word movement with Alt or Ctrl+←/→, and accepts bracketed paste.
- The start screen shows the CodeWork wordmark.

### Changed

- Ctrl+C and Ctrl+D exit the app, as does `<leader>q` (Ctrl+X, then q). Esc stops a reply.
- A new session uses the model settings pick unless one is chosen with `/model`.
- The TUI needs a server with `model.list`, `session.history` and `session.log` (`@codeworksh/cli` 0.4.0 or later).

### Removed

- Removed `/help`, `/compact` and `/clear`.
- Removed entering API keys in the TUI and its `~/.codework/config.json` and `~/.codework/credentials.json`; credentials and models come from the server. The theme choice is not remembered across restarts.
- Removed the sidebar (context window, tok/s, git branch).
- Removed the `CODEWORK_HOME` spelling; use `CODEWORK_HOME_DIR`.

## [@codeworksh/harness@0.4.0] - 2026-10-20

### Added

- Added Agent Skills (`codework.prompt.skill`). A skill is a directory with a `SKILL.md` whose frontmatter has a `name` and a `description`; `.codework/skills` may also hold standalone `.md` skills. Skills are found in the session's sandbox, local or remote, and never on the host or in `<home>`: `.codework/skills` in the working directory, then `.agents/skills` in the working directory and each parent up to the git root (or up to the sandbox root outside a repository). `.gitignore`, `.ignore` and `.fdignore` are honoured. The system prompt lists only each skill's name, description and location under `<skills>`; the model reads the full file when a task matches. A skill with `disable-model-invocation: true` is not listed. Invalid fields, unreadable files and name collisions log a warning instead of failing; the first skill found keeps the name. The hint names the `read` tool, or `bash` when `read` is off, and names no tool when the reader is hidden from the prompt. Turn it off with `{ "plugin": "codework.prompt.skill", "enabled": false }` in `plugins`.
- `Session.create` takes `project: { name }`, which names the session's project when the session creates it; a project that already exists keeps its name. Added `Project.rename`, which fails with `ProjectNotFoundError` for an unknown id. `Project` is exported from `@codeworksh/harness/effect`.
- Session info carries the session's project, its last activity (`updatedAt`), and the model and thinking level chosen for it.

### Changed

- A model catalog refresh downloads the catalog published at `https://catalog.codework.sh/v1/models.json` instead of building one from models.dev on every machine, and asks with the MD5 of its last download so an unchanged catalog costs a 304. A model whose protocol or API method this version does not know is left out. `CODEWORK_CATALOG_URL` points a client at another catalog, a `file:` URL at a local copy. With `OPENROUTER_API_KEY` set, the refresh keeps only the OpenRouter models that key may use, with the key's context limits and prices.
- Without a catalog file the catalog bundled with `@codeworksh/aikit` is read, so a first run works offline.

### Fixed

- The `bash` tool now runs the model's command under bash on every sandbox. It ran under `sh`, which is dash on Debian and Ubuntu, so bash syntax such as arrays, `[[ ]]`, `{1..3}`, here-strings and `source` worked on a Mac but failed on Linux and in Debian-based containers, and broke the tool's own output handling, so the model got an error pointing into CodeWork's script rather than its command. Where bash is not on `PATH`, the command runs under `sh`, and a failure says so: `Command exited with code 2 (ran under sh: bash is not on PATH in this sandbox)`.
- Fixed a non-recursive `mkdir` on Daytona creating missing parents. It now fails on a missing parent, as `mkdir` does.
- Fixed `rm` of a missing path on Daytona failing with the provider's error. It now reports not found, and `force` ignores it.
- Fixed the startup failure with `effect/Path does not provide an export named 'make'`: every Effect package is pinned to 4.0.5.

### Breaking Changes

- `Runner.ModelCatalogError` has no `missing` reason.
- `effect` is pinned to 4.0.5.

### Internal

- Added E2E tests that run bash-only syntax through the `bash` tool on the host, just-bash, Daytona and Vercel sandboxes and check they print the same output, and that a host without bash runs the command under `sh` and says so when it fails.
- One sandbox conformance suite covers files, paths, shell, timeouts and interrupts on host, memory, sqldb, Vercel and Daytona, and writes a per-driver artifact.
- The live git plugin test installs the prompt plugin's current release tag.
- Added `run` 2.1.8 (the QuickJS runtime behind just-bash's `js-exec`) as a dependency. A workspace override makes just-bash use the same version, so one copy is installed and shipped in the binary.

## [@codeworksh/plugin@0.3.0] - 2026-10-20

### Changed

- The default thinking level, for settings that name none, is now `medium` instead of `high`.

### Fixed

- Sandbox errors (`SandboxNotFoundError`, `SandboxDriverNotRegisteredError`, `SandboxRemovedError`, `SandboxUnavailError`, `SandboxProviderError`) carry readable messages.

### Breaking Changes

- The `effect` peer dependency is pinned to 4.0.5. Plugins built against 0.2.x and `effect` 4.0.1 still load.

## [@codeworksh/aikit@0.12.0] - 2026-10-20

### Added

- Added a model catalog bundled with the package for OpenAI, Anthropic and OpenRouter (`aikit modelgen --baseline` regenerates it; `vp run baseline` in `packages/aikit`). It is read when no catalog has been generated yet, so a first run works offline. A generated catalog replaces each provider it lists.
- Added `downloadCatalog` and `catalogURL` to `@codeworksh/aikit/modelgen`, which download the published catalog (see the harness entry). The catalog is published to an R2 bucket (`infra/catalog`) by a scheduled GitHub Action, which refuses a catalog that fails its schema check, misses a required model or drops more than a fifth of a provider's models.
- Added `gpt-6.1-sol` (500k context), `gpt-6-sol` and `gpt-6-astra` to OpenAI Codex.
- Added `compat.supportsTemperature`; a model with it set to `false` is called without `temperature`.

### Changed

- OpenAI Codex entries are built from the generated OpenAI entries, so their prices and long-context tiers come from models.dev, and a Codex model models.dev does not list is left out. `gpt-5.4` and `gpt-5.4-mini` are no longer listed for Codex, because the Codex backend rejects them for ChatGPT accounts, and neither is `gpt-5.5`, which OpenAI retired from Codex on October 14, 2026.
- OpenAI reasoning levels come from models.dev's `reasoning_options`, and OpenRouter models are listed from OpenRouter's own `/models`, which gives the reasoning efforts each one accepts. `:batch` variants are left out. Proxied GPT models keep `xhigh`.
- Prices take models.dev's long-context tiers for every provider, and OpenAI service-tier multipliers come from models.dev's modes (for example ultrafast 6x on GPT-6.1 Sol). Direct OpenAI requests to the GPT-5.4+ and GPT-6 models default to the 272k short-context window; settings can raise `contextWindow`.
- The generator drops the models.dev alias `gpt-5.6`, which OpenAI's API rejects. Claude Opus 4.7+, Opus 5.x, Sonnet 5.5 and Haiku 5.5 are called without `temperature`, which their API rejects.
- Upgraded the AI SDK packages to their latest releases, including `@ai-sdk/xai` 5, which drops the Chat Completions API: xAI models run on Responses only, as the catalog already set, and `XaiOptions` takes only Responses options. All providers now share one `@ai-sdk/provider` version.

### Breaking Changes

- Renamed `OPENCODE_MODELS_URL` and `OPENCODE_MODELS_DEV_FILE` to `CODEWORK_MODELS_DEV_URL` and `CODEWORK_MODELS_DEV_FILE`.
- A missing model catalog is no longer an error: `ModelCatalogLoadError` has no `missing` reason, and the bundled catalog is read instead.

### Internal

## [@codeworksh/cli@0.3.0] - 2026-10-13

### Added

- Added a standalone `codework` binary for macOS (Apple silicon) and Linux (arm64, x64; glibc) that needs no Node.js. Install it with `curl -fsSL https://codework.sh/install | sh`, with `--dev` for the newest development build or `--version <version>` for a given release. The script checks the download against the release's `SHA256SUMS`, installs to `~/.codework/bin` and adds it to `PATH`. On first run the binary unpacks its assets to a per-user cache in the temp directory. Plugins installed from npm, git or a path run in it as they do under Node, and the virtual shell's `sqlite3` and its zstd and xz compression work. just-bash's `python` and `js-exec`, which CodeWork does not enable, are not included. Each GitHub Release carries `cli-<os>-<arch>.tar.gz` and `SHA256SUMS`: `cli-v<version>` for a release, and `devel` for the newest dev build.
- Added OpenTelemetry export. Set `OTEL_EXPORTER_OTLP_ENDPOINT` and every command sends its traces and metrics over OTLP/HTTP, as protobuf by default or JSON with `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`. The standard `OTEL_*` variables configure it (headers, per-signal endpoints, `OTEL_SDK_DISABLED`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`); there is no settings key. Without an endpoint nothing is exported, and a bad configuration never stops a command. Only the high-level spans are exported (command, agent loop, model and tool calls, sandbox create and wake); set `CODEWORK_TRACE_LEVEL=debug` to export every span, including database queries.

### Fixed

- Fixed `codework run` exiting 1 with `statement has been finalized` after printing the response when it created its own sandbox (`--sandbox-driver memory`, `daytona` or `vercel`). The sandbox was stopped after the database had closed, so the stop failed and a Daytona or Vercel sandbox was left running. It is now stopped before the database closes, and the run exits 0.
- `codework run` now writes logs to stderr, so stdout carries only the response.

### Internal

- The `codework tui` E2E artifact now records the CLI version as `<version>`, so it no longer goes stale on every version bump.
- Tests load provider and sandbox credentials from the root `.env.local` instead of one file per package.
- Added a live E2E test that runs `codework run` on a memory, Daytona and Vercel sandbox and checks the sandbox is stopped on exit.
- Added an E2E test that runs the standalone binary with no Node on `PATH`: it unpacks its assets, runs a plugin through its own `effect`, runs `sqlite3`, zstd and xz in the virtual shell against live models, and, with `CODEWORK_PLUGIN_LIVE=1`, installs and runs plugins from npm and git.

## [@codeworksh/tui@0.0.3] - 2026-10-13

### Removed

- Removed Intel Mac support. No `darwin-x64` binary is built, `@codeworksh/tui-darwin-x64` is deprecated on npm, and on an Intel Mac `codework tui` reports that no prebuilt TUI is published for the platform.

## [@codeworksh/harness@0.3.0] - 2026-10-13

### Added

- Spans for model requests, tool calls and agent runs carry the OpenTelemetry GenAI attributes (provider, model, session, response id, finish reason, token counts, time to first token), and a failed model request ends its span with an error. Metrics: `codework.llm.duration`, `codework.llm.ttft`, `codework.llm.tokens` (by `type`: input, output, cache_read, cache_write, reasoning), `codework.llm.cost`, `codework.agent.duration`, `codework.tool.duration` (by `tool`), `codework.sandbox.provision.duration`, `codework.sandbox.exec.duration` and `codework.sandbox.active` (by `driver`), plus Effect's fiber runtime metrics (`child_fibers_*`). Prompts, file contents and model output are never exported.
- A host bundled into one file, such as the standalone binary, shares its own `effect` and `@codeworksh/plugin` with plugins through `Plugin.share`. A plugin can import any of their public modules and gets the host's instances, each loaded on first import. Importing an internal path such as `effect/internal/...` fails with `is not shared with plugins`.

### Fixed

- Fixed Daytona sandboxes logging a warning, with the full HTTP error, for every instruction file (`AGENTS.md`, `CLAUDE.md`, ...) a directory does not have. A missing path on Daytona now reads as not found, as on the other sandboxes, which also gives the `read` tool its usual not-found error there.

### Internal

- Instruction-file discovery probes candidates with `exists` and only stats the files that exist, so a missing `AGENTS.md` or `CLAUDE.md` no longer records a failed span in debug traces.
- The live runner-cycle test now interrupts a reply long enough that it cannot finish first, so the interrupt no longer races the model.

## [@codeworksh/plugin@0.2.1] - 2026-10-13

### Fixed

- Fixed tools whose parameters are `Schema.Struct({})` being rejected by OpenAI and Anthropic. Their JSON Schema is now `{ "type": "object", "properties": {} }` instead of `{ "not": { "type": "null" } }`.

## [@codeworksh/cli@0.2.0] - 2026-10-12

### Added

- Added `codework tui`, which opens the terminal UI against a local background server. It reuses the server registered in `<home>/service.json` when that server answers with the registered pid, and otherwise starts a detached `codework serve --service` that logs to `<home>/log/server.log`. A server from another CLI version is replaced, concurrent starts converge on one server, and a server that dies while the TUI runs is restarted on the same port so the TUI reconnects. Pass `--server <url>` to use a server of your own.
- Added `codework service start|restart|status|stop` to manage that background server.
- Added the `server.info` RPC, which returns the running server's `{ pid, version }`.

### Changed

- The ACP session config now lists every thinking level the model supports and keeps the selected level as given.

### Fixed

- Fixed a failed `codework serve` reporting only an error tag. It now shows the cause, such as `EADDRINUSE`.

### Breaking Changes

- Moved the RPC route to `/rpc/v1`. Clients that connect with `--server` or their own URL must use `ws://<host>:<port>/rpc/v1`.

## [@codeworksh/tui@0.0.2] - 2026-10-12

### Added

- First release of the terminal UI on `latest`, still in development. The launcher resolves a prebuilt binary from the platform package for macOS (arm64, x64) or Linux (arm64, x64; static musl), falling back to `CODEWORK_TUI_BIN`. Nothing is downloaded at runtime, and Windows is not supported.
- The TUI connects to the server named in `CODEWORK_RPC_SERVER` instead of starting its own, and shows a reconnecting state after a dropped connection instead of failing the turn.

## [@codeworksh/harness@0.2.0] - 2026-10-12

### Added

- Added automatic retry of transient provider failures in the harness loop. A turn whose request fails with a rate limit, overload, 5xx, timeout or dropped connection, including one that fails mid-stream, is retried with exponential backoff. Configure it with a top-level `retry` block in `settings.jsonc`: `{ "maxRetries": 3, "baseDelayMs": 2000, "maxDelayMs": 60000 }`, where `maxRetries: 0` turns it off. Quota errors are never retried, and a server that asks to wait longer than `maxDelayMs` fails the turn. Each failed attempt stays in the session as an aborted entry that the model never sees, and clients receive `session.retry.scheduled` and `session.retry.finished` events to show progress.

### Fixed

- Fixed an interrupted turn never reporting `session.turn.aborted`. The cleanup that settles the turn's open draft and publishes the event was skipped on interruption, so the draft was only cleaned up on the session's next run.

## [@codeworksh/plugin@0.2.0] - 2026-10-12

### Added

- Added `optIn` to plugin definitions. An opt-in plugin is selected like any other but runs only when a settings entry turns it on: `{ "plugin": "<id>", "enabled": true }`.
- Added `Paths` to the plugin context: the harness's own `home`, `bin`, `cache`, `data` and `log` directories on the host.
- Added `prepareArguments`, `constrainedSampling` and `encodeDetails` to tool definitions, to repair common argument shapes before validation, constrain how the provider generates arguments, and control the `details` stored with a result.
- Added `readBytes` and `scanLines` to the sandbox filesystem. `scanLines` returns a bounded window of a file's lines; a remote backend runs the scan inside the sandbox (`Scan.script`) so only the window crosses the network.
- Added `SandboxMutation`, which serializes the harness's own read-modify-write of one file across parallel tool calls. Every mount layer provides it through `withMutation`.
- Added `spillPath` to the runtime config and sandbox mounts: where oversized tool output is written inside the sandbox, `/tmp` by default.
- Added `idleTimeoutMs` to model options in settings, defaulting to `300000`.

### Breaking Changes

- A sandbox filesystem `Provider` must now implement `readBytes` and `scanLines`. A backend that only runs processes can use `readBytesViaShell` and `Scan.script`.

## [@codeworksh/aikit@0.11.0] - 2026-10-12

### Added

- Added `idleTimeoutMs` to the request options in aikit. A stream that goes this long without a chunk is aborted as a retryable timeout, so a dead connection fails instead of waiting out `timeoutMs`. It defaults to `300000` in `model.options`.
- Added the `normalizeOptionalNulls` export, which drops the `null` a strict tool call sends for an omitted optional argument whose schema does not accept null. `validateToolArguments` now applies it.

### Changed

- A usage-limit error now classifies as `Quota` instead of `RateLimit`, so it is not retried. This covers codes such as `insufficient_quota` and `usage_limit_exceeded`, and messages about credit balance, billing or an exhausted quota. A limit that names a per-minute or per-second window still counts as a rate limit.
- An Anthropic model that cannot disable thinking now records `providerThinkingLevel: "high"` when asked to run with thinking off, since the request runs at that default effort. The effort is sent on the wire; a caller's own `effort` provider option still wins.

### Fixed

- Fixed tools with `constrainedSampling: { type: "json_schema" }` being rejected by Anthropic and other strict providers. aikit set `strict: true` but sent the original schema; it now converts it to the strict subset (closed objects, every property required, optional ones nullable). A `"prefer"` tool whose schema the provider cannot express in strict mode, such as Anthropic with `minimum`, is sent non-strict; a `"require"` tool throws.

### Breaking Changes

- `model.options.maxRetries`, the retry inside the provider SDK, now defaults to `0` (was `3`). The SDK retried silently, only before the stream started, and also retried quota errors. Combined with the loop retry, one outage would have cost up to 16 requests. Set it per model if an endpoint needs it.
- `resolveOpenAICodexToolConstraint` now resolves grammar constraints only, and `Message.resolveJsonSchemaConstraint` is removed; `convertTools` handles JSON-schema strictness for every provider.

## [@codeworksh/aikit@0.10.0] - 2026-10-07

Covers every change since 0.9.2, the last release on the `latest` tag, including 0.9.3, which only shipped as dev and canary builds.

### Added

- Added the `getEnvApiKey` export, so a caller can check whether a provider has an API key in the environment using the same lookup aikit applies when it opens that provider.
- Added `gpt-6-luna` to the OpenAI Codex catalog. The Codex backend serves it to ChatGPT accounts, with every reasoning level from `low` to `max` and reasoning off.

### Changed

- Updated `@ai-sdk/openai` to `^4.0.81` and `@ai-sdk/provider` to `^4.0.19`.

### Fixed

- Fixed images reaching models that cannot read them. For a model whose `input` does not include `"image"`, each image in a user message is now replaced with `(image omitted: model does not support images)` and each image in a tool result with `(tool image omitted: model does not support images)`; consecutive images collapse to one placeholder. The message and tool result are kept, so the model still knows an image was there. Previously a user image was silently dropped, which removed an image-only message entirely, and a tool-result image was sent anyway, which providers often reject. Vision models are unchanged.
- Fixed `retry-after-ms` and an HTTP-date `retry-after` being ignored when normalizing a provider failure. Only a `retry-after` given in seconds was read, so `retryAfterMs` was missing and a retry could come before the server's requested wait.
- Fixed OpenAI and Codex reasoning levels that the API rejects. `minimal` is no longer offered for gpt-5.4 through gpt-6 and is clamped to `low`, since these models reject it. `xhigh` and `max` are now offered on gpt-5.6 and gpt-6 models through the OpenAI API, and `max` stays off gpt-5.5 and earlier. OpenAI gpt-5.6 and gpt-6 models now turn reasoning off with `none`, as do Codex `gpt-5.5`, `gpt-5.6-luna` and `gpt-6-luna`.
- Fixed `gpt-6-luna` ignoring a request to turn reasoning off. `@ai-sdk/openai` 4.0.66 dropped `reasoningEffort: "none"` for the model; aikit now requires 4.0.81.
- Fixed every request to Claude Sonnet 5.5, Opus 5.5 and the Fable 5 models failing when no reasoning level was set. aikit sent `thinking: {type: "disabled"}`, which these models reject; they cannot turn thinking off, so aikit now leaves thinking to the model.
- Fixed Claude thinking levels. `xhigh` and `max` are now offered on Opus 4.7 and 4.8, the Sonnet 5, Opus 5 and Fable 5 families, and `max` on Sonnet 4.6 and Opus 4.6; previously these requests were clamped down to `high`.
- Fixed Claude Sonnet 4.5's context window on the Anthropic API, which is 200k tokens, not 1M (1M needs a beta header). Responses were sized against the wrong window, so long sessions failed with a context overflow instead of a shorter answer.
- Fixed a prompt that already overflows the context window failing as an invalid `max_output_tokens`. The response ceiling is no longer shrunk below 16 tokens, the smallest OpenAI accepts, so the provider's context overflow error reaches the caller and `isContextOverflow` recognises it.
- Fixed conversations started on OpenAI Codex failing when continued on OpenAI, Anthropic or OpenRouter. Codex tool call IDs (`call_…|fc_…`) exceed the 64-character `call_id` limit of OpenAI and of OpenRouter upstreams such as Meta, and contain characters Anthropic rejects; they are now shortened to the unique call part for those providers.
- Fixed a provider error sent mid-stream, such as OpenAI's `context_length_exceeded` event, being reported as an `Unknown` failure. It is now classified by its status and code like an error returned before the stream starts, so the same overflow is an `InvalidRequest` either way.

### Internal

- The OpenAI, Codex, Anthropic and OpenRouter live e2e suites now run against a model matrix: gpt-6-luna through gpt-5.4-nano for OpenAI, gpt-6-luna, gpt-5.6-luna and gpt-5.5 for Codex, Claude Sonnet 4.6 through Fable 5.1 plus the 4.5 generation for Anthropic, and Muse Spark 1.3, GLM 5.3 Flash, DeepSeek V4.1 Flash and Gemini 3.8 Flash for OpenRouter. New suites cover every reasoning level, context overflow, cross-model and cross-provider handoff, and prompt caching.

## [@codeworksh/aikit@0.9.2] - 2026-09-23

### Added

- Added `Model.configureCatalog(path)`, `Model.catalogPath()`, and `Model.reloadCatalog()`. An embedder can keep `models.gen.json` somewhere other than the working directory (`CODEWORK_MODELS_FILE` still wins), and a long-running process can pick up a regenerated catalog without restarting.

### Fixed

- Fixed `generateModels` reusing the first models.dev download for the life of the process. Every call now fetches again, so a process that regenerates its catalog gets current data.
- Fixed a catalog that failed to load, for example because the file did not exist yet, staying failed for the life of the process. `Model.reloadCatalog()` now clears the failure along with the loaded catalog.
- Fixed `generateModels` writing the catalog in place, where a concurrent reader could see a partial file. It now writes a temp file and renames it over the catalog.
- Fixed an error response from models.dev surfacing as a JSON parse error. It now fails with the HTTP status.

## [@codeworksh/aikit@0.9.1] - 2026-09-23

### Fixed

- Fixed a request that hit `timeoutMs` being reported as if the caller had cancelled it. Only the caller's own `signal` now ends a stream with `stopReason: "aborted"`; an abort raised inside the AI SDK, such as its timeout timer, ends it with `stopReason: "error"` and a `Timeout` failure. Callers can now tell a timeout from a cancel and retry it, and `codework run` prints `error[timeout]` instead of exiting silently as if Ctrl+C had been pressed.

## [@codeworksh/aikit@0.9.0] - 2026-09-23

### Added

- Added a GitHub Copilot provider, exported as `createGitHubCopilot` / `githubCopilot`. Copilot serves three inference protocols on one host, so the provider routes each model to the one it actually speaks — OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages — and applies Copilot's client identity to every request.
- Added the `github-copilot` protocol to the catalog, options, registry, and thinking paths, so Copilot models are selected and configured like any other provider's.
- Added per-route reasoning control for Copilot models, which do not share one: the Messages route takes a thinking budget or an adaptive effort level, the Responses route takes a reasoning effort, and the chat route has no generic control and relies on `compat.supportsThinkingTokenBudget`.
- Added GitHub Copilot OAuth. `aikit auth --github-copilot` runs the GitHub device flow, checks that the account can use Copilot, and records the plan-specific API host and the models the account can actually see. `--enterprise <domain>` targets a GitHub Enterprise host, and `--enable-models` turns on catalog models the account has left unconfigured.
- Added `getGitHubCopilotApiKey`, which resolves a Copilot token from `COPILOT_GITHUB_TOKEN` or the `auth.json` store, and from nothing else. `GITHUB_TOKEN` and `GH_TOKEN` are deliberately not consulted — they are usually set for git or `gh` and carry no Copilot access, and in GitHub Actions `GITHUB_TOKEN` is a workflow token — and neither is a token another application stored for itself, such as an editor's Copilot sign-in.
- Added Copilot entries to `models generate`, carrying each model's endpoint routing, thinking-level map, extended context window where GitHub documents one, and compatibility flags.
- Added device-code login for OpenAI Codex, `aikit auth --openai-codex --device`. It needs no local callback port, so it works over SSH, inside a container, and when another sign-in already holds port 1455.
- Added the `oauth/github/copilot`, `oauth/summary`, and `oauth/interactive` subpath exports, covering Copilot credentials, how a login is described to a user, and the terminal helpers an interactive login needs.

### Changed

- Changed the Codex callback server to bind the port and path its redirect URI names, rather than a second hardcoded copy of them, so a caller-supplied `redirectUri` now works.
- Changed a failed callback bind from silence to an explanation. Port 1455 is usually held by another Codex sign-in, which would receive the callback, so the login now says so before falling back to asking for the redirect URL.
- Changed `aikit auth` to print credential metadata on stdout and every notice on stderr, so `--json` output is parseable.
- Changed an unreadable `auth.json` to fail with the path and the parse error, rather than whatever the underlying reader raised.
- Updated the AI SDK provider packages and `typebox` to current releases.

### Breaking Changes

- Removed `--originator`, `--print-headers`, and `--manual` from `aikit auth`. The first two had no caller behind them, and `--device` now covers what `--manual` was for without needing a callback port at all.
- Removed `onManualCodeInput` from the Codex login options. A callback that never arrives already falls back to `onPrompt`, which is what that option raced against.

## [@codeworksh/aikit@0.8.0] - 2026-09-06

### Added

- Added context-aware response sizing: every request now measures what the conversation already costs and shrinks its output ceiling to what the context window can still hold, instead of asking for an answer that cannot fit.
- Added adaptive thinking for newer Claude models, which receive an effort level and size each turn's reasoning themselves rather than being pinned to a fixed token budget.
- Added `usage.cacheWrite1h`, the portion of a cache write made with 1h retention, where the provider reports the split.
- Added `isRecoverableLength`, which reports whether a length stop ended below the output limit that was actually requested, so callers can decide whether one compact-and-retry attempt is worthwhile.
- Added `compat.thinkingTokenBudgetField` and `compat.supportsThinkingTokenBudget`, letting an OpenAI-compatible endpoint declare the request field it takes a thinking-token budget in.
- Added `compat.forceAdaptiveThinking` to the generated catalog for Claude models that support it.
- Added native JSON Schema output support to the OpenAI Codex provider and a live Codex round-trip regression test.

### Changed

- Changed `maxTokens` to mean the room reserved for the answer. A thinking budget is added on top and the total is clamped to the model's ceiling, so raising the thinking level no longer silently shortens the answer.
- Changed default thinking budgets to fixed token counts per level (1024, 2048, 8192, 16384) rather than a fraction of each model's output ceiling, so one setting behaves the same across large and small models. `xhigh` and `max` inherit the `high` budget unless one is configured for them.
- Changed reasoning to be switched off explicitly when no thinking level is requested. Models that reason by default previously did so anyway, spending output tokens on reasoning the caller never asked for.
- Changed Google thinking configuration to use per-family token budgets, and to send a thinking level rather than a budget for the model families that take one.
- Aligned OpenAI Codex request shaping with the ChatGPT Codex backend: requests always disable storage, include encrypted reasoning content, and derive the prompt cache key from the provider session ID.

### Fixed

- Fixed an oversized thinking budget consuming the entire response. A budget that does not fit is now reduced, always leaving at least 1024 tokens for the answer, instead of shrinking the answer toward a single token.
- Fixed Anthropic requests counting the thinking budget twice, which inflated the requested ceiling and, with an explicit `maxTokens`, produced answers several times longer than asked for.
- Fixed a thinking budget below a provider's own minimum being sent as an enabled request, which the provider rejected outright. Thinking is now dropped for that turn instead, so a nearly full context still produces an answer.
- Fixed 1h cache writes being billed at the 5-minute rate. The 1h portion is now priced at twice the base input rate, correcting a roughly 37% understatement of cache-write cost whenever long cache retention is enabled.
- Fixed service-tier pricing being applied only to OpenAI Codex requests and being calculated from the tier requested rather than the tier the response was served at.
- Fixed rate-limit and throttling errors being misread as context overflow, which sent callers to compact a conversation that was never too long instead of retrying.
- Fixed context-overflow detection missing providers that truncate an oversized prompt to fit the window and then stop with no output, and broadened the recognized provider error messages.
- Fixed thinking-token budgets never reaching OpenAI-compatible endpoints that accept one.
- Fixed the default response ceiling being capped at a fixed 32000 tokens for models whose catalog output limit approaches their context window; the context-aware ceiling now decides.
- Replaced the OpenAI Codex SSE decoder with a standards-compliant parser, rejected streams that close before a terminal Responses event, and stopped accepting WebSocket-only completion events on the HTTP transport.
- Distinguished transient Codex rate limits from terminal plan and quota failures while preserving structured error codes, retry timing, and OpenAI request IDs.
- Restricted persisted OpenAI Codex OAuth credentials to owner-only file permissions and redacted token material from OAuth failure messages.

### Breaking Changes

- Changed the meaning of `maxTokens` from the whole response to the answer alone. A request that previously carved the thinking budget out of `maxTokens` now adds it on top, so responses can be longer than before at the same setting.
- Changed default thinking budgets to absolute token counts. On models with a large output ceiling these are substantially smaller than the previous proportional defaults; set `thinkingBudgets` explicitly to keep the old amounts.
- Changed requests without a thinking level to disable reasoning explicitly. Providers whose models reason by default will no longer do so unless a level is set.
- Removed the `store`, `include`, and `promptCacheKey` OpenAI Codex language-model options. These backend-required values are now controlled by the provider.
- Removed the unused agent lifecycle event protocol from the public `Event` namespace: `AgentEventType`, `AgentEventSchema`, `AgentEvent`, and the `tool.execution.start` / `tool.execution.update` / `tool.execution.end` types. LLM stream events (`LLMMessageEvent`) are unchanged.

### Internal

- Extracted thinking resolution, request pricing, and context estimation into `llm/thinking.ts`, `llm/pricing.ts`, and `utils/estimate.ts`, so each derivation from model metadata has one home and can be tested directly.
- Added `Model.optionsKey` as the single accessor for a model's provider option namespace, replacing a copy inside the streaming module.
- Surfaced the service tier a Codex response was served at in provider metadata, so a turn is priced by what it actually cost.
- Reorganized the OpenAI Codex unit tests by provider module and expanded live coverage for empty messages, response IDs, Unicode surrogate handling, incomplete tool-call histories, native grammar tools, and structured output using HTTP/SSE behavior as a reference.
- Renamed the Codex OAuth suite for clarity and added CLI coverage for credential status, refresh, and logout wiring.
- Removed unit coverage for the unused agent lifecycle event schemas.

## [@codeworksh/aikit@0.7.2] - 2026-08-25

### Added

- Added a provider-independent failure taxonomy with safe authentication, configuration, authorization, model availability, rate limit, quota, request, policy, timeout, transport, availability, response, and unknown failure categories.
- Added structured failure metadata to terminal assistant messages and exported the failure schemas and normalization helpers from `@codeworksh/aikit` and `@codeworksh/aikit/failure`.
- Added typed model-catalog load errors for missing, unreadable, empty, and invalid generated catalogs.

### Changed

- Changed model-catalog loading to report configuration failures instead of silently treating an unavailable catalog as empty.
- Standardized normalized provider error messages with lowercase opening prose and no terminal punctuation.

### Fixed

- Preserved safe provider status, code, request ID, retryability, and retry timing metadata without exposing request bodies, response bodies, or headers.
- Prevented the underlying AI SDK from logging raw provider exceptions before Aikit can return its normalized terminal failure event.

## [@codeworksh/aikit@0.7.1] - 2026-08-24

### Fixed

- Preserved native OpenAI Responses reasoning metadata across multi-turn requests so reasoning items replay without AI SDK `Non-OpenAI reasoning parts are not supported` warnings.
- Silently omitted legacy OpenAI reasoning parts whose replay metadata was already lost, matching the provider's existing behavior without emitting unusable-content warnings.

### Internal

- Added real API regression coverage for reasoning metadata persistence and replay with `openai/gpt-5.6-luna`.

## [@codeworksh/aikit@0.7.0] - 2026-08-04

### Added

- Added GPT-5.6 Luna, Sol, and Terra model metadata, reasoning levels, pricing, and OpenAI Codex OAuth support.
- Exported concrete pending, running, completed, error, skipped, aborted, and terminal tool-call part schemas and their corresponding TypeScript types.
- Added `skipped` and `aborted` support to the terminal `tool.execution.end` event contract.

### Changed

- Expanded the OpenAI Codex provider with deferred tools, replay metadata, usage reporting, and grammar-constrained custom tools.
- Preserved Aikit's existing tool-call event contract while adding the new Codex provider capabilities.
- Made tool execution lifecycle events self-contained: start, update, and end events now carry `messageId`, `partIndex`, and a complete pending, running, or terminal `toolCall` part.

### Breaking Changes

- Replaced the flattened `ToolCallInFlight` fields on `tool.execution.start`, `tool.execution.update`, and `tool.execution.end` with the complete tool-call part under `event.toolCall`. Consumers must read call identity and lifecycle data from `event.toolCall`.

## [@codeworksh/aikit@0.6.0] - 2026-06-13

### Added

- Added **OpenAI Codex** support: authenticate with a ChatGPT Plus/Pro subscription via OAuth (no API key required) and stream responses, tool calls, and reasoning through a dedicated provider. Adds the `openai-codex` protocol to the model catalog.
- Added the `aikit auth --openai-codex` CLI for managing Codex OAuth credentials, including `--status`, `--refresh`, and `--logout`.
- Added the `@codeworksh/aikit/oauth/openai/codex` subpath export exposing the OAuth client, credential storage, and authorization-flow helpers so the Codex login can be embedded in your own app or server callback route.

### Internal

- Reorganized the test suite into deterministic unit tests (`test/`) and opt-in live-provider end-to-end suites (`test/e2e/`, run via `pnpm test:e2e`), so the default `pnpm test` no longer calls paid provider APIs.
- Added offline unit coverage for streaming-JSON repair, Unicode surrogate sanitization, the event stream, context-overflow detection, usage and cost mapping, multi-model message transforms, model thinking-level resolution, and the Codex OAuth helpers.

## [@codeworksh/aikit@0.5.0] - 2026-05-31

### Added

- Replaced the custom LLM protocol with the Vercel AI SDK (`ai`, `@ai-sdk/*`). This serves as the new foundational layer for all model interactions, streaming, and provider routing, unlocking native support for Anthropic, Google, Google Vertex AI, OpenAI, xAI, OpenRouter, and other OpenAI-compatible APIs out of the box.

### Changed

- Standardized stream handling, tool calling, and messaging around the Vercel AI SDK primitives rather than maintaining a bespoke protocol.
- Improved test coverage across the package to ensure robust behavior with the new Vercel AI SDK integration.

### Fixed

- Addressed various TypeScript type mismatch issues regarding the model signatures and the newly integrated AI SDK objects.

### Breaking Changes

- The stateful `Agent` and higher-level agent wrapper modules have been completely removed to simplify the package's scope. The toolkit now focuses strictly on foundational AI capabilities, relying on the consumers to implement the stateful execution harness and specific agent loops.

## [@codeworksh/aikit@0.4.0] - 2026-05-04

### Added

- Added package-local build, lint, format, and test configuration for `@codeworksh/aikit` using `vite-plus`.

### Changed

- Migrated `@codeworksh/aikit` schemas and runtime validation to TypeBox 1.x.
- Replaced AJV-backed validation with TypeBox's built-in schema compiler and value parser.
- Updated message, event, model, stream, agent, and Code Mode schemas to use the TypeBox 1.x API shape.
- Updated the package export map for built ESM output, package metadata access, and local development resolution.
- Updated tests and examples to match the new TypeBox compiler behavior and dependency layout.

### Fixed

- Improved validation error formatting while preserving the received value in failure messages.
- Cached compiled validators to avoid recompiling schemas for repeated validation calls.

### Internal

- Removed direct AJV and `@sinclair/typebox` usage from `@codeworksh/aikit` in favor of `typebox`.
- Refined package metadata and release scripts for the next npm publish.

## [@codeworksh/aikit@0.3.1] - 2026-04-17

### Added

- Added OpenAI Completions API support to `@codeworksh/aikit`, including streaming responses, tool-call handling, and compatibility switches for OpenAI-compatible providers.

### Changed

- Extended the model and provider registry to support runtime protocol overrides and custom model transforms for future provider-specific expansion.
- Updated the `exa` example to run against the OpenAI completions flow and simplified example result rendering to reduce response noise.

### Fixed

- Fixed TypeScript issues around the new OpenAI completions integration.
- Fixed base URL handling for OpenAI-compatible completions providers, including canonical fallback behavior when the catalog omits an explicit OpenAI base URL.

## [@codeworksh/aikit@0.3.0] - 2026-04-13

### Added

- Added Code Mode to `@codeworksh/aikit` with TypeScript system-prompt stubs and the `sandbox_execute_typescript` tool.
- Added a QuickJS-WASI sandbox driver for executing generated TypeScript code.
- Added the [`codemode-finance-csv` example](./packages/aikit/examples/codemode-finance-csv/README.md) showing Code Mode over a typed CSV-backed finance workflow.

### Changed

- Updated Code Mode to use pluggable drivers via `CodeMode.create({ driver, tools })`.
- Exposed first-party Code Mode drivers from `@codeworksh/aikit/codemode/drivers`.
- Updated `aikit` packaging so examples consume built package artifacts like external apps instead of bundling workspace source.

### Internal

- Added runtime and live-agent test coverage for Code Mode, sandbox execution, and tool bindings.
- Updated package publishing and subpath build outputs to support dedicated Code Mode driver artifacts.

## [@codeworksh/aikit@0.2.1] - 2026-04-08

### Added

- Generated stable message IDs so messages keep a consistent identifier through creation and follow-up updates.

### Changed

- Updated message-part mutation and update flows to target message IDs, making streamed and incremental assistant updates more reliable.
- Reduced the exposed public API surface to keep internals out of the package contract.

### Internal

- Applied general package cleanup as part of the patch release.

## [@codeworksh/aikit@0.2.0] - 2026-04-08

### Added

- Introduced the core AI toolkit with agent loops, streaming, message primitives, model catalog support, provider abstractions, and an Anthropic provider.
- Added a stateful `Agent.create(...)` instance API on top of the core loop.
- Expanded package coverage with tests for public API behavior, instance state, loop continuation, and self-contained test paths.

### Changed

- Standardized runtime and stream event names to dot notation for a more consistent public API.
- Improved async agent emit flow and `run` or continue-loop behavior.
- Simplified internal generic usage while keeping the public tool authoring API ergonomic, including cleaner `Message.defineTool(...)` and `Agent.defineTool(...)` patterns.

### Fixed

- Fixed state persistence so tool-driven mutations continue to update assistant messages after `message.end`.

### Internal

- Applied Vite+-driven lint cleanup across provider and stream internals.

## [@codeworksh/utils@0.1.1] - 2026-04-08

### Added

- Added the shared utilities package for reusable filesystem, lazy evaluation, async, and runtime helpers.

### Changed

- Aligned package metadata and workspace setup for npm publishing as part of monorepo release preparation.

### Internal

- Carried the package through the Bun-to-Vite+ workspace migration and package rename cleanup reflected in repository history.

## [Setup]

### Added

- Bootstrapped the workspace with the initial `aikit` and shared utilities packages.
- Added top-level documentation, the project logo, the repository license, and `AGENTS.md`.

### Changed

- Prepared the workspace for npm publishing and cleaned up package naming and dependency metadata.
- Migrated the repo from Bun and Biome-based tooling to `pnpm` with `vite-plus` and an ESM-first configuration.

### Internal

- Pinned the root `vite-plus` version and tightened the publishing pipeline for package releases.
