/* @effect-diagnostics nodeBuiltinImport:off -- this suite writes its projects and settings with node:fs. */
/* @effect-diagnostics preferSchemaOverJson:off -- the artifact is plain JSON. */
import "./utils/env.ts";
import { Effect } from "effect";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Client from "../src/server/client.ts";
import { models, serveCli } from "./fixtures/cli.ts";

/*
 * The real Linear MCP server through every place a connector can come from, against live models.
 * `CODEWORK_LIVE_LINEAR_HOME` names a home whose vault holds a working Linear connection as the
 * Default. The suite serves that home with an in-memory database, so its sessions never land in the
 * home's own store, and adds one Linear connection with a wrong key, removed at the end. The model
 * only reads: it asks for the last 10 issues with Linear's `list_issues`. With `CODEWORK_LIVE_LINEAR_REPLIES`
 * naming a file, the replies are written there, never into the artifact: they are the account's own issues.
 */

const linearHome = process.env.CODEWORK_LIVE_LINEAR_HOME;
const replies = process.env.CODEWORK_LIVE_LINEAR_REPLIES;

const MODELS = [
	{ name: "anthropic", provider: "anthropic", id: "claude-haiku-5-5", env: "ANTHROPIC_API_KEY" },
	{ name: "openai", provider: "openai", id: "gpt-6-luna", env: "OPENAI_API_KEY" },
] as const;

/** Where Linear comes from: a soft layer with no file, a file, or both files. */
const PLACEMENTS = [
	{ name: "User Only (This Session adds it)", user: false, project: false, add: "session" },
	{ name: "Project Only (Project Settings adds it)", user: false, project: false, add: "project" },
	{ name: "File User (~/.codework/mcp.json)", user: true, project: false, add: undefined },
	{ name: "File Project (.codework/mcp.json)", user: false, project: true, add: undefined },
	{ name: "User + Project (both files)", user: true, project: true, add: undefined },
] as const;

const WRONG = "app.linear/livecheck";
const ASK =
	"Use the Linear tool mcp__linear__list_issues to list my last 10 Linear issues, newest first. Reply with one line per issue: its identifier and title.";
const TOOL = "mcp__linear__list_issues";

const enabled = linearHome !== undefined && MODELS.some((model) => Boolean(process.env[model.env]?.trim()));

describe.skipIf(!enabled)("the Linear MCP server live, from every place a connector comes from", () => {
	for (const model of MODELS)
		it.skipIf(!process.env[model.env]?.trim())(
			`${model.name}: the last 10 issues on the Default, refused on a wrong account, gone once off, from each of five places`,
			async () => {
				const root = realpathSync(mkdtempSync(join(tmpdir(), "codework-live-linear-")));
				onTestFinished(() => rmSync(root, { recursive: true, force: true }));
				const settings = join(root, "settings");
				mkdirSync(settings);
				writeFileSync(join(settings, "mcp.json"), JSON.stringify({ mcpServers: {} }));
				const server = await serveCli(
					["--home", linearHome ?? "", "--database", ":memory:", "--user-config-dir", settings],
					{ cwd: root, env: { ...process.env, HOME: root, CODEWORK_MODELS_FILE: models } },
				);
				const call = <A, E>(use: (rpc: Client.Client) => Effect.Effect<A, E>) =>
					Effect.gen(function* () {
						return yield* use(yield* Client.make);
					}).pipe(
						Effect.scoped,
						Effect.provide(Client.layer({ url: server.url, token: server.token })),
						Effect.runPromise,
					);
				await call((rpc) =>
					Effect.gen(function* () {
						// A run cut off before its cleanup leaves this connection behind.
						yield* rpc["connections.remove"]({ ref: WRONG }).pipe(Effect.ignore);
						const made = yield* rpc["connections.create"]({
							connector: "app.linear",
							slug: "livecheck",
							authType: "apikey",
						});
						yield* rpc["connections.setApiKey"]({
							ref: made.uid,
							apiKey: "lin_api_wrong_key_for_the_live_suite",
						});
					}),
				);
				onTestFinished(() => call((rpc) => rpc["connections.remove"]({ ref: WRONG })).then(() => undefined));

				const results: Record<
					string,
					{ readonly listed: boolean; readonly wrongAccount: boolean; readonly off: boolean }
				> = {};
				for (const placement of PLACEMENTS) {
					const project = join(root, `project-${PLACEMENTS.indexOf(placement)}`);
					mkdirSync(join(project, ".codework"), { recursive: true });
					const entry = { linear: { connector: "app.linear" } };
					writeFileSync(
						join(project, ".codework", "mcp.json"),
						JSON.stringify({ mcpServers: placement.project ? entry : {} }),
					);
					// Settings are read every turn, so the user file can change between placements.
					writeFileSync(join(settings, "mcp.json"), JSON.stringify({ mcpServers: placement.user ? entry : {} }));
					results[placement.name] = await call((rpc) =>
						Effect.gen(function* () {
							const created = yield* rpc["session.create"]({
								directory: project,
								hostDir: project as never,
								runtime: { model: { provider: model.provider, id: model.id } },
							});
							const sessionId = created.session.id;
							const projectId = created.session.project?.id ?? "";
							if (placement.add === "project")
								yield* rpc["mcp.edit"]({ projectId, edit: { _tag: "add", connector: "app.linear" } });
							if (placement.add === "session")
								yield* rpc["mcp.edit"]({ sessionId, edit: { _tag: "add", connector: "app.linear" } });

							/** Whether the turn this prompt starts lists issues through Linear; its reply, kept for the replies file. */
							const ask = (check: string) =>
								Effect.gen(function* () {
									const before = (yield* rpc["thread.history"]({ sessionId })).entries.length;
									yield* rpc["thread.prompt"]({ sessionId, text: ASK });
									yield* rpc["thread.wait"]({ sessionId });
									const after = (yield* rpc["thread.history"]({ sessionId })).entries.slice(before);
									if (replies !== undefined) {
										const reply = after
											.flatMap((one) => (one.role === "assistant" ? one.parts : []))
											.flatMap((part) => (part.type === "text" ? [part.text] : []))
											.join("\n");
										appendFileSync(replies, `## ${model.name} · ${placement.name} · ${check}\n${reply}\n\n`);
									}
									return after.some((one) =>
										one.parts.some(
											(part) =>
												part.type === "toolCall" && part.name === TOOL && part.status === "completed",
										),
									);
								});

							const listed = yield* ask("Default account");
							// The session runs Linear on the wrong key: the next run's account, refused by Linear.
							yield* rpc["mcp.edit"]({
								sessionId,
								edit: { _tag: "account", connector: "app.linear", connection: WRONG },
							});
							const wrongAccount = yield* ask("wrong account");
							yield* rpc["mcp.edit"]({ sessionId, edit: { _tag: "reset", slot: "app.linear" } });
							// Off: what this session added it removes; what it inherits it switches off.
							yield* rpc["mcp.edit"]({
								sessionId,
								edit:
									placement.add === "session"
										? { _tag: "remove", connector: "app.linear" }
										: { _tag: "switch", slot: "app.linear", on: false },
							});
							const off = yield* ask("off");
							return { listed, wrongAccount, off };
						}),
					);
				}
				const expected = Object.fromEntries(
					PLACEMENTS.map((placement) => [placement.name, { listed: true, wrongAccount: false, off: false }]),
				);
				expect(results).toEqual(expected);
				await expect(`${JSON.stringify(results, null, "\t")}\n`).toMatchFileSnapshot(
					`./__artifacts__/cli.mcp.linear.${model.name}.live.json`,
				);
			},
			1_200_000,
		);
});
