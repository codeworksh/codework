# @acme/codework-tool-image

An example third-party **tool plugin** demonstrating `ctx.models` for multimodal image generation and discovery. It registers `list_image_models` and `generate_image`. Read it as a reference for building plugins that call image, decision, or auxiliary chat models through the host without ever touching credentials; the `@acme` scope stands in for your own.

## How It Works

The package default-exports one `Plugin.define({ id: "acme.tool.image", kind: "tool", setup })` object. It imports only `Plugin` and `Tool` from [`@codeworksh/plugin`](../../packages/plugin/src/index.ts) and `SandboxIO` from `@codeworksh/plugin/sandbox`, nothing from the harness.

- **Credentials stay on the host.** `list_image_models` queries `ctx.models.available({ capability: "image" })`, and `generate_image` calls `ctx.models.generateImages({ provider, id }, request, { callID })`. The plugin never reads API keys, OAuth tokens, or provider base URLs.
- **Usage is attributed automatically.** Passing `callID: callCtx.callID` records tokens and USD cost into the host's `multimodal_usage` SQLite table linked to `(session_id, thread_id, call_id)` — separate from the brain LLM's `usage` table.
- **Explicit storage.** Generated images are returned in memory as `ImageContent` parts and are only written to disk (through `SandboxIO.FileSystem`, so remote sandboxes work too) when the caller passes `outputPath`. Optional `inputPaths` read reference images from the sandbox for editing.
- **Typed, explicit failures.** Pre-flight rejections (`Model.UnsupportedOptionError`, `Model.UnsupportedInputError`, `Model.UnsupportedCapabilityError`, `Model.InvalidModelInputError`) and provider errors (`Runner.ProviderError`) become model-visible `ImageGenerationFailed` tool errors carrying `[ErrorTag] message`, so the model can adjust options or pick another model instead of failing silently.
- **Safe options.** The plugin validates its own `options` block (`provider`, `model`); missing or malformed values fall back to auto-picking an available image model (preferring `google/gemini-nano-banana-3` when configured).

| Option     | Default | Meaning                                                                         |
| ---------- | ------- | ------------------------------------------------------------------------------- |
| `provider` | —       | Default provider ID when the tool call omits `provider` (e.g. `google`)         |
| `model`    | —       | Default model ID when the tool call omits `model` (e.g. `gemini-nano-banana-3`) |

## Tools

- **`list_image_models`**: lists credentialed image-capable models along with their explicit `modelgen` capability flags (`aspectRatio`, `size` format, `count`, `seed`, reference image support, and image output pricing).
- **`generate_image`**: generates one or more images from `prompt` (plus optional `provider`, `model`, `aspectRatio`, `size`, `count`, `seed`, `inputPaths`, `outputPath`).

## Loading It

In this repository, add it from the repo root:

```sh
codework plugin add ./extras/codework-tool-image
```

That writes the path into `.codework/settings.jsonc`, anchored to the settings file. Optionally pin a default model:

```jsonc
// .codework/settings.jsonc
{
	"plugins": [
		"../extras/codework-tool-image",
		{
			"package": "@acme/codework-tool-image",
			"options": { "provider": "google", "model": "gemini-nano-banana-3" },
		},
	],
}
```

> [!NOTE]
> This example is not installable from a registry as written. It exports TypeScript from `src/`, and Node refuses to strip types under `node_modules`. A published plugin ships built JavaScript and points `exports` at it.

## Code Map

- [`src/index.ts`](./src/index.ts): options parser, schemas, `list_image_models`, and `generate_image`.

See [Plugins](../../docs/internals/08_plugins.md) and [Models](../../docs/internals/03_models.md) for plugin loading and multimodal model capabilities.
