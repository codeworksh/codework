import { randomUUID } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { llm } from "../../src/llm.ts";
import * as Message from "../../src/message/message.ts";
import type * as Model from "../../src/model/model.ts";
import {
	getGitHubCopilotApiKey,
	GitHubCopilotOAuthClient,
	gitHubCopilotBaseUrl,
} from "../../src/oauth/github/copilot.ts";
import { stream } from "../../src/stream.ts";
import {
	anthropicOptions,
	describeIfAnthropic,
	describeIfOpenAI,
	describeIfOpenAICodex,
	getAnthropicModel,
	getOpenAICodexModel,
	getOpenAIModel,
	getText,
	openaiCodexOptions,
	openaiOptions,
	type StreamableModel,
} from "../utils/llm.ts";

/*
 * A thinking level change mid-session keeps the cached prefix: the top-level effort stays fixed,
 * the earlier reply is replayed at the level it ran at, and the new level arrives as a marker. The
 * follow-up after a change reads the cache like one without a change.
 */
type Wire = Record<string, unknown>;

function recordBodies() {
	const bodies: Wire[] = [];
	const record: typeof fetch = (input, init) => {
		const body = init?.body;
		if (typeof body === "string") bodies.push(JSON.parse(body) as Wire);
		// Codex zstd-compresses its body.
		else if (body instanceof Uint8Array) bodies.push(JSON.parse(zstdDecompressSync(body).toString()) as Wire);
		return fetch(input, init);
	};
	return { bodies, fetch: record };
}

const user = (text: string) =>
	Message.createUserMessage({ role: "user", time: { created: Date.now() }, parts: [{ type: "text", text }] });

/** The level-bearing fields of a request: its top-level effort and where each marker sits among the items. */
function effortLayout(body: Wire) {
	const list = (body.input ?? body.messages) as Wire[];
	const effort = (item: Wire) =>
		((item.reasoning ?? item.output_config) as { effort?: string } | undefined)?.effort ?? "?";
	return {
		topLevel: (body.reasoning ?? body.output_config) as unknown,
		items: list.map((item) =>
			item.type === "configuration_update" || (item.role === "system" && item.output_config)
				? `effort ${effort(item)}`
				: String(item.role ?? item.type),
		),
	};
}

interface Session {
	readonly first: Message.AssistantMessage;
	readonly follow: Message.AssistantMessage;
	readonly bodies: Wire[];
}

/** One reply at `before`, then a follow-up at `after`; the follow-up retries until it reads the cache. */
async function session(
	model: StreamableModel,
	options: object,
	before: Model.ActiveThinkingLevel,
	after: Model.ActiveThinkingLevel,
): Promise<Session> {
	const sessionId = randomUUID();
	const { bodies, fetch } = recordBodies();
	const context: Message.Context = {
		systemPrompt: `You are a helpful assistant. Reply exactly as requested. Session ${sessionId}.\n\n${"Reference notes: caching keeps a long, stable prefix warm between turns. ".repeat(500)}`,
		messages: [user("Reply with exactly: first")],
	};
	const call = (reasoning: Model.ActiveThinkingLevel) =>
		stream.complete(model, context, { ...options, sessionId, reasoning, factoryOptions: { fetch } });

	const first = await call(before);
	expect(first.stopReason, first.errorMessage).toBe("stop");
	expect(getText(first)).toContain("first");
	context.messages.push(first, user("Reply with exactly: second"));

	// Hits are best-effort: a follow-up can land on a cold replica, so allow a few.
	let follow = await call(after);
	for (let attempt = 1; attempt < 3 && follow.usage.cacheRead === 0; attempt++) follow = await call(after);
	expect(follow.stopReason, follow.errorMessage).toBe("stop");
	expect(getText(follow)).toContain("second");
	return { first, follow, bodies };
}

async function expectCacheKept(name: string, model: StreamableModel, options: object) {
	const steady = await session(model, options, "low", "low");
	const changed = await session(model, options, "low", "high");

	expect(changed.first.providerThinkingLevel).toBe("low");
	expect(changed.follow.providerThinkingLevel).toBe("high");
	const [first, follow] = [changed.bodies[0]!, changed.bodies.at(-1)!];
	expect(effortLayout(follow).topLevel).toEqual(effortLayout(first).topLevel);
	expect(effortLayout(follow).items.slice(0, effortLayout(first).items.length)).toEqual(effortLayout(first).items);

	expect(steady.follow.usage.cacheRead).toBeGreaterThan(0);
	expect(changed.follow.usage.cacheRead).toBeGreaterThan(0);
	// Both follow-ups share the same cached prefix: the system prompt and the first exchange.
	expect(changed.follow.usage.cacheRead).toBeGreaterThanOrEqual(steady.follow.usage.cacheRead * 0.8);
	console.info(
		`${name} cacheRead: steady ${steady.follow.usage.cacheRead} (attempt ${steady.bodies.length - 1}), changed ${changed.follow.usage.cacheRead} (attempt ${changed.bodies.length - 1}) of ${changed.follow.usage.input + changed.follow.usage.cacheRead + changed.follow.usage.cacheWrite} input`,
	);

	const artifact = {
		first: { ...effortLayout(first), providerThinkingLevel: changed.first.providerThinkingLevel },
		follow: {
			...effortLayout(follow),
			providerThinkingLevel: changed.follow.providerThinkingLevel,
			cacheRead: changed.follow.usage.cacheRead > 0,
		},
	};
	await expect(JSON.stringify(artifact, null, "\t")).toMatchFileSnapshot(`./__artifacts__/effort.${name}.json`);
}

describeIfOpenAI("OpenAI thinking level change (gpt-6-luna)", () => {
	it("keeps reasoning.effort and the cached prefix", { retry: 2, timeout: 180_000 }, async () => {
		await expectCacheKept("openai", await getOpenAIModel("gpt-6-luna"), openaiOptions());
	});
});

describeIfAnthropic("Anthropic thinking level change (claude-haiku-5-5)", () => {
	it("keeps output_config.effort and the cached prefix", { retry: 2, timeout: 180_000 }, async () => {
		await expectCacheKept(
			"anthropic",
			await getAnthropicModel("claude-haiku-5-5"),
			anthropicOptions({ cacheRetention: "short" }),
		);
	});
});

describeIfOpenAICodex("OpenAI Codex thinking level change (gpt-6-luna)", () => {
	it("keeps the initial reasoning.effort and the cached prefix", { retry: 2, timeout: 180_000 }, async () => {
		await expectCacheKept("openai-codex", await getOpenAICodexModel("gpt-6-luna"), openaiCodexOptions());
	});
});

const copilotApiKey = await getGitHubCopilotApiKey();
const copilotBaseUrl = gitHubCopilotBaseUrl((await new GitHubCopilotOAuthClient().getCredentials()) ?? undefined);

(copilotApiKey ? describe : describe.skip)("GitHub Copilot thinking level change (gpt-6-luna)", () => {
	it("keeps reasoning.effort and the cached prefix on /responses", { retry: 2, timeout: 180_000 }, async () => {
		const model = await llm("github-copilot", "gpt-6-luna");
		if (!model) throw new Error("expected github-copilot model gpt-6-luna");
		await expectCacheKept("github-copilot", model, { apiKey: copilotApiKey!, baseURL: copilotBaseUrl });
	});
});
