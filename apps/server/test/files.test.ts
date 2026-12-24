/* @effect-diagnostics nodeBuiltinImport:off -- the suite clones a repository and runs real servers. */
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vite-plus/test";
import { addMachine, app, cleanup, codework, freePort, normalizer, snapshot, tempDir } from "./fixtures/apps.ts";

const REPO = "https://github.com/codeworksh/69th";
const PINNED = "cdaec6762e3502f6aa3bbf851e855c9ba12b3a6b";

afterAll(cleanup);

it("serves files.list, read, stat, find, and wake through the app server", async () => {
	const cwHome = tempDir("files-cw");
	const appHome = tempDir("files-app");
	const repo = join(tempDir("files-repo"), "69th");
	execFileSync("git", ["clone", "-q", REPO, repo], { stdio: "pipe" });
	execFileSync("git", ["-C", repo, "checkout", "-q", "-B", "main", PINNED], { stdio: "pipe" });

	mkdirSync(join(repo, "empty-dir"), { recursive: true });
	writeFileSync(join(repo, ".gitignore"), ".env\n");
	writeFileSync(join(repo, ".env"), "APP_SECRET=42\n");
	writeFileSync(join(repo, "hello.txt"), "hello app server 🚀\n");
	symlinkSync("hello.txt", join(repo, "hello-link.txt"));

	const server = await codework(cwHome, await freePort());
	const created = await server.run((rpc) => rpc["session.create"]({ directory: repo, hostDir: repo as never }));
	const { spaceId } = created.session;
	const desk = await app(appHome);
	const machineId = await addMachine(appHome, server, desk.run);

	await desk.run((rpc) => rpc["files.wake"]({ machineId, spaceId }));
	const listed = await desk.run((rpc) => rpc["files.list"]({ machineId, spaceId }));
	const readEnv = await desk.run((rpc) => rpc["files.read"]({ machineId, spaceId, path: ".env" }));
	const statLink = await desk.run((rpc) => rpc["files.stat"]({ machineId, spaceId, path: "hello-link.txt" }));
	const found = await desk.run((rpc) => rpc["files.find"]({ machineId, spaceId, query: "hello" }));
	const missing = await desk.run((rpc) =>
		rpc["files.read"]({ machineId, spaceId, path: "does-not-exist.txt" }).pipe(
			Effect.map(() => ({ ok: true as const })),
			Effect.catchTag("Server.FilesError", (error) =>
				Effect.succeed({ ok: false as const, reason: error.reason, code: error.code }),
			),
		),
	);

	expect(listed.entries.find((e) => e.name === ".env")).toEqual({ name: ".env", kind: "file", ignored: true });
	expect(listed.entries.find((e) => e.name === "empty-dir")).toEqual({ name: "empty-dir", kind: "directory" });
	expect(listed.entries.find((e) => e.name === "hello-link.txt")?.kind).toBe("symlink");
	expect(readEnv.content).toBe("APP_SECRET=42\n");
	expect(statLink.kind).toBe("file");
	expect(found.matches.some((m) => m.path === "hello.txt")).toBe(true);
	expect(found.matches.some((m) => m.path === ".env")).toBe(false);
	expect(missing).toEqual({ ok: false, reason: "failed", code: "not_found" });

	const artifact = normalizer(
		[cwHome, appHome, repo],
		[[spaceId, "<space 1>"]],
	)({
		listed: {
			path: listed.path,
			entries: listed.entries.filter((e) =>
				[".git", "empty-dir", ".env", "hello.txt", "hello-link.txt"].includes(e.name),
			),
			truncated: listed.truncated,
		},
		readEnv: {
			encoding: readEnv.encoding,
			content: readEnv.content,
			binary: readEnv.binary,
			truncated: readEnv.truncated,
		},
		statLink: { path: statLink.path, kind: statLink.kind },
		found,
		missing,
	});
	await snapshot("files", artifact);
}, 180_000);
