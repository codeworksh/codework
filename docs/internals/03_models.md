# Models

Every model call goes through `packages/aikit`, which owns the wire shape, adapters, catalog format,
error normalization and cost. The harness owns where credentials live, catalog freshness, the
thinking level that runs, and retries.

## One Wire Protocol

aikit's `Message.Context` and event stream are the only shape the harness speaks. The harness stores
aikit messages as entry JSON ([codec.ts](../../packages/harness/src/context/codec.ts)), so a change
to aikit's message schema is a change to stored sessions, and readers must keep accepting old ones.

The transport underneath is the AI SDK. A catalog entry's `npm` names the package that calls it, and
that package decides the entry's `protocol` ([registry.ts](../../packages/aikit/src/llm/registry.ts)).
A provider is the catalog's id (`deepseek`, `zai`, `anthropic`); a protocol is one of the few aikit
knows, and many providers share `openai-compatible`. `openai-codex` and `github-copilot` have virtual
package names that resolve to [providers/](../../packages/aikit/src/providers/). Both send
Responses requests through our own Responses model, because it can declare tools added
mid-conversation in place. Copilot also routes Claude models to Anthropic Messages and other
vendors' models to Chat Completions.

A session can switch models between turns. [transform.ts](../../packages/aikit/src/llm/transform.ts)
never replays an errored or aborted assistant message, and
[message.ts](../../packages/aikit/src/message/message.ts) replays signatures and reasoning items
only to the provider, protocol and model that produced them. Relaxing either rule sends opaque state
to a model that rejects it.

A new protocol must be added to every table keyed on it: `KnownProviderEnum`, the package maps in
`registry.ts`, `registerAISDKProtocols`, `OptionsByProtocol`, and the harness's OAuth branches if it
logs in. modelgen drops models.dev models whose package is not in the map, and a provider left
with none.

## Credentials

Provider and hosted-MCP credentials flow through the `Connector.Broker` contract
([connector.ts](../../packages/plugin/src/connector.ts)), implemented on the host by
[service.ts](../../packages/codework/src/connector/service.ts). Secrets live in a dedicated `0600`
SQLite database at `<home>/connections.db` ([db.ts](../../packages/codework/src/connector/db.ts)),
never in `codework.db`, settings files or Relay. `aikit` stays storage-agnostic and receives the
resolved credential per request; when no broker is supplied, it falls back to `<home>/aikit/auth.json`
and then process env. Ambient env and stored OAuth credentials are bound to their issuing provider
origin and are refused when a custom `baseURL` targets a different host without an explicit API key
or custom provider connection.

A Connector supports up to three auth modes: `oauth` (`personal` by default, or `shared`), `apikey`
(`shared` by default) and `env` (a read-only, machine-global projection of host `process.env` that
is never written to the database). Provider lookup resolves in order: an explicit connection ref,
the workspace's default stored connection, a matching host `env` variable, then a single stored
connection. Stored connections therefore own the provider over ambient env variables. Live `<home>/aikit/auth.json` logins are projected as read-only CLI connections, with credentials
read from that file rather than copied. A CLI login explicitly selected as default (remembered by
its account identity) takes precedence over stored connections and host `env` tokens; otherwise an
active stored connection or host `env` token wins, and an active CLI login serves as default when no
stored connection is active and no `env` token is set (falling back to a stored connection if logged
out or replaced). Exact copies from older imports are deduplicated. `codework auth` is legacy;
`codework connector` manages saved connections.

Copilot's `env` projection reads only `COPILOT_GITHUB_TOKEN`, never `GITHUB_TOKEN`, `GH_TOKEN` or
another app's sign-in: those usually lack Copilot access, and a token CodeWork was never given must
not become the identity a run bills as. A Copilot login's plan-specific host travels only with that
login's token ([catalog.ts](../../packages/harness/src/model/catalog.ts)).

OAuth flows split across the client and host: the host owns PKCE, RFC 9728/8414 discovery, RFC 7591
DCR, token exchange and single-flight refresh (`connections.oauth.*` in
[oauth.ts](../../packages/codework/src/connector/oauth.ts)), while the CLI or desktop app server
holds the temporary loopback callback listener on the user's machine. Legacy `codework auth`
([oauth.ts](../../packages/codework/src/server/oauth.ts)) remains supported alongside
`codework connector`. Provider lists report credentials by presence, not validity; nothing is sent to
check them.

## The Model Catalog

`aikit modelgen` ([modelgen.ts](../../packages/aikit/src/cli/modelgen.ts)) builds the catalog from
models.dev and OpenRouter's public listing. Every four hours, CI rebuilds and checks it, and uploads
it to catalog.codework.sh only when the bytes changed
([catalog.yml](../../.github/workflows/catalog.yml), [catalog.ts](../../packages/aikit/scripts/catalog.ts),
[infra/catalog](../../infra/catalog/)). Keys are sorted so identical content gives identical bytes. A
catalog with an invalid entry, or missing a required flagship model, is never published: a broken
upstream must not empty every client's catalog.

The published catalog is built once, for everyone, without credentials. Where models.dev is wrong
(accepted efforts, temperature, real context windows, ids the API refuses), modelgen carries narrow
hand rules, each checked live against the provider. Provider model APIs verify a rule; they are not a
source. Narrowing to one account happens on the client with its credential: OpenRouter's
`/models/user` at download, Copilot's `/models` at login. `openai-codex` is derived from the `openai`
entries, since Codex serves the same models at the same prices.

The harness keeps the catalog at `<home>/models.gen.json`
([catalog.ts](../../packages/harness/src/model/catalog.ts)). A one-shot command checks it once; a
server checks on a timer and reloads aikit whenever the file's mtime moves. The download is
conditional on the MD5 of the last downloaded bytes, which equals R2's ETag only because the workflow
uploads with a single PUT. Those raw bytes are kept apart from the catalog because OpenRouter
narrowing changes what gets written ([remote.ts](../../packages/aikit/src/model/remote.ts)).

- A failed download keeps the old file. With no file, aikit reads its bundled baseline of `anthropic`,
  `openai` and `openrouter`, so an offline first run has no Codex or Copilot models.
- A provider in the file replaces the baseline's copy whole. Settings `models` entries overlay per
  model ([settings](./07_settings.md)).
- `CODEWORK_MODELS_FILE` pins a user-managed file. It is reloaded on change, and only an explicit
  `codework models refresh` writes it.
- The client drops models whose protocol or API method this aikit lacks, instead of failing at call
  time. That lets additive changes stay at `v1/`; a breaking change needs a new path, such as `v2/`.
  Pure `decision` and `image` models therefore carry their non-chat method (`decisionModel`,
  `evaluationModel`, `systemOne`, `imageModel`, `openrouterChatImages`) at top-level `api.method`
  so older clients drop them cleanly, while dual-capability entries (such as chat+image on
  OpenRouter or chat+decision on OpenAI) keep their chat `api.method` at top level and place the
  secondary `api` under `capabilities.<cap>.api`.

## Multimodal Capabilities (`chat`, `decision`, `image`)

Each catalog entry holds one `Model.Info` per `(provider, modelId)` with an optional `capabilities`
map (`{ chat?, decision?, image? }`; omitting `capabilities` defaults to `{ chat: {} }` for
backward compatibility). Auth and origin guards stay keyed by `protocol`; wire dispatch reads
`capabilities[cap].api?.method ?? model.api?.method`.

`modelgen` records explicit per-model capability flags (`supportsAspectRatio`, `supportsSize`,
`sizeFormat`, `supportsCount`, `supportsSeed`, `questionTypes`, `imageInput`,
`sendImageOptInHeader`) because provider SDKs silently ignore unsupported options (for instance
OpenAI ignores `aspectRatio` and `seed`; Google and xAI ignore `size`). `decide()` and
`generateImages()` validate capabilities, input modalities, and option flags pre-flight and return
a discriminated `{ ok: true, ... } | { ok: false, error }` value — zero silent dropping and zero
network spend on invalid requests.

Chat surfaces (`ModelCatalog.available()` default, `ModelCatalog.selected()`, `model.list`, ACP,
and `LLM.resolve()` for chat turns) filter to `chat`-capable models and reject non-chat models with
`UnsupportedCapabilityError`. Plugins access all capabilities (`list`, `available`, `get`,
`complete`, `decide`, `generateImages`) through `ctx.models`
([models.ts](../../packages/plugin/src/plugin/models.ts)), keeping credentials on the host.
`generateImages()` returns images in memory and never writes workspace files implicitly.

The model is resolved once per turn setup and reused, so a reload never changes it under a running
turn. A provider with credentials but no catalog entries does not exist: lookup fails with
`ModelNotFoundError`, it never appears in a picker or default selection, and MCP servers that borrow
its token get none. Unlisted models must be declared either through a custom provider connection
(`connections.createCustom` / `codework connector add provider`) or a settings `models` entry.

## Thinking Levels

One ladder runs from `off` to `max`. A catalog entry's `thinkingLevelMap` maps each level to the
provider's value; `null` marks a rejected level, and `xhigh` and `max` exist only when mapped
([model.ts](../../packages/aikit/src/model/model.ts)).

State clamps the level when it composes a session's config
([state.ts](../../packages/harness/src/state/state.ts)). The chosen level stays as written. What
runs, is stamped on the message and is shown is the clamped level, re-fitted whenever the model
changes. Clamping walks up before down, so an unsupported level gets more thinking, not less.

aikit clamps again and fits the thinking budget and the answer under one output ceiling and the
remaining context ([thinking.ts](../../packages/aikit/src/llm/thinking.ts)). When Anthropic's minimum
budget no longer fits, the turn goes out with thinking off rather than as an invalid request. Adapters
may drop an effort they think a model rejects, so trust the message's `providerThinkingLevel`, read
off the exact request body, over the requested level.

## Provider Errors

aikit turns every failure into a JSON-safe `Failure`
([failure.ts](../../packages/aikit/src/llm/failure.ts)), classifying by provider code first, then
HTTP status. A failure is retryable when the
provider flags it or when anything it said (status, code, message, body) reads as transient, even
on a 4xx, but never for a quota or a context overflow. A stream that ends with an error finish
reason is judged by the provider's raw reason. Quota is told apart from rate limiting because a
quota often arrives as a retryable 429. The failure rides on the terminal message and is persisted.

The harness lifts it into `Runner.ProviderError` ([run.ts](../../packages/harness/src/runner/run.ts)),
the stable boundary for SDK and RPC consumers, who inspect `reason._tag`. The categories mirror
aikit's, but the vocabulary is the harness's own. Catalog failures are a separate `ModelCatalogError`.

A failure surfaces either thrown while opening the stream (a missing key) or as a failed terminal.
Inside `LLM.run` a failed terminal is the result, not an error, so it is published durably.
Interrupting a turn aborts the transport, but the consumer stays alive to publish aikit's terminal,
and the usage that request spent is still recorded.

## Retries

Only one of two retry layers is on. The provider SDK's `maxRetries` defaults to 0 in
[settings.ts](../../packages/plugin/src/settings.ts), so the layers never multiply and a quota error
reaches the loop. The agent-level policy in [retry.ts](../../packages/harness/src/runner/retry.ts)
retries only failures the provider calls transient, never a quota, and leaves context overflow to
compaction. A server's `retry-after` can raise the delay but not lower it; one beyond the policy's
ceiling gives up rather than retrying into the same rejection.

Nothing is committed before a turn ends, so each attempt resends the same context as a new draft. The
attempt count is persisted, and a host that died mid-request counts as a retryable transport failure
([runtime](./04_runtime.md)).

## Usage and Cost

aikit prices each response from the catalog at that moment, including context tiers, the service tier
actually served, and Anthropic's 1h cache writes
([pricing.ts](../../packages/aikit/src/llm/pricing.ts), `calculateCost` in
[model.ts](../../packages/aikit/src/model/model.ts)). Cost is stored on the message, so a later
price change never rewrites history. aikit's `usage.input` excludes cached tokens.

The rollup ([usage.ts](../../packages/harness/src/usage/usage.ts)) counts committed and aborted
assistant entries, because an aborted request is still billed. Each entry counts once, at the
transition that finalises it. Non-chat and plugin auxiliary calls (`decide`, `generateImages`, and
plugin `complete` calls) stay out of `AssistantMessage.usage` and the brain `usage` table; the
harness records them in the dedicated `multimodal_usage` SQLite table
([multimodal.ts](../../packages/harness/src/usage/multimodal.ts)) linked by
`(session_id, thread_id, call_id)` and only writes a row when the call succeeded or the provider
returned billed usage despite failing.
