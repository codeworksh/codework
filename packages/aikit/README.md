# @codeworksh/aikit

aikit is the model layer of [CodeWork](https://www.codework.sh): one message and event shape over many LLM providers, a model catalog with pricing, and cost tracking per message. The CodeWork harness makes every model call through it, and you can use it on its own when you want streaming primitives and to run the loop yourself.

```bash
pnpm add @codeworksh/aikit
```

Node 22 or later is required.

## Quick Start

```ts
import { llm, Message, stream } from "@codeworksh/aikit";

const model = await llm("anthropic", "claude-haiku-4-5");
if (!model) throw new Error("Model not in the catalog");

const context: Message.Context = {
	systemPrompt: "You are a helpful coding assistant.",
	messages: [
		Message.createUserMessage({
			role: "user",
			time: { created: Date.now() },
			parts: [{ type: "text", text: "Write a loop in TypeScript." }],
		}),
	],
};

// The key is read from ANTHROPIC_API_KEY unless you pass { apiKey }.
const s = stream(model, context);
for await (const event of s) {
	if (event.type === "text.delta") process.stdout.write(event.delta);
}

const message = await s.result();
console.log(message.stopReason, message.usage.cost.total);
```

A failed request does not throw. The stream ends with an `error` event, and the final message has `stopReason: "error"`, a structured `failure`, and an `errorMessage`. `stream.complete(model, context)` skips the events and resolves the final message.

## What It Owns

aikit owns the wire shape (`Message`, `Event`), the provider adapters, the catalog format, error normalization and cost. Protocols: `anthropic`, `openai`, `openai-codex`, `github-copilot`, `openrouter`, `google`, `google-vertex`, `google-vertex-anthropic`, `xai` and `openai-compatible`. The transport underneath is the AI SDK.

It depends on no other CodeWork package and does not use Effect. The harness depends on it, never the reverse, so aikit stays a plain library anyone can embed. Where credentials live, how fresh the catalog is, and retries belong to the embedder.

A session can switch models between turns. aikit replays signatures and reasoning only to the provider, protocol and model that produced them, so opaque state never crosses to another model.

## The Model Catalog

`llm(provider, model)` looks a model up in `./models.gen.json`, or the file `CODEWORK_MODELS_FILE` names. A bundled baseline covers `anthropic`, `openai` and `openrouter`, so a first run works with no file at all. `llm.providers()` and `llm.models(provider)` list what the catalog has.

The package ships an `aikit` binary:

```bash
aikit modelgen [path]               # build the catalog from models.dev and OpenRouter's listing
aikit auth --openai-codex           # OAuth login; --device for a device code, --status, --refresh, --logout
aikit auth --github-copilot         # device flow; --enterprise <domain> for GitHub Enterprise
```

For the rules on credentials, catalog publishing and adding a protocol, see [docs/internals/03_models.md](https://github.com/codeworksh/codework/blob/main/docs/internals/03_models.md).
