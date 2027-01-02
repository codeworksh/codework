/* @effect-diagnostics nodeBuiltinImport:off -- a CodeWork server run as its own process by the sync suite. */
import { createAssistantMessageEventStream, type Message } from "@codeworksh/aikit";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Clock, Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RpcSerialization } from "effect/rpc";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { assistant as scriptedAssistant } from "../../../../packages/harness/test/fixtures/llm.ts";
import { testModel } from "../../../../packages/harness/test/fixtures/model.ts";
import type * as LLM from "../../../../packages/harness/src/runner/llm.ts";
import * as Clones from "../../../../packages/codework/src/server/clones.ts";
import * as ConnectorService from "../../../../packages/codework/src/connector/service.ts";
import * as Contract from "../../../../packages/codework/src/server/contract.ts";
import * as Authority from "../../../../packages/codework/src/server/authority.ts";
import * as Host from "../../../../packages/codework/src/server/host.ts";
import * as Identity from "../../../../packages/codework/src/server/identity.ts";
import * as OAuth from "../../../../packages/codework/src/server/oauth.ts";
import * as Principal from "../../../../packages/codework/src/server/principal.ts";
import * as Registration from "../../../../packages/codework/src/server/registration.ts";
import * as Server from "../../../../packages/codework/src/server/server.ts";
import { Control, Harness } from "../../../../packages/harness/src/effect.ts";
import { bashPlugin } from "../../../../packages/harness/src/plugin/builtin/tool/bash.ts";
import { readPlugin } from "../../../../packages/harness/src/plugin/builtin/tool/read.ts";
import { writePlugin } from "../../../../packages/harness/src/plugin/builtin/tool/write.ts";
import { define as definePlugin } from "../../../../packages/harness/src/plugin/plugin.ts";
import { ToolProgress } from "../../../../packages/harness/src/tool/progress.ts";
import * as Tool from "../../../../packages/harness/src/tool/tool.ts";
import * as DaytonaDriver from "../../../../packages/harness/src/sandboxes/daytona/index.ts";

/*
 * `node --conditions=development codework.ts <home> <port> [host] [sweep]`: a real CodeWork server
 * in `home` on `port` (bound to `host`, 127.0.0.1 unless given), with a scripted model. A prompt's
 * text picks the reply:
 * - `gate`: "Hello " | "wor" | "ld" | "!" | end, held before each step after the first;
 * - `hold`: held after its start, until interrupted;
 * - `long <n>`: n chunks of 32 characters, one every 10 ms;
 * - `bash <command>`: one `bash` tool call running `command`, then `done` once its result is back;
 * - anything else: `reply to <text>`, at once.
 * Each line `release` on stdin lets the oldest held reply take its next step.
 * With `sweep`, it only ends the runs the last server left open, as a start does before it listens,
 * prints `swept` and exits: the store can then be read as no client has seen it.
 * With `older`, it serves every call but `usage.sync`, and names no host, as a server built before it did.
 * It reports its host as `CODEWORK_FIXTURE_HOST` (none when blank), else `Fixture`: never this computer's name,
 * unless `CODEWORK_FIXTURE_HOST_OS=1`, which a live machine sets to report its own name as a real server does.
 * `CODEWORK_FIXTURE_SKEW` runs its clock that many milliseconds off this computer's; sleeps stay real.
 */

const [home, port, host = "127.0.0.1", mode] = process.argv.slice(2);
if (home === undefined || port === undefined) throw new Error("usage: codework.ts <home> <port> [host] [sweep]");

// No provider is configured here, so a run needs settings to name its model; the scripted one answers.
const settings = join(home, "settings.jsonc");
if (!existsSync(settings)) {
	mkdirSync(home, { recursive: true });
	writeFileSync(settings, JSON.stringify({ model: testModel }));
}

const waiting: Array<() => void> = [];
let credits = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
	if (line.trim() !== "release") return;
	const next = waiting.shift();
	if (next === undefined) credits += 1;
	else next();
});
const gate = () =>
	new Promise<void>((resolve) => {
		if (credits > 0) {
			credits -= 1;
			resolve();
		} else waiting.push(resolve);
	});

const promptOf = (input: LLM.Input) => {
	const user = input.context.messages.findLast((message) => message.role === "user");
	return user?.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? "";
};

/** The `bash <command>` a prompt asks for, unless its call was already made; `bash-loop <command>` repeats every turn; `bash-pair <c1> ||| <c2>` emits two sequential calls once. */
const bashCommandsOf = (input: LLM.Input): ReadonlyArray<string> | undefined => {
	const text = promptOf(input);
	const loop = /^bash-loop (.+)$/s.exec(text)?.[1];
	if (loop !== undefined) return [loop];
	const messages = input.context.messages;
	const last = messages.findLastIndex((message) => message.role === "user");
	if (messages.slice(last + 1).some((message) => message.role === "assistant")) return undefined;
	const pair = /^bash-pair (.+?) \|\|\| (.+)$/s.exec(text);
	if (pair !== null) return [pair[1]!, pair[2]!];
	const single = /^bash (.+)$/s.exec(text)?.[1];
	return single === undefined ? undefined : [single];
};

// With `CODEWORK_FIXTURE_NOW=1` a reply took the last 1.5 s of real time, so usage lands in today's
// hours; otherwise its times are its index, in the first hour of 1970, the same on every run.
const assistant: typeof scriptedAssistant = (input, index, overrides) =>
	scriptedAssistant(input, index, {
		...(process.env.CODEWORK_FIXTURE_NOW === "1"
			? { time: { created: Date.now() - 1_500, completed: Date.now() } }
			: {}),
		...overrides,
	});

const nestedFixtureEnabled = process.env.CODEWORK_FIXTURE_NESTED === "1";

const nestedModeOf = (input: LLM.Input): "run" | "interrupt" | "crash" | undefined => {
	if (!nestedFixtureEnabled) return undefined;
	const text = promptOf(input);
	const mode = /^nested-(run|interrupt|crash)$/.exec(text)?.[1] as "run" | "interrupt" | "crash" | undefined;
	if (mode === undefined) return undefined;
	const messages = input.context.messages;
	const last = messages.findLastIndex((message) => message.role === "user");
	if (messages.slice(last + 1).some((message) => message.role === "assistant")) return undefined;
	return mode;
};

const nestedFixturePlugin = definePlugin({
	id: "fixture.tool.nested",
	kind: "tool",
	setup: (ctx) => {
		ctx.plugin.tools.add(
			Tool.register(
				Tool.make({
					name: "codemode_read",
					label: "Codemode Read",
					description: "Reads a file via nested read tool",
					exposure: "codemode",
					parameters: Schema.Struct({ path: Schema.String }),
					success: Schema.String,
					subject: ({ path }) => ({ path }),
					handler: ({ path }) =>
						Effect.gen(function* () {
							const progress = yield* ToolProgress;
							yield* progress.report({ content: [{ type: "text", text: `codemode reading ${path}` }] });
							const caller = yield* Tool.ToolCaller;
							const res = yield* caller.execute("read", { path });
							return res.isError ? "read-error" : "read-ok";
						}),
				}),
			),
		);
		ctx.plugin.tools.add(
			Tool.register(
				Tool.make({
					name: "model_only_check",
					description: "Only callable by the model",
					exposure: "model",
					parameters: Schema.Struct({}),
					success: Schema.String,
					handler: () => Effect.succeed("model-only"),
				}),
			),
		);
		ctx.plugin.tools.add(
			Tool.register(
				Tool.make({
					name: "orchestrate_nested",
					label: "Orchestrate Nested",
					description: "Runs real nested tool calls on the host",
					parameters: Schema.Struct({ mode: Schema.Literals(["run", "interrupt", "crash"]) }),
					success: Schema.Record(Schema.String, Schema.Unknown),
					handler: ({ mode }) =>
						Effect.gen(function* () {
							const caller = yield* Tool.ToolCaller;
							if (mode === "run") {
								const large = "nested-line\n".repeat(900); // > 8 KiB
								const wrote = yield* caller.execute("write", { path: "nested-large.txt", content: large });
								const helper = yield* caller.execute("codemode_read", { path: "nested-large.txt" });
								const ran = yield* caller.execute("bash", { command: "echo hello-from-nested-bash" });
								const denied = yield* caller.execute("model_only_check");
								const missing = yield* caller.execute("missing_nested_tool");
								return {
									wroteOk: !wrote.isError,
									helperOk: !helper.isError,
									bashOk: !ran.isError,
									deniedError: denied.isError,
									missingError: missing.isError,
								};
							}
							if (mode === "interrupt") {
								yield* caller.execute("bash", { command: "echo before-interrupt" });
								yield* caller.execute("bash", {
									command: "echo $$ > interrupt.pid && echo interrupt-ready && exec sleep 60",
								});
								return { mode };
							}
							yield* caller.execute("bash", { command: "echo before-crash" });
							yield* caller.execute("bash", { command: "echo crash-ready && exec sleep 5" });
							return { mode };
						}),
				}),
			),
		);
	},
});

// Ids unique across restarts of this process: entry ids are the reply's message ids.
let count = 0;
const scripted: LLM.Open = (input, signal) =>
	Effect.sync(() => {
		count += 1;
		const index = count;
		const messageId = `assistant_${process.pid}_${index}`;
		const text = promptOf(input);
		const nestedMode = nestedModeOf(input);
		if (nestedMode !== undefined || (nestedFixtureEnabled && /^nested-(run|interrupt|crash)$/.test(text))) {
			const reply =
				nestedMode === undefined
					? assistant(input, index, { messageId, parts: [{ type: "text", text: "done" }] })
					: assistant(input, index, {
							messageId,
							stopReason: "toolUse",
							parts: [
								{
									type: "toolCall" as const,
									callID: `call_${process.pid}_${index}_0`,
									name: "orchestrate_nested",
									arguments: { mode: nestedMode },
									status: "pending" as const,
									time: { start: index, end: index },
								},
							],
						});
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: reply });
			stream.push({ type: "done", reason: nestedMode === undefined ? "stop" : "toolUse", message: reply });
			return stream;
		}
		const commands = bashCommandsOf(input);
		if (
			commands !== undefined ||
			text.startsWith("bash ") ||
			text.startsWith("bash-loop ") ||
			text.startsWith("bash-pair ")
		) {
			const reply =
				commands === undefined
					? assistant(input, index, { messageId, parts: [{ type: "text", text: "done" }] })
					: assistant(input, index, {
							messageId,
							stopReason: "toolUse",
							parts: commands.map((command, partIdx) => ({
								type: "toolCall" as const,
								callID: `call_${process.pid}_${index}_${partIdx}`,
								name: "bash",
								arguments: { command },
								status: "pending" as const,
								time: { start: index, end: index },
							})),
						});
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: reply });
			stream.push({ type: "done", reason: commands === undefined ? "stop" : "toolUse", message: reply });
			return stream;
		}
		const long = /^long (\d+)$/.exec(text);
		const chunks =
			text === "gate"
				? ["Hello ", "wor", "ld", "!"]
				: text === "hold"
					? []
					: long !== null
						? Array.from({ length: Number(long[1]) }, (_, step) =>
								`chunk ${String(step).padStart(5, "0")} `.padEnd(32, "."),
							)
						: [`reply to ${text}`];
		const message = assistant(input, index, { messageId, parts: [{ type: "text", text: chunks.join("") }] });
		const partial = assistant(input, index, { messageId, parts: [] });
		const events = createAssistantMessageEventStream();
		events.push({ type: "start", partial });
		// A stop ends the reply as aborted, as a provider's would.
		signal.addEventListener(
			"abort",
			() =>
				events.push({
					type: "error",
					reason: "aborted",
					error: assistant(input, index, { messageId, stopReason: "aborted", parts: [] }),
				}),
			{ once: true },
		);
		void (async () => {
			if (text === "hold") return;
			const part = { type: "text" as const, text: "" };
			partial.parts.push(part);
			events.push({ type: "text.start", partIndex: 0, partial });
			for (const [step, delta] of chunks.entries()) {
				if (text === "gate" && step > 0) await gate();
				if (long !== null) await new Promise((resolve) => setTimeout(resolve, 10));
				part.text += delta;
				events.push({ type: "text.delta", partIndex: 0, delta, partial });
			}
			if (text === "gate") await gate();
			events.push({ type: "text.end", partIndex: 0, content: part.text, partial });
			events.push({ type: "done", reason: "stop", message: message as Message.AssistantMessage });
		})();
		return events;
	});

// A remote sandbox driver when this machine was given its credentials.
const sandboxes = process.env.DAYTONA_API_KEY?.trim() ? [DaytonaDriver.make()] : [];
// Only the bash tool by default: `CODEWORK_FIXTURE_NESTED=1` adds the nested fixture tools.
const harness = {
	home,
	hostCwd: home,
	plugins: nestedFixtureEnabled ? [bashPlugin, readPlugin, writePlugin, nestedFixturePlugin] : [bashPlugin],
	llm: scripted,
	sandboxes,
};

const named = process.env.CODEWORK_FIXTURE_HOST ?? "Fixture";
const identity =
	process.env.CODEWORK_FIXTURE_HOST_OS === "1"
		? Identity.layer
		: Layer.succeed(
				Identity.Service,
				Identity.Service.of(named === "" ? Identity.current : { ...Identity.current, host: { name: named } }),
			);

/** The RPC server alone, without the calls a server older than this build lacks; registered as any server is. */
const older = HttpRouter.serve(Server.endpoint(Contract.Api.omit("usage.sync")), { disableListenLog: true }).pipe(
	Layer.merge(
		Layer.unwrap(
			Effect.map(Principal.Token, (token) =>
				Registration.register({
					home,
					info: {
						pid: process.pid,
						version: Identity.current.version,
						url: `ws://${host}:${port}${Contract.path}`,
						port: Number(port),
						token,
					},
				}).pipe(Layer.provide(NodeServices.layer)),
			),
		),
	),
	Layer.provide(OAuth.layer({ home })),
	Layer.provide(ConnectorService.layer({ home })),
	Layer.provide(Host.layer),
	Layer.provide(Clones.layer),
	Layer.provide(NodeHttpServer.layer(createServer, { host, port: Number(port) })),
	Layer.provide(RpcSerialization.layerNdjson),
	Layer.provide(Layer.succeed(Identity.Service, Identity.current)),
	Layer.provide(Principal.layerToken),
	Layer.provide(Harness.layer(harness)),
);

const skew = Number(process.env.CODEWORK_FIXTURE_SKEW ?? "0");
const skewed = Layer.effect(
	Clock.Clock,
	Effect.gen(function* () {
		const real = yield* Clock.Clock;
		return {
			currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + skew,
			currentTimeMillis: Effect.sync(() => real.currentTimeMillisUnsafe() + skew),
			currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n,
			currentTimeNanos: Effect.sync(() => real.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n),
			monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
			monotonicTimeNanos: real.monotonicTimeNanos,
			sleep: (duration) => real.sleep(duration),
		} satisfies Clock.Clock;
	}),
);

const authorityTimings = (() => {
	const raw = process.env.CODEWORK_FIXTURE_AUTHORITY_MS;
	if (!raw) return Layer.empty;
	const [refresh = 500, life = 1500, neg = 250] = raw.split(",").map(Number);
	return Layer.succeed(Authority.Config, {
		refreshInterval: `${refresh} millis`,
		answerLife: `${life} millis`,
		negativeCacheTtl: `${neg} millis`,
		requestTimeout: `${Math.min(life, 1000)} millis`,
	});
})();

NodeRuntime.runMain(
	mode === "sweep"
		? Effect.gen(function* () {
				yield* Effect.flatMap(Control.Service, (control) => control.sweep).pipe(
					Effect.provide(Harness.layer(harness)),
				);
				yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ type: "swept" })}\n`));
			})
		: Effect.gen(function* () {
				yield* Layer.build(
					mode === "older"
						? older
						: Server.layer({
								host,
								port: Number(port),
								harness,
								identity,
								...(process.env.CODEWORK_ALLOW_INSECURE_HTTP === "1" ? { allowInsecureHttp: true } : {}),
							}).pipe(Layer.provide(skew === 0 ? Layer.empty : skewed), Layer.provide(authorityTimings)),
				);
				yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ type: "ready" })}\n`));
				return yield* Effect.never;
			}).pipe(Effect.scoped),
);
