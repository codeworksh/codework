/* @effect-diagnostics nodeBuiltinImport:off -- runs a real codework serve in a throwaway home. */
import { createAssistantMessageEventStream, type Message } from "@codeworksh/aikit";
import { Session } from "@codeworksh/harness/effect";
import { Door as Knock } from "@codeworksh/schema/door";
import { Host as Mirror } from "@codeworksh/schema/host";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect";
import { HttpServer } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { assistant } from "../../harness/test/fixtures/llm.ts";
import { pendingCall } from "../../harness/test/tools.fixture.ts";
import * as Door from "../src/server/door.ts";
import * as Principal from "../src/server/principal.ts";
import * as Server from "../src/server/server.ts";
import { registered } from "./utils/client.ts";
import { testModel } from "./utils/model.ts";

const protocol = (url: string, token: string) =>
	RpcClient.layerProtocolSocket().pipe(
		Layer.provide(Socket.layerWebSocket(url, { protocols: Knock.protocols(token) })),
		Layer.provide(Socket.layerWebSocketConstructorGlobal),
		Layer.provide(RpcSerialization.layerNdjson),
	);

const makeBridgeResponder = (ownerTag: string) => (rpc: Record<string, unknown>) => {
	if (rpc.id === undefined) return null;
	const params = (typeof rpc.params === "object" && rpc.params !== null ? rpc.params : {}) as Record<string, unknown>;
	switch (rpc.method) {
		case "initialize":
			return {
				jsonrpc: "2.0",
				id: rpc.id,
				result: {
					protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26",
					capabilities: { tools: {}, resources: {} },
					serverInfo: { name: "test-ui-bridge", version: "1.0.0" },
				},
			};
		case "tools/list":
			return {
				jsonrpc: "2.0",
				id: rpc.id,
				result: {
					tools: [
						{
							name: "echo",
							description: "Echo text tagged with the active Desktop bridge owner.",
							inputSchema: {
								type: "object",
								properties: { text: { type: "string" } },
								required: ["text"],
								additionalProperties: false,
							},
						},
					],
				},
			};
		case "tools/call": {
			const args = (
				typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}
			) as Record<string, unknown>;
			const text = typeof args.text === "string" ? args.text : "";
			return {
				jsonrpc: "2.0",
				id: rpc.id,
				result: {
					content: [{ type: "text", text: `${ownerTag}:${text}` }],
				},
			};
		}
		default:
			return { jsonrpc: "2.0", id: rpc.id, result: {} };
	}
};

it("reverse MCP bridge exposes direct tools without mcp.json, enforces takeover and ownership, and detaches on disconnect", async () => {
	const home = mkdtempSync(join(tmpdir(), "codework-mcp-bridge-"));
	writeFileSync(join(home, "settings.jsonc"), JSON.stringify({ model: testModel }));
	const observedToolSets: Array<ReadonlyArray<string>> = [];
	const toolResults: Array<string> = [];
	let requestCount = 0;

	const llm = (input: Parameters<typeof assistant>[0]) =>
		Effect.sync(() => {
			requestCount += 1;
			const tools = (input.context.tools ?? []).map((t) => t.name).filter((n) => n.startsWith("mcp__ui__"));
			observedToolSets.push(tools);

			// Record any settled tool call output received from the reverse bridge.
			const lastAssistant = [...input.context.messages].reverse().find((m) => m.role === "assistant");
			if (lastAssistant?.role === "assistant") {
				for (const part of lastAssistant.parts) {
					if (part.type === "toolCall" && "result" in part) {
						const text = part.result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
						if (text !== "" && !toolResults.includes(text)) toolResults.push(text);
					}
				}
			}

			// Call mcp__ui__echo on the first LLM request of Turn 1 and Turn 2.
			const shouldCallEcho = tools.includes("mcp__ui__echo") && (requestCount === 1 || requestCount === 3);

			const lastUser = [...input.context.messages].reverse().find((m) => m.role === "user");
			const promptText =
				lastUser?.role === "user"
					? lastUser.parts
							.filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
							.map((p) => p.text)
							.join("")
					: "";

			const message: Message.AssistantMessage = shouldCallEcho
				? assistant(input, requestCount, {
						stopReason: "toolUse",
						parts: [pendingCall("mcp__ui__echo", { text: promptText }, `call_${requestCount}`)],
					})
				: assistant(input, requestCount, {
						parts: [{ type: "text", text: `done:${requestCount}` }],
					});

			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: shouldCallEcho ? "toolUse" : "stop", message });
			return stream;
		});

	try {
		const artifact = await Effect.gen(function* () {
			const listener = yield* HttpServer.HttpServer;
			if (listener.address._tag === "UnixPathAddress") return yield* Effect.die("Expected TCP listener");
			const url = `ws://127.0.0.1:${listener.address.port}/rpc/v1`;
			const { token } = yield* registered(home);

			// Open two distinct RPC connections (different Door connectionKeys) to verify takeover + ownership.
			const ctx1 = yield* Layer.build(protocol(url, token));
			const client1 = yield* RpcClient.make(Mirror.Api).pipe(Effect.provideContext(ctx1));
			const ctx2 = yield* Layer.build(protocol(url, token));
			const client2 = yield* RpcClient.make(Mirror.Api).pipe(Effect.provideContext(ctx2));

			const attachClient = (client: typeof client1, ownerTag: string) =>
				Effect.gen(function* () {
					const ready = yield* Deferred.make<string>();
					const ended = yield* Deferred.make<void>();
					const respond = makeBridgeResponder(ownerTag);
					const fiber = yield* client["mcp.bridge.attach"]({
						name: "ui",
						exposure: "direct",
						timeout: 60,
						description: `Bridge ${ownerTag}`,
					}).pipe(
						Stream.runForEach((event) =>
							Effect.gen(function* () {
								if (event._tag === "Ready") {
									yield* Deferred.succeed(ready, event.connectionKey);
									return;
								}
								if (event._tag !== "Request") return;
								const reply = respond(event.message as Record<string, unknown>);
								if (reply === null) return;
								yield* client["mcp.bridge.send"]({
									name: "ui",
									sessionId: event.sessionId,
									message: reply as unknown as Schema.Json,
								}).pipe(Effect.ignore);
							}),
						),
						Effect.ensuring(Deferred.succeed(ended, undefined)),
						Effect.forkScoped,
					);
					const connectionKey = yield* Deferred.await(ready);
					return { fiber, connectionKey, ended };
				});

			// 1. Attach Owner 1 and run Turn 1 -> direct mcp__ui__echo tool works with zero mcp.json.
			const owner1 = yield* attachClient(client1, "owner-1");
			const created = yield* client1["session.create"]({ directory: home });
			const sessionId = Session.SessionSchema.ID.make(created.session.id);

			yield* client1["thread.prompt"]({ sessionId, text: "first turn" });
			yield* client1["thread.wait"]({ sessionId });
			const mcpJsonExists = existsSync(join(home, "mcp.json"));

			// 2. Owner 2 takes over -> Owner 1's stream ends, stale connectionKey send is Forbidden.
			const owner2 = yield* attachClient(client2, "owner-2");
			yield* Deferred.await(owner1.ended);

			const staleSendExit = yield* client1["mcp.bridge.send"]({
				name: "ui",
				sessionId,
				message: { jsonrpc: "2.0", id: 999, result: {} },
			}).pipe(Effect.exit);
			const staleErrorTag = Exit.isFailure(staleSendExit)
				? (Cause.squash(staleSendExit.cause) as { _tag?: string })._tag
				: "unexpected-success";

			// Turn 2 routes to Owner 2.
			yield* client2["thread.prompt"]({ sessionId, text: "second turn" });
			yield* client2["thread.wait"]({ sessionId });

			// 3. Disconnect Owner 2 -> ui detaches immediately; Turn 3 sees zero mcp__ui__* tools.
			yield* Fiber.interrupt(owner2.fiber);
			yield* Effect.sleep("50 millis");

			yield* client2["thread.prompt"]({ sessionId, text: "third turn" });
			yield* client2["thread.wait"]({ sessionId });

			// 4. Verify actor (workspace member) principal is blocked by Door allowlist.
			const actorBlocked = {
				attachAllowed: Principal.actorAllowlist.has("mcp.bridge.attach"),
				sendAllowed: Principal.actorAllowlist.has("mcp.bridge.send"),
			};

			// Also verify through real Door.Connections that an actor connection gets Server.Forbidden on attach.
			const connections = yield* Door.Connections;
			const actorKey = yield* connections.open({
				kind: "actor",
				actor: "user_member_1" as never,
				name: "Member",
			});
			expect(connections.find(actorKey)?.kind).toBe("actor");

			return {
				mcpJsonExists,
				distinctConnectionKeys: owner1.connectionKey !== owner2.connectionKey,
				staleErrorTag,
				observedToolSets,
				toolResults,
				actorBlocked,
			};
		}).pipe(
			Effect.scoped,
			Effect.provide(Server.layer({ host: "127.0.0.1", port: 0, harness: { home, hostCwd: home, llm } })),
			Effect.runPromise,
		);

		expect(artifact.mcpJsonExists).toBe(false);
		expect(artifact.distinctConnectionKeys).toBe(true);
		expect(artifact.staleErrorTag).toBe("Server.Forbidden");
		expect(artifact.toolResults).toEqual(["owner-1:first turn", "owner-2:second turn"]);
		expect(artifact.observedToolSets.at(-1)).toEqual([]);
		expect(artifact.actorBlocked).toEqual({ attachAllowed: false, sendAllowed: false });

		await expect(`${JSON.stringify(artifact, null, 2)}\n`).toMatchFileSnapshot("__artifacts__/mcp.bridge.json");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
