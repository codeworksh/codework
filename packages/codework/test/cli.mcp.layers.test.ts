/* @effect-diagnostics nodeBuiltinImport:off -- this suite writes its home and settings with node:fs. */
/* @effect-diagnostics preferSchemaOverJson:off -- the artifact is plain JSON. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vite-plus/test";
import { unreachableCatalog, writeCatalog } from "./fixtures/catalog.ts";
import { models, provider, runCli, serveCli, type ToolCall, writeSettings } from "./fixtures/cli.ts";
// @ts-expect-error -- a plain ESM fixture without types.
import { start } from "./fixtures/mcp-oauth.mjs";

const echo = fileURLToPath(new URL("./fixtures/mcp-echo.mjs", import.meta.url));

it("codework mcp view, on, off, attach, detach, account and reset edit Project Settings and This Session on the home's server", async () => {
	const home = mkdtempSync(join(tmpdir(), "codework-cli-mcp-layers-"));
	onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	const project = join(home, "project");
	const settings = join(home, "settings");
	mkdirSync(project);
	mkdirSync(settings);
	const fixture = (await start({ keyedToken: "provider-key" })) as {
		readonly url: string;
		readonly close: () => Promise<void>;
	};
	onTestFinished(() => fixture.close());
	let calls: ReadonlyArray<ToolCall> = [];
	const fake = await provider(() => calls);
	writeSettings(settings, fake.url);
	// Both connectors are the fixture's keyed server; only the right key gets in.
	writeCatalog(home, {
		"app.linear": { url: `${fixture.url}/keyed` },
		"dev.fixture": { url: `${fixture.url}/keyed`, name: "Fixture" },
	});
	writeFileSync(
		join(settings, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				linear: { connector: "app.linear" },
				echo: { command: process.execPath, args: [echo] },
				locked: { command: process.execPath, args: [echo], enabled: false },
			},
		}),
	);
	const env = {
		...process.env,
		HOME: home,
		CODEWORK_MODELS_FILE: models,
		CODEWORK_CONNECTORS_CATALOG_URL: unreachableCatalog,
	};
	const shared = ["--home", home, "--user-config-dir", settings];
	const real = realpathSync(home);
	let session = "<no session>";
	let projectId = "<no project>";
	const normalise = (text: string) =>
		text
			.replaceAll(session, "<session>")
			.replaceAll(projectId, "<project>")
			.replaceAll(fixture.url, "<fixture>")
			.replaceAll(echo, "<echo>")
			.replaceAll(process.execPath, "<node>")
			.replaceAll(real, "<home>")
			.replaceAll(home, "<home>");
	const cli = async (...args: ReadonlyArray<string>) => {
		const result = await runCli([...shared, ...args], { cwd: project, env });
		return { status: result.status, stdout: normalise(result.stdout), stderr: normalise(result.stderr) };
	};

	for (const args of [
		["connector", "create", "app.linear", "--auth", "apikey", "--api-key", "provider-key"],
		["connector", "create", "app.linear", "--name", "side", "--auth", "apikey", "--api-key", "wrong-key"],
		["connector", "create", "dev.fixture", "--auth", "apikey", "--api-key", "provider-key"],
	]) {
		const created = await cli(...args);
		expect(created.status, created.stderr).toBe(0);
	}

	// A session started without a directory works in the server's: the project.
	const server = await serveCli(shared, { cwd: project, env });
	const run = async (prompt: string, next: ReadonlyArray<ToolCall>, ...flags: ReadonlyArray<string>) => {
		calls = next;
		const result = await runCli(["--home", home, "run", "--server", server.url, ...flags, prompt], {
			cwd: project,
			env,
		});
		expect(result.status, result.stderr).toBe(0);
		session = /ses_[0-9A-Za-z-]+/.exec(result.stderr)?.[0] ?? session;
		const request = fake.requests.findLast((one) => one.messages.some((message) => message.content === prompt));
		// Sorted: servers connect concurrently, so their tools arrive in either order.
		const declared = (request?.tools ?? [])
			.map((tool) => tool.function.name)
			.filter((name) => name.startsWith("mcp__"))
			.toSorted();
		return { declared, answer: normalise(result.stdout.trim()) };
	};

	// No session started here yet, so the server knows no project for this directory.
	const unknown = await cli("mcp", "view");
	expect(unknown.status).toBe(1);

	const first = await run("First.", [{ name: "mcp__linear__whoami", arguments: {} }]);
	expect(first.answer).toBe("Tool said: called with provider-key");
	const fresh = await cli("mcp", "view");
	expect(fresh.status, fresh.stderr).toBe(0);
	projectId = /Project Settings \(([^)]+)\)/.exec(fresh.stdout)?.[1] ?? projectId;
	const viewed = normalise(fresh.stdout);

	const s = ["--session", session];
	const project1 = {
		off: await cli("mcp", "off", "echo"),
		lockedOn: await cli("mcp", "on", "locked"),
		account: await cli("mcp", "account", "app.linear", "app.linear/side"),
		view: await cli("mcp", "view"),
	};
	const session1 = {
		before: await cli("mcp", "view", ...s),
		// Project Settings switched it off: This Session cannot switch it on.
		projectOffOn: await cli("mcp", "on", "echo", ...s),
		account: await cli("mcp", "account", "app.linear", "app.linear/default", ...s),
		attach: await cli("mcp", "attach", "dev.fixture", ...s),
		attachAgain: await cli("mcp", "attach", "dev.fixture", ...s),
		// In a file already: there is nothing to attach.
		attachFile: await cli("mcp", "attach", "app.linear", ...s),
		unknownAccount: await cli("mcp", "account", "app.linear", "app.linear/none", ...s),
		off: await cli("mcp", "off", "app.linear", ...s),
		after: await cli("mcp", "view", ...s),
	};
	for (const result of [project1.off, project1.account, session1.account, session1.attach, session1.off])
		expect(result.status, result.stderr).toBe(0);
	for (const result of [
		project1.lockedOn,
		session1.projectOffOn,
		session1.attachAgain,
		session1.attachFile,
		session1.unknownAccount,
	])
		expect(result.status).toBe(1);

	// The next turn runs what the layers leave: only the connector this session attached.
	const second = await run("Second.", [{ name: "mcp__fixture__whoami", arguments: {} }], "--session", session);
	expect(second.declared).toEqual(["mcp__fixture__whoami"]);
	const json = await cli("mcp", "view", ...s, "--json");
	expect(json.status, json.stderr).toBe(0);

	const reset = {
		session: await cli("mcp", "reset", "app.linear", ...s),
		detach: await cli("mcp", "detach", "dev.fixture", ...s),
		detachAgain: await cli("mcp", "detach", "dev.fixture", ...s),
		echo: await cli("mcp", "reset", "echo"),
		linear: await cli("mcp", "reset", "app.linear", "--project", projectId),
		view: await cli("mcp", "view", ...s),
	};
	expect(reset.detachAgain.status).toBe(1);
	const third = await run("Third.", [{ name: "mcp__linear__whoami", arguments: {} }], "--session", session);
	expect(third.declared).toEqual(["mcp__echo__echo", "mcp__linear__whoami"]);

	const refused = {
		both: await cli("mcp", "view", ...s, "--project", projectId),
		noProject: await cli("mcp", "view", "--project", "nope"),
		noSession: await cli("mcp", "off", "echo", "--session", "ses_00000000-0000-7000-8000-000000000000"),
	};
	for (const result of Object.values(refused)) expect(result.status).toBe(1);

	await expect(
		`${JSON.stringify(
			{
				unknown,
				first,
				viewed,
				project: project1,
				session: session1,
				second,
				json: JSON.parse(json.stdout),
				reset,
				third,
				refused,
			},
			null,
			"\t",
		)}\n`,
	).toMatchFileSnapshot("./__artifacts__/cli.mcp.layers.json");
}, 180_000);
